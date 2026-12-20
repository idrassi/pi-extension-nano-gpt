import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { chatSdk } from "../test-support/chat-sdk.mjs";

// NanoGPT's two API hosts are not aliases: during rollouts each lists models the
// other lacks, and a host rejects a request for a model it does not list. The
// extension therefore discovers both and serves each model from a host that
// lists it, preferring the direct host the docs recommend.
const DIRECT = "https://api.nano-gpt.com";
const WEBSITE = "https://nano-gpt.com";
const paygo = (host) => `${host}/api/v1`;
const subscription = (host) => `${host}/api/subscription/v1`;
const providerUrl = (host, id) => `${host}/api/models/${encodeURIComponent(id)}/providers`;
const byId = (models) => Object.fromEntries(models.map((model) => [model.id, model]));
const sorted = (ids) => [...ids].sort((a, b) => a.localeCompare(b));

const mimo = {
  id: "xiaomi/mimo-v2.6-pro",
  name: "MiMo V2.6 Pro",
  context_length: 1_048_576,
  max_output_tokens: 131_072,
  capabilities: { reasoning: true, vision: true, tool_calling: true },
  reasoning_efforts: ["none", "high"],
  pricing: {
    prompt: 0.435,
    completion: 0.87,
    cacheReadInputPer1kTokens: 0.0000036,
    cacheWriteInputPer1kTokens: 0,
  },
};

const m4 = { id: "minimax/minimax-m4", context_length: 1_000_000, max_output_tokens: 524_288 };

const haiku = {
  id: "anthropic/claude-haiku-5.5",
  name: "Claude Haiku 5.5",
  context_length: 1_000_000,
  max_output_tokens: 128_000,
  capabilities: { reasoning: true, vision: true },
  reasoning_efforts: ["low", "high"],
  pricing: {
    prompt: 0.1,
    completion: 0.5,
    cacheReadInputPer1kTokens: 0.00001,
    cacheWriteInputPer1kTokens: 0.000125,
  },
};

const haikuLongContext = {
  inputPer1kTokensAboveFirstThreshold: 0.0005,
  outputPer1kTokensAboveFirstThreshold: 0.0025,
  firstContextThresholdTokens: 100_000,
  cacheReadInputPer1kTokensAboveFirstThreshold: 0.00005,
  cacheWriteInputPer1kTokensAboveFirstThreshold: 0.000625,
};

// Listed by the website host alone during a rollout. The direct host answers a
// request for it with HTTP 400 model_not_supported, so only the website host
// can serve it.
const flash = {
  id: "mistralai/mistral-5-flash",
  name: "Mistral 5 Flash",
  context_length: 1_048_576,
  max_output_tokens: 262_144,
  pricing: { prompt: 0.105, completion: 0.3 },
};

// The same id with different metadata on each host: the serving host's wins.
const conflict = "deepseek/deepseek-v4.1-flash";
const conflictDirect = { id: conflict, pricing: { prompt: 0.0387, completion: 0.4 } };
const conflictWebsite = { id: conflict, pricing: { prompt: 0.08, completion: 0.45 } };

// Paused entries (available: false), which the docs say to exclude.
const paused = { id: "TEE/paused-everywhere", available: false, context_length: 8_000 };
const pausedOnDirect = { id: "TEE/paused-on-direct", available: false, context_length: 8_000 };
const activeOnWebsite = { id: "TEE/paused-on-direct", context_length: 8_000 };

// Per-host catalogues, shaped like the drift seen on 2026-12-19: the website
// host ahead on additions, neither host to be trusted alone.
const CATALOGUES = {
  paygo: {
    [DIRECT]: [mimo, haiku, m4, conflictDirect, paused, pausedOnDirect],
    [WEBSITE]: [mimo, haiku, flash, conflictWebsite, paused, activeOnWebsite],
  },
  subscription: { [DIRECT]: [mimo], [WEBSITE]: [mimo, m4] },
};

