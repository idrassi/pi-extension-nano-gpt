# Development and testing

[← Documentation](../README.md#documentation) · [Local installation](installation.md#load-a-working-copy) · [Project layout](#project-layout)

## Run the tests

Use Node.js 22.19.0 or later. The extension loads directly from TypeScript.
There is no compilation step and no need to run `npm install`.

```sh
git clone https://github.com/idrassi/pi-extension-nano-gpt.git
cd pi-extension-nano-gpt
npm run check
```

`npm run check` runs `node --test`. To run a single suite:

```sh
node --test test/inference-keys.test.mjs
```

### Include Pi runtime tests

Tests that need the real Pi runtime are skipped unless you set
`PI_TEST_RUNTIME_DIR`. Point it at the installed
`@earendil-works/pi-coding-agent` **package directory**, not the `pi`
executable or its `dist` subdirectory.

```sh
PI_TEST_RUNTIME_DIR=/path/to/node_modules/@earendil-works/pi-coding-agent npm run check
```

These tests exercise Pi’s credential resolution, chat streaming, model
switching, ZDR commands, and tool validation. They use temporary or in-memory
credentials and mocked transport. They make no billable API calls and cannot
verify server-side pricing or spending enforcement.

## Project layout

| Area | Implementation | Tests |
| --- | --- | --- |
| Provider registration, model metadata, commands, and hooks | [index.ts](../index.ts) | [Catalogue](../test/model-catalogue.test.mjs), [routing in Pi](../test/model-routing-runtime.test.mjs), [tiers](../test/service-tier.test.mjs), [ZDR](../test/zdr.test.mjs) |
| Login, named keys, and session selections | [inference-keys.ts](../inference-keys.ts) | [Key management](../test/inference-keys.test.mjs), [login and chat in Pi](../test/inference-keys-runtime.test.mjs) |
| Host discovery and shared snapshots | [api-hosts.ts](../api-hosts.ts), [catalogue-cache.ts](../catalogue-cache.ts) | [Reachability](../test/api-hosts.test.mjs), [cache and locking](../test/catalogue-cache.test.mjs) |
| Chat delivery and output budgets | [chat-budget.ts](../chat-budget.ts) | [Retry rules](../test/chat-budget.test.mjs), [streaming in Pi](../test/chat-budget-runtime.test.mjs) |
| Web tool schemas and API calls | [web-tools.ts](../web-tools.ts) | [Search and scrape](../test/web-tools.test.mjs), [research tools](../test/research-tools.test.mjs), [subscription guard](../test/web-subscription.test.mjs) |
| Web authentication and output handling | [web-auth.ts](../web-auth.ts), [web-output.ts](../web-output.ts) | [Credential precedence](../test/web-auth.test.mjs), [output limits](../test/web-output.test.mjs) |

[package.json](../package.json) registers `index.ts` as the Pi entry point.
The provider uses a private dispatch ID, `nano-gpt-completions`, so a built-in
adapter cannot bypass the [catalogue checks](billing.md#subscription-mode)
when the model list is empty. Chat requests and transcripts still use Pi’s
OpenAI Chat Completions adapter.

For a manual check, [load the clone in Pi](installation.md#load-a-working-copy).
Unlike the test suite, live chat and web calls can incur charges. Review
[billing and privacy](billing.md) before submitting requests.
