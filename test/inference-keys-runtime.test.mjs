import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

const runtimeDir = process.env.PI_TEST_RUNTIME_DIR;
const id = "nano-gpt";

test("Pi login from scratch, real chat auth, live key edits and logout share one credential", {
  skip: !runtimeDir && "set PI_TEST_RUNTIME_DIR for the offline Pi session test",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-nano-gpt-keys-"));
  const env = process.env;
  process.env = { HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", GOOGLE_APPLICATION_CREDENTIALS: join(dir, "absent") };
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  const authPath = join(dir, "auth.json");
  const other = { type: "api_key", key: "unrelated" };
  writeFileSync(authPath, JSON.stringify({ other }), { mode: 0o600 });
  const saved = () => JSON.parse(readFileSync(authPath, "utf8"));
  writeFileSync(join(dir, "nano-gpt.json"), JSON.stringify({ apiHost: "direct" }));
  const sent = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const request = new Request(input, init);
    if (request.url.endsWith("/models?detailed=true")) {
      assert.equal(request.headers.has("authorization"), false);
      return Response.json({ data: [{ id: "vendor/test" }] });
    }
    assert.equal(request.url, "https://api.nano-gpt.com/api/v1/chat/completions");
    sent.push(request.headers.get("authorization"));
    const chunk = { choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }] };
    return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
  });

  // Load the real extension through Pi's module aliases, including its lazy
  // SDK imports. Use a private temporary Pi installation, never real credentials.
  const pi = await import(pathToFileURL(resolve(runtimeDir, "dist/index.js")));
  const runtime = await pi.ModelRuntime.create({ authPath, modelsPath: null, allowModelNetwork: false });
  const options = { cwd: dir, agentDir: dir, settingsManager: pi.SettingsManager.inMemory() };
  const loader = new pi.DefaultResourceLoader({
    ...options, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    additionalExtensionPaths: [fileURLToPath(new URL("../index.ts", import.meta.url))],
  });
  await loader.reload();
  assert.deepEqual(loader.getExtensions().errors, []);
  const manager = pi.SessionManager.inMemory(dir);
  const { session } = await pi.createAgentSession({
    ...options, resourceLoader: loader, modelRuntime: runtime, noTools: "all", sessionManager: manager,
  });
  t.after(() => session.dispose());
  const responses = [];
  const notices = [];
  await session.bindExtensions({
    mode: "tui", uiContext: {
      notify(message, level) { notices.push({ message, level }); }, setStatus() {},
      input: async () => responses.shift(), confirm: async () => true,
      async custom(factory) {
        const key = responses.shift();
        let submitted;
        const component = factory({ requestRender() {} }, { fg: (_color, text) => text }, {}, (value) => { submitted = value; });
        component.focused = true;
        component.handleInput(`\x1b[200~${key}\x1b[201~`);
        component.invalidate();
        assert.doesNotMatch(component.render(80).join(""), /-secret/);
        component.handleInput("\n");
        return submitted;
      },
    },
  });
  assert.ok(runtime.getProvider(id)?.auth.apiKey.login, "keyless startup must offer /login");
  assert.equal(await runtime.getAuth(id), undefined);
  assert.equal(runtime.getModels(id).length, 0);
  const answers = ["Home", "home-secret", "add", "Work", "work-secret", "done", "Work"];
  await runtime.login(id, "api_key", {
    prompt: async (prompt) => {
      const answer = answers.shift();
      return prompt.type === "select" ? prompt.options.find((o) => o.label === answer || o.id === answer).id : answer;
    },
    notify() {},
  });
  assert.equal(answers.length, 0);
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "work-secret");
  const model = runtime.getModel(id, "vendor/test");
  assert.ok(model, "login registers usable models without /reload");
  await session.setModel(model);
  await session.prompt("first");
  await session.prompt("/nano-gpt-keys use home");
  await session.prompt("second");
  assert.deepEqual(sent, ["Bearer work-secret", "Bearer home-secret"]);
  assert.equal(process.env.NANO_GPT_API_KEY, undefined);
  await runtime.setRuntimeApiKey(id, "runtime-secret");
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "runtime-secret");
  await runtime.removeRuntimeApiKey(id);
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "home-secret");
  responses.push("Personal", "Team", "team-secret");
  await session.prompt("/nano-gpt-keys rename Home");
  await session.prompt("/nano-gpt-keys add");
  await session.prompt("/nano-gpt-keys default Team");
  assert.deepEqual(notices.filter(({ level }) => level === "error"), []);
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "home-secret", "rename and default edits keep the pin");
  await session.prompt("/nano-gpt-keys reset");
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "team-secret");
  await session.prompt("/nano-gpt-keys delete Personal");
  assert.doesNotMatch(JSON.stringify(saved()), /home-secret/);
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "team-secret");
  assert.doesNotMatch(JSON.stringify([notices, manager.getEntries()]), /-secret/);
  await runtime.logout(id);
  assert.equal(await runtime.getAuth(id), undefined);
  assert.deepEqual(saved(), { other });
  const configPath = join(dir, "nano-gpt.json");
  const legacy = JSON.stringify({ apiHost: "direct", apiKey: "legacy-secret" });
  writeFileSync(configPath, legacy);
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "legacy-secret");
  responses.push("First", "first-secret");
  await session.prompt("/nano-gpt-keys add");
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "first-secret");
  assert.equal(readFileSync(configPath, "utf8"), legacy);
  assert.doesNotMatch(JSON.stringify(saved()), /legacy-secret/);
  writeFileSync(configPath, JSON.stringify({ apiHost: "direct" }));
  await session.prompt("third");
  assert.equal(sent.at(-1), "Bearer first-secret");
  await session.prompt("/nano-gpt-keys delete First");
  assert.deepEqual(saved(), { other });
  assert.equal(await runtime.getAuth(id), undefined);

  // Editing an old single-key credential must not materialize a variable or
  // command's *resolved* secret into the stored credential.
  process.env.MY_LEGACY_KEY = "dynamic-secret";
  writeFileSync(authPath, JSON.stringify({ other, [id]: { type: "api_key", key: "$MY_LEGACY_KEY" } }));
  responses.push("Extra", "extra-secret");
  await session.prompt("/nano-gpt-keys add");
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "dynamic-secret");
  await session.prompt("/nano-gpt-keys use Extra");
  assert.equal((await runtime.getAuth(id)).auth.apiKey, "extra-secret");
  assert.equal(saved()[id].key, "$MY_LEGACY_KEY");
  assert.doesNotMatch(JSON.stringify(saved()), /dynamic-secret/);
  assert.deepEqual(notices.filter(({ level }) => level === "error"), []);
});