// Loads the extension against per-host catalogue mocks. `respond` may return a
// Response for a catalogue URL, or throw to simulate a network failure.
async function start(t, respond = () => undefined, config = {}) {
  const configDir = mkdtempSync(join(tmpdir(), "pi-nano-gpt-catalogue-"));
  const oldConfigDir = process.env.PI_CODING_AGENT_DIR;
  const oldKey = process.env.NANO_GPT_API_KEY;
  t.after(() => {
    if (oldConfigDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = oldConfigDir;
    if (oldKey === undefined) delete process.env.NANO_GPT_API_KEY;
    else process.env.NANO_GPT_API_KEY = oldKey;
    rmSync(configDir, { recursive: true, force: true });
  });
  process.env.PI_CODING_AGENT_DIR = configDir;
  process.env.NANO_GPT_API_KEY = "test-key";
  const configPath = join(configDir, "nano-gpt.json");
  writeFileSync(configPath, JSON.stringify({ apiKey: "test-key", ...config }));

  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    requests.push(url.href);
    const custom = await respond(url, init);
    if (custom) return custom;
    if (url.pathname.endsWith("/providers")) {
      const haikuDiscovery = url.pathname.includes("claude-haiku-5.5");
      return Response.json({
        canonicalId: haikuDiscovery ? haiku.id : mimo.id,
        supportsProviderSelection: false,
        ...(haikuDiscovery ? { defaultPrice: haikuLongContext } : {}),
      });
    }
    const mode = url.pathname.includes("/subscription/") ? "subscription" : "paygo";
    return Response.json({ data: CATALOGUES[mode][url.origin] });
  });

  const commands = new Map();
  const handlers = new Map();
  const providers = [];
  const tools = new Map();
  const pi = {
    registerTool(tool) { tools.set(tool.name, tool); },
    registerCommand(name, command) { commands.set(name, command); },
    registerProvider(provider) { providers.push(provider); },
    on(name, handler) { handlers.set(name, handler); },
  };
  // KEY_FILE is resolved at module load. Don't reuse a deleted fixture's path.
  const entry = new URL("../index.ts", import.meta.url);
  entry.searchParams.set("fixture", configDir);
  const { default: loadExtension } = await import(entry.href);
  await loadExtension(pi, chatSdk);

  const ctx = (model, hasUI = false) => {
    const notices = [];
    return { notices, ctx: { hasUI, mode: "rpc", model, isIdle: () => true, ui: { notify: (message) => notices.push(message), setStatus() {} } } };
  };
  const startupNotice = async () => {
    const { notices, ctx: c } = ctx(undefined, true);
    await handlers.get("session_start")({ reason: "startup" }, c);
    return notices.at(-1);
  };
  const saved = () => JSON.parse(readFileSync(configPath, "utf8"));
  return { pi, providers, commands, handlers, requests, ctx, startupNotice, loadExtension, saved, tools };
}

