/** Shared, public discovery data only. Never serialize a Pi model, configuration,
 * request, error, or even a whole response row from either NanoGPT endpoint. */
import { randomUUID } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readdirSync, readSync,
  renameSync, rmdirSync, unlinkSync, writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { DIRECT_HOST, DISCOVERY_FRESH_MS, DISCOVERY_RETRY_MS, type ApiHost, type HostCatalogue } from "./api-hosts.ts";
import type { BudgetMetadata } from "./chat-budget.ts";

const VERSION = 1;
const MAX_BYTES = 8 * 1024 * 1024;
const MAX_PROVIDERS = 512;
const LOCK_MS = 35_000; // 15s discovery + 15s concurrent provider lookups + margin
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

export interface RemoteModel extends BudgetMetadata {
  available?: boolean;
  name?: string;
  context_length?: number | null;
  architecture?: { input_modalities?: string[] };
  capabilities?: { vision?: boolean; reasoning?: boolean };
  reasoning_efforts?: string[];
  providers?: string[];
  pricing?: {
    prompt?: number; // per 1M tokens, USD
    completion?: number;
    cacheReadInputPer1kTokens?: number; // per 1K tokens, USD
    cacheWriteInputPer1kTokens?: number;
  };
}

// Only the long-context rates from /api/models/:id/providers are needed.
export interface ProviderDefaultPrice {
  inputPer1kTokensAboveFirstThreshold?: number;
  outputPer1kTokensAboveFirstThreshold?: number;
  cacheReadInputPer1kTokensAboveFirstThreshold?: number;
  cacheWriteInputPer1kTokensAboveFirstThreshold?: number;
  firstContextThresholdTokens?: number;
}

export interface ProviderInfo {
  providerIds: string[];
  price?: ProviderDefaultPrice;
}

export interface Snapshot {
  generation: string;
  fetchedAt: number;
  sources: HostCatalogue<RemoteModel>[];
  // Each host's row has its own metadata. Missing = not needed yet; null =
  // unavailable on this scan (retry sooner, not on every subagent launch).
  metadata: Map<RemoteModel, ProviderInfo | null>;
}

const label = (v: unknown): v is string => typeof v === "string" && v.length <= 1024 &&
  !/[\x00-\x1f\x7f-\x9f]/.test(v) && v.isWellFormed();
const strings = (v: unknown): v is string[] => Array.isArray(v) && v.length <= MAX_PROVIDERS && v.every(label);
const limit = (n?: number | null) => n == null || (Number.isSafeInteger(n) && n > 0);
const rate = (n?: number) => n == null || (Number.isFinite(n) && n >= 0 && Number.isFinite(n * 1000));

// Filter bad rows during live discovery. Reject the *entire* snapshot if any
// cached row fails: corruption is not an authoritative empty catalogue.
export function isRemoteModel(value: unknown): value is RemoteModel {
  if (!value || typeof value !== "object") return false;
  const m = value as RemoteModel;
  const p = m.pricing;
  return label(m.id) && !!m.id.trim() && m.id !== "." && m.id !== ".." && !Object.hasOwn(Object.prototype, m.id) &&
    (m.available === undefined || typeof m.available === "boolean") && (m.name == null || label(m.name)) &&
    limit(m.context_length) && limit(m.max_output_tokens) &&
    [m.reasoning_efforts, m.architecture?.input_modalities, m.providers].every((v) => v == null || strings(v)) &&
    (p == null || (typeof p === "object" && !Array.isArray(p) &&
      [p.prompt, p.completion, p.cacheReadInputPer1kTokens, p.cacheWriteInputPer1kTokens].every(rate)));
}

function sampling(s: RemoteModel["sampling_parameters"]): RemoteModel["sampling_parameters"] {
  if (!s) return;
  function limits(row: NonNullable<typeof s>) {
    const constraints: typeof row.constraints = {};
    for (const key of ["max_tokens", "max_completion_tokens", "max_output_tokens"] as const) {
      const maximum = row.constraints?.[key]?.maximum;
      if (maximum != null && limit(maximum)) constraints[key] = { maximum };
    }
    return Object.keys(constraints).length ? constraints : undefined;
  }
  const providers = Array.isArray(s.providers) && s.providers.length <= MAX_PROVIDERS ? s.providers.flatMap((p) =>
    label(p?.provider) ? [{ provider: p.provider, constraints: limits(p) }] : []) : undefined;
  return { scope: s.scope === "automatic_routes" ? s.scope : undefined, constraints: limits(s), providers };
}

