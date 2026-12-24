# Web tool reference

[← Documentation](../README.md#documentation) · [Choosing a tool](web-tools.md#choose-a-tool) · [Costs and privacy](web-tools.md#costs)

These are **tool arguments**, not Pi slash commands. All seven operations
are paid. The examples show the JSON that Pi passes to the extension.

| Tool | NanoGPT endpoint | Timeout in seconds |
| --- | --- | --- |
| [`nano_gpt_web_search`](#search) | `POST /api/web` | 120 (1–180) |
| [`nano_gpt_web_scrape`](#read-pages) | `POST /api/scrape-urls` | 120 (1–180) |
| [`nano_gpt_web_extract`](#extract-facts) | `POST /api/web` | 120 (1–180) |
| [`nano_gpt_site_map`](#map-a-site) | `POST /api/v1/data/firecrawl` | 270 ([additional constraints](#firecrawl-limits)) |
| [`nano_gpt_site_crawl`](#crawl-a-site) | `POST /api/v1/data/firecrawl` | 270 ([additional constraints](#firecrawl-limits)) |
| [`nano_gpt_youtube_transcript`](#youtube-transcripts) | `POST /api/youtube-transcribe` | 120 (1–180) |
| [`nano_gpt_web_research`](#research) | `POST /api/web` | 270 (1–300) |

All tools accept an optional integer `timeout`. Use absolute public HTTP(S)
URLs on standard web ports, without embedded credentials. NanoGPT retrieves
the pages remotely. Private addresses, localhost, and metadata endpoints
are not supported.

## Search

`nano_gpt_web_search` requires a non-empty `query`. The default is Linkup
standard search with `searchResults` output.

```json
{
  "query": "Node.js LTS release schedule",
  "includeDomains": ["nodejs.org"]
}
```

| Option | Values |
| --- | --- |
| `provider` | `linkup`, `tavily`, `exa`, `kagi`, `perplexity`, `valyu`, `brave`, `sofya`, or `firecrawl` |
| `includeImages` | Boolean, default `false` |
| `fromDate`, `toDate` | Calendar dates in `YYYY-MM-DD` format, earliest first |
| `includeDomains`, `excludeDomains` | 1–10 domains per list; filter support varies by provider |
| `depth` | Linkup only: `standard` or `deep` |
| `outputType` | `searchResults` for all providers. Linkup also supports `sourcedAnswer` and `structured`. |
| `structuredOutputSchema` | Required only for `structured`. Encode a JSON schema object as a **string**. |
| `maxResults` | Sofya only: 1–20, default 10 |
| `topic`, `freshness` | Sofya only. Same values as [research](#research). |

The result preserves provider data, source URLs, and reported billing
metadata. The extension rejects incompatible options before submission.

## Read pages

`nano_gpt_web_scrape` requires `urls`, an array of 1–5 public page URLs.

```json
{ "urls": ["https://nodejs.org/en/about/previous-releases"] }
```

- `provider`: `auto` (default) or `linkup`. Automatic routing can
  [charge per PDF page](web-tools.md#costs); there is no page or dollar cap.
- `format`: `markdown` (default) or `html`. The model receives one
  representation, falling back to available content.
- `stealthMode`: `false` by default. Enabling the stealth proxy costs
  **5×** the standard price and is incompatible with Linkup.

The response includes per-URL failures and a billing `summary`. Partial
success preserves usable pages. A batch with no successes is a tool error.

## Extract facts

`nano_gpt_web_extract` requires one `url` and a non-empty `prompt`.

```json
{
  "url": "https://nodejs.org/en/about/previous-releases",
  "prompt": "List the supported LTS releases and their end-of-life dates."
}
```

The tool requests Sofya’s `extract` operation. It returns provider data
and billing metadata. The prompt does not guarantee a particular JSON schema.

## Map a site

`nano_gpt_site_map` discovers URLs without retrieving their page bodies.
Specify `url` and an agreed `maxTotalChargeUsd`. The optional `search`
filters URLs. The `limit` is 1–100 URLs, default 25.

```json
{
  "url": "https://nodejs.org",
  "search": "release",
  "limit": 25,
  "maxTotalChargeUsd": 0.50
}
```

Review the [shared Firecrawl limits](#firecrawl-limits) before submitting.

## Crawl a site

`nano_gpt_site_crawl` requests Markdown pages. Specify `url` and an agreed
`maxTotalChargeUsd`. The `limit` is 1–20 pages, default 5.
`maxReturnedPages` ranges from 1 to `limit` and defaults to `limit`.
Returning fewer pages does **not** necessarily reduce processing or charges.

```json
{
  "url": "https://nodejs.org/en/about",
  "limit": 5,
  "maxReturnedPages": 3,
  "maxTotalChargeUsd": 0.50
}
```

## Firecrawl limits

Both mapping and crawling submit **one POST** with no polling, deduplication,
or automatic resubmission. These bounds are local extension limits, not
claims about the API’s maximums.

| Option | Constraint |
| --- | --- |
| `maxTotalChargeUsd` | Required per call: greater than zero and at most 5 USD. Upstream enforcement is not independently verified. |
| `waitForFinishSecs` | Server wait: 5–240 seconds, default 240. |
| `timeout` | 1–300 seconds, default 270. Must be at least `waitForFinishSecs + 30`. Reduce the server wait for a shorter timeout. |

> [!WARNING]
> A job ID or status does not prove completion. Inspect the returned data,
> status, billing, and partial failures. Cancellation, timeout, or reaching
> the server wait may leave a billable job running. If completion is unclear,
> follow up with NanoGPT rather than submitting the job again.

## YouTube transcripts

`nano_gpt_youtube_transcript` requires `urls` with 1–10 YouTube video URLs.
Use watch, `youtu.be`, embed, or live links, not channels or playlists.

```json
{ "urls": ["https://www.youtube.com/watch?v=8aGhZQkoFbQ"] }
```

The tool sends the inference key in `x-api-key` instead of the usual Bearer
header. It returns available transcripts, per-video errors, and a billing
`summary`. If every video fails, the batch is a tool error. It cannot
transcribe local media.

## Research

`nano_gpt_web_research` requires a non-empty `query`. It requests a cited
multi-source report from Sofya. For a simple lookup, use [search](#search).

```json
{
  "query": "Compare Node.js LTS support timelines using official sources.",
  "maxSources": 10,
  "topic": "general",
  "freshness": "year"
}
```

- `maxSources`: 5–30, default 10.
- `topic`: `general` (default) or `news`.
- `freshness`: `day`, `week`, `month`, `year`, or a
  `YYYY-MM-DD:YYYY-MM-DD` date range, earliest first.

The result preserves provider data, citations, and billing metadata.
Verify cited sources before relying on the report.