test("merges both hosts and serves each model from a host that lists it, in either billing mode", async (t) => {
  const { pi, providers, commands, requests, ctx, startupNotice, loadExtension } = await start(t);

  assert.equal(providers.length, 1, "models are registered before the async factory completes");
  const initial = providers[0];
  assert.equal(initial.id, "nano-gpt");
  assert.equal(initial.baseUrl, paygo(DIRECT), "the direct host stays the provider's own URL");
  const registered = initial.getModels();
  // Merged, de-duplicated, deterministic; the entry paused on every host is gone.
  assert.deepEqual(registered.map(({ id }) => id), sorted([mimo.id, haiku.id, m4.id, conflict, flash.id, pausedOnDirect.id]));
  const models = byId(registered);
  assert.equal(models[paused.id], undefined, "paused on every host listing it: excluded, as the docs direct");

  // Listed by both hosts: served by the direct host, with the direct host's record.
  const model = models[mimo.id];
  assert.equal(model.baseUrl, paygo(DIRECT));
  assert.equal(model.provider, "nano-gpt");
  assert.equal(model.api, "nano-gpt-completions", "a stale model cannot fall back to Pi's unguarded OpenAI dispatch");
  assert.equal(model.name, mimo.name);
  assert.equal(model.contextWindow, mimo.context_length);
  assert.equal(model.maxTokens, mimo.max_output_tokens);
  assert.equal(model.reasoning, true);
  assert.deepEqual(model.input, ["text", "image"]);
  assert.deepEqual(model.thinkingLevelMap, {
    off: "none", minimal: null, low: null, medium: null, high: "high", xhigh: null, max: "high",
  });
  assert.deepEqual(model.cost, { input: 0.435, output: 0.87, cacheRead: 0.0036, cacheWrite: 0 });
  assert.equal(model.promptCache, undefined, "implicit-cache models are not declared with Claude's explicit TTL");
  assert.equal(
    models[m4.id].maxTokens, m4.max_output_tokens,
    "a route rejection is not a lower model-wide ceiling",
  );
  assert.deepEqual(
    [models[conflict].baseUrl, models[conflict].cost],
    [paygo(DIRECT), { input: 0.0387, output: 0.4, cacheRead: 0, cacheWrite: 0 }],
    "the serving host's metadata wins for an id both hosts list",
  );

  // Listed by the website host alone: served through it, with its record.
  const websiteOnly = models[flash.id];
  assert.equal(websiteOnly.baseUrl, paygo(WEBSITE));
  assert.equal(websiteOnly.name, flash.name);
  assert.equal(websiteOnly.contextWindow, flash.context_length);
  assert.equal(websiteOnly.maxTokens, flash.max_output_tokens);
  assert.deepEqual(websiteOnly.input, ["text"]);

  // Paused on the preferred host but available on the other: served by the other.
  assert.equal(models[pausedOnDirect.id].baseUrl, paygo(WEBSITE));
  assert.equal(models[pausedOnDirect.id].contextWindow, 8_000);

  const claude = models[haiku.id];
  assert.ok(claude, "Claude models stay in the catalogue");
  assert.equal(claude.baseUrl, paygo(DIRECT));
  assert.deepEqual(claude.promptCache, { short: 300 });
  assert.deepEqual(claude.cost, {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    tiers: [{
      inputTokensAbove: 100_000,
      input: 0.5,
      output: 2.5,
      cacheRead: 0.05,
      cacheWrite: 0.625,
    }],
  });

  assert.equal(
    await startupNotice(),
    "[nano-gpt] ready (6 models from api.nano-gpt.com (6), nano-gpt.com (6); 2 served via nano-gpt.com, subscription catalogue off)",
    "the startup notice says where the catalogue came from",
  );

  const current = ctx({ id: mimo.id, provider: "nano-gpt" });
  await commands.get("nano-gpt-provider").handler("", current.ctx);
  const toggled = ctx({ id: mimo.id, provider: "nano-gpt" });
  await commands.get("nano-gpt-subscription").handler("on", toggled.ctx);
  assert.equal(providers.at(-1).baseUrl, subscription(DIRECT));
  assert.deepEqual(
    Object.fromEntries(providers.at(-1).getModels().map(({ id, baseUrl }) => [id, baseUrl])),
    { [mimo.id]: subscription(DIRECT), [m4.id]: subscription(WEBSITE) },
    "the subscription catalogues are merged per host too",
  );
  assert.deepEqual(toggled.notices, [
    "[nano-gpt] subscription catalogue ON — refreshing from api.nano-gpt.com and nano-gpt.com...",
    '[nano-gpt] 2 models from api.nano-gpt.com (1), nano-gpt.com (2); 1 served via nano-gpt.com. Only an API key set to "Subscription only" on NanoGPT prevents balance charges.',
  ]);

  // Restarting/reloading preserves subscription-only discovery, not the paygo list.
  await loadExtension(pi, chatSdk);
  assert.equal(providers.at(-1).baseUrl, subscription(DIRECT));
  assert.deepEqual(providers.at(-1).getModels().map(({ id }) => id), sorted([mimo.id, m4.id]));
  await commands.get("nano-gpt-subscription").handler("off", ctx({ id: mimo.id, provider: "nano-gpt" }).ctx);
  assert.equal(providers.at(-1).baseUrl, paygo(DIRECT));
  assert.equal(providers.at(-1).getModels().length, 6);
  // Each registration asks both hosts. Long-context rates are looked up where the
  // model is served; /nano-gpt-provider discovers the current model even without a UI.
  assert.deepEqual(requests, [
    `${paygo(DIRECT)}/models?detailed=true`,
    `${paygo(WEBSITE)}/models?detailed=true`,
    providerUrl(DIRECT, haiku.id),
    providerUrl(DIRECT, mimo.id), providerUrl(WEBSITE, mimo.id),
    `${subscription(DIRECT)}/models?detailed=true`,
    `${subscription(WEBSITE)}/models?detailed=true`,
    `${subscription(DIRECT)}/models?detailed=true`,
    `${subscription(WEBSITE)}/models?detailed=true`,
    `${paygo(DIRECT)}/models?detailed=true`,
    `${paygo(WEBSITE)}/models?detailed=true`,
    providerUrl(DIRECT, haiku.id),
  ]);
});

