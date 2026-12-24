import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { chatSdk } from "../test-support/chat-sdk.mjs";

const id = "nano-gpt";
const work = "sk-nano-work-secret";
const home = "sk-nano-home-secret";
const twoKeys = ["Home", home, "add", "Work", work, "done", "Home"];

async function fixture(t, credential) {
  const dir = mkdtempSync(join(tmpdir(), "pi-nano-keys-"));
  const env = process.env;
  process.env = { PI_CODING_AGENT_DIR: dir };
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  const config = join(dir, "nano-gpt.json");
  const settings = { apiHost: "direct", managementToken: "management-secret", unrelated: 123 };
  writeFileSync(config, JSON.stringify(settings));
  const store = {
    credential, writes: 0,
    read() { return structuredClone(this.credential); },
    async save(provider, value) {
      assert.equal(provider.id, id);
      this.writes++;
      this.credential = structuredClone(value);
    },
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    requests.push({ path: new URL(url).pathname, auth: init.headers?.Authorization });
    if (url.endsWith("/models?detailed=true")) return Response.json({ data: [{ id: "vendor/test" }] });
    if (url.endsWith("/api/web")) return Response.json({ data: [], metadata: { cost: 0 } });
    if (url.includes("/api/v1/usage")) return Response.json({ apiKey: { id: 1 } });
    if (url.endsWith("/api/management/v1/api-keys/1")) return Response.json({ id: 1, name: "testing", status: "active", zdr_policy: "off" });
    assert.fail("unexpected request");
  });
  const { default: load } = await import(`../index.ts?fixture=${encodeURIComponent(dir)}`);
  async function session({ branch = [], flag, external, hasUI = true } = {}) {
    const hooks = {}, commands = {}, tools = {};
    const prompts = [], notices = [], statuses = [], registrations = [];
    const state = { provider: external, runtimeKey: undefined, branch, prompts, notices, statuses, registrations };
    const pi = {
      registerFlag(name, options) { assert.equal(name, "nano-gpt-key"); assert.equal(options.type, "string"); },
      getFlag: () => flag,
      registerProvider(provider) { state.provider = provider; registrations.push(provider); },
      registerCommand(name, command) { commands[name] = command; },
      registerTool(tool) { tools[tool.name] = tool; },
      appendEntry(customType, data) { state.branch.push({ type: "custom", customType, data }); },
      on(name, fn) { hooks[name] = fn; },
    };
    const answers = [];
    const ctx = {
      mode: "rpc", hasUI, model: { provider: id, id: "vendor/test" },
      sessionManager: { getBranch: () => state.branch }, isIdle: () => true,
      modelRegistry: {
        getProvider: () => state.provider,
        getProviderAuthStatus: () => ({ configured: true, source: state.runtimeKey ? "runtime" : "stored" }),
        async getProviderAuth() {
          return state.provider.auth.apiKey.resolve({
            ctx: { env: async (name) => process.env[name] }, signal: new AbortController().signal,
            credential: state.runtimeKey ? { type: "api_key", key: state.runtimeKey } : store.read(),
          });
        },
        async refresh(options) { assert.deepEqual(options, { providers: [id], allowNetwork: false }); },
      },
      ui: {
        notify(message, level) { notices.push({ message, level }); },
        setStatus(name, value) { statuses.push([name, value]); },
        async input(title) { prompts.push(title); return answers.shift(); },
        async select(title, items) { prompts.push({ title, items }); return answers.shift(); },
        async confirm(title, message) { prompts.push({ title, message }); return answers.shift(); },
      },
    };
    await load(pi, chatSdk, store);
    hooks.session_start({ reason: "startup" }, ctx);
    const command = commands["nano-gpt-keys"];
    return Object.assign(state, {
      ctx, commands, hooks, command,
      async run(args, ...replies) {
        answers.push(...replies);
        await command.handler(args, ctx);
        assert.deepEqual(answers, []);
      },
      async login(...replies) {
        // Pi commits the credential only after the whole dialog succeeds.
        store.credential = await state.provider.auth.apiKey.login({
          signal: new AbortController().signal,
          async prompt(p) {
            prompts.push(p);
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            assert.notEqual(reply, undefined);
            return p.type === "select" ? p.options.find((o) => o.id === reply || o.label === reply).id : reply;
          },
        });
        assert.deepEqual(replies, []);
      },
      key: async () => (await ctx.modelRegistry.getProviderAuth())?.auth.apiKey,
      search: () => tools.nano_gpt_web_search.execute("search", { query: "q" }, undefined, undefined, ctx),
      assertPrivate() {
        assert.doesNotMatch(JSON.stringify([notices, statuses, prompts, state.branch, command.getArgumentCompletions("use ")]), /-secret/);
      },
    });
  }
  return { store, session, requests, config, settings };
}

