# API hosts and catalogue cache

[← Documentation](../README.md#documentation) · [Host policy](#choose-a-host) · [Cache](#catalogue-cache) · [Interrupted requests](#interrupted-requests)

## Choose a host

Leave `apiHost` on `auto` unless your network or deployment requires a
specific NanoGPT endpoint. A **host** is the NanoGPT endpoint that receives
a request. An [upstream provider](models.md#pin-a-provider) runs the model.

| `apiHost` | Discovery, chat, and web tools |
| --- | --- |
| `auto` (default) | Use both reachable hosts. Prefer the direct host for chat when both qualify. |
| `direct` | Only `https://api.nano-gpt.com`. No website fallback. |
| `website` | Only `https://nano-gpt.com`. No direct-host fallback. |

To restrict requests to the direct host, merge this setting into
[`nano-gpt.json`](installation.md#configuration-files) and run `/reload`:

```json
{ "apiHost": "direct" }
```

Custom URLs are rejected. A fixed host can reduce the available models and
providers. [ZDR commands](billing.md#how-an-update-works) always use the website.

Chat uses the OpenAI-compatible Chat Completions API. For example, a
standard request to the direct host uses
`POST https://api.nano-gpt.com/api/v1/chat/completions` with
`Authorization: Bearer <key>`. Public catalogue requests need no key.

NanoGPT recommends the [direct host](https://docs.nano-gpt.com/api-reference/miscellaneous/api-hosts)
for larger requests and longer runs. The website can return HTTP 413 for
bodies over roughly 4.5 MB.

## How discovery works

The hosts can differ during deployments. In `auto`, the extension requests
[`GET /models?detailed=true`](https://docs.nano-gpt.com/api-reference/endpoint/models)
on both hosts in parallel, using the current [chat base path](billing.md#subscription-mode).

1. Merge the results by model ID. Ignore malformed rows and paused listings.
   A model stays available if either host still offers it.
2. For each model, choose a host advertising both the model and any pinned
   provider. The direct host wins ties.
3. Use the serving host’s capabilities, context window, output limit, and
   prices. A small built-in table fills missing values such as cache-write
   rates. Prices and subscription eligibility can differ between hosts.

If one usable catalogue arrives while its peer is slow, a public
`HEAD /api/v1/models` probe checks connectivity. A responding peer keeps
the full 15-second discovery window. The extension caches reachability for
five minutes when both hosts answer and 30 seconds otherwise. Connection
failures invalidate the cached result.

### When discovery fails

| Situation | Result |
| --- | --- |
| Cold start or mode switch: standard | Use a curated list. In `auto`, prefer a responding host, then the last working host, then the direct host. |
| Cold start or mode switch: subscription | Block inference rather than guess eligibility. Try `/reload`. |
| Successful but empty or entirely paused catalogue | Keep it empty. Do not substitute fallback models. |
| Failed background refresh | Continue using the current catalogue. |

## Catalogue cache

Pi and its subagents share public discovery data in
`~/.pi/agent/nano-gpt-catalogue-<policy>-<mode>.json`. Each host policy
has separate `standard` and `subscription` snapshots. Setting
`PI_CODING_AGENT_DIR` moves the cache along with the other Pi files.

Snapshots contain public model fields, provider IDs, and long-context rates.
They contain **no API keys, management data, routing preferences, or prompts**.
Pi rebuilds routes using current preferences. A new pin can require another
lookup; the provider picker always checks live data.

| Snapshot | Background refresh due | Too old for startup |
| --- | --- | --- |
| Standard | 5 minutes | 1 hour |
| Subscription | 5 minutes | 15 minutes |
| Partial discovery or missing provider data | 30 seconds | Same as the active mode |

A fresh snapshot avoids repeated catalogue and pricing requests. A refresh
can run at session start or between NanoGPT runs, even on a fixed host.
Automatic checks never delay a chat prompt or replace a route mid-run.
Pi notifies you if the selected model changes host or availability.

- **Refresh a running session:** run `/reload`. Wait for discovery, then
  reopen `/model`. The picker alone does not refresh this catalogue.
- **Force a cold start:** remove only the matching snapshot before starting
  Pi. Missing, expired, or invalid snapshots require live discovery.
- **List models:** `pi --list-models nano-gpt` can use a snapshot but does
  not start a background refresh.
- **Switch modes:** an explicit subscription switch waits for fresh discovery
  rather than relying on cached eligibility. Failed requests never extend
  the snapshot’s lifetime.

Processes coordinate refreshes through a short-lived `.lock` directory.
An abandoned lock expires after 35 seconds. Writes use an atomic rename.
If the cache directory is not writable, live discovery can still work.

## Interrupted requests

If NanoGPT closes the chat connection (`UND_ERR_SOCKET` or `other side closed`),
Pi sessions and subagents retry the interrupted turn using Pi’s normal backoff
and retry limit. The extension does not resend the POST itself or switch hosts
mid-run. To disable automatic retries for all transient errors, set
`retry.enabled` to `false` in Pi’s `settings.json`.

**An interrupted attempt may still be charged, even if a retry succeeds.**
For other lost replies, the extension reports “Billing is uncertain” and
blocks automatic retries. Check NanoGPT usage before resubmitting manually.

Explicit HTTP rejections can still follow Pi’s retry policy or trigger
[same-host output budget recovery](models.md#output-limits).
[Web tools](web-tools.md#submission-and-cancellation) check host availability
before submitting paid requests and never retry automatically.