test("provider discovery checks all active hosts for the model", async (t) => {
  const { commands, requests, ctx, saved } = await start(t);
  const websiteOnly = ctx({ id: flash.id, provider: "nano-gpt" });
  await commands.get("nano-gpt-provider").handler("some-provider", websiteOnly.ctx);
  assert.equal(requests.at(-1), providerUrl(WEBSITE, flash.id), "a website-only model is looked up on the website host");
  await commands.get("nano-gpt-suffix").handler("fast", ctx({ id: flash.id, provider: "nano-gpt" }).ctx);
  assert.equal(requests.at(-1), providerUrl(WEBSITE, flash.id));
  await commands.get("nano-gpt-provider").handler("some-provider", ctx({ id: mimo.id, provider: "nano-gpt" }).ctx);
  assert.deepEqual(requests.slice(-2), [providerUrl(DIRECT, mimo.id), providerUrl(WEBSITE, mimo.id)]);
  assert.deepEqual(saved().routing, { [flash.id]: { suffix: "fast" } }, "fixture writes use the current config directory");
});

test("an HTTP error is distinguished from an unreachable host without discarding the other catalogue", async (t) => {
  const { providers, startupNotice } = await start(t, (url) =>
    url.origin === WEBSITE ? Response.json({ error: { message: "down" } }, { status: 503 }) : undefined);
  const models = providers[0].getModels();
  assert.equal(providers[0].baseUrl, paygo(DIRECT));
  assert.deepEqual(models.map(({ id }) => id), sorted([mimo.id, haiku.id, m4.id, conflict]), "only what the answering host lists, minus what it paused");
  assert.ok(models.every(({ baseUrl }) => baseUrl === paygo(DIRECT)));
  assert.equal(
    await startupNotice(),
    "[nano-gpt] ready (4 models from api.nano-gpt.com (6), nano-gpt.com HTTP 503, subscription catalogue off)",
  );
});

test("when only the website host answers, every model is served through it with that host's records", async (t) => {
  // A route, proxy or DNS rule may make just one host reachable.
  const { providers, startupNotice } = await start(t, (url) => {
    if (url.origin === DIRECT) throw new TypeError("fetch failed");
    return undefined;
  });
  const models = providers[0].getModels();
  assert.equal(providers[0].baseUrl, paygo(WEBSITE), "the provider's own URL follows the host that answered");
  assert.deepEqual(models.map(({ id }) => id), sorted([mimo.id, haiku.id, flash.id, conflict, pausedOnDirect.id]));
  assert.ok(models.every(({ baseUrl }) => baseUrl === paygo(WEBSITE)));
  assert.deepEqual(byId(models)[conflict].cost, { input: 0.08, output: 0.45, cacheRead: 0, cacheWrite: 0 });
  assert.equal(
    await startupNotice(),
    "[nano-gpt] ready (5 models from api.nano-gpt.com unreachable, nano-gpt.com (6), subscription catalogue off)",
  );
});

test("two failed HTTP responses fall back to the curated list on the preferred host", async (t) => {
  const { providers, startupNotice } = await start(t, () => Response.json({}, { status: 500 }));
  const models = providers[0].getModels();
  assert.equal(providers[0].baseUrl, paygo(DIRECT));
  assert.ok(
    models.length > 0 && models.every(({ id, baseUrl }) => !id.includes("/") && baseUrl === paygo(DIRECT)),
    "curated ids, served by the preferred host",
  );
  assert.match(await startupNotice(), /fallback catalogue via api.nano-gpt.com: api.nano-gpt.com HTTP 500, nano-gpt.com HTTP 500/);
});