test("fresh /login supports several keys, preserves previous keys and performs no discovery on cancel", async (t) => {
  const { store, session, requests, config, settings } = await fixture(t);
  const s = await session();
  assert.deepEqual(s.provider.getModels(), []);
  assert.equal(await s.key(), undefined);
  await assert.rejects(s.login("Work", work, "add", "Other", new Error("Login cancelled")), /cancelled/);
  assert.equal(store.credential, undefined);
  assert.deepEqual(requests, []);
  await s.login(...twoKeys);
  assert.equal(await s.key(), home);
  assert.equal(s.provider.getModels()[0].id, "vendor/test");
  assert.equal(process.env.NANO_GPT_API_KEY, undefined);
  assert.deepEqual(requests, [{ path: "/api/v1/models", auth: undefined }]);
  assert.equal(s.prompts.filter((prompt) => prompt.type === "secret").length, 4);
  await s.login("Team", "team-secret", "done", "Work");
  assert.equal(await s.key(), work);
  assert.deepEqual(s.command.getArgumentCompletions("use ").map((x) => x.value), ["use Work", "use Home", "use Team"]);
  await s.run("list");
  assert.match(s.notices.at(-1).message, /Active: Work.*Work \(default\).*Home.*Team/);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), settings);
  s.assertPrivate();
});

test("cancelling the first login during discovery stops the fetch and permits a later login", async (t) => {
  const { session, store } = await fixture(t);
  const s = await session();
  const controller = new AbortController();
  const original = globalThis.fetch;
  let cancelled = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (!cancelled) {
      controller.abort();
      cancelled = init.signal.aborted;
      init.signal.throwIfAborted();
    }
    return original(url, init);
  });
  const answers = ["Work", work, "done"];
  await assert.rejects(s.provider.auth.apiKey.login({
    signal: controller.signal, prompt: async () => answers.shift(),
  }), { name: "AbortError" });
  assert.equal(cancelled, true);
  assert.equal(store.credential, undefined);
  assert.deepEqual(s.provider.getModels(), []);
  await s.login("Home", home, "done");
  assert.equal(await s.key(), home);
  assert.equal(s.provider.getModels().length, 1);
});

test("session pins are independent, branch-aware and follow renames, not reused names", async (t) => {
  const { session, store } = await fixture(t);
  const s = await session();
  await s.login(...twoKeys);
  const other = await session();
  await s.run("", "Use Work");
  assert.equal(await s.key(), work);
  assert.match(s.statuses.at(-1)[1], /key Work/);
  assert.equal(await other.key(), home);
  assert.equal(store.writes, 0);
  assert.equal(s.branch.length, 1);
  assert.deepEqual(Object.keys(s.branch[0].data), ["id"]);
  const pinned = structuredClone(s.branch);
  await s.run("rename work", "Day Job");
  assert.match(s.statuses.at(-1)[1], /key Day Job/);
  const resumed = await session({ branch: structuredClone(pinned) });
  assert.equal(await resumed.key(), work);
  await s.run("reset");
  assert.equal(await s.key(), home);
  s.branch = pinned;
  s.hooks.session_tree({}, s.ctx);
  assert.equal(await s.key(), work);
  await other.run("default Day Job");
  assert.equal(await other.key(), work);
  await other.run("delete Day Job", true);
  assert.equal(await other.key(), home);
  await other.run("add", "Day Job", "replacement-secret");
  process.env.NANO_GPT_API_KEY = "ambient-secret";
  assert.equal(await resumed.key(), undefined, "missing pin cannot silently charge another account");
  await assert.rejects(resumed.search(), /No NanoGPT API key/);
  await resumed.run("use Day Job");
  assert.equal(await resumed.key(), "replacement-secret");
  await resumed.run("delete Day Job", true);
  assert.equal(await resumed.key(), home, "confirmed removal clears this session's pin");
  await resumed.run("delete Home", true);
  assert.equal(store.credential, undefined);
  assert.equal(await resumed.key(), "ambient-secret");
  s.assertPrivate();
  other.assertPrivate();
  resumed.assertPrivate();
});

