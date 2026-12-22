/** One host policy per extension instance. Probe public endpoints only; never
 * use a potentially billable POST to decide whether to switch hosts. */
export const DIRECT_HOST = "https://api.nano-gpt.com";
export const WEBSITE_HOST = "https://nano-gpt.com";
const HOSTS = [DIRECT_HOST, WEBSITE_HOST] as const;
export type ApiHost = (typeof HOSTS)[number];
export type HostMode = "auto" | "direct" | "website";
export const baseUrlFor = (host: ApiHost, subscription: boolean) =>
  `${host}${subscription ? "/api/subscription/v1" : "/api/v1"}`;
export const NANO_BASE_URLS = new Set(HOSTS.flatMap((host) => [baseUrlFor(host, false), baseUrlFor(host, true)]));

const DISCOVERY_MS = 15_000;
const SLOW_PEER_MS = 2_000;
const PROBE_MS = 4_000;
export const DISCOVERY_FRESH_MS = 5 * 60_000;
export const DISCOVERY_RETRY_MS = 30_000;
const CONNECTIVITY_HINT = "Check DNS and network access. IPv6-only networks may require DNS64/NAT64 or a proxy with IPv4 access.";

export interface HostCatalogue<T> {
  host: ApiHost;
  models: T[];
}

export interface HostDiscovery<T> {
  sources: HostCatalogue<T>[];
  preferred: ApiHost;
  detail: string;
}

interface Failure {
  host: ApiHost;
  reason: string;
  reached: boolean;
}

async function probe(host: ApiHost, signal?: AbortSignal): Promise<boolean> {
  const deadline = AbortSignal.timeout(PROBE_MS);
  try {
    const response = await fetch(`${host}/api/v1/models`, {
      method: "HEAD", redirect: "error", signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
    });
    return response.ok;
  } catch {
    return false;
  }
}

async function fetchCatalogue<T>(host: ApiHost, subscription: boolean, valid: (row: unknown) => row is T,
  signal: AbortSignal): Promise<HostCatalogue<T> | Failure> {
  let reached = false;
  try {
    const response = await fetch(`${baseUrlFor(host, subscription)}/models?detailed=true`, {
      headers: { Accept: "application/json" }, signal, redirect: "error",
    });
    reached = true;
    if (!response.ok) {
      void response.body?.cancel().catch(() => {});
      return { host, reason: `HTTP ${response.status}`, reached };
    }
    const payload = await response.json() as { data?: unknown } | null;
    // A successful empty catalogue is authoritative, unlike a failed fetch.
    if (Array.isArray(payload?.data)) return { host, models: payload.data.filter(valid) };
    return { host, reason: "invalid catalogue", reached };
  } catch {
    const reason = signal.aborted ? "timed out" : reached ? "invalid catalogue" : "unreachable";
    return { host, reason, reached };
  }
}

export class ApiHosts {
  readonly origins: readonly ApiHost[];
  private health?: { online: ApiHost[]; expires: number; verifyWeb: boolean };
  private lastGood?: ApiHost;
  private scan = 0;

  constructor(mode: HostMode = "auto") {
    this.origins = mode === "auto" ? HOSTS : [mode === "direct" ? DIRECT_HOST : WEBSITE_HOST];
  }

  private remember(online: ApiHost[], verifyWeb = false, at = Date.now()) {
    const ttl = online.length === this.origins.length ? DISCOVERY_FRESH_MS : DISCOVERY_RETRY_MS;
    this.health = { online, expires: at + ttl, verifyWeb };
    if (online.length) this.lastGood = online[0];
  }

  get fallbackHost(): ApiHost {
    return this.lastGood ?? this.origins[0];
  }

  // Only successful, policy-checked catalogue sources are persisted. Rebuild
  // preference and diagnostics, and don't renew reachability on every launch.
  restore<T extends { available?: boolean }>(sources: HostCatalogue<T>[], fetchedAt: number): HostDiscovery<T> {
    this.remember(sources.map((s) => s.host), false, fetchedAt);
    const preferred = sources.find((s) => s.models.some((m) => m.available !== false))?.host ?? sources[0].host;
    const detail = sources.map((s) => `${new URL(s.host).host} (${s.models.length})`).join(", ");
    return { sources, preferred, detail: `${detail} [cached]` };
  }