test("curated fallback prefers a responding server and a catalogue error need not disable web tools", async (t) => {
  const { providers, startupNotice, tools, requests } = await start(t, (url, init) => {
    if (init.method === "POST") return Response.json({ data: {}, metadata: {} });
    if (init.method === "HEAD" && url.origin === WEBSITE) return new Response(null);
    if (url.origin === DIRECT) throw new TypeError("fetch failed");
    return Response.json({}, { status: 503 });
  });
  assert.equal(providers[0].baseUrl, paygo(WEBSITE));
  assert.ok(providers[0].getModels().every((m) => m.baseUrl === paygo(WEBSITE)));
  assert.match(await startupNotice(), /fallback catalogue via nano-gpt.com: api.nano-gpt.com unreachable, nano-gpt.com HTTP 503/);
  await tools.get("nano_gpt_web_research").execute("web", { query: "test" });
  assert.equal(requests.at(-1), `${WEBSITE}/api/web`);
});

for (const [apiHost, origin] of [["website", WEBSITE], ["direct", DIRECT]]) {
  test(`apiHost=${apiHost} restricts discovery, chat and standalone web tools in both modes`, async (t) => {
    const { providers, commands, requests, ctx, tools, saved } = await start(t, (url, init) => {
      if (init.method === "POST") return Response.json({ data: {}, metadata: {} });
    }, { apiHost });
    assert.ok(providers[0].getModels().every((m) => m.baseUrl === paygo(origin)));
    await tools.get("nano_gpt_web_search").execute("search", { query: "test" });
    await tools.get("nano_gpt_web_research").execute("research", { query: "test" });
    await commands.get("nano-gpt-subscription").handler("on", ctx().ctx);
    assert.ok(providers.at(-1).getModels().every((m) => m.baseUrl === subscription(origin)));
    assert.equal(saved().apiHost, apiHost);
    assert.ok(requests.every((url) => new URL(url).origin === origin));
    assert.equal(requests.filter((url) => url.endsWith("/api/web")).length, 2);
  });
}

test("a forced host stays exclusive even when it is unavailable", async (t) => {
  const { requests, providers, startupNotice, tools } = await start(t, () => {
    throw new TypeError("host unavailable");
  }, { apiHost: "website" });
  assert.equal(providers[0].baseUrl, paygo(WEBSITE));
  assert.match(await startupNotice(), /fallback catalogue via nano-gpt.com.*unreachable.*DNS64\/NAT64/);
  await assert.rejects(tools.get("nano_gpt_web_research").execute("web", { query: "test" }), /may already have been billed/);
  assert.deepEqual(requests, [`${paygo(WEBSITE)}/models?detailed=true`, `${WEBSITE}/api/web`]);
});

test("config cannot supply an arbitrary credential destination", async (t) => {
  await assert.rejects(start(t, undefined, { apiHost: "https://example.com" }), /apiHost must be/);
});

test("web tools reuse the last successful host discovery without another probe", async (t) => {
  const { requests, tools } = await start(t, (url, init) => {
    if (init.method === "POST") return Response.json({ data: {}, metadata: {} });
    if (url.origin === DIRECT) throw new TypeError("fetch failed");
    return Response.json({ data: [mimo] });
  });
  await tools.get("nano_gpt_web_research").execute("research", { query: "test" });
  assert.deepEqual(requests, [
    `${paygo(DIRECT)}/models?detailed=true`, `${paygo(WEBSITE)}/models?detailed=true`, `${WEBSITE}/api/web`,
  ]);
});

test("auto rechecks host access between runs and never silently drops a pin during an outage", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let directDown = false;
  const { providers, handlers, requests, ctx } = await start(t, (url, init) => {
    const direct = url.origin === DIRECT;
    if (direct && directDown) throw new TypeError("offline");
    if (init.method === "HEAD") return new Response(null);
    const row = direct ? conflictDirect : conflictWebsite;
    return Response.json({ data: [{ ...row, providers: direct ? ["pinned"] : ["unrelated"] }] });
  }, { apiHost: "auto", routing: { [conflict]: { provider: "pinned" } } });
  const old = providers[0].getModels()[0];
  const selected = ctx(old, true);
  const run = async (model = old) => {
    selected.ctx.model = model;
    assert.equal(handlers.get("before_agent_start")({}, selected.ctx), undefined);
    await setImmediate(); // let the mocked background I/O finish
  };
  await run();
  assert.equal(requests.length, 2, "no added probes on a warm cache");
  now += 300_000;
  directDown = true;
  await run({ provider: "other" });
  assert.equal(requests.length, 2, "other model providers do not trigger probes");
  await run();
  assert.equal(providers.at(-1).getModels()[0].cost.input, 0.08);
  assert.match(selected.notices[0], /saved provider unavailable/);
  assert.throws(() => providers.at(-1).streamSimple(old, {}), /Cannot verify the saved provider/);
  directDown = false;
  now += 30_000;
  await run();
  const restored = providers.at(-1).getModels()[0];
  assert.equal(restored.baseUrl, paygo(DIRECT));
  assert.equal(restored.cost.input, 0.0387);
  assert.equal(providers.length, 3);
  assert.equal(selected.notices.length, 2);
  assert.match(selected.notices[1], /now served via api\.nano-gpt\.com/);
});