test("startup flag, web tools, ZDR and catalogue re-registration use the same live credential", async (t) => {
  const { session, requests } = await fixture(t);
  const first = await session();
  await first.login(...twoKeys);
  const s = await session({ flag: "work", hasUI: false });
  assert.equal(await s.key(), work);
  assert.equal(await (await session({ branch: s.branch })).key(), work);
  s.ctx.model = { provider: "other", id: "other" };
  await s.search();
  await s.commands["nano-gpt-zdr"].handler("status", s.ctx);
  assert.deepEqual(requests.filter((r) => r.auth).map((r) => r.auth), [
    `Bearer ${work}`, `Bearer ${work}`, "Bearer management-secret",
  ]);
  await s.run("use Home");
  assert.equal(await s.key(), home);
  assert.equal(s.registrations.length, 1, "key switches do not replace the provider");
  await s.commands["nano-gpt-subscription"].handler("on", s.ctx);
  assert.equal(s.registrations.length, 2);
  assert.equal(await s.key(), home);
  await assert.rejects(s.search(), /subscription-only/);
  s.runtimeKey = "override-secret";
  await s.run("use Work");
  assert.match(s.notices.at(-1).message, /override/);
  assert.equal(await s.key(), s.runtimeKey);
  s.runtimeKey = undefined;
  assert.equal(await s.key(), home);
  const missing = await session({ flag: "missing-name" });
  assert.equal(await missing.key(), undefined);
  assert.match(JSON.stringify(missing.notices), /unavailable/);
  assert.equal(await (await session({ branch: missing.branch })).key(), undefined);
  await missing.run("reset");
  assert.equal(await missing.key(), home);
  s.assertPrivate();
});

test("invalid or cancelled dialogs, conflicting edits and failed writes do not lose keys or echo secrets", async (t) => {
  const { store, session } = await fixture(t);
  const s = await session();
  await s.run("add", "Home", home);
  const before = store.read();
  await assert.rejects(s.login(" home "), /already in use/);
  await assert.rejects(s.login("Work", work, "add", "WORK"), /already in use/);
  await assert.rejects(s.login("Bad\nName"), /short name/);
  await assert.rejects(s.login("Bad", "!invalid"), /literal/);
  await assert.rejects(s.login("Bad", "REPLACE_WITH_KEY"), /literal/);
  await s.run("add", "Trial", undefined);
  await s.run("add", "Home");
  await s.run("add", "Work", "   ");
  await s.run("rename Home", "  ");
  await s.run("rename Home", undefined);
  await s.run("delete Home", false);
  await s.run("add inline-secret");
  await s.run("use not-a-name-secret");
  assert.equal(store.writes, 1);
  assert.deepEqual(store.read(), before);
  store.save = async () => { throw new Error("write-error-secret"); };
  await s.run("rename Home", "Work");
  assert.equal(s.notices.at(-1).level, "error");
  assert.deepEqual(store.read(), before);
  s.ctx.ui.confirm = async () => { store.credential.key = "changed-secret"; return true; };
  await s.run("delete Home");
  assert.match(s.notices.at(-1).message, /changed during/);
  assert.equal(await s.key(), "changed-secret");
  s.assertPrivate();
});

test("legacy Pi credentials remain usable, are editable and never fall back on malformed profile data", async (t) => {
  const { session, store } = await fixture(t, { type: "api_key", key: home, env: { CUSTOM: "unchanged" } });
  const s = await session();
  assert.equal(s.registrations.length, 1, "stored key alone registers at factory time");
  assert.equal(await s.key(), home);
  await s.run("rename login", "Home");
  await s.run("add", "Work", work);
  assert.deepEqual(store.credential.env, { CUSTOM: "unchanged" });
  assert.equal(await s.key(), home);
  await s.run("use Work");
  assert.equal(await s.key(), work);
  process.env.NANO_GPT_API_KEY = "env-secret";
  store.credential.nanoGptKeys[1].name = "Home";
  assert.equal(await s.key(), undefined);
  await s.run("list");
  assert.equal(s.notices.at(-1).level, "error");
  store.credential = undefined;
  assert.equal(await s.key(), undefined, "logout cannot substitute an env key for a pin");
  await s.run("reset");
  assert.equal(await s.key(), "env-secret");
  s.assertPrivate();
});

