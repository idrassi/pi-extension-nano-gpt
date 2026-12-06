import assert from "node:assert/strict";
import test from "node:test";
import { withBudgetRecovery } from "../chat-budget.ts";

const base = "https://nano-gpt.com/api/v1";
const subscription = "https://nano-gpt.com/api/subscription/v1";
const id = "vendor/reasoner";
const model = { id, maxTokens: 10_001 };
const payload = { model: id, messages: [{ role: "user", content: "hi" }], max_completion_tokens: model.maxTokens, stream: true };
const rejection = (param = "max_tokens", code = "unsupported_parameter", status = 400) =>
  Response.json({ error: { type: "invalid_request_error", param, code } }, { status });
const notPinned = () => assert.fail("must not look up an unrelated provider's limit");

// Expose the fetch passed to each stock adapter without needing a Pi installation.
const api = { stream: (_m, _ctx, opts) => opts.fetch, streamSimple: (_m, _ctx, opts) => opts.fetch };
function provider(sampling_parameters, endpoint = base, lookup = notPinned) {
  return withBudgetRecovery(api, endpoint, [{ id, max_output_tokens: model.maxTokens, sampling_parameters }], lookup);
}
function post(send, body = payload, endpoint = base, init = {}) {
  return send(`${endpoint}/chat/completions`, { method: "POST", body: JSON.stringify(body), ...init });
}

test("a rejected pin uses its own declared maximum; another route keeps the full budget", async () => {
  const limits = (maximum) => ({ constraints: { max_tokens: { maximum } } });
  const chat = provider({ scope: "automatic_routes", ...limits(777), providers: [
    { provider: "small", ...limits(3_717) }, { provider: "large", ...limits(9_000) },
  ] });
  const attempts = [];
  const statuses = [];
  const signal = new AbortController().signal;
  const body = { ...payload, tools: [{ type: "function", function: { name: "hi" } }], service_tier: "priority", reasoning_effort: "high" };
  async function run(pin) {
    const send = chat.streamSimple(model, {}, {
      onResponse: ({ status }) => statuses.push(status),
      fetch: async (url, init) => {
        assert.equal(url, `${base}/chat/completions`);
        assert.equal(init.signal, signal);
        const headers = new Headers(init.headers);
        assert.equal(headers.get("authorization"), "Bearer test");
        assert.equal(headers.get("x-provider"), pin);
        const request = JSON.parse(init.body);
        assert.deepEqual({ ...request, max_completion_tokens: body.max_completion_tokens }, body);
        const budget = request.max_completion_tokens;
        attempts.push([pin, budget]);
        if (pin === "small" && budget > 3_717) return rejection();
        if (budget !== body.max_completion_tokens) assert.equal(headers.has("content-length"), false);
        return new Response("OK");
      },
    });
    return post(send, body, base, { signal, headers: {
      "X-Provider": pin, Authorization: "Bearer test", "Content-Length": String(Buffer.byteLength(JSON.stringify(body))),
    } });
  }
  assert.equal(await (await run("small")).text(), "OK");
  assert.equal(await (await run("large")).text(), "OK");
  assert.deepEqual(attempts, [["small", 10_001], ["small", 3_717], ["large", 10_001]]);
  assert.deepEqual(statuses, [400], "report only the swallowed response; Pi handles the final one");
});

test("automatic routes use the auto declaration, not another provider's limit", async () => {
  const chat = provider({ scope: "automatic_routes", constraints: { max_tokens: { maximum: 6_161 } },
    providers: [{ provider: "small", constraints: { max_tokens: { maximum: 777 } } }],
  });
  const sent = [];
  const body = { model: `${id}:cheap`, max_tokens: 9_999, service_tier: "default" };
  const send = chat.stream(model, {}, { fetch: async (_url, init) => {
    sent.push(JSON.parse(init.body));
    return sent.length === 1 ? rejection("max_completion_tokens") : new Response("OK");
  } });
  assert.equal((await post(send, body)).status, 200);
  assert.deepEqual(sent, [body, { ...body, max_tokens: 6_161 }]);
});

