import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const runtimeDir = process.env.PI_TEST_RUNTIME_DIR;
const direct = "https://api.nano-gpt.com";
const website = "https://nano-gpt.com";
const shared = "vendor/shared";
const moving = "vendor/moving";
const paid = "vendor/paid";
const subscriptionChat = `${website}/api/subscription/v1/chat/completions`;

function success() {
  const chunk = {
    choices: [{ index: 0, delta: { role: "assistant", content: "OK" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 10, completion_tokens: 1, total_tokens: 11 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test("Pi AgentSession: scoped models, removed models and in-flight rejections respect catalogue switches", {
  skip: !runtimeDir && "set PI_TEST_RUNTIME_DIR for the offline Pi session test",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-nano-gpt-session-"));
  const env = process.env;
  process.env = {
    HOME: dir, PI_CODING_AGENT_DIR: dir, PI_OFFLINE: "1", NANO_GPT_API_KEY: "fake-key",
    GOOGLE_APPLICATION_CREDENTIALS: join(dir, "absent"),
  };
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });
  writeFileSync(join(dir, "nano-gpt.json"), JSON.stringify({ routing: { [shared]: { provider: "web-only" } } }));

  // Pi composes a different provider when a models.json override exists.
  const modelsPath = join(dir, "models.json");
  writeFileSync(modelsPath, JSON.stringify({ providers: {
    "nano-gpt": { modelOverrides: { [shared]: { maxTokens: 1024, cost: { input: 7 } } } },
  } }));
  let empty = false;
  let directDown = false;
  let slowProbes;
  let slowCatalogue;
  let downloading = false;
  let probeCount = 0;
  let streamError;
  let updated = false;
  const posts = [];
  const lookups = [];
  let rejectNext;
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    const url = new URL(req.url);
    if (url.pathname.endsWith("/models")) {
      if (req.method === "HEAD") {
        probeCount++;
        if (slowProbes) await slowProbes.promise;
      }
      if (directDown && url.origin === direct) throw new TypeError("network unreachable");
      if (req.method === "GET" && slowCatalogue) {
        downloading = true;
        await slowCatalogue.promise;
      }
      if (empty) return Response.json({ data: [] });
      const subscription = url.pathname.includes("/subscription/");
      const data = [{ id: shared, providers: url.origin === website ? ["web-only"] : ["other"] }];
      if ((!subscription && !updated) || url.origin === website) data.push({
        id: moving, max_output_tokens: subscription ? 2048 : updated ? 1024 : 8192,
        pricing: { prompt: updated ? 2 : 1, completion: 1 },
      });
      if (!subscription) data.push({ id: paid });
      return Response.json({ data });
    }
    if (url.pathname.endsWith("/providers")) {
      lookups.push(req.url);
      return Response.json({ supportsProviderSelection: true, providers: [{ provider: "limited", maxOutputTokens: 1024 }] });
    }
    assert.equal(req.method, "POST");
    const body = await req.json();
    posts.push({ url: req.url, id: body.model, pin: req.headers.get("x-provider"), budget: body.max_completion_tokens ?? body.max_tokens });
    if (directDown && url.origin === direct) throw new TypeError("connection lost");
    if (streamError) {
      const error = streamError;
      streamError = undefined;
      return new Response(new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n'));
        },
        pull(controller) { controller.error(error); },
      }), { headers: { "Content-Type": "text/event-stream" } });
    }
    if (rejectNext) {
      const switchMode = rejectNext;
      rejectNext = undefined;
      await switchMode();
      return Response.json({ error: { code: "model_parameter_incompatible", param: "max_tokens" } }, { status: 400 });
    }
    return success();
  });

  const fromRuntime = (file) => pathToFileURL(resolve(runtimeDir, file));
  const aiPackage = findPackageJSON("@earendil-works/pi-ai", fromRuntime("package.json"));
  const [pi, { ModelRuntime }, { AuthStorage }, sdk, { default: load }] = await Promise.all([
    import(fromRuntime("dist/index.js")), import(fromRuntime("dist/core/model-runtime.js")),
    import(fromRuntime("dist/core/auth-storage.js")), import(new URL("./dist/compat.js", pathToFileURL(aiPackage))), import("../index.ts"),
  ]);
  const { createAgentSession, DefaultResourceLoader, SettingsManager, SessionManager } = pi;
  const runtime = await ModelRuntime.create({
    credentials: AuthStorage.inMemory({}), modelsPath, refreshOnCreate: false, allowModelNetwork: false,
  });
  const options = { cwd: dir, agentDir: dir, settingsManager: SettingsManager.inMemory({ retry: { baseDelayMs: 1 } }) };
  const loader = new DefaultResourceLoader({
    ...options, noExtensions: true, noSkills: true, noPromptTemplates: true, noThemes: true,
    extensionFactories: [(pi) => load(pi, sdk)],
  });
  await loader.reload();
  const { session } = await createAgentSession({
    ...options, resourceLoader: loader, modelRuntime: runtime, noTools: "all", sessionManager: SessionManager.inMemory(dir),
  });
  t.after(() => session.dispose());
  await session.bindExtensions({});
  const get = (id) => runtime.getModel("nano-gpt", id);
  const cached = get(moving);
  const context = { messages: [{ role: "user", content: "OK?", timestamp: 1 }] };
  await session.setModel(get(shared));
  session.setScopedModels([{ model: get(shared) }, { model: cached }]);
  // Expire the healthy cache, then hold the probes open until Pi has both
  // displayed the prompt and submitted the request on its existing route.
  const clock = Date.now;
  t.mock.method(Date, "now", () => clock() + 301_000);
  slowProbes = Promise.withResolvers();
  let displayed = false;
  const unsubscribe = session.subscribe((event) => {
    if (event.type === "message_start" && event.message.role === "user") displayed = true;
  });
  const pinPrompt = session.prompt("pin");
  try {
    await t.waitFor(() => assert.equal(posts.length, 1), { timeout: 2_000 });
    assert.equal(probeCount, 2);
    assert.ok(displayed, "the UI receives the prompt while both host probes are pending");
  } finally {
    slowProbes.resolve();
    slowProbes = undefined;
    unsubscribe();
    await pinPrompt;
  }
  assert.equal(posts[0].url, `${website}/api/v1/chat/completions`);
  assert.equal(posts[0].pin, "web-only");
  assert.equal(posts[0].budget, 1024, "models.json cap is preserved");
  assert.ok(Math.abs(session.messages.at(-1).usage.cost.input - 0.00007) < 1e-12, "models.json rates are preserved");

  await session.prompt("/nano-gpt-subscription on");
  await runtime.refresh({ allowNetwork: false });
  await session.cycleModel("forward");
  assert.equal(session.model.id, moving);
  await session.prompt("scoped");
  assert.deepEqual(posts[1], { url: subscriptionChat, id: moving, pin: null, budget: 2048 });
  const raw = await runtime.complete(cached, context);
  assert.equal(raw.stopReason, "stop", raw.errorMessage);
  assert.equal(raw.api, "openai-completions", "preserve the transcript API for history replay");
  assert.equal(posts[2].url, subscriptionChat, "raw stream also resolves the current route");

  await session.prompt("/nano-gpt-subscription off");
  await session.setModel(get(paid));
  await session.prompt("/nano-gpt-subscription on");
  assert.equal(get(paid), undefined);
  await session.prompt("removed");
  assert.equal(posts.length, 3, "a warning alone cannot prevent spending");
  assert.match(session.messages.at(-1).errorMessage, /not in the current catalogue/);

  await session.prompt("/nano-gpt-subscription off");
  rejectNext = () => session.prompt("/nano-gpt-subscription on");
  const rejected = await runtime.completeSimple(get(moving), context, { headers: { "X-Provider": "limited" }, maxRetries: 0 });
  assert.equal(rejected.stopReason, "error");
  assert.equal(posts[3].url, `${direct}/api/v1/chat/completions`);
  assert.deepEqual(lookups, [`${direct}/api/models/${encodeURIComponent(moving)}/providers`], "limits belong to the rejecting host");
  assert.equal(posts.length, 4, "a withdrawn route must not receive a retry");

  await session.prompt("/nano-gpt-subscription off");
  await session.setModel(get(moving));
  directDown = true;
  slowCatalogue = Promise.withResolvers();
  await session.prompt("lose reply after submission");
  assert.equal(session.messages.at(-1).stopReason, "error");
  assert.equal(posts.length, 5, "Pi's default retries must not replay a POST with an unknown outcome");
  assert.match(session.messages.at(-1).errorMessage, /billing/i);
  assert.equal(posts[4].url, `${direct}/api/v1/chat/completions`);
  // Recovery starts at idle. Hold the website catalogue open and simulate
  // the old host accepting chat again before the refresh completes.
  await t.waitFor(() => assert.ok(downloading), { timeout: 2_000 });
  directDown = false;
  const duringRefresh = session.prompt("independent prompt while discovery is pending");
  try {
    await t.waitFor(() => assert.equal(posts.length, 6), { timeout: 2_000 });
    assert.equal(posts[5].url, `${direct}/api/v1/chat/completions`, "old provider remains usable");
  } finally {
    slowCatalogue.resolve();
    slowCatalogue = undefined;
    await duringRefresh;
  }
  await t.waitFor(() => assert.equal(get(moving)?.baseUrl, `${website}/api/v1`), { timeout: 2_000 });
  await session.prompt("new independent prompt");
  assert.equal(posts.length, 7);
  assert.equal(posts[6].url, `${website}/api/v1/chat/completions`, "switch only after discovery and the run finish");

  const websiteCached = get(moving);
  streamError = new TypeError("terminated");
  updated = true;
  await session.prompt("broken response stream");
  assert.equal(posts.length, 8, "a dropped stream may have been billed too");
  assert.match(session.messages.at(-1).errorMessage, /billing/i);

  await t.waitFor(() => assert.equal(get(moving)?.maxTokens, 1024), { timeout: 2_000 });
  await session.prompt("a new run after the direct host returns");
  assert.equal(posts[8].url, `${website}/api/v1/chat/completions`, "only the website still lists the model");
  const refreshed = await runtime.completeSimple(websiteCached, context);
  assert.equal(refreshed.stopReason, "stop", refreshed.errorMessage);
  assert.equal(posts[9].budget, 1024, "scoped model picks up a lower limit even on the same host");
  assert.ok(Math.abs(refreshed.usage.cost.input - 0.00002) < 1e-12, "use the refreshed catalogue rate");

  // Reproduce Node's nested Undici error after the first SSE delta. Pi, not
  // the transport, should discard the partial answer and retry the turn.
  const retries = [];
  const stopListening = session.subscribe((event) => {
    if (event.type === "auto_retry_start") retries.push(event.errorMessage);
  });
  const cause = Object.assign(new Error("other side closed"), { code: "UND_ERR_SOCKET" });
  streamError = new TypeError("terminated", { cause });
  await session.prompt("recover from a closed socket");
  stopListening();
  const answer = session.messages.at(-1);
  assert.equal(answer.stopReason, "stop", answer.errorMessage);
  assert.deepEqual(answer.content, [{ type: "text", text: "OK" }]);
  assert.equal(retries.length, 1);
  assert.match(retries[0], /terminated: other side closed \(UND_ERR_SOCKET\)/);
  assert.equal(posts.length, 12);
  assert.deepEqual(posts[11], posts[10], "retry keeps the original host, model, pin and budget");

  empty = true;
  await session.prompt("/nano-gpt-subscription on");
  assert.equal(runtime.getModels("nano-gpt").length, 0);
  const blocked = await runtime.completeSimple(cached, context, { maxRetries: 0 });
  assert.equal(blocked.stopReason, "error");
  assert.equal(posts.length, 12, "even an empty provider must not fall through to a built-in API via models.json");
});