// Project on both write and read. In particular, no extra field can supply a
// base URL, headers, auth or a provider selection to the registered model.
function publicModel(m: RemoteModel): RemoteModel {
  const { id, available, name, context_length, max_output_tokens, reasoning_efforts, providers, pricing } = m;
  return {
    id, available, name, context_length, max_output_tokens, reasoning_efforts, providers,
    architecture: m.architecture ? { input_modalities: m.architecture.input_modalities } : undefined,
    capabilities: m.capabilities ? { vision: m.capabilities.vision === true, reasoning: m.capabilities.reasoning === true } : undefined,
    pricing: pricing ? {
      prompt: pricing.prompt, completion: pricing.completion,
      cacheReadInputPer1kTokens: pricing.cacheReadInputPer1kTokens,
      cacheWriteInputPer1kTokens: pricing.cacheWriteInputPer1kTokens,
    } : undefined,
    sampling_parameters: sampling(m.sampling_parameters),
  };
}

export function publicPrice(value?: ProviderDefaultPrice): ProviderDefaultPrice | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return;
  const { firstContextThresholdTokens, inputPer1kTokensAboveFirstThreshold, outputPer1kTokensAboveFirstThreshold,
    cacheReadInputPer1kTokensAboveFirstThreshold, cacheWriteInputPer1kTokensAboveFirstThreshold } = value;
  const rates = { inputPer1kTokensAboveFirstThreshold, outputPer1kTokensAboveFirstThreshold,
    cacheReadInputPer1kTokensAboveFirstThreshold, cacheWriteInputPer1kTokensAboveFirstThreshold };
  if (limit(firstContextThresholdTokens) && Object.values(rates).every(rate)) return { firstContextThresholdTokens, ...rates };
}

export function providerInfo(providerIds: string[], price?: ProviderDefaultPrice): ProviderInfo | null {
  return strings(providerIds) ? { providerIds, price } : null;
}

export function refreshAt(snapshot: Snapshot, hostCount: number) {
  const degraded = snapshot.sources.length < hostCount || [...snapshot.metadata.values()].includes(null);
  return snapshot.fetchedAt + (degraded ? DISCOVERY_RETRY_MS : DISCOVERY_FRESH_MS);
}

function readJson(path: string) {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.size > MAX_BYTES || !stat.size) return;
    if (process.getuid && (stat.uid !== process.getuid() || (stat.mode & 0o022))) return;
    const bytes = Buffer.alloc(stat.size);
    if (readSync(fd, bytes) !== stat.size) return;
    return JSON.parse(bytes.toString("utf8"));
  } finally {
    closeSync(fd);
  }
}

// An exclusive directory holds one unique owner marker. Never recursively
// delete a lock: racing stale-lock cleaners can only remove the observed
// marker, and rmdir cannot remove a successor's nonempty directory.
function release(dir: string, token?: string) {
  try {
    if (token) unlinkSync(join(dir, token));
    rmdirSync(dir);
  } catch { /* already released or replaced */ }
}

function claim(dir: string, token: string): "owned" | "busy" | "retry" {
  try {
    mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const stat = lstatSync(dir);
    if (!stat.isDirectory()) throw error;
    const [owner] = readdirSync(dir);
    if (owner && !UUID.test(owner)) throw error;
    const modified = owner ? lstatSync(join(dir, owner)).mtimeMs : stat.mtimeMs;
    // Compare filesystem time to a monotonic clock anchored at process start.
    if (Math.abs(performance.timeOrigin + performance.now() - modified) < LOCK_MS) return "busy";
    release(dir, owner);
    return "retry";
  }
  try {
    writeFileSync(join(dir, token), "", { flag: "wx", mode: 0o600 });
    return "owned";
  } catch (error) {
    release(dir);
    throw error;
  }
}

export class CatalogueCache {
  private readonly configDir: string;
  private readonly origins: readonly ApiHost[];
  private readonly subscription: boolean;
  private readonly path: string;
  private readonly key: string;

  constructor(configDir: string, origins: readonly ApiHost[], subscription: boolean) {
    this.configDir = configDir;
    this.origins = origins;
    this.subscription = subscription;
    const mode = origins.length === 2 ? "auto" : origins[0] === DIRECT_HOST ? "direct" : "website";
    this.key = `${mode}-${subscription ? "subscription" : "standard"}`;
    this.path = join(configDir, `nano-gpt-catalogue-${this.key}.json`);
  }

