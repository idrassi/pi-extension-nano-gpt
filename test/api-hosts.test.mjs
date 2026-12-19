import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { ApiHosts, DIRECT_HOST, WEBSITE_HOST } from "../api-hosts.ts";
import { registerWebTools } from "../web-tools.ts";

const model = { id: "vendor/model" };
const valid = (row) => typeof row?.id === "string";

test("a usable catalogue shortens the wait for a stalled peer without dropping slower rollout data", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const hosts = new ApiHosts();
  let pending;
  let reachable = true;
  const probes = [];
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "HEAD") {
      probes.push(url);
      if (!reachable) throw new TypeError("no route");
      return new Response(null);
    }
    if (new URL(url).origin === DIRECT_HOST) return Response.json({ data: [model] });
    pending = Promise.withResolvers();
    init.signal.addEventListener("abort", () => pending.reject(init.signal.reason), { once: true });
    return pending.promise;
  });
  const both = hosts.discover(false, valid);
  await setImmediate();
  t.mock.timers.tick(2_000);
  await setImmediate();
  assert.deepEqual(probes, [`${WEBSITE_HOST}/api/v1/models`]);
  t.mock.timers.tick(6_000);
  pending.resolve(Response.json({ data: [{ id: "new" }] }));
  assert.equal((await both).sources.length, 2);

  reachable = false;
  const stalled = hosts.discover(false, valid);
  await setImmediate();
  t.mock.timers.tick(2_000);
  const result = await stalled;
  assert.deepEqual(result.sources, [{ host: DIRECT_HOST, models: [model] }]);
  assert.match(result.detail, /nano-gpt.com timed out/);
});

test("a late probe cannot overwrite newer discovery or redirect subsequent fallback", async (t) => {
  const hosts = new ApiHosts();
  const delayed = Promise.withResolvers();
  let offline = false;
  t.mock.method(globalThis, "fetch", async (url, init) => {
    if (init.method === "HEAD") return delayed.promise;
    if (offline || new URL(url).origin === DIRECT_HOST) throw new TypeError("no route");
    return Response.json({ data: [model] });
  });
  const lookup = hosts.webHost(DIRECT_HOST, new AbortController().signal);
  assert.equal((await hosts.discover(false, valid)).preferred, WEBSITE_HOST);
  delayed.resolve(new Response(null));
  assert.equal((await lookup).host, WEBSITE_HOST);
  offline = true;
  const result = await hosts.discover(false, valid);
  assert.deepEqual(result.sources, []);
  assert.equal(result.preferred, WEBSITE_HOST, "keep the last known route for standard curated models");
  assert.match(result.detail, /Check DNS.*IPv6-only.*DNS64\/NAT64/);
});

function web(t, respond) {
  const tools = new Map();
  const state = { key: "fake-key", blocked: false };
  const probes = [];
  const posts = [];
  registerWebTools({ registerTool: (tool) => tools.set(tool.name, tool) }, {
    hosts: new ApiHosts(), getApiKey: () => state.key, isSubscriptionOnly: () => state.blocked,
  });
  t.mock.method(globalThis, "fetch", async (url, init) => {
    const { origin } = new URL(url);
    if (init.method === "HEAD") probes.push({ url, headers: init.headers, body: init.body, redirect: init.redirect });
    else posts.push({ url, method: init.method, redirect: init.redirect });
    return respond(origin, init);
  });
  return { state, probes, posts, search: (signal) => tools.get("nano_gpt_web_search").execute("id", { query: "test" }, signal) };
}

test("a lost web POST is not replayed; the next independent operation probes without credentials and can switch back", async (t) => {
  let now = Date.now();
  t.mock.method(Date, "now", () => now);
  let outage = false;
  const { search, probes, posts } = web(t, (origin, init) => {
    if (outage && origin === WEBSITE_HOST) throw new TypeError("connection lost");
    if (init.method === "HEAD") return new Response(null);
    if (origin === WEBSITE_HOST && posts.length === 1) {
      outage = true;
      throw new TypeError("lost reply for fake-key");
    }
    return Response.json({ data: [] });
  });
  await assert.rejects(search(), /may already have been billed.*Do not automatically resubmit.*lost reply for \[redacted\]/);
  assert.deepEqual(posts, [{ url: `${WEBSITE_HOST}/api/web`, method: "POST", redirect: "error" }]);
  assert.deepEqual(probes, [DIRECT_HOST, WEBSITE_HOST].map((host) => ({
    url: `${host}/api/v1/models`, headers: undefined, body: undefined, redirect: "error",
  })));
  await search();
  assert.equal(posts[1].url, `${DIRECT_HOST}/api/web`);
  assert.equal(probes.length, 4);
  outage = false;
  await search();
  assert.equal(posts[2].url, `${DIRECT_HOST}/api/web`, "use cached reachability");
  assert.equal(probes.length, 4);
  now += 30_000;
  await search();
  assert.equal(posts[3].url, `${WEBSITE_HOST}/api/web`);
  assert.equal(probes.length, 6);
});

test("losing the web response body invalidates the route without replaying a potentially billed operation", async (t) => {
  const { search, probes, posts } = web(t, (origin, init) => {
    if (init.method === "HEAD") {
      if (posts.length && origin === WEBSITE_HOST) throw new TypeError("unreachable");
      return new Response(null);
    }
    if (origin === WEBSITE_HOST) return new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError("terminated")); },
    }));
    return Response.json({ data: [] });
  });
  await assert.rejects(search(), /may already have been billed.*Do not automatically resubmit/);
  assert.equal(posts.length, 1);
  await search();
  assert.equal(probes.length, 4);
  assert.equal(posts[1].url, `${DIRECT_HOST}/api/web`);
});

test("failed public probes report how to restore connectivity without submitting a web request", async (t) => {
  const { search, probes, posts } = web(t, () => { throw new TypeError("unreachable"); });
  await assert.rejects(search(), /no paid web request was submitted.*IPv6-only.*DNS64\/NAT64/);
  assert.equal(probes.length, 2);
  assert.equal(posts.length, 0);
});

for (const change of ["cancel", "block", "rotate"]) {
  test(`web preflight: ${change} during host probing prevents submission`, async (t) => {
    const caller = new AbortController();
    const { search, posts, probes, state } = web(t, () => {
      if (change === "cancel") caller.abort();
      if (change === "block") state.blocked = true;
      if (change === "rotate") state.key = "other-account";
      return new Response(null);
    });
    const reason = { cancel: /cancelled/, block: /subscription-only/, rotate: /credential changed/ }[change];
    await assert.rejects(search(caller.signal), (error) => {
      assert.match(error.message, reason);
      assert.match(error.message, /no paid web request was submitted/);
      return true;
    });
    assert.ok(probes.length > 0);
    assert.equal(posts.length, 0);
  });
}