test("legacy config keys work during migration but are never listed, selected or managed", async (t) => {
  const { session, config, settings, store, requests } = await fixture(t);
  const original = JSON.stringify({ ...settings, apiKey: work });
  writeFileSync(config, original);
  const s = await session();
  assert.equal(await s.key(), work);
  assert.ok(s.notices.some((n) => n.level === "warning" && /nano-gpt.json.*deprecated.*\/login nano-gpt.*remove/.test(n.message)));
  await s.search();
  await s.commands["nano-gpt-zdr"].handler("status", s.ctx);
  assert.deepEqual(requests.filter((r) => r.auth).map((r) => r.auth), [
    `Bearer ${work}`, `Bearer ${work}`, "Bearer management-secret",
  ]);
  assert.equal(process.env.NANO_GPT_API_KEY, undefined);
  await s.run("list");
  assert.match(s.notices.at(-1).message, /deprecated.*Saved keys: none/);
  await s.run("");
  assert.doesNotMatch(JSON.stringify(s.prompts.at(-1).items), /Use |file:|nano-gpt\.json/);
  assert.deepEqual(s.command.getArgumentCompletions("use "), []);
  assert.doesNotMatch(JSON.stringify(s.command.getArgumentCompletions("")), /add-file/);
  process.env.NANO_GPT_API_KEY = "ambient-secret";
  assert.equal(await s.key(), "ambient-secret");
  await s.login("Personal", home, "done");
  assert.equal(await s.key(), home);
  delete process.env.NANO_GPT_API_KEY;
  assert.equal(await s.key(), home);
  assert.doesNotMatch(JSON.stringify(store.read()), /work-secret/);
  const provider = s.provider;
  s.provider = undefined;
  await assert.rejects(s.search(), /No NanoGPT API key/, "missing provider cannot bypass login with an old file key");
  s.provider = provider;
  assert.deepEqual(s.command.getArgumentCompletions("use ").map((x) => x.value), ["use Personal"]);
  const count = s.prompts.length;
  for (const args of ["add-file", "use apiKey", "use file:apiKey", "rename file:apiKey", "delete file:apiKey", "default file:apiKey"]) {
    await s.run(args);
    assert.equal(s.notices.at(-1).level, "error");
  }
  assert.equal(s.prompts.length, count);
  assert.equal(store.writes, 0);
  assert.equal(readFileSync(config, "utf8"), original);
  assert.equal(await s.key(), home);
  const unavailable = await session({ flag: "file:apiKey" });
  assert.equal(await unavailable.key(), undefined);
  await assert.rejects(unavailable.search(), /No NanoGPT API key/);
  await unavailable.run("reset");
  assert.equal(await unavailable.key(), home);
  // After verifying the Pi login, the user can remove only the old field.
  writeFileSync(config, JSON.stringify(settings));
  const migrated = await session();
  assert.equal(await migrated.key(), home);
  assert.doesNotMatch(JSON.stringify(migrated.notices), /deprecated/);
  s.assertPrivate();
  unavailable.assertPrivate();
  migrated.assertPrivate();
});

test("legacy aliases and bare strings remain compatible without introducing file profiles", async (t) => {
  const { session, config, settings, store } = await fixture(t);
  const s = await session();
  for (const field of ["api_key", "nanoGptApiKey", "nano_gpt_api_key", "key"]) {
    writeFileSync(config, JSON.stringify({ ...settings, [field]: ` ${work} ` }));
    assert.equal(await s.key(), work);
    assert.deepEqual(s.command.getArgumentCompletions("use "), []);
  }
  writeFileSync(config, JSON.stringify(work));
  assert.equal(await s.key(), work);
  for (const extra of [{ apiKey: "REPLACE_WITH_YOUR_KEY" }, { apiKeys: [{ name: "Work", key: work }] }]) {
    writeFileSync(config, JSON.stringify({ ...settings, ...extra }));
    assert.equal(await s.key(), undefined);
    const empty = await session();
    assert.equal(empty.provider.getModels().length, 0);
    assert.doesNotMatch(JSON.stringify(empty.notices), /deprecated/);
    assert.deepEqual(empty.command.getArgumentCompletions("use "), []);
  }
  assert.equal(store.writes, 0);
  s.assertPrivate();
});

test("Pi key edits never modify legacy config; preference writes preserve it and unrelated settings", async (t) => {
  const { session, config, settings } = await fixture(t);
  const before = { ...settings, apiKey: work };
  const original = JSON.stringify(before);
  writeFileSync(config, original);
  const s = await session();
  await s.run("add", "Personal", home);
  await s.run("rename Personal", "Main");
  assert.equal(await s.key(), home);
  assert.equal(readFileSync(config, "utf8"), original);
  await s.commands["nano-gpt-subscription"].handler("on", s.ctx);
  assert.deepEqual(JSON.parse(readFileSync(config, "utf8")), { ...before, subscriptionOnly: true });
  if (process.platform !== "win32") assert.equal(statSync(config).mode & 0o777, 0o600);
  const invalid = '{"apiKey":"broken-secret"';
  writeFileSync(config, invalid);
  await s.commands["nano-gpt-subscription"].handler("off", s.ctx);
  assert.equal(readFileSync(config, "utf8"), invalid);
  assert.equal(await s.key(), home);
  s.assertPrivate();
});

test("an existing external provider is not replaced by the keyless login entry or key manager", async (t) => {
  const { session, store, requests } = await fixture(t);
  const external = { auth: { apiKey: { login() {} } } };
  const s = await session({ external });
  await s.run("add");
  assert.equal(s.provider, external);
  assert.equal(s.notices.at(-1).level, "error");
  assert.equal(store.writes, 0);
  assert.deepEqual(requests, []);
});