  read(): Snapshot | undefined {
    try {
      const data = readJson(this.path);
      if (data?.version !== VERSION || data.key !== this.key || !label(data.generation) || !UUID.test(data.generation)) return;
      const { generation, fetchedAt } = data;
      const age = Date.now() - fetchedAt;
      if (!Number.isSafeInteger(fetchedAt) || age < 0 || age >= (this.subscription ? 15 : 60) * 60_000) return;
      if (!Array.isArray(data.sources) || !data.sources.length || data.sources.length > this.origins.length) return;
      const metadata: Snapshot["metadata"] = new Map();
      const sources: Snapshot["sources"] = [];
      let index = -1;
      for (const source of data.sources) {
        // An ordered subset of *this* policy; a failed peer may be absent.
        const next = this.origins.indexOf(source.host);
        if (next <= index || !Array.isArray(source.models) || source.models.length > 10_000) return;
        index = next;
        const models: RemoteModel[] = [];
        for (const { model, lookup } of source.models) {
          if (!isRemoteModel(model)) return;
          const row = publicModel(model);
          models.push(row);
          if (lookup === null) metadata.set(row, null);
          else if (lookup !== undefined) {
            const price = publicPrice(lookup.price);
            if (!strings(lookup.providerIds) || (lookup.price !== undefined && !price)) return;
            metadata.set(row, { providerIds: lookup.providerIds, price });
          }
        }
        sources.push({ host: this.origins[index], models });
      }
      return { generation, fetchedAt, sources, metadata };
    } catch { return; } // missing, damaged, unsafe or unreadable: discover live
  }

  private save(snapshot: Snapshot | undefined, token: string) {
    const owner = join(`${this.path}.lock`, token);
    if (!snapshot) {
      // An explicit mode switch failed. A subsequent restart must not undo
      // its fail-closed result by finding the old mode's cached eligibility.
      lstatSync(owner);
      unlinkSync(this.path);
      return;
    }
    const { generation, fetchedAt, metadata } = snapshot;
    const sources = snapshot.sources.map(({ host, models }) => ({
      host, models: models.map((row) => ({ model: publicModel(row), lookup: metadata.get(row) })),
    }));
    const json = JSON.stringify({ version: VERSION, key: this.key, generation, fetchedAt, sources });
    if (Buffer.byteLength(json) > MAX_BYTES) return;
    const temp = `${this.path}.${token}.tmp`;
    try {
      writeFileSync(temp, json, { flag: "wx", mode: 0o600 });
      lstatSync(owner); // a stale owner must not publish
      renameSync(temp, this.path);
    } catch {
      try { unlinkSync(temp); } catch { /* best effort */ }
    }
  }

  // Cold callers wait for the leader, too. Recheck the snapshot *under* the
  // lock to cover a publish between the first read and acquisition. Never
  // start N parallel discoveries on a busy-lock timeout.
  async refresh<T>(signal: AbortSignal, run: (current: Snapshot | undefined, save: (s?: Snapshot) => void,
    waited: boolean) => Promise<T>): Promise<T | undefined> {
    const dir = `${this.path}.lock`;
    const token = randomUUID();
    let waited = false;
    try {
      mkdirSync(this.configDir, { recursive: true, mode: 0o700 });
      const deadline = performance.now() + LOCK_MS + 1000;
      for (;;) {
        if (signal.aborted || performance.now() >= deadline) return;
        try {
          const result = claim(dir, token);
          if (result === "owned") break;
          // If a live owner disappears or ages out while we wait, stop
          // after this wait rather than doing another full 30s of I/O.
          // A caller finding an *already* stale lock may take it over.
          waited ||= result === "busy";
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
        }
        await sleep(100, undefined, { signal });
      }
    } catch {
      if (signal.aborted || waited) return;
      return run(undefined, () => {}, false); // cache unavailable, e.g. read-only config
    }
    const unlock = () => release(dir, token);
    signal.addEventListener("abort", unlock, { once: true });
    try {
      return await run(this.read(), (snapshot) => {
        if (signal.aborted) return;
        try { this.save(snapshot, token); } catch { /* persistence is optional */ }
      }, waited);
    } finally {
      signal.removeEventListener("abort", unlock);
      unlock();
    }
  }
}
