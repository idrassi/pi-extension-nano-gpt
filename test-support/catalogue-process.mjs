// Independent Pi-like loaders share only the fixture directory. Hold every
// request until all children have entered their cold / background refresh.
import load from "../index.ts";
import { chatSdk } from "./chat-sdk.mjs";

const gate = Promise.withResolvers();
process.once("message", gate.resolve);
const requests = [];
globalThis.fetch = async (url) => {
  requests.push(url);
  await gate.promise;
  return url.endsWith("/providers")
    ? Response.json({ defaultPrice: { firstContextThresholdTokens: 100, inputPer1kTokensAboveFirstThreshold: 0.01 } })
    : Response.json({ data: [{ id: "vendor/claude-demo", name: process.argv[2] }] });
};

let start;
const ready = Promise.withResolvers();
const loading = load({
  on(name, handler) { if (name === "session_start") start = handler; },
  registerCommand() {}, registerTool() {},
  registerProvider(provider) {
    const [model] = provider.getModels();
    if (model.name === process.argv[2]) ready.resolve(model);
  },
}, chatSdk);
if (process.argv[2] === "refreshed") {
  await loading;
  start({ reason: "startup" }, { hasUI: false, isIdle: () => true });
}
process.send("started");
const model = await ready.promise;
await loading;
process.send({ requests, model }, () => process.disconnect());
