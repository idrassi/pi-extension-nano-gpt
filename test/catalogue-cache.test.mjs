import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import {
  existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import { DIRECT_HOST as direct, WEBSITE_HOST as website } from "../api-hosts.ts";
import { chatSdk } from "../test-support/chat-sdk.mjs";

const id = "vendor/claude-demo";
const secret = "PRIVATE";
const models = (host, sub = false) => `${host}/api/${sub ? "subscription/" : ""}v1/models?detailed=true`;
const providers = (host) => `${host}/api/models/${encodeURIComponent(id)}/providers`;
const cachePath = (dir, key = "auto-standard") => join(dir, `nano-gpt-catalogue-${key}.json`);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
const write = (path, value) => writeFileSync(path, JSON.stringify(value), { mode: 0o600 });

function directory(t) {
  const dir = mkdtempSync(join(tmpdir(), "pi-nano-gpt-cache-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function fixture(t) {
  const dir = directory(t);
  const env = process.env;
  process.env = { ...env, PI_CODING_AGENT_DIR: dir, NANO_GPT_API_KEY: `key-${secret}` };
  t.after(() => { process.env = env; });
  const entry = new URL("../index.ts", import.meta.url);
  entry.searchParams.set("fixture", dir);
  const { default: load } = await import(entry.href);
  const state = { dir, requests: [], now: Date.now(), respond: undefined };
  t.mock.method(Date, "now", () => state.now);
  t.mock.method(globalThis, "fetch", async (url, init) => {
    state.requests.push(url);
    const custom = await state.respond?.(url, init);
    if (custom) return custom;
    const web = new URL(url).origin === website;
    if (url.endsWith("/providers")) return Response.json({
      supportsProviderSelection: true, providers: [{ provider: web ? "web" : "direct", privacy: secret }],
      defaultPrice: {
        firstContextThresholdTokens: 100, inputPer1kTokensAboveFirstThreshold: web ? 0.02 : 0.01, other: secret,
      },
    });
    return Response.json({ data: [{
      id, name: web ? "Website" : "Direct", context_length: 50_000, max_output_tokens: 10_000,
      architecture: { input_modalities: ["text", "image"], extra: secret }, reasoning_efforts: ["high"],
      pricing: { prompt: web ? 2 : 1, completion: 5, extra: secret },
      sampling_parameters: { scope: "automatic_routes", constraints: { max_tokens: { maximum: 256, extra: secret } },
        providers: [{ provider: "web", constraints: { max_completion_tokens: { maximum: 128 } }, extra: secret }] },
      headers: { Authorization: secret }, baseUrl: "https://example.invalid", description: secret,
    }] });
  });
  state.configure = (config = {}) => write(join(dir, "nano-gpt.json"), { managementToken: secret, ...config });
  state.load = async () => {
    const registrations = [];
    const hooks = {};
    const commands = {};
    await load({
      registerProvider: (p) => registrations.push(p), registerTool() {},
      registerCommand(name, cmd) { commands[name] = cmd; }, on(name, handler) { hooks[name] = handler; },
    }, chatSdk);
    const provider = () => registrations.at(-1);
    const ctx = { hasUI: false, model: provider().getModels()[0], isIdle: () => true, ui: { notify() {} } };
    return { registrations, hooks, provider, ctx, toggle: (arg) => commands["nano-gpt-subscription"].handler(arg, ctx) };
  };
  return state;
}

test("warm startup is network-free, preserves prices and budget metadata, and re-applies current preferences", async (t) => {
  const f = await fixture(t);
  const file = cachePath(f.dir);
  f.configure({ routing: { [id]: { provider: "web" } }, serviceTiers: { [id]: "priority" } });
  const cold = await f.load();
  assert.deepEqual(f.requests, [models(direct), models(website), providers(direct), providers(website)]);
  assert.equal(cold.ctx.model.baseUrl, `${website}/api/v1`);
  assert.equal(cold.ctx.model.cost.tiers[0].input, 20);
  const text = readFileSync(file, "utf8");
  assert.doesNotMatch(text, /PRIVATE|priority|routing|Authorization|managementToken|example.invalid/);
  const budget = json(file).sources[1].models[0].model.sampling_parameters;
  assert.equal(budget.constraints.max_tokens.maximum, 256);
  assert.equal(budget.providers[0].constraints.max_completion_tokens.maximum, 128);
  if (process.getuid) assert.equal(statSync(file).mode & 0o777, 0o600);
  f.requests.length = 0;
  const warm = await f.load();
  assert.deepEqual(warm.provider().getModels(), cold.provider().getModels());
  warm.hooks.session_start({ reason: "startup" }, warm.ctx);
  warm.hooks.before_agent_start({}, warm.ctx);
  await setImmediate();
  f.configure({ routing: { [id]: { suffix: "fast" } } });
  const changed = await f.load();
  assert.equal(changed.ctx.model.baseUrl, `${direct}/api/v1`);
  assert.equal(changed.ctx.model.cost.tiers[0].input, 10);
  assert.equal(changed.hooks.before_provider_request({ payload: { model: id } }, changed.ctx).model, `${id}:fast`);
  f.configure({ routing: { [id]: { provider: "missing" } } });
  const blocked = await f.load();
  assert.throws(() => blocked.provider().streamSimple(blocked.ctx.model, {}), /Cannot verify/);
  assert.deepEqual(f.requests, []);
});

test("malformed live provider availability and rates cannot select a route or poison a cached price", async (t) => {
  const f = await fixture(t);
  f.configure({ routing: { [id]: { provider: "chosen" } } });
  f.respond = (url) => {
    if (url.endsWith("/providers")) return Response.json({
      supportsProviderSelection: true,
      providers: [{ provider: "chosen", available: new URL(url).origin === direct ? "false" : true }],
      defaultPrice: { firstContextThresholdTokens: 100, inputPer1kTokensAboveFirstThreshold: -1 },
    });
  };
  for (const session of [await f.load(), await f.load()]) {
    assert.equal(session.ctx.model.baseUrl, `${website}/api/v1`);
    assert.equal(session.ctx.model.cost.input, 2);
    assert.equal(session.ctx.model.cost.tiers, undefined);
  }
  assert.equal(f.requests.length, 4);
});

test("a new pin fetches only absent metadata and does not renew the catalogue", async (t) => {
  const f = await fixture(t);
  await f.load();
  const savedAt = f.now;
  f.now += 60_000;
  f.configure({ routing: { [id]: { provider: "web" } } });
  const pinned = await f.load();
  assert.equal(pinned.ctx.model.name, "Website");
  assert.equal(pinned.ctx.model.cost.tiers[0].input, 20);
  assert.equal(json(cachePath(f.dir)).fetchedAt, savedAt);
  assert.deepEqual((await f.load()).ctx.model, pinned.ctx.model);
  assert.deepEqual(f.requests, [models(direct), models(website), providers(direct), providers(website)]);
});

test("host policies and modes have separate snapshots; failed explicit switches cannot revive cached eligibility", async (t) => {
  const f = await fixture(t);
  for (const apiHost of ["direct", "website", "auto"]) {
    const host = apiHost === "website" ? website : direct;
    f.configure({ apiHost, subscriptionOnly: true });
    f.requests.length = 0;
    const sub = await f.load();
    assert.equal(sub.ctx.model.baseUrl, `${host}/api/subscription/v1`);
    assert.deepEqual(f.requests, [...(apiHost === "auto" ? [models(direct, true), models(website, true)] : [models(host, true)]), providers(host)]);
  }
  f.configure();
  const standard = await f.load();
  assert.equal(standard.ctx.model.baseUrl, `${direct}/api/v1`);
  f.respond = () => { throw Error("offline"); };
  await standard.toggle("on");
  assert.deepEqual(standard.provider().getModels(), []);
  assert.throws(() => standard.provider().streamSimple(standard.ctx.model, {}), /not in the current catalogue/);
  assert.deepEqual((await f.load()).provider().getModels(), []);
  assert.equal(existsSync(cachePath(f.dir, "auto-subscription")), false);
  assert.equal(existsSync(cachePath(f.dir)), true);
});

test("wrong policy, unsafe hosts, malformed rows, prices, timestamps and damaged files all miss safely", async (t) => {
  const f = await fixture(t);
  const good = (await f.load()).ctx.model;
  const file = cachePath(f.dir);
  const original = json(file);
  for (const corrupt of [
    (s) => s.version++, (s) => s.key = "auto-subscription", (s) => s.fetchedAt++,
    (s) => s.sources.reverse(), (s) => s.sources[0].host = "https://example.invalid",
    (s) => s.sources[0].models[0].model.id = "unsafe\nname",
    (s) => s.sources[0].models[0].model.pricing.prompt = -1,
    (s) => s.sources[0].models[0].lookup.providerIds = [{}],
    (s) => s.sources[0].models[0].lookup.price.inputPer1kTokensAboveFirstThreshold = 1e308,
    (s) => s.sources[0].models[0].lookup.price.firstContextThresholdTokens = "100",
    null,
  ]) {
    const snapshot = structuredClone(original);
    if (corrupt) { corrupt(snapshot); write(file, snapshot); }
    else writeFileSync(file, "{");
    f.requests.length = 0;
    assert.deepEqual((await f.load()).ctx.model, good);
    assert.deepEqual(f.requests, [models(direct), models(website), providers(direct)], String(corrupt));
  }
  // A backwards clock jump must not turn an existing entry into a long lease.
  f.now -= 60_000;
  f.requests.length = 0;
  assert.deepEqual((await f.load()).ctx.model, good);
  assert.equal(f.requests.length, 3);
});

test("a cached website preference survives startup and a manual reload requests fresh data even without a selected model", async (t) => {
  const f = await fixture(t);
  f.respond = (url) => url === models(direct) ? Response.json({ data: [] }) : undefined;
  await f.load();
  f.requests.length = 0;
  const session = await f.load();
  assert.equal(session.provider().baseUrl, `${website}/api/v1`);
  assert.deepEqual(f.requests, []);
  f.respond = () => Response.json({ data: [] });
  session.ctx.model = undefined;
  assert.equal(session.hooks.session_start({ reason: "reload" }, session.ctx), undefined);
  await setImmediate();
  assert.deepEqual(f.requests, [models(direct), models(website)]);
  assert.deepEqual(session.provider().getModels(), []);
  assert.deepEqual((await f.load()).provider().getModels(), []);
  assert.equal(f.requests.length, 2);
});

test("an older snapshot refreshes on session_start, even on a forced host; only idle publication can withdraw a route", async (t) => {
  const f = await fixture(t);
  f.configure({ apiHost: "website" });
  await f.load();
  f.now += 300_000;
  f.requests.length = 0;
  const gate = Promise.withResolvers();
  f.respond = () => gate.promise;
  const session = await f.load();
  assert.deepEqual(f.requests, [], "no resources started in the factory");
  session.ctx.isIdle = () => false;
  assert.equal(session.hooks.session_start({ reason: "startup" }, session.ctx), undefined);
  session.hooks.before_agent_start({}, session.ctx);
  assert.deepEqual(f.requests, [models(website)]);
  gate.resolve(Response.json({ data: [{ id, available: false }] }));
  await setImmediate();
  assert.equal(session.registrations.length, 1);
  session.ctx.isIdle = () => true;
  session.hooks.agent_settled({}, session.ctx);
  assert.deepEqual(session.provider().getModels(), []);
  assert.deepEqual((await f.load()).provider().getModels(), [], "all-paused snapshot is authoritative");
  assert.deepEqual(f.requests, [models(website)]);
});

for (const subscriptionOnly of [true, false]) {
  test(`an outage never extends a stale ${subscriptionOnly ? "subscription" : "standard"} snapshot beyond its hard expiry`, async (t) => {
    const f = await fixture(t);
    f.configure({ subscriptionOnly });
    const cold = await f.load();
    const savedAt = f.now;
    f.now += 301_000;
    f.requests.length = 0;
    f.respond = () => { throw Error("offline"); };
    const warm = await f.load();
    assert.deepEqual(warm.ctx.model, cold.ctx.model);
    warm.hooks.session_start({ reason: "startup" }, warm.ctx);
    await setImmediate();
    assert.equal(f.requests.length, 2);
    assert.equal(warm.registrations.length, 1);
    f.now = savedAt + (subscriptionOnly ? 15 : 60) * 60_000;
    const expired = await f.load();
    assert.equal(f.requests.length, 4);
    const available = expired.provider().getModels();
    assert.equal(available.length === 0, subscriptionOnly);
    assert.ok(!available.some((m) => m.id === id));
  });
}

test("a failed pricing scan is retried early, not on every startup; shutdown cancels a pending cache write", async (t) => {
  const f = await fixture(t);
  f.respond = (url) => { if (url.endsWith("/providers")) throw Error("offline"); };
  await f.load();
  const file = cachePath(f.dir);
  const old = json(file);
  f.now += 30_000;
  f.requests.length = 0;
  const session = await f.load();
  assert.deepEqual(f.requests, []);
  const gate = Promise.withResolvers();
  f.respond = async () => { await gate.promise; return Response.json({ data: [] }); };
  session.hooks.session_start({ reason: "startup" }, session.ctx);
  assert.equal(f.requests.length, 2);
  session.hooks.session_shutdown({ reason: "quit" }, session.ctx);
  assert.equal(existsSync(`${file}.lock`), false);
  gate.resolve();
  await setImmediate();
  assert.equal(session.registrations.length, 1);
  assert.deepEqual(json(file), old);
});

test("abandoned cold lock: an existing waiter falls back instead of starting a second discovery budget", async (t) => {
  const f = await fixture(t);
  f.configure({ subscriptionOnly: true });
  const lock = `${cachePath(f.dir, "auto-subscription")}.lock`;
  const marker = join(lock, randomUUID());
  mkdirSync(lock);
  writeFileSync(marker, "");
  const waiting = f.load();
  // Age only the owner marker, simulating a worker dying during the wait.
  utimesSync(marker, 0, 0);
  assert.deepEqual((await waiting).provider().getModels(), []);
  assert.deepEqual(f.requests, []);
  assert.ok(!existsSync(lock));
  // A new launch finding a pre-existing abandoned lease can recover now.
  mkdirSync(lock);
  writeFileSync(marker, "");
  utimesSync(marker, 0, 0);
  assert.equal((await f.load()).ctx.model.id, id);
  assert.equal(f.requests.length, 3);
  assert.ok(!existsSync(lock));
});

test("a failed atomic rename does not break registration or leave temporary files", async (t) => {
  const f = await fixture(t);
  mkdirSync(cachePath(f.dir));
  assert.equal((await f.load()).ctx.model.id, id);
  assert.deepEqual(readdirSync(f.dir), ["nano-gpt-catalogue-auto-standard.json"]);
});

test("independent processes coalesce both cold discovery and stale session refresh, including pricing", { timeout: 10_000 }, async (t) => {
  const dir = directory(t);
  for (const phase of ["cold", "refreshed"]) {
    if (phase === "refreshed") {
      const file = cachePath(dir);
      const snapshot = json(file);
      snapshot.fetchedAt -= 301_000;
      write(file, snapshot);
    }
    const children = Array.from({ length: 3 }, () => fork(new URL("../test-support/catalogue-process.mjs", import.meta.url), [phase], {
      execArgv: [], env: { HOME: dir, PI_CODING_AGENT_DIR: dir, NANO_GPT_API_KEY: "test", PI_OFFLINE: "1" },
    }));
    t.after(() => children.forEach((child) => { if (child.exitCode == null) child.kill(); }));
    await Promise.all(children.map(async (child) => assert.equal((await once(child, "message"))[0], "started")));
    const results = await Promise.all(children.map(async (child) => {
      const result = once(child, "message");
      child.send("release");
      return (await result)[0];
    }));
    assert.deepEqual(results.flatMap((r) => r.requests), [models(direct), models(website), providers(direct)]);
    for (const { model } of results) {
      assert.equal(model.name, phase);
      assert.equal(model.cost.tiers[0].input, 10);
    }
  }
});