test("automatic refresh is single-flight, nonblocking, and only publishes between runs", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  const probe = Promise.withResolvers();
  const catalogue = Promise.withResolvers();
  const metadata = Promise.withResolvers();
  let down = false;
  const { providers, handlers, requests, ctx } = await start(t, async (url, init) => {
    if (down) {
      if (url.origin === DIRECT) throw new TypeError("offline");
      if (init.method === "HEAD") {
        await probe.promise;
        return new Response(null);
      }
      if (url.pathname.endsWith("/providers")) await metadata.promise;
      else await catalogue.promise;
    }
    if (!url.pathname.endsWith("/providers")) return Response.json({ data: [haiku] });
  });
  const selected = ctx(providers[0].getModels()[0], true);
  let idle = false;
  selected.ctx.isIdle = () => idle;
  const begin = () => handlers.get("before_agent_start")({}, selected.ctx);
  const settle = () => handlers.get("agent_settled")({}, selected.ctx);
  down = true;
  now += 300_000;
  assert.equal(begin(), undefined, "no promise for Pi to await");
  await setImmediate();
  assert.equal(requests.filter((url) => url.endsWith("/models")).length, 2);
  idle = true;
  assert.equal(settle(), undefined);
  idle = false;
  assert.equal(begin(), undefined, "another prompt can start during the probes");
  assert.equal(requests.filter((url) => url.endsWith("/models")).length, 2);
  probe.resolve();
  await setImmediate();
  assert.equal(requests.filter((url) => url.endsWith("?detailed=true")).length, 4);
  assert.equal(providers.length, 1);
  catalogue.resolve();
  await setImmediate();
  assert.equal(requests.at(-1), providerUrl(WEBSITE, haiku.id));
  assert.equal(providers.length, 1, "the old catalogue stays in place through metadata lookups");
  metadata.resolve();
  await setImmediate();
  assert.equal(providers.length, 1, "do not withdraw a route in the middle of a run");
  assert.deepEqual(selected.notices, []);
  idle = true;
  settle();
  assert.equal(providers.length, 2);
  assert.equal(providers[1].getModels()[0].baseUrl, paygo(WEBSITE));
  assert.deepEqual(selected.notices, [`[nano-gpt] ${haiku.id}: now served via nano-gpt.com`]);
});

test("an outage cannot replace a working catalogue with guesses; unrelated host changes are silent", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let phase = "startup";
  const { providers, handlers, ctx } = await start(t, (url, init) => {
    if (phase !== "startup" && url.origin === WEBSITE) throw new Error("offline");
    if (init.method === "HEAD") return new Response(null);
    if (phase === "outage") throw new Error("discovery unavailable");
    return Response.json({ data: url.origin === DIRECT ? [mimo] : [flash] });
  });
  const selected = ctx(byId(providers[0].getModels())[mimo.id], true);
  for (const state of ["outage", "direct only"]) {
    phase = state;
    now += 300_000;
    handlers.get("agent_settled")({}, selected.ctx);
    await setImmediate();
    assert.equal(providers.length, state === "outage" ? 1 : 2);
    assert.deepEqual(selected.notices, []);
  }
  assert.deepEqual(providers[1].getModels().map((m) => m.id), [mimo.id]);
});

