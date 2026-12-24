import assert from "node:assert/strict";
import test from "node:test";
import { withBudgetRecovery } from "../chat-budget.ts";

const base = "https://api.nano-gpt.com/api/v1";
const subscription = "https://api.nano-gpt.com/api/subscription/v1";
// NanoGPT's website host serves the models only it lists.
const website = "https://nano-gpt.com/api/v1";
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

test("a pinned model's reported output limit wins over stale metadata without a discovery request", async () => {
  const m = { id: "vendor/model-v4.1-1214:thinking", maxTokens: 131_072 };
  const chat = withBudgetRecovery(api, base, [{
    id: m.id, max_output_tokens: m.maxTokens,
    sampling_parameters: { providers: [{ provider: "small", constraints: { max_tokens: { maximum: 90_000 } } }] },
  }], notPinned);
  for (const [pin, field, limit, wrapped] of [
    ["small", "max_completion_tokens", 64_000, false],
    ["other", "max_output_tokens", 3_717, true],
  ]) {
    const body = { model: m.id, messages: payload.messages, stream: true, reasoning_effort: "high", [field]: m.maxTokens };
    const error = {
      message: `Provider ${pin} cannot serve this request for model ${m.id}: it supports at most ${limit} output tokens. Change the request or pin another provider.`,
      type: "invalid_request_error", code: "model_parameter_incompatible", param: "max_tokens",
    };
    const sent = [];
    const send = chat.streamSimple(m, {}, { fetch: async (_url, init) => {
      assert.equal(new Headers(init.headers).get("x-provider"), pin);
      sent.push(JSON.parse(init.body));
      return sent.length === 1 ? Response.json(wrapped ? { error } : error, { status: 400 }) : new Response("OK");
    } });
    assert.equal((await post(send, body, base, { headers: { "X-Provider": pin } })).status, 200);
    assert.deepEqual(sent, [body, { ...body, [field]: limit }]);
  }
});

test("incompatible budgets can use metadata first and a more precise limit from a second rejection", async () => {
  const chat = provider({ scope: "automatic_routes", constraints: { max_tokens: { maximum: 8_000 } } });
  const budgets = [];
  const send = chat.streamSimple(model, {}, { fetch: async (_url, init) => {
    budgets.push(JSON.parse(init.body).max_completion_tokens);
    if (budgets.length === 1) return rejection("max_output_tokens", "model_parameter_incompatible");
    if (budgets.length === 2) return Response.json({
      code: "model_parameter_incompatible", param: "max_completion_tokens", message: "Supports at most 1,456 output tokens.",
    }, { status: 400 });
    return new Response("OK");
  } });
  assert.equal((await post(send)).status, 200);
  assert.deepEqual(budgets, [10_001, 8_000, 1_456]);
});

test("unusable hints cannot raise, repeat or drop an explicit budget, or bypass the retry bound", async () => {
  const hints = ["0", "50", "99999", "4"];
  const budgets = [];
  const send = provider().streamSimple(model, {}, { maxTokens: 100, fetch: async (_url, init) => {
    const hint = hints[budgets.length];
    budgets.push(JSON.parse(init.body).max_tokens);
    return Response.json({
      code: "model_parameter_incompatible", param: "max_tokens", message: `Supports at most ${hint} output tokens.`,
    }, { status: 400 });
  } });
  const res = await post(send, { model: id, max_tokens: 100 });
  assert.deepEqual(budgets, [100, 50, 25, 12]);
  assert.equal(res.status, 400);
  assert.equal((await res.json()).message, "Supports at most 4 output tokens.");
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

test("rejections are inspected on the chat URL of every serving host, and nowhere else", async () => {
  const chat = provider(undefined, [base, website]);
  const seen = [];
  const send = chat.streamSimple(model, {}, { fetch: async (url, init) => {
    seen.push(url);
    return JSON.parse(init.body).max_completion_tokens > 5_000 ? rejection() : new Response("OK");
  } });
  assert.equal((await post(send)).status, 200, "the preferred host's chat URL is inspected");
  assert.equal((await post(send, payload, website)).status, 200, "and so is the other serving host's");
  const elsewhere = await send("https://unrelated.example/v1/chat/completions", { method: "POST", body: JSON.stringify(payload) });
  assert.equal(elsewhere.status, 400, "any other URL's rejection passes through untouched");
  assert.deepEqual(seen, [
    `${base}/chat/completions`, `${base}/chat/completions`,
    `${website}/chat/completions`, `${website}/chat/completions`,
    "https://unrelated.example/v1/chat/completions",
  ]);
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
    [rejection("reasoning_effort", "model_parameter_incompatible")], [rejection("max_tokens", "model_parameter_incompatible", 429)],
    [Response.json({ message: "Supports at most 123 output tokens.", param: "max_tokens" }, { status: 400 })],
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

test("only identified chat socket closures opt into Pi's agent retries", async (t) => {
  async function* interrupted(_model, { detail, reason = "error" }, options) {
    await post(options.fetch);
    yield { type: "error", reason, error: { stopReason: reason, errorMessage: detail } };
  }
  const guard = {
    assertCurrent() {},
    invalidate: t.mock.fn(),
    async *lazyStream(_model, load) { yield* await load(); },
  };
  const chat = withBudgetRecovery({ stream: interrupted, streamSimple: interrupted }, base, [], notPinned, guard);
  const fetch = t.mock.fn(async () => new Response());
  for (const [method, detail] of [
    ["stream", "terminated: other side closed (UND_ERR_SOCKET)"],
    ["streamSimple", "other side closed"],
    ["streamSimple", "UND_ERR_SOCKET"],
  ]) {
    const [event] = await Array.fromAsync(chat[method](model, { detail }, { fetch }));
    assert.match(event.error.errorMessage, /connection closed/i);
    assert.doesNotMatch(event.error.errorMessage, /billing/i);
    assert.ok(event.error.errorMessage.includes(detail));
  }
  for (const detail of ["terminated", "connection lost", "timeout", "UND_ERR_SOCKET_TIMEOUT"]) {
    const [event] = await Array.fromAsync(chat.streamSimple(model, { detail }, { fetch }));
    assert.match(event.error.errorMessage, /Billing is uncertain/);
  }
  const aborted = { reason: "aborted", detail: "other side closed (UND_ERR_SOCKET)" };
  const [event] = await Array.fromAsync(chat.streamSimple(model, aborted, { fetch }));
  assert.equal(event.error.errorMessage, aborted.detail);
  assert.equal(guard.invalidate.mock.callCount(), 7, "invalidate the route for failures, not cancellations");
  assert.equal(fetch.mock.callCount(), 8, "the extension never resends a dropped chat itself");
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
