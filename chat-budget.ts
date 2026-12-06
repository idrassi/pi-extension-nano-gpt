import type { Api, Model, ProviderStreams, StreamOptions } from "@earendil-works/pi-ai";

const FIELDS = ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const;
const MAX_RETRIES = 3;
const MAX_ERROR_BYTES = 16 * 1024;
const positiveInteger = (n: unknown): n is number => typeof n === "number" && Number.isSafeInteger(n) && n > 0;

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
async function isBudgetRejection(res: Response): Promise<boolean> {
  if (res.status !== 400 || res.redirected || !res.body || res.bodyUsed || res.body.locked ||
      Number(res.headers.get("content-length")) > MAX_ERROR_BYTES) return false;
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
        return false;
      }
      text += decoder.decode(value, { stream: true });
    }
    const error = JSON.parse(text + decoder.decode())?.error;
    return error?.code === "unsupported_parameter" && FIELDS.includes(error.param);
  } catch {
    return false;
  } finally {
    reader.releaseLock();
  }
}

function hasBudget(params: Record<string, unknown> | undefined): boolean {
  return !!params && FIELDS.some((field) => Object.hasOwn(params, field));
}

/** Decorate only this provider's Chat Completions transport. Pi still owns
 * authentication, message conversion, stream events, cancellation and usage. */
export function withBudgetRecovery(
  api: ProviderStreams, baseUrl: string, catalogue: readonly BudgetMetadata[], pinnedLimit: PinnedLimit,
): ProviderStreams {
  const metadata = new Map(catalogue.map(({ id, max_output_tokens, sampling_parameters }) =>
    [id, { max_output_tokens, sampling_parameters }] as const));
  function fetchFor(model: Model<Api>, options: StreamOptions | undefined, simple: boolean): typeof fetch {
    const send = options?.fetch ?? globalThis.fetch;
    let retries = 0; // per completion, including any transport retries by Pi
    return async (input, init) => {
      let res = await send(input, init);
      // Don't clone a successful stream or parse a potentially large prompt on
      // an unrelated failure. Only the SDK's replayable URL + JSON POST qualifies.
      if (res.status !== 400 || String(input) !== `${baseUrl}/chat/completions` || retries >= MAX_RETRIES ||
          init?.method?.toUpperCase() !== "POST" || typeof init.body !== "string" || !(await isBudgetRejection(res))) return res;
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
      do {
        signal?.throwIfAborted();
        let next = Math.floor(current / 2);
        if (retries === 0) {
          const pin = headers.get("x-provider") ?? (typeof body.provider === "string" ? body.provider : undefined);
          const sampling = row?.sampling_parameters;
          const limits = pin
            ? (Array.isArray(sampling?.providers) ? sampling.providers.find((p) => p?.provider === pin) : undefined)
            : (!body.provider && sampling?.scope === "automatic_routes" ? sampling : undefined);
          let declared = limits?.constraints?.[field]?.maximum ?? limits?.constraints?.max_tokens?.maximum;
          if (pin && !(positiveInteger(declared) && declared < current)) {
            declared = await pinnedLimit(catalogueId, pin, signal, send);
          }
          if (positiveInteger(declared) && declared < current) next = declared;
        }
        if (routeDefaultAllowed && (retries > 0 || next < 1)) delete body[field];
        else if (next >= 1) body[field] = next;
        else return res;

        retries++;
        // The SDK only sees the response we return; expose each swallowed 400
        // to Pi's normal response observer before submitting the replacement.
        await res.body?.cancel();
        await options?.onResponse?.({ status: res.status, headers: Object.fromEntries(res.headers) }, model);
        signal?.throwIfAborted();
        res = await send(input, { ...init, headers, signal, body: JSON.stringify(body) });
        if (!Object.hasOwn(body, field)) break; // there is no longer a budget to negotiate
        current = next;
      } while (retries < MAX_RETRIES && await isBudgetRejection(res));
      return res;
    };
  }
  return {
    stream: (m, ctx, opts) => api.stream(m, ctx, { ...opts, fetch: fetchFor(m, opts, false) }),
    streamSimple: (m, ctx, opts) => api.streamSimple(m, ctx, { ...opts, fetch: fetchFor(m, opts, true) }),
  };
}
