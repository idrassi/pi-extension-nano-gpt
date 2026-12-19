import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { findPackageJSON } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

const runtimeDir = process.env.PI_TEST_RUNTIME_DIR;
const id = "vendor/chat-fixture";
const fullBudget = 32_768;
const pinLimit = 5_731;
// Mirrors the extension's hosts: these tests load index.ts and match its real request URLs.
const base = "https://api.nano-gpt.com/api/v1";
const catalogue = `${base}/models?detailed=true`;
const chat = `${base}/chat/completions`;
const discovery = `https://api.nano-gpt.com/api/models/${encodeURIComponent(id)}/providers`;
// The website host lags this rollout and lists nothing the fixture needs.
const laggingCatalogue = "https://nano-gpt.com/api/v1/models?detailed=true";
const budgetFields = ["max_tokens", "max_completion_tokens", "max_output_tokens"];

function success() {
  const chunk = {
    choices: [{ index: 0, delta: { role: "assistant", content: "fixture answer" }, finish_reason: "stop" }],
    usage: { prompt_tokens: 17, completion_tokens: 4, total_tokens: 21 },
  };
  return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, { headers: { "Content-Type": "text/event-stream" } });
}

test("Pi ModelRuntime: native NanoGPT chat preserves valid budgets and replays a rejected pin with its public limit", {
  skip: !runtimeDir && "set PI_TEST_RUNTIME_DIR to the installed pi-coding-agent package for the offline integration test",
}, async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "pi-nano-gpt-chat-"));
  const env = process.env;
  // No real extension config, SDK env overrides or cloud credentials during Pi's availability checks.
  process.env = { PI_CODING_AGENT_DIR: dir, GOOGLE_APPLICATION_CREDENTIALS: join(dir, "absent"), PI_OFFLINE: "1", NANO_GPT_API_KEY: "fake-env" };
  t.after(() => { process.env = env; rmSync(dir, { recursive: true, force: true }); });

  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const req = new Request(input, init);
    const body = await req.text();
    requests.push({ url: req.url, method: req.method, headers: Object.fromEntries(req.headers), body });
    if (req.url === catalogue) return Response.json({ data: [{ id, max_output_tokens: fullBudget, context_length: 128_000 }] });
    if (req.url === laggingCatalogue) return Response.json({ data: [] });
    if (req.url === discovery) return Response.json({ supportsProviderSelection: true, providers: [
      { provider: "tiny", maxOutputTokens: 179 }, { provider: "pinned", maxOutputTokens: pinLimit }, { provider: "wide", maxOutputTokens: fullBudget },
    ] });
    assert.equal(req.url, chat, "unexpected HTTP endpoint");
    assert.equal(req.redirect, "error", "never follow a redirect with a paid POST");
    const payload = JSON.parse(body);
    if (req.headers.get("X-Provider") === "pinned" && budgetFields.some((field) => payload[field] > pinLimit)) {
      return Response.json({ error: { type: "invalid_request_error", code: "model_parameter_incompatible", param: "max_tokens" } }, { status: 400 });
    }
    return success();
  });

  const fromRuntime = (file) => pathToFileURL(resolve(runtimeDir, file));
  const aiPackage = findPackageJSON("@earendil-works/pi-ai", fromRuntime("package.json"));
  const [{ ModelRuntime }, { AuthStorage }, sdk, { default: loadExtension }] = await Promise.all([
    import(fromRuntime("dist/core/model-runtime.js")), import(fromRuntime("dist/core/auth-storage.js")),
    import(new URL("./dist/compat.js", pathToFileURL(aiPackage))), import("../index.ts"),
  ]);
  const credentials = AuthStorage.inMemory({ "nano-gpt": { type: "api_key", key: "fake-stored" } });
  const runtime = await ModelRuntime.create({ credentials, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
  await loadExtension({
    registerProvider: (provider) => runtime.registerNativeProvider(provider), registerTool() {}, registerCommand() {}, on() {},
  }, sdk);
  const model = runtime.getModel("nano-gpt", id);
  assert.ok(model, "registered native provider must expose the fixture model");

  const context = { messages: [{ role: "user", content: "hello", timestamp: 1 }] };
  const payloads = [];
  // ModelRuntime alone doesn't run UI hooks. Supply a pin and final payload edit as a caller would.
  const options = (pin) => ({
    headers: { "X-Provider": pin }, temperature: 0.25, maxRetries: 0,
    onPayload(payload) {
      const final = { ...payload, service_tier: "priority" };
      payloads.push(JSON.stringify(final));
      return final;
    },
  });
  for (const method of ["complete", "completeSimple"]) {
    const answer = await runtime[method](model, context, options("wide"));
    assert.equal(answer.stopReason, "stop", answer.errorMessage);
  }
  await runtime.setRuntimeApiKey("nano-gpt", "fake-runtime");
  const stream = runtime.streamSimple(model, context, options("pinned"));
  const deltas = [];
  for await (const event of stream) if (event.type === "text_delta") deltas.push(event.delta);
  const answer = await stream.result();
  assert.equal(answer.stopReason, "stop", answer.errorMessage);
  assert.equal(answer.role, "assistant");
  assert.equal(deltas.join(""), "fixture answer");
  assert.deepEqual(answer.content, [{ type: "text", text: "fixture answer" }]);
  assert.deepEqual([answer.usage.input, answer.usage.output, answer.usage.totalTokens], [17, 4, 21]);

  assert.deepEqual(requests.map(({ method, url }) => `${method} ${url}`), [
    `GET ${catalogue}`, `GET ${laggingCatalogue}`, `POST ${chat}`, `POST ${chat}`, `POST ${chat}`, `GET ${discovery}`, `POST ${chat}`,
  ], "discover only after rejection; replay exactly once on the original billing URL");
  const [models, , raw, valid, rejected, lookup, replay] = requests;
  for (const req of [models, lookup]) assert.deepEqual(req.headers, { accept: "application/json" });
  assert.deepEqual([raw, valid, rejected, replay].map(({ headers }) => [headers.authorization, headers["x-provider"]]), [
    ["Bearer fake-stored", "wide"], ["Bearer fake-stored", "wide"], ["Bearer fake-runtime", "pinned"], ["Bearer fake-runtime", "pinned"],
  ]);
  assert.deepEqual([raw.body, valid.body, rejected.body], payloads, "send the SDK's serialized payload unchanged on every first attempt");
  assert.ok(budgetFields.every((field) => !Object.hasOwn(JSON.parse(raw.body), field)), "raw complete/stream must not invent a token budget");
  const original = JSON.parse(valid.body);
  const fields = budgetFields.filter((field) => Object.hasOwn(original, field));
  assert.equal(fields.length, 1);
  const [field] = fields; // NanoGPT can report max_tokens even when Pi serialized max_completion_tokens.
  assert.equal(original[field], fullBudget, "simple requests keep the full catalogue budget on a working route");
  assert.equal(original.model, id);
  assert.equal(original.service_tier, "priority");
  assert.deepEqual(JSON.parse(rejected.body), original);
  assert.deepEqual(JSON.parse(replay.body), { ...original, [field]: pinLimit }, "change only the actual wire budget, to this pin's limit");

  // The SDK's internal timeout aborts its fetch signal, not the caller's.
  // Even an explicitly enabled transport retry must not submit a second POST.
  let attempts = 0;
  const timedOut = await runtime.completeSimple(model, context, {
    maxRetries: 1, timeoutMs: 25,
    fetch: async (_url, init) => {
      attempts++;
      return new Promise((_resolve, reject) => {
        init.signal.addEventListener("abort", () => reject(init.signal.reason), { once: true });
      });
    },
  });
  assert.equal(timedOut.stopReason, "error");
  assert.match(timedOut.errorMessage, /Billing is uncertain/);
  assert.equal(attempts, 1);
});