for (const action of ["subscription", "shutdown"]) {
  test(`${action} cancels a pending automatic catalogue fetch and ignores its late answer`, async (t) => {
    let now = Date.now();
    t.mock.method(Date, "now", () => now);
    const slow = Promise.withResolvers();
    const subscriptionReply = Promise.withResolvers();
    let checking = false;
    let backgroundSignal;
    const { providers, handlers, commands, ctx } = await start(t, async (url, init) => {
      if (url.pathname.includes("/subscription/")) {
        await subscriptionReply.promise;
        return Response.json({ data: [mimo] });
      }
      if (checking) {
        if (url.origin === DIRECT) throw new Error("offline");
        if (init.method === "HEAD") return new Response(null);
        backgroundSignal = init.signal;
        await slow.promise; // simulate a late reply even after cancellation
      }
      return Response.json({ data: [mimo] });
    });
    const selected = ctx(providers[0].getModels()[0], true);
    checking = true;
    now += 300_000;
    handlers.get("before_agent_start")({}, selected.ctx);
    await setImmediate();
    assert.equal(backgroundSignal.aborted, false);
    if (action === "subscription") {
      const switching = commands.get("nano-gpt-subscription").handler("on", selected.ctx);
      assert.throws(() => providers[0].streamSimple(selected.ctx.model, {}), /refreshing/);
      subscriptionReply.resolve();
      await switching;
      assert.equal(providers[1].getModels()[0].baseUrl, subscription(DIRECT));
    } else handlers.get("session_shutdown")({ reason: "reload" }, selected.ctx);
    assert.equal(backgroundSignal.aborted, true);
    slow.resolve();
    await setImmediate();
    assert.equal(providers.length, action === "subscription" ? 2 : 1);
    assert.ok(!selected.notices.some((notice) => notice.includes("now served via")));
  });
}

test("a finished refresh waiting for idle cannot undo a subscription switch", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let directDown = false;
  const { providers, handlers, commands, ctx, requests } = await start(t, (url) => {
    if (directDown && url.origin === DIRECT) throw new Error("offline");
    return Response.json({ data: [mimo] });
  });
  const selected = ctx(providers[0].getModels()[0], true);
  selected.ctx.isIdle = () => false;
  now += 300_000;
  directDown = true;
  handlers.get("before_agent_start")({}, selected.ctx);
  await setImmediate();
  assert.equal(requests.length, 6, "two startup requests, two probes and two refresh requests");
  assert.equal(providers.length, 1, "the standard-mode update is pending");
  await commands.get("nano-gpt-subscription").handler("on", selected.ctx);
  selected.ctx.isIdle = () => true;
  handlers.get("agent_settled")({}, selected.ctx);
  await setImmediate();
  assert.equal(providers.length, 2);
  assert.equal(providers.at(-1).getModels()[0].baseUrl, subscription(WEBSITE));
});

test("empty and all-paused catalogues never resurrect curated models", async (t) => {
  const { providers, startupNotice } = await start(t, (url) =>
    Response.json({ data: url.origin === DIRECT ? [{ id: "gpt-5", available: false }] : [] }));
  assert.deepEqual(providers[0].getModels(), []);
  assert.match(await startupNotice(), /0 models from api.nano-gpt.com \(1\), nano-gpt.com \(0\)/);
});

test("subscription discovery failure does not guess eligibility from the curated list", async (t) => {
  const { providers, startupNotice } = await start(t, () => { throw new Error("offline"); }, { subscriptionOnly: true });
  assert.deepEqual(providers[0].getModels(), []);
  assert.match(await startupNotice(), /subscription catalogue unavailable.*blocked.*Subscription only/);
});

test("a malformed row cannot suppress other rows or a valid listing from the other host", async (t) => {
  const { providers } = await start(t, (url) => Response.json({
    data: url.origin === DIRECT ? [
      null, { id: "" }, { ...mimo, reasoning_efforts: ["none", null] },
      { ...flash, architecture: { input_modalities: {} } }, { ...conflictDirect, pricing: { prompt: "oops" } },
      { id: "bad", max_output_tokens: -1 }, m4,
    ] : [mimo, flash, conflictWebsite],
  }));
  const models = byId(providers[0].getModels());
  assert.deepEqual(Object.keys(models), sorted([mimo.id, m4.id, flash.id, conflict]));
  assert.equal(models[m4.id].baseUrl, paygo(DIRECT));
  for (const id of [mimo.id, flash.id, conflict]) assert.equal(models[id].baseUrl, paygo(WEBSITE));
});