test("unknown ceiling: reduce the actual wire budget, stop on success, and don't learn an auto-route cap", async () => {
  const chat = provider({ status: "partial", scope: "automatic_routes" }, subscription);
  const budgets = [];
  let ceiling = 5_000;
  const run = () => post(chat.streamSimple(model, {}, { fetch: async (url, init) => {
    assert.equal(url, `${subscription}/chat/completions`);
    const budget = JSON.parse(init.body).max_completion_tokens;
    budgets.push(budget);
    return budget <= ceiling ? new Response("OK") : rejection();
  } }), payload, subscription);
  assert.equal((await run()).status, 200);
  ceiling = 10_001;
  assert.equal((await run()).status, 200);
  assert.deepEqual(budgets, [10_001, 5_000, 10_001]);
});

test("only a full implicit catalogue budget may give way to the route default", async () => {
  const chat = provider();
  async function run({ method = "streamSimple", m = model, budget = m.maxTokens, opts = {} } = {}) {
    const attempts = [];
    const send = chat[method](m, {}, { ...opts, fetch: async (_url, init) => {
      const b = JSON.parse(init.body).max_completion_tokens;
      attempts.push(b);
      return b === undefined ? new Response("OK") : rejection();
    } });
    const response = await post(send, { ...payload, max_completion_tokens: budget });
    if (response.status === 400) assert.deepEqual(await response.json(), await rejection().json());
    return attempts;
  }
  assert.deepEqual(await run(), [10_001, 5_000, undefined]);
  for (const config of [
    { method: "stream" }, { opts: { maxTokens: 10_001 } }, { opts: { samplingParams: { max_completion_tokens: 10_001 } } },
    { m: { ...model, samplingParamsByThinkingLevel: { high: { max_tokens: 10_001 } } } },
  ]) assert.deepEqual(await run(config), [10_001, 5_000, 2_500, 1_250]);
  assert.deepEqual(await run({ budget: 101 }), [101, 50, 25, 12], "preserve context-clamped caps");
  assert.deepEqual(await run({ m: { ...model, maxTokens: 77 } }), [77, 38, 19, 9], "preserve model overrides");
  assert.deepEqual(await run({ budget: 1 }), [1], "never send zero");
});

test("unrelated errors, begun streams and ambiguous requests pass through unchanged", async () => {
  const chat = provider();
  const big = JSON.stringify({ error: { code: "unsupported_parameter", param: "max_tokens", padding: "x".repeat(20_000) } });
  for (const [response, body = payload, endpoint = base] of [
    [rejection("temperature")], [rejection("max_tokens", "context_length_exceeded")],
    [rejection("max_tokens", "unsupported_parameter", 429)], [rejection("max_tokens", "unsupported_parameter", 503)],
    [new Response('400: unsupported_parameter for max_tokens', { status: 400 })],
    [new Response(big, { status: 400 })], [new Response('data: {"error":{"code":"unsupported_parameter","param":"max_tokens"}}\n\n')],
    [rejection(), { model: id }], [rejection(), { ...payload, max_tokens: 50 }], [rejection(), payload, "https://example.org/v1"],
  ]) {
    let calls = 0;
    const send = chat.streamSimple(model, {}, { fetch: async () => { calls++; return response; } });
    assert.equal(await post(send, body, endpoint), response);
    assert.equal(calls, 1);
    assert.ok(await response.text(), "SDK can still consume the original response");
  }
});

test("cancellation during pinned limit discovery stops before a second POST", async () => {
  const controller = new AbortController();
  let posts = 0;
  const chat = provider(undefined, base, async (modelId, pin, signal) => {
    assert.equal(modelId, id);
    assert.equal(pin, "upstream");
    assert.equal(signal, controller.signal);
    controller.abort();
    return 1_111;
  });
  const send = chat.streamSimple(model, {}, { fetch: async () => { posts++; return rejection(); } });
  await assert.rejects(post(send, payload, base, { signal: controller.signal, headers: { "X-Provider": "upstream" } }), { name: "AbortError" });
  assert.equal(posts, 1);
});