  // Only a subsequent, independent operation can use a different host.
  invalidate() {
    this.health = undefined;
  }

  async discover<T extends { available?: boolean }>(
    subscription: boolean, valid: (row: unknown) => row is T, parentSignal?: AbortSignal,
  ): Promise<HostDiscovery<T>> {
    const scan = ++this.scan;
    const controller = new AbortController();
    const signals = [controller.signal, AbortSignal.timeout(DISCOVERY_MS)];
    if (parentSignal) signals.push(parentSignal);
    const signal = AbortSignal.any(signals);
    let checkPeer: ReturnType<typeof setTimeout> | undefined;
    try {
      const results = await Promise.all(this.origins.map(async (host) => {
        const result = await fetchCatalogue(host, subscription, valid, signal);
        // The detailed website response can lag by several seconds. Once we
        // have a usable catalogue, cut the wait short only if the slow peer
        // also fails a lightweight reachability probe.
        const peer = this.origins.find((other) => other !== host);
        if (peer && !signal.aborted && "models" in result && result.models.some((m) => m.available !== false)) {
          checkPeer ??= setTimeout(async () => {
            if (!await probe(peer, signal)) controller.abort();
          }, SLOW_PEER_MS);
        }
        return result;
      }));
      const sources = results.filter((r): r is HostCatalogue<T> => "models" in r);
      // A failed API response still proves connectivity if neither catalogue
      // was usable. For curated models prefer that over a known network failure.
      const preferred = sources.find((s) => s.models.some((m) => m.available !== false))?.host ?? sources[0]?.host
        ?? results.find((r) => "reached" in r && r.reached)?.host ?? this.fallbackHost;
      const detail = results.map((r) =>
        `${new URL(r.host).host} ${"models" in r ? `(${r.models.length})` : r.reason}`,
      ).join(", ");
      const offline = results.every((r) => "reached" in r && !r.reached);
      // A broken detailed catalogue is not proof that web tools are offline.
      // Check the public, non-detailed endpoint before blocking them.
      if (!parentSignal?.aborted && scan === this.scan) {
        this.remember(sources.map((s) => s.host), !sources.length && !offline);
      }
      return { sources, preferred, detail: offline ? `${detail}. ${CONNECTIVITY_HINT}` : detail };
    } finally {
      clearTimeout(checkPeer);
      controller.abort(); // cancel a pending probe when the real catalogue wins
    }
  }

  // No inference key at startup? A runtime-only web user still needs host
  // selection. Also recheck stale observations lazily, never on a timer loop.
  private async online(signal?: AbortSignal, web = false) {
    signal?.throwIfAborted();
    if (this.origins.length === 1) return { online: this.origins, probed: false };
    const previous = this.health;
    if (previous && previous.expires > Date.now() && !(web && previous.verifyWeb)) {
      return { online: previous.online, probed: false };
    }
    const replies = await Promise.all(this.origins.map((host) => probe(host, signal)));
    signal?.throwIfAborted();
    // A catalogue refresh or another probe may have published newer results.
    const online = this.origins.filter((_, i) => replies[i]);
    if (this.health === previous) this.remember(online);
    return { online: this.health?.online ?? online, probed: true };
  }

  async changed(sources: readonly HostCatalogue<unknown>[], signal?: AbortSignal): Promise<boolean> {
    if (this.origins.length === 1) return false;
    const { online } = await this.online(signal);
    // A failed HEAD alone is not a reason to discard the last known catalogue.
    return online.length > 0 && (sources.length !== online.length || sources.some((s) => !online.includes(s.host)));
  }

  async webHost(preferred: ApiHost, signal: AbortSignal) {
    const { online, probed } = await this.online(signal, true);
    if (!online.length) throw new Error(`No NanoGPT host available; no paid web request was submitted. ${CONNECTIVITY_HINT}`);
    return { host: online.includes(preferred) ? preferred : online[0], probed };
  }
}
