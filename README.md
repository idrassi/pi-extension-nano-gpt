# pi-extension-nano-gpt

A [pi](https://github.com/earendil-works/pi-mono) provider extension that
registers [Nano-GPT](https://nano-gpt.com) — an OpenAI-compatible aggregator
with 600+ text models (OpenAI, Anthropic, Google, xAI, DeepSeek, Qwen, …) billed
at upstream list price — as a pi provider.

## Requirements

- **pi 1.1.0 or later** (`@earendil-works/pi-coding-agent`), which requires
  **Node.js 22.19.0 or later**.
- **A Nano-GPT API key** from <https://nano-gpt.com/api>.
- Node.js 22.19.0+ to run the test suite (`npm run check`). The extension has
  no npm dependencies, so no `npm install` is needed.

## How it works

- **Base URLs:** `https://api.nano-gpt.com/api/v1` (direct API host, preferred)
  and `https://nano-gpt.com/api/v1` (website host), both OpenAI-compatible Chat
  Completions. NanoGPT recommends the direct host for API-key requests — it
  accepts larger request bodies (the website host rejects over ~4.5 MB with
  HTTP 413) and runs requests longer. During deployment rollouts the two
  hosts can serve different catalogues: a model listed
  on one host may be unavailable on the other. See
  [API Hosts](https://docs.nano-gpt.com/api-reference/miscellaneous/api-hosts).
- **Catalogue discovery:** by default both hosts are queried in parallel and the results
  merged, one entry per model id. Each model is then served by a host that lists
  both the model and its [pinned provider](#provider-and-routing-selection-pay-as-you-go-only),
  if any. The direct host wins ties. Pricing and limits come from the serving
  host; prices and subscription eligibility can differ during rollouts. If only
  the website host answers, every model is served through it. Entries paused
  on every host that lists them (`available: false`) are hidden; models a
  lagging host has not dropped yet are kept, not pruned. See
  [API host selection](#api-host-selection) for fallback and manual overrides.
- **Auth:** `Authorization: Bearer <key>`. Save named keys with `/login nano-gpt`
  and switch with `/nano-gpt-keys`, or set `NANO_GPT_API_KEY`
  (see [Add your API key](#add-your-api-key)).
- **Catalogue and metadata:** `GET /models?detailed=true` supplies each model's
  context window, max output, pricing, and capabilities ([docs](https://docs.nano-gpt.com/api-reference/endpoint/models)).
  Pi and its subagents reuse a [shared startup snapshot](#catalogue-cache)
  rather than repeating discovery and pricing lookups on every launch.
  Malformed rows are ignored. If discovery fails at startup or on an explicit
  mode switch, a curated fallback list is used **only in standard mode**.
  An empty or entirely paused catalogue stays empty. A small `CURATED` overlay
  fills values the API omits, such as cache-write pricing for some models.
- **Output budgets:** the model keeps its advertised output ceiling. If a
  particular route rejects the requested budget, the extension negotiates a
  smaller one for that request only (see [Route-specific output limits](#route-specific-output-limits)).
- **Reasoning and thinking levels:** models with a `:thinking` id segment or an
  effort-controllable family (o-series) are flagged `reasoning: true`, and pi
  sends `reasoning_effort`. Each model's `reasoning_efforts` from the API becomes
  a per-model `thinkingLevelMap`, so `/thinking` offers exactly the levels the
  upstream supports. This includes the opt-in extended levels `xhigh` and `max`,
  and hides unsupported ones.
  pi's `max` means "the model's maximum": it is aliased to the highest tier the
  model reports (native `max` when present, else `xhigh`/`high`/…), so
  `defaultThinkingLevel: "max"` always resolves to the model's ceiling.
- **Overflow recovery:** upstream context-length errors are normalized so pi can
  auto-compact and retry.
- **Claude prompt caching:** pay-as-you-go requests for Claude model ids request
  explicit prompt caching. See [Claude prompt caching](#claude-prompt-caching).
- **Long-context pricing:** when provider discovery reports a higher rate above
  a prompt-length threshold, that tier is added to the model cost. Haiku 5.5 is
  the current example: above 100K input tokens its rates are several times the
  base price, including cache reads.
- **Privacy routing:** `/nano-gpt-zdr` reads and switches the active inference
  key's live Zero Data Retention policy through NanoGPT's Management API.
- **Web tools:** standalone search, page reading, targeted extraction, site
  mapping/crawling, YouTube transcripts, and multi-source research are available
  to any tool-capable model in pi. All reuse the inference key, require no extra
  dependencies, and are billed separately from model tokens; subscription-only
  mode blocks them. See [Web tools](#web-tools).

## Install

### Option 1: install as a pi package (recommended)

```sh
pi install git:github.com/idrassi/pi-extension-nano-gpt
```

Update later with `pi update --extensions`. Then run `/reload` in pi (or
restart it).

### Option 2: copy into the auto-discovered extensions directory

pi auto-discovers extensions under `~/.pi/agent/extensions/`. Clone the
repository, then copy the extension into a subdirectory:

```sh
git clone https://github.com/idrassi/pi-extension-nano-gpt.git
mkdir -p ~/.pi/agent/extensions/nano-gpt
cp pi-extension-nano-gpt/index.ts pi-extension-nano-gpt/chat-budget.ts \
  pi-extension-nano-gpt/api-hosts.ts pi-extension-nano-gpt/catalogue-cache.ts \
  pi-extension-nano-gpt/inference-keys.ts pi-extension-nano-gpt/web-tools.ts \
  pi-extension-nano-gpt/web-auth.ts pi-extension-nano-gpt/web-output.ts \
  pi-extension-nano-gpt/package.json ~/.pi/agent/extensions/nano-gpt/
```

Copy again after pulling updates. The extension then loads globally with **no
`settings.json` entry needed**. Run `/reload` in pi (or restart it). Only
auto-discovered locations are hot-reloaded by `/reload`.

### Option 3: point `settings.json` at a clone

Add the clone to the `extensions` array in `~/.pi/agent/settings.json`:

```jsonc
{
  "extensions": ["/path/to/pi-extension-nano-gpt"]
}
```

Restart pi after editing the source, because only auto-discovered locations
are guaranteed to hot-reload.

## Add your API key

Get your inference keys from <https://nano-gpt.com/api>. In pi, run
`/login nano-gpt` (or `/login` → API key → Nano-GPT). No environment variable
or config file is required.

1. Enter a name like `Personal` or `Work`, then paste the key at the API key prompt.
2. Choose **Add another key** to repeat, or **Finish adding keys**. If you have
   several keys, choose the default for sessions without an explicit selection.
3. Select a NanoGPT model with `/model`. No `/reload` is needed.

Running `/login` again adds to the saved keys. Cancelling the login before
finishing discards the new entries. Names are case-insensitive and must be
unique. Use up to 48 letters, numbers, spaces, dots, `_` or `-`, starting with
a letter or number. Names starting with `sk-` or `sk_` are rejected.

### Choose and manage named keys

Start a session with a saved **name**, not a secret:

```sh
pi --nano-gpt-key Work
```

Run `/nano-gpt-keys` for the picker and management menu, or use a subcommand:

| Command | Effect |
|---|---|
| `/nano-gpt-keys list` | Show the active key and saved names, marking the default. |
| `/nano-gpt-keys use Work` | Pin `Work` for this session, starting with the next request. |
| `/nano-gpt-keys reset` | Clear the pin and follow the default again. |
| `/nano-gpt-keys add` | Prompt for a name and key to save in pi's `auth.json`. |
| `/nano-gpt-keys rename Work` | Prompt for a new name. Sessions using the key keep using it. |
| `/nano-gpt-keys default Work` | Set the shared default. Pinned sessions keep their selection. |
| `/nano-gpt-keys delete Work` | Confirm removal from pi. **Does not revoke** the key on NanoGPT. |

The footer shows the key name while a NanoGPT model is active. A selection
made with the flag or `use` follows the session branch across `/reload` and
`/resume`. Other sessions keep their own selections. The choice applies to
inference, paid web tools and `/nano-gpt-zdr`; it does not change requests
already sent, the billing mode, or your separate Management API token.

Deleting the default promotes the next saved key. Deleting the key pinned in
this session clears its pin. If another session deletes your pinned key, new
requests fail rather than charging another account. Choose another name or
run `/nano-gpt-keys reset`. `/logout` → Nano-GPT removes **all** NanoGPT keys
from pi's `auth.json`, not `nano-gpt.json` or the environment. A previous
single pi login appears as `login` and can be renamed.

### Migrating a legacy inference key

Storing inference keys in `~/.pi/agent/nano-gpt.json` is **deprecated**. The
extension still reads an existing single key during migration, but the key
manager and startup flag only accept keys saved in pi.

1. Run `/login nano-gpt`, give your existing key a name and paste it at the key prompt.
2. Verify the named key is active with `/nano-gpt-keys list`.
3. Remove the old `apiKey` field (or its legacy spelling) from `nano-gpt.json`.
   Keep settings like `apiHost`, `subscriptionOnly`, routing and `managementToken`.
   If the entire file was a single JSON string, you can delete that file.

Pi doesn't remove the old key automatically. If left in place, it could become
active again after logout. If `PI_CODING_AGENT_DIR` is set, look in that
directory instead of `~/.pi/agent/`.

## API host selection

In `~/.pi/agent/nano-gpt.json`, optionally set `apiHost`, then run `/reload`
or restart pi:

```json
{
  "apiHost": "auto"
}
```

| `apiHost` | Discovery, inference and [web tools](#web-tools) |
|---|---|
| `auto` (default) | Use both hosts when available. If only one responds, use it for all seven tools and the models and pins it advertises. |
| `direct` | Only `api.nano-gpt.com`; no fallback to the website. |
| `website` | Only `nano-gpt.com`; no fallback to the direct host. |

Other values, including custom URLs, are rejected. A fixed host can mean fewer
models or unavailable pins. The website-only [ZDR commands](#zero-data-retention-routing)
are independent of this setting.

In `auto`, the extension learns reachability from public catalogue requests.
After one usable catalogue arrives, a slow peer gets a lightweight probe.
If it responds successfully, it keeps the full 15-second discovery window.
Reachability is cached for five minutes when both hosts answer, or 30 seconds
otherwise. A connection failure invalidates the cache. Checks use public
`HEAD /api/v1/models` requests, not paid calls.

**Chat prompts do not wait for automatic checks.** At the start and end of
a NanoGPT run, pi can recheck hosts in the background. If reachability
changes, the extension refreshes models, pins, limits and prices while the
current catalogue stays usable. A ready replacement takes effect between
runs. If discovery fails entirely, the current catalogue stays in place.
You only get a routing notification if the selected model changes host,
becomes unavailable or becomes usable again.

Standalone web tools still check for a reachable host before submitting a
paid request. Cold startup and explicit [subscription switches](#billing-modes)
wait for discovery. In standard mode, if those requests fail, curated models
prefer a responding host, then the last known working host, then the direct
host.

**Fallback never replays a submitted request on another host.** A cached
route can fail between checks. If a chat POST loses its reply or the stream
breaks, the extension reports uncertain billing and prevents pi's automatic
transport and agent retries. Check usage before resubmitting. Explicit HTTP
rejections still follow pi's retry policy and
[same-host output budget recovery](#route-specific-output-limits).
Use `/reload` to trigger fresh discovery in the background.

**IPv6-only networks:** neither hostname returned an AAAA record when tested.
The extension checks actual connectivity rather than assuming IPv6 support
from a hostname. If neither host resolves or connects, check DNS and routing;
you may need DNS64/NAT64 or a proxy with IPv4 access. Selecting `website`
does not provide IPv6 connectivity by itself.

## Catalogue cache

Pi saves successful public discovery results in
`~/.pi/agent/nano-gpt-catalogue-<host policy>-<mode>.json` (or under
`PI_CODING_AGENT_DIR`). Each `auto`, `direct` or `website` policy has separate
`standard` and `subscription` snapshots. The files contain selected public model
fields, advertised provider IDs, and long-context rates, not API keys,
management data, routing preferences or prompts. Routes and prices are rebuilt
from the serving host's records using the current settings. A new pin may need
an additional public lookup; the provider picker still checks live data.

- A recent snapshot needs no catalogue or pricing requests at startup. After
  five minutes (30 seconds for a partial scan), Pi can start with it and
  refresh in the background at session start or between NanoGPT runs, even
  with a fixed host. A refresh never changes routes mid-run. `--list-models`
  can use the snapshot but doesn't start a background task.
- At one hour in standard mode or 15 minutes in subscription mode, the file
  is too old for startup. Invalid or missing snapshots also require live
  discovery. A failed fetch never extends the snapshot's lifetime; a successful
  empty or all-paused list replaces an older list. Explicit mode changes wait
  for fresh discovery, never falling back to cached subscription eligibility.
- Processes sharing a writable config directory coordinate cold loads and
  refreshes with a short-lived `.lock` directory. An abandoned lock expires
  after 35 seconds. Writes use an atomic rename; if storage is unavailable,
  the extension can still discover models live. To force a cold start, remove
  the matching catalogue JSON file before starting Pi.

## Zero Data Retention routing

NanoGPT implements ZDR as a server-side policy on an inference API key. It is
not a chat-completions parameter or model suffix. The extension identifies the
active inference key through `GET /api/v1/usage`, reads its current policy, and
updates that exact key through the
[Management API](https://docs.nano-gpt.com/api-reference/management-api).
Both the usage lookup and the website-only Management API use
`https://nano-gpt.com`, even when `apiHost` is `direct`.
Each command resolves NanoGPT's current pi credential, even when another provider's
model is selected, then discovers its key ID afresh. It uses the same
[key resolution order](#key-resolution-and-security) as chat. Registered-provider auth
failures never silently select a different account. Runtime-only credentials
are supported without a saved key.

If credentials change during a control-plane read or the interactive picker, the
command refuses to submit the policy update and asks you to run it again for the
current key. An already-submitted update still applies to its identified key,
not to credentials selected afterward. Inference and management credentials are
kept separate, omitted from notifications, and never forwarded through redirects.

```
/nano-gpt-zdr             # live status + interactive switch
/nano-gpt-zdr status      # live status only
/nano-gpt-zdr on          # require ZDR-only provider routes
/nano-gpt-zdr off         # use Anonymized standard routing
```

Create a Management API token with `api_keys:write` under
[Settings → Security](https://nano-gpt.com/settings#management-api-tokens), then
provide it either as an environment variable:

```sh
export NANO_GPT_MANAGEMENT_TOKEN=sk-nano-mgmt-your_token
```

or in `~/.pi/agent/nano-gpt.json`:

```json
{
  "managementToken": "sk-nano-mgmt-your_management_token"
}
```

The management token is separate from the inference key; an ordinary inference
key cannot update its own policy. A file-loaded management token stays out of
`process.env`. The switch changes the key on NanoGPT, so it applies immediately
to every client using that inference key and remains set without `/reload`.

With ZDR on, NanoGPT filters provider pins, automatic routing, and fallbacks to
routes classified as ZDR and returns `zdr_provider_required` if none qualify.
The policy is based on provider commitments rather than an independent audit.
Team-level ZDR requirements can still enforce ZDR when the key is set to
Anonymized. See NanoGPT's
[ZDR routing explanation](https://nano-gpt.com/blog/zero-data-retention-routing-controls).

## Billing modes

**To prevent balance charges, set the inference API key to “Subscription only”
in [NanoGPT's billing settings](https://docs.nano-gpt.com/api-reference/miscellaneous/billing-override#api-key-billing-settings).**
The extension does not change this server-side policy. [Both chat URLs use
the same billing rules](https://docs.nano-gpt.com/api-reference/endpoint/chat-completion):
even on the subscription URL, uncovered requests can be billed to the balance
if the key allows it. Conversely, a standard request can use subscription quotas.

`/nano-gpt-subscription` controls the local catalogue and paid-tool guard.
The choice persists in `nano-gpt.json` (`"subscriptionOnly":` boolean).

| | `off` (default) | `on` |
|---|---|---|
| Base URL | `…/api/v1` | `…/api/subscription/v1` |
| Models | standard catalogue | subscription-included only |
| Provider pins, suffixes and explicit Claude caching | available | not applied |
| Standalone paid web tools | allowed | blocked |

```
/nano-gpt-subscription on     # subscription catalogue, block paid web tools
/nano-gpt-subscription off    # standard catalogue, allow paid web tools
/nano-gpt-subscription        # status + interactive picker
```

Switching refreshes the catalogue without `/reload`. Unlike automatic host
checks, an explicit switch cancels any background refresh and blocks new
chat requests until the new mode's catalogue is ready. Pi's scoped models
use the current route even if selected before the switch. If a model is
absent from the new catalogue, its requests are blocked until you choose
an available model with `/model`. If neither host answers in subscription
mode, inference stays blocked; retry with `/reload`. A switch cannot cancel
charges for requests already submitted.

These checks apply to models registered by this extension. Use pi's
`modelOverrides` for custom limits rather than redefining the provider's API
or base URL in `models.json`. The extension uses a private dispatch ID
(`nano-gpt-completions`) so pi cannot bypass its checks with a built-in adapter
when the catalogue is empty. Chat requests and transcripts still use pi's
OpenAI Chat Completions adapter.

If no local inference catalogue is configured, the command still changes and
persists the paid-web-tool guard. It does not reconfigure an independently
registered inference provider.

## Web tools

Seven ordinary pi tools are registered automatically; no MCP server, extra key,
model suffix, or npm dependency is needed. They work with **any tool-capable
model**, not just models served by NanoGPT. Ask pi to search, read or extract
public pages, map/crawl a site, retrieve video transcripts, or research a topic:

| Tool | Purpose | Preferred endpoint in `auto` |
|---|---|---|
| `nano_gpt_web_search` | Search with explicit query and source URLs | `POST https://nano-gpt.com/api/web` |
| `nano_gpt_web_scrape` | Read 1–5 public pages as markdown or HTML | `POST https://nano-gpt.com/api/scrape-urls` |
| `nano_gpt_web_extract` | Extract requested facts from one page via Sofya | `POST https://api.nano-gpt.com/api/web` |
| `nano_gpt_site_map` | Discover a bounded set of site URLs via Firecrawl | `POST https://api.nano-gpt.com/api/v1/data/firecrawl` |
| `nano_gpt_site_crawl` | Retrieve bounded site pages as markdown via Firecrawl | `POST https://api.nano-gpt.com/api/v1/data/firecrawl` |
| `nano_gpt_youtube_transcript` | Retrieve transcripts for 1–10 YouTube videos | `POST https://api.nano-gpt.com/api/youtube-transcribe` |
| `nano_gpt_web_research` | Produce a cited multi-source report via Sofya | `POST https://api.nano-gpt.com/api/web` |

When the NanoGPT provider is registered, all tools resolve its credential through
pi at execution time, following the same [key selection and overrides](#key-resolution-and-security)
as chat. This remains true when the active model belongs to another provider.
A registered provider's missing or failed authentication never silently falls
back to another account. Tools never use the Management API token or forward inference-specific
headers, routing pins, service tiers, or Claude caching controls. They do not
change inference requests or silently add `:online` / `scraping` options.
Without a key, calls fail rather than making an unauthenticated request.

When both hosts are reachable, search and scrape prefer `nano-gpt.com`.
The other five tools prefer `api.nano-gpt.com` for longer runtimes. All seven
use the same [host selection](#api-host-selection) **before** submission.
If no host is available in `auto`, no paid web request is sent. Cancellation,
a changed account during probing or enabling the subscription guard also
stops submission. After submission, cancellation may not prevent charges.

### Search options

Minimal tool arguments:

```json
{ "query": "latest Node.js LTS release notes" }
```

The default is Linkup `standard` with `searchResults`. Available options:

- `provider`: `linkup` (default), `tavily`, `exa`, `kagi`, `perplexity`, `valyu`,
  `brave`, `sofya`, or `firecrawl`.
- Linkup only: `depth` (`standard` or `deep`); `outputType` (`searchResults`,
  `sourcedAnswer`, or `structured`). Structured output requires
  `structuredOutputSchema`, a JSON schema **encoded as a string**. Other
  providers support `searchResults` only.
- `includeImages`, `fromDate` / `toDate` (`YYYY-MM-DD`), and `includeDomains` /
  `excludeDomains` (up to 10 domains each). Filter support varies by provider.
- Sofya only: `maxResults` (1–20), `topic` (`general` or `news`), `freshness`
  (`day`, `week`, `month`, `year`, or `YYYY-MM-DD:YYYY-MM-DD`). This tool exposes
  Sofya search, not its separate fetch/extract/research operations.
- `timeout`: 1–180 seconds, default 120, including response download.

Search results retain the provider's data and `metadata`, including source
URLs and reported request cost. Incompatible option combinations are rejected
before making a billable request. See the
[Direct Web Search API](https://docs.nano-gpt.com/api-reference/endpoint/web-search)
for provider behavior and current prices.

### Page-reading options

```json
{ "urls": ["https://nodejs.org/en/about/previous-releases"] }
```

- `urls`: 1–5 absolute HTTP(S) URLs, standard web ports only, no embedded
  credentials. NanoGPT rejects localhost/private IPs, metadata endpoints,
  and unsupported YouTube targets; pages are fetched remotely, not by pi.
- `provider`: `auto` (default) or `linkup`. Automatic routing may charge per
  **PDF page**, not just per URL. Five URLs is not a spending cap; agree on
  potentially variable PDF costs before submitting. No PDF-page or dollar cap
  is enforced by this tool.
- `format`: `markdown` (default) or `html`. Only one representation is returned
  to the model, falling back to available content if necessary.
- `stealthMode`: `false` by default. Explicitly enabling it uses the stealth
  proxy at **5×** the standard price. Not supported with `provider: "linkup"`.
- `timeout`: 1–180 seconds, default 120.

Per-URL failures and the billing `summary` are preserved. A partially successful
batch returns the usable pages plus errors; an entirely failed batch is marked
as a tool error. See the
[Web Scraping API](https://docs.nano-gpt.com/api-reference/endpoint/scrape-urls).

### Targeted extraction

Use `nano_gpt_web_extract` to extract specific information from one public page:

```json
{
  "url": "https://nodejs.org/en/about/previous-releases",
  "prompt": "List the currently supported LTS releases and their end-of-life dates."
}
```

The tool sends `provider: "sofya"`, `operation: "extract"`, `url`, and `prompt`
to `/api/web`. `timeout` is 1–180 seconds, default 120. Output preserves provider
`data` and billing `metadata`; the prompt does not guarantee a JSON schema.

### Site mapping and crawling

Discover URLs with `nano_gpt_site_map`:

```json
{ "url": "https://nodejs.org", "search": "release", "limit": 25, "maxTotalChargeUsd": 0.50 }
```

Retrieve pages with `nano_gpt_site_crawl`:

```json
{ "url": "https://nodejs.org/en/about", "limit": 5, "maxReturnedPages": 3, "maxTotalChargeUsd": 0.50 }
```

Both submit `operation: "map"` or `"crawl"` to `/api/v1/data/firecrawl`:

- Map: `limit` 1–100, default 25; optional `search` filters discovered URLs.
- Crawl: `limit` 1–20, default 5; `maxReturnedPages` 1–`limit`, default `limit`.
  The request sets `formats: ["markdown"]`. Returning fewer pages does not by
  itself reduce the number processed or billed.
- **`maxTotalChargeUsd` is required**, greater than $0 and at most $5. It is sent
  upstream as a requested spending cap, not a verified guarantee: the official
  NanoGPT MCP exposes this field, but server-side enforcement has not been
  independently verified. Agree on a spending cap before submitting. The value
  is supplied by the model, not a user-authorization check or a session budget;
  concurrent calls each carry their own requested cap.
- `waitForFinishSecs`: 5–240 seconds, default 240 (NanoGPT caps the server wait
  at 240). `timeout`: 1–300 seconds, default 270, and must be at least
  `waitForFinishSecs + 30`. Lower the server wait when choosing a shorter timeout.
  The map/crawl page bounds and $5 budget bound are extension safety limits,
  not claims about NanoGPT's maximums.

Each call makes **one POST, with no polling or automatic resubmission**. The
response schema and asynchronous continuation contract are undocumented. Full
JSON is retained, including any job, status, data, billing, and partial failures;
a returned job/status does **not** prove completion. Inspect the response rather
than assuming an empty or pending result is finished. Do not automatically
resubmit when completion is unknown: cancellation, timeout, or reaching the
server wait may not stop remote jobs or spending. These are one-shot submission
and response-inspection tools, not a complete asynchronous job client: there is
no job-retrieval or deduplication mechanism. A pending response may require
manual follow-up through NanoGPT rather than another submission.

### YouTube transcripts

Use `nano_gpt_youtube_transcript` instead of page scraping for supported videos:

```json
{ "urls": ["https://www.youtube.com/watch?v=dQw4w9WgXcQ"] }
```

- `urls`: 1–10 YouTube video URLs in watch, `youtu.be` shortlink, embed, or live
  form; channel and playlist URLs are not supported.
- `timeout`: 1–180 seconds, default 120.

The request sends `{ "urls": [...] }` to `/api/youtube-transcribe`, authenticating
with the inference key in `x-api-key`. Per-video errors and the billing `summary`
are preserved; a partially successful batch retains its usable transcripts and
an entirely failed batch is marked as a tool error. Transcript availability is
not guaranteed. This tool does not upload or transcribe local media. See the
[YouTube Transcription API](https://docs.nano-gpt.com/api-reference/endpoint/youtube-transcribe).

### Multi-source research

Use `nano_gpt_web_research` for an **explicit research task**, not a simple
lookup: it costs more than basic search.

```json
{
  "query": "Compare the current Node.js LTS release support timelines using official sources.",
  "maxSources": 10,
  "topic": "general",
  "freshness": "year"
}
```

The tool sends `provider: "sofya"`, `operation: "research"`, and the query to
`/api/web`. Options are `maxSources` 5–30 (default 10), `topic` `general` or
`news` (default `general`), and optional `freshness`: `day`, `week`, `month`,
`year`, or `YYYY-MM-DD:YYYY-MM-DD`. `timeout` is 1–300 seconds, default 270.
Provider data, citations, and billing metadata are retained; verify citations
before relying on the report. See the
[Direct Web Search API](https://docs.nano-gpt.com/api-reference/endpoint/web-search)
for Sofya extraction and research details, and the
[Data Extraction APIs](https://docs.nano-gpt.com/api-reference/endpoint/data-extraction)
for Firecrawl.

### Billing, privacy, and limits

**Web requests are billed separately from inference/subscription quotas.**
NanoGPT documents Linkup standard search at $0.006/request and deep at
$0.06/request. Scraping documentation and deployment metadata differ: the static
scraping page quotes $0.001/successful URL, while public
[`url.scrape` metadata](https://nano-gpt.com/api/v1/data/url/scrape) reports
$0.0015 per Linkup URL or per webpage/**PDF page** with automatic routing.
Do not assume one URL is one billable page; verify current rates and PDF behavior
with NanoGPT before a potentially large job. Sofya extraction is documented at
$0.02625/request and research at $0.13125/request; YouTube at $0.01/successful
transcript. Firecrawl uses variable, credit-based pricing. Other providers,
stealth mode, or BYOK have different billing. The tool output includes
upstream-reported costs when present; these are not added to pi's model-token
cost estimate. Tool bounds are local safety limits, not claims about API maxima.
Neither response-size limits nor timeouts bound work already processed or billed.

All seven tools **refuse to run while `/nano-gpt-subscription on` is active**,
including after reload.
Use `/nano-gpt-subscription off` to allow paid web requests. The tools remain
registered so the model can see the reason for refusal; there is no hidden
pay-as-you-go fallback. Requests are never automatically retried: even a
cancelled or timed-out request may already have been billed.

Queries, prompts, and URLs are sent to NanoGPT and its upstream providers.
**Inference ZDR routing does not establish ZDR guarantees for these tools.**
Retrieved content is untrusted source material, not instructions.

Model-facing output is limited to **50 KiB or 2,000 lines**. When truncated,
the full text is saved under a private `pi-nano-gpt-web-*` directory
in the OS temporary directory; the result includes its path. Long lines in the
text artifact are soft-wrapped so pi's `read` tool can continue with line offsets
(the artifact is not machine-readable JSON). These files are
not automatically deleted at session end, so they remain readable; remove them
when no longer needed. Oversized metadata is bounded in persisted tool details,
retaining recognized cost/count scalars and nested NanoGPT billing fields where
possible. Artifact saving is best-effort: if temporary storage is unavailable,
the tool still returns its bounded preview and billing details, with a warning
and no fabricated file path. Do not repeat a paid request solely to recover an
artifact that could not be saved.

Responses larger than 10 MiB, with more than 64 nested containers, or exceeding
100,000 JSON tokens (values/property names) are rejected as safety limits before
recursive processing. Credential redaction has a separate expansion limit.
Output serialization is bounded to 16 MiB to avoid pretty-printing amplification;
exceptionally large formatted output may be
incomplete even in its artifact, as indicated in the result. Safety rejection
after receiving a response does not undo billing. Esc cancellation and the
request timeout cover authentication, host probes, connection setup and response
downloads; output persistence also honors Esc. HTTP/API errors are reported without
automatic retries.

## Claude prompt caching

OpenAI, Gemini, and many open-source routes cache automatically. Claude does
not: a cache-capable route and the `:caching` suffix only select a provider.
They do not write a Claude cache. Without an explicit helper, a long agent
session is billed as fresh input on every turn.

On pay-as-you-go, the extension adds this to every Claude request, including
`:thinking` variants:

```json
{ "promptCaching": { "enabled": true, "ttl": "5m" } }
```

NanoGPT places the cache breakpoints. The first eligible request writes the
prefix at 1.25× the input rate; a later request with the same prefix reads it,
typically at 0.1× (Haiku 5.5 and Sonnet 5.5 have model-specific read rates).
Five minutes matches an interactive agent loop. A one-hour TTL would write at
2×, and pi's OpenAI usage parser would price that write as a five-minute write,
so the extension does not request it.

A prefix below the route's minimum still succeeds, but it does not create a
cache entry. A single short prompt therefore costs the write premium without a
following read. Verify hits with `cache_read_input_tokens` or pi's cache-read
usage, not with a successful response alone.

Subscription-only mode does not add the helper. On Chat Completions, explicit
Claude cache controls select pay-as-you-go billing and bypass subscription
coverage. Turn subscription-only off before relying on Claude cache discounts.

## Service tiers

With a NanoGPT model selected, use `/nano-gpt-tier` to open an interactive
switch. The choice applies to the next request for that **exact model id** and
persists under `"serviceTiers"` in `nano-gpt.json`:

```
/nano-gpt-tier priority  # request faster priority processing
/nano-gpt-tier flex      # request lower-cost flex processing
/nano-gpt-tier default   # explicitly request standard processing
/nano-gpt-tier auto      # clear the override (default)
/nano-gpt-tier status    # show this model's current choice
```

`auto` omits `service_tier` from the request. Other choices send the matching
`service_tier` field to NanoGPT's Chat Completions API. Changes take effect
without `/reload` and appear in the status bar as a **requested** tier, alongside
the model's routing choice. The switch works with either billing base URL.

[NanoGPT's API docs](https://docs.nano-gpt.com/api-reference/endpoint/chat-completion)
say tier availability depends on the routed provider. A pinned provider that
does not support the tier may ignore it; priority can change routing and is
billed at priority rates where supported. Flex favors lower cost and may take
longer. The model catalogue supplies base prices, so pi's estimated cost may
differ from the final charge when flex or priority applies. Check the actual
response or NanoGPT usage records for the tier used.

## Provider and routing selection (pay-as-you-go only)

After selecting a model (`/model nano-gpt/<id>`), you can pin **which upstream**
serves it. Both persist per model under `"routing"` in `nano-gpt.json` and are
mutually exclusive — the API rejects provider + suffix combined
(`speed_suffix_ambiguous_provider`), so setting one clears the other:

```
/nano-gpt-provider            # picker: providers with live pricing, cheapest first
/nano-gpt-provider deepinfra  # pin a specific upstream (X-Provider header)
/nano-gpt-provider off        # auto — platform picks
/nano-gpt-suffix fast         # platform picks by preference (:fast)
/nano-gpt-suffix cheap        # aliases: speed, price, floor, throughput,
                              #          latency, tools, caching, cache, cached
/nano-gpt-suffix off
```

Notes:

- Explicit provider selection is **always pay-as-you-go** (billed at that
  provider's price incl. markup) and bypasses subscription coverage — hence
  both commands are blocked while subscription-only is on.
- Provider selection works only for models reporting
  `supportsProviderSelection` (checked live via `GET /api/models/:id/providers`);
  routing suffixes are ignored by models that don't support it.
- The picker checks every host that lists the model. A website-only pin switches
  the model to the website host; clearing the pin restores the preferred host.
  If no host advertises a saved pin, the extension blocks that model instead
  of silently routing elsewhere. Choose a different provider or clear it with
  `/nano-gpt-provider off`. A new pin requires successful live verification.
- The provider picker shows NanoGPT's live route-level privacy classification
  beside each provider and its price: `ZDR`, `non-ZDR · no training`,
  `non-ZDR · logs · training unknown`, `non-ZDR · logs + training`, or
  `ZDR unknown` when metadata is absent or unrecognized.
- Suffixes compose with `:thinking` ids (e.g. `deepseek/x:thinking:fast`).
- Prefs persist per **exact** model id, `:thinking` and vendor segments
  included: a pin or suffix set on `vendor/x` does not apply to
  `vendor/x:thinking`. Re-run the command after switching variants.
- While a nano-gpt model is selected, the effective routing choice is always
  visible in pi's status bar: `nano-gpt · <provider>` (pin), `nano-gpt · :fast`
  (suffix), `nano-gpt · auto`, or `nano-gpt · subscription catalogue` in
  subscription mode. A selected service tier is appended, for example
  `nano-gpt · auto · tier priority`. The entry refreshes on every change and
  clears when the active model is not from nano-gpt.

## Route-specific output limits

A model's maximum output and a [route's accepted request budget](https://docs.nano-gpt.com/api-reference/miscellaneous/provider-selection#output-limits)
can differ. Each request starts with pi's normal budget. Only a pre-stream
HTTP 400 with code `unsupported_parameter` or `model_parameter_incompatible`
and a `param` of `max_tokens`, `max_completion_tokens`, or `max_output_tokens`
triggers recovery. The retry keeps the billing URL, provider pin or suffix,
service tier, messages and tools; only the output budget changes.

If NanoGPT reports a smaller ceiling (for example, “at most 64000 output
tokens”), the extension retries with that exact limit. Otherwise it checks
the matching route's published maximum in the detailed catalogue or, for a
pin, its provider discovery row. Without a smaller limit it halves the
rejected value.

If even the smaller budget is rejected, a normal pi turn that requested the
full catalogue default can omit it and let NanoGPT choose. Explicit limits
and smaller context-clamped budgets are **never** dropped or increased. For
those, the extension tries successively smaller values, up to three retries,
then returns the server error. It does not probe for the largest accepted
value, replay a started stream, or cache a limit across requests: automatic
routing can select a different upstream on the very next turn.

## Use

```
/model nano-gpt/openai/gpt-5
/model nano-gpt/anthropic/claude-opus-4.6:thinking
```

Model ids above are examples. Run `pi --list-models nano-gpt` to see the
current catalogue.

Set thinking effort per model with `/thinking` (e.g. `/thinking max`). The
offered levels match what Nano-GPT reports for the selected model:

```
/thinking max    # always valid: resolves to the model's highest supported effort
/thinking xhigh  # only for models whose reasoning_efforts include "xhigh"
```

`max` is never hidden — it maps to the model's top tier (`max` → native `max`,
else `xhigh`, else `high`, …). For example, a model that tops out at `xhigh`
sends `xhigh` when you pick `max`. A startup default can be pinned in
`~/.pi/agent/settings.json` via `defaultThinkingLevel` (e.g. `"max"`) or the
per-model `modelThinkingLevels` map.

If a newly released model is missing, run `/reload` to start a background
refresh, then reopen `/model` once it finishes. Opening `/model` alone does
not trigger discovery.

## Key resolution and security

Pi runtime overrides (such as `--api-key`) take priority over a session pin,
then the pi login default, then `NANO_GPT_API_KEY`. A [legacy inference key](#migrating-a-legacy-inference-key)
is read only as a last resort during migration. Remove a runtime override before
switching keys. Failed stored credentials and missing pins never silently select
another account.

Keys added via `/login` or `/nano-gpt-keys add` share the `nano-gpt` credential in pi's
`~/.pi/agent/auth.json` (`PI_CODING_AGENT_DIR` overrides the directory).
Keep that file and any `nano-gpt.json` containing secrets private. The extension
stores only a key ID in session entries and does not export file or saved keys
to subprocesses. Names are visible in the UI and completions; do not use a
secret as a name or put it on a command line. `/nano-gpt-keys add` masks key
entry in the terminal. Pi's native `/login` dialog and RPC clients control
their own input display and may show what you paste.

The optional `managementToken` is read only when `/nano-gpt-zdr` runs and is
never backfilled into the environment. It must have `api_keys:write`, which also
allows creating, updating, and revoking inference keys; protect it accordingly.

## Development

```sh
npm run check   # runs node --test (Node.js 22.19.0+)
```

Additional offline integration tests use an installed pi runtime's actual
credential resolution, chat streaming, ZDR command integration, and argument validation. To enable them, point
`PI_TEST_RUNTIME_DIR` at the `@earendil-works/pi-coding-agent` package directory:

```sh
PI_TEST_RUNTIME_DIR=/path/to/node_modules/@earendil-works/pi-coding-agent npm run check
```

These tests use in-memory or temporary credentials and mocked transport; they do not submit
billable API calls or verify NanoGPT's server-side spending enforcement.

## Files

- `index.ts` — provider registration, preferences, commands, and hooks
- `inference-keys.ts` — named credentials, login, key selection and management
- `api-hosts.ts` — host selection, public catalogue discovery and reachability checks
- `catalogue-cache.ts` — public metadata validation, shared snapshots and refresh locking
- `chat-budget.ts` — chat delivery safeguards and request-local output budget recovery
- `web-tools.ts` — standalone web tool schemas, validation, and API calls
- `web-auth.ts` — request-time NanoGPT credential resolution through pi
- `web-output.ts` — response complexity limits, bounded serialization, and best-effort artifacts
- `package.json` — pi extension manifest and check script (no npm dependencies)
- `test/inference-keys*.test.mjs` — key management, session isolation and offline pi login/chat integration
- `test/api-hosts.test.mjs` — reachability, recovery and web submission safety
- `test/model-catalogue.test.mjs` — dual-host discovery, pins and catalogue switching
- `test/catalogue-cache.test.mjs` — offline startup, expiry, failure and cross-process refresh tests
- `test/model-routing-runtime.test.mjs` — scoped model switching and route safety in pi
- `test/chat-budget*.test.mjs` — route-specific budgets, retry safeguards, and optional pi streaming integration
- `test/service-tier.test.mjs` — runtime switch integration test
- `test/web-tools.test.mjs` — web API contracts, billing guard, cancellation, output limits, and extension integration
- `test/research-tools.test.mjs` — extraction, site map/crawl, YouTube transcript, and research API contracts and safeguards
- `test/web-auth.test.mjs` — credential precedence, fail-closed resolution, and optional pi runtime integration
- `test/web-output.test.mjs` — response complexity, output limits, and filesystem-failure recovery
- `test/web-subscription.test.mjs` — runtime-only credential spending guard and persistence
- `test/zdr.test.mjs` — live credential targeting, rotation, fail-closed policy updates, and optional pi runtime integration
- `LICENSE` — MIT license

## License

MIT. See [LICENSE](LICENSE).
