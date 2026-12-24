import type { Api, Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";

const FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
const MAX_RETRIES = 3;
const MAX_ERROR_BYTES = 16 * 1024;
const positiveInteger = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

function smallerLimit(value: unknown, current: number): number | undefined {
  return positiveInteger(value) && value < current ? value : undefined;
}

type BudgetField = (typeof FIELDS)[number];
interface SamplingLimits {
  constraints?: Partial<Record<BudgetField, { maximum?: number }>>;
}
export interface BudgetMetadata {
  id: string;
  max_output_tokens?: number | null;
  sampling_parameters?: SamplingLimits & {
    scope?: string;
    providers?: Array<SamplingLimits & { provider: string }>;
  };
}
type PinnedLimit = (modelId: string, pin: string, signal: AbortSignal | undefined, send: typeof fetch) => Promise<number | undefined>;

// Inspect only a small pre-stream validation response. On a non-match the SDK
// must still be able to read the original body and report the original error.
async function readBudgetRejection(res: Response): Promise<{ maximum?: number } | undefined> {
  if (res.status !== 400 || res.redirected || !res.body || res.bodyUsed || res.body.locked ||
      Number(res.headers.get("content-length")) > MAX_ERROR_BYTES) return;
  const reader = res.clone().body!.getReader();
  try {
    const decoder = new TextDecoder();
    let size = 0;
    let text = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_ERROR_BYTES) {
        void reader.cancel().catch(() => {}); // don't wait for the untouched tee branch
        return;
      }
      text += decoder.decode(value, { stream: true });
    }
    const payload = JSON.parse(text + decoder.decode());
    const error = payload?.error ?? payload;
    if (!FIELDS.includes(error?.param) ||
        (error.code !== "unsupported_parameter" && error.code !== "model_parameter_incompatible")) return;

    // The code and parameter authorize recovery. The message is only a hint
    // about this route's current ceiling, never a reason to replay on its own.
    const match = typeof error.message === "string" &&
      /\bat most\s+(\d+|\d{1,3}(?:,\d{3})+)\s+output\s+tokens?\b/i.exec(error.message);
    return match ? { maximum: Number(match[1].replaceAll(",", "")) } : {};
  } catch {
    return;
  } finally {
    reader.releaseLock();
  }
}

function hasBudget(params: Record<string, unknown> | undefined): boolean {
  return !!params && FIELDS.some((field) => Object.hasOwn(params, field));
}

interface ChatGuard {
  assertCurrent(): void;
  invalidate(): void;
  lazyStream: typeof import("@earendil-works/pi-ai/compat").lazyStream;
}

const UNCONFIRMED = "NanoGPT did not return a complete reply. Billing is uncertain; check usage before resubmitting.";

function interruptedReply(detail?: string): string {
  // Pi treats "billing" as a permanent account error. For an Undici socket
  // closure, keep the cost warning but let Pi retry the turn with backoff.
  if (detail && /\b(?:UND_ERR_SOCKET|other side closed)\b/i.test(detail)) {
    return `NanoGPT connection closed: ${detail}. This attempt may still be charged.`;
  }
  return detail ? `${UNCONFIRMED} ${detail}` : UNCONFIRMED;
}

/** Decorate only this provider's Chat Completions transport. Pi still owns
 * authentication, message conversion, stream events, cancellation and usage.
 * `baseUrl` lists every base URL whose Chat Completions rejections belong to
 * this provider — one per host that serves its models. */