test("overlapping mode changes withdraw old routes immediately and only publish the newest response", async (t) => {
  const pending = Promise.withResolvers();
  let delayStandard = false;
  const { providers, commands, ctx, saved } = await start(t, (url) =>
    delayStandard && url.pathname === "/api/v1/models" ? pending.promise.then(() => Response.json({ data: [flash] })) : undefined);
  const toggle = (arg, c) => commands.get("nano-gpt-subscription").handler(arg, c.ctx);
  const latest = ctx();
  await toggle("on", latest);
  const sub = providers.at(-1);
  delayStandard = true;
  const earlier = ctx();
  const refresh = toggle("off", earlier);
  assert.throws(() => sub.streamSimple(sub.getModels()[0], {}), /refreshing/);
  await toggle("on", latest);
  pending.resolve();
  await refresh;
  assert.equal(providers.length, 3, "the superseded response must not re-register the provider");
  assert.equal(earlier.notices.length, 1, "no stale success notification");
  assert.equal(saved().subscriptionOnly, true);
  assert.equal(byId(providers.at(-1).getModels())[m4.id].baseUrl, subscription(WEBSITE));
  assert.ok(!byId(providers.at(-1).getModels())[flash.id]);
});

test("a website-only pin selects that host's metadata; clearing or suspending the pin restores the preferred route", async (t) => {
  const { providers, commands, ctx, saved, handlers } = await start(t, (url) => {
    const direct = url.origin === DIRECT;
    if (url.pathname.endsWith("/providers")) return Response.json({
      supportsProviderSelection: true,
      providers: [{ provider: "both" }, { provider: "web", available: !direct }, { provider: "paused", available: false }],
    });
    const model = direct ? conflictDirect : conflictWebsite;
    return Response.json({ data: [{ ...model, providers: direct ? ["both"] : ["both", "web"] }] });
  }, { routing: { [conflict]: { provider: "web" } } });
  const current = () => providers.at(-1).getModels()[0];
  const { ctx: c, notices } = ctx(current(), true);
  const pin = (name) => commands.get("nano-gpt-provider").handler(name, c);
  const header = () => {
    const headers = {};
    handlers.get("before_provider_headers")({ headers }, c);
    return headers["X-Provider"];
  };
  assert.deepEqual([current().baseUrl, current().cost.input, header()], [paygo(WEBSITE), 0.08, "web"]);
  await commands.get("nano-gpt-subscription").handler("on", c);
  assert.deepEqual([current().baseUrl, header()], [subscription(DIRECT), undefined]);
  await commands.get("nano-gpt-subscription").handler("off", c);
  assert.equal(current().baseUrl, paygo(WEBSITE));
  await pin("both");
  assert.deepEqual([current().baseUrl, current().cost.input, header()], [paygo(DIRECT), 0.0387, "both"]);
  await pin("paused");
  assert.match(notices.at(-1), /not an available provider/);
  assert.equal(header(), "both");
  c.ui.select = async (_, labels) => {
    assert.equal(labels.filter((label) => label.startsWith("both ")).length, 1);
    return labels.find((label) => label.startsWith("web "));
  };
  await pin("");
  assert.equal(current().baseUrl, paygo(WEBSITE));
  assert.deepEqual(saved().routing, { [conflict]: { provider: "web" } });
  await pin("off");
  assert.deepEqual([current().baseUrl, current().cost.input, header()], [paygo(DIRECT), 0.0387, undefined]);
});

test("an unverifiable saved pin blocks both stream methods until cleared", async (t) => {
  const { providers, commands, ctx, saved } = await start(t, (url) => {
    if (url.pathname.endsWith("/providers")) throw new Error("offline");
    return Response.json({ data: [mimo] });
  }, { routing: { [mimo.id]: { provider: "old" } } });
  const provider = providers[0];
  const model = provider.getModels()[0];
  for (const method of ["stream", "streamSimple"]) {
    assert.throws(() => provider[method](model, {}), /Cannot verify.*nano-gpt-provider off/);
  }
  const { ctx: c, notices } = ctx(model);
  await commands.get("nano-gpt-provider").handler("new", c);
  assert.match(notices.at(-1), /could not verify/);
  assert.equal(saved().routing[mimo.id].provider, "old");
  await commands.get("nano-gpt-provider").handler("off", c);
  assert.deepEqual(saved().routing, {});
});