export function withBudgetRecovery(
  api: ProviderStreams, baseUrl: string | readonly string[], catalogue: readonly BudgetMetadata[], pinnedLimit: PinnedLimit,
  guard?: ChatGuard,
): ProviderStreams {
  const chatUrls = new Set((typeof baseUrl === "string" ? [baseUrl] : baseUrl).map((base) => `${base}/chat/completions`));
  const metadata = new Map(catalogue.map(({ id, max_output_tokens, sampling_parameters }) =>
    [id, { max_output_tokens, sampling_parameters }] as const));
  function fetchFor(
    model: Model<Api>, options: StreamOptions | undefined, simple: boolean, delivery: { uncertain: boolean },
  ): typeof fetch {
    const send = options?.fetch ?? globalThis.fetch;
    const submit: typeof fetch = async (input, init) => {
      // Payload hooks and budget rejections can span a billing-mode switch.
      guard?.assertCurrent();
      // An SDK transport retry must not replay an unconfirmed POST, even on
      // the same host. A 307/308 must not redirect it to a different host.
      if (guard && delivery.uncertain) throw new Error(UNCONFIRMED);
      delivery.uncertain = true;
      const response = await send(input, { ...init, redirect: "error" });
      // An explicit rejection can be handled normally. For a successful HTTP
      // response, delivery remains uncertain until the stream finishes.
      delivery.uncertain = response.ok;
      return response;
    };
    let retries = 0; // per completion, including any transport retries by Pi
    return async (input, init) => {
      let res = await submit(input, init);
      // Don't clone a successful stream or parse a potentially large prompt on
      // an unrelated failure. Only the SDK's replayable URL + JSON POST qualifies.
      if (res.status !== 400 || !chatUrls.has(String(input)) || retries >= MAX_RETRIES ||
          init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string") return res;
      let rejection = await readBudgetRejection(res);
      if (!rejection) return res;
      const signal = init.signal && options?.signal && init.signal !== options.signal
        ? AbortSignal.any([init.signal, options.signal]) : init.signal ?? options?.signal;
      let body: Record<string, unknown>;
      try { body = JSON.parse(init.body); } catch { return res; }
      if (!body || typeof body.model !== "string" ||
          !(body.model === model.id || body.model.startsWith(`${model.id}:`))) return res;
      const fields = FIELDS.filter((field) => Object.hasOwn(body, field));
      if (fields.length !== 1) return res; // don't guess the precedence of conflicting aliases
      const field = fields[0];
      const initial = body[field];
      if (!positiveInteger(initial)) return res;

      const catalogueId = metadata.has(body.model) ? body.model : model.id;
      const row = metadata.get(catalogueId);
      // Only Pi's unmodified full catalogue default may ultimately be omitted.
      // Preserve explicit caps, models.json overrides, and context-clamped budgets.
      const routeDefaultAllowed = simple && options?.maxTokens === undefined &&
        initial === model.maxTokens && initial === row?.max_output_tokens &&
        ![options?.samplingParams, model.samplingParams, ...Object.values(model.samplingParamsByThinkingLevel ?? {})].some(hasBudget);
      const headers = new Headers(init.headers);
      headers.delete("content-length"); // the SDK supplied a serialized JSON body; its size changes
      let current = initial;
      while (rejection) {
        signal?.throwIfAborted();
        let next = smallerLimit(rejection.maximum, current);
        if (next === undefined && retries === 0) {
          const pin = headers.get("x-provider") ?? (typeof body.provider === "string" ? body.provider : undefined);
          const sampling = row?.sampling_parameters;
          const limits = pin
            ? (Array.isArray(sampling?.providers) ? sampling.providers.find((p) => p?.provider === pin) : undefined)
            : (!body.provider && sampling?.scope === "automatic_routes" ? sampling : undefined);
          next = smallerLimit(limits?.constraints?.[field]?.maximum ?? limits?.constraints?.max_tokens?.maximum, current);
          if (pin && next === undefined) next = smallerLimit(await pinnedLimit(catalogueId, pin, signal, send), current);
        }
        if (next === undefined && routeDefaultAllowed && (retries > 0 || current === 1)) {
          delete body[field];
        } else {
          next ??= Math.floor(current / 2);
          if (next < 1) return res;
          body[field] = next;
        }

        retries++;
        // The SDK only sees the response we return; expose each swallowed 400
        // to Pi's normal response observer before submitting the replacement.
        await res.body?.cancel();
        await options?.onResponse?.({ status: res.status, headers: Object.fromEntries(res.headers) }, model);
        signal?.throwIfAborted();
        res = await submit(input, { ...init, headers, signal, body: JSON.stringify(body) });
        if (next === undefined || retries >= MAX_RETRIES) break;
        current = next;
        rejection = await readBudgetRejection(res);
      }
      return res;
    };
  }

  function start(
    method: "stream" | "streamSimple", model: Model<Api>, ctx: Parameters<ProviderStreams["stream"]>[1], options?: StreamOptions,
  ) {
    const delivery = { uncertain: false };
    const source = api[method](model, ctx, { ...options, fetch: fetchFor(model, options, method === "streamSimple", delivery) });
    if (!guard) return source;
    // A caller abort stays an abort; an SDK timeout is not a caller abort.
    async function* events() {
      for await (const event of source) {
        if (event.type === "error" && event.reason === "error" && delivery.uncertain && !options?.signal?.aborted) {
          guard?.invalidate();
          yield { ...event, error: { ...event.error, errorMessage: interruptedReply(event.error.errorMessage) } };
        } else yield event;
      }
    }
    return guard.lazyStream(model, async () => events(), undefined, options?.signal);
  }

  return {
    stream: (m, ctx, opts) => start("stream", m, ctx, opts),
    streamSimple: (m, ctx, opts) => start("streamSimple", m, ctx, opts),
  };
}
