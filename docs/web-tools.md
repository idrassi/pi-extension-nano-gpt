# Web tools

[← Documentation](../README.md#documentation) · [Tool reference](web-reference.md) · [Costs](#costs) · [Output limits](#large-results)

The extension registers seven Pi tools. You can use them with **any
tool-capable model**, even one from another provider. They use the active
[NanoGPT inference key](api-keys.md#resolution-order). No MCP server, extra
API key, or model suffix is required.

> [!IMPORTANT]
> Web requests are billed separately from model tokens and subscription
> quotas. To block all seven tools, run `/nano-gpt-subscription on`.
> They remain visible in Pi but refuse to submit paid requests.

## Choose a tool

Ask Pi in plain language. For example:

> Use NanoGPT search to find the official Node.js release schedule. Return
> the source URL and the reported search cost. Don’t run a research report.

Choose the simplest tool that answers your question. Select a tool name
for its arguments and an example.

| Task | Tool | Scope |
| --- | --- | --- |
| Find sources for a question | [`nano_gpt_web_search`](web-reference.md#search) | One query, with source URLs |
| Read known pages | [`nano_gpt_web_scrape`](web-reference.md#read-pages) | 1–5 public URLs |
| Pull specific facts from a page | [`nano_gpt_web_extract`](web-reference.md#extract-facts) | One URL and an extraction prompt |
| Discover URLs on a site | [`nano_gpt_site_map`](web-reference.md#map-a-site) | Up to 100 URLs |
| Retrieve pages from a site | [`nano_gpt_site_crawl`](web-reference.md#crawl-a-site) | Up to 20 pages |
| Read video transcripts | [`nano_gpt_youtube_transcript`](web-reference.md#youtube-transcripts) | 1–10 YouTube videos |
| Request a cited report | [`nano_gpt_web_research`](web-reference.md#research) | Set a limit of 5–30 sources |

Use research only for an explicit multi-source task. Verify citations before
relying on a report. For transcripts, use the YouTube tool, not page scraping.

## Costs

Tool results include costs when NanoGPT reports them. These are **not**
included in Pi’s model-token estimate. The following are example USD rates,
not guaranteed prices. Check the linked API references before a large job.

| Operation | Example charge (USD) |
| --- | --- |
| [Linkup search](https://docs.nano-gpt.com/api-reference/endpoint/web-search) | 0.006 per standard request or 0.06 per deep request |
| [Page reading](https://docs.nano-gpt.com/api-reference/endpoint/scrape-urls) | Published rates differ; see below. Stealth mode costs 5× the standard rate. |
| [Sofya extraction and research](https://docs.nano-gpt.com/api-reference/endpoint/web-search) | 0.02625 per extraction or 0.13125 per research request |
| [Firecrawl mapping and crawling](https://docs.nano-gpt.com/api-reference/endpoint/data-extraction) | Variable, credit-based pricing |
| [YouTube transcripts](https://docs.nano-gpt.com/api-reference/endpoint/youtube-transcribe) | 0.01 per successful transcript |

**PDFs can be billed per page.** The scraping documentation quotes $0.001
per successful URL, while [deployment metadata](https://nano-gpt.com/api/v1/data/url/scrape)
has reported $0.0015 per Linkup URL or per webpage or PDF page in automatic
mode. Agree on variable PDF costs before submitting. URL count is not a
spending limit. Other providers and bring-your-own-key plans may differ.

**Agree on a budget before mapping or crawling.** Each call requires a
requested cap greater than zero and at most 5 USD. The model supplies the value;
it is not a user approval step or a shared session budget. Server-side
enforcement has not been independently verified. See
[Firecrawl limits and job status](web-reference.md#firecrawl-limits).

To allow paid tools again, use `/nano-gpt-subscription off`. This also
switches the [model catalogue](billing.md#subscription-mode) back to standard.

## Privacy and credentials

Queries, extraction prompts, and URLs go to NanoGPT and its upstream
providers. Don’t send private data or URLs containing secrets.
**[Inference ZDR](billing.md#zero-data-retention) does not guarantee ZDR
for web tools.** Treat retrieved content as untrusted sources, not instructions.

Each tool resolves the NanoGPT key at execution time. A failed login or
missing selection does not trigger a switch to a different account. Tools
never use the management token or forward chat routing headers, tiers, or
cache controls. They do not add `:online` or scraping options to chat.

## Submission and cancellation

Before sending a paid request in `auto` mode, the extension checks
[host availability](hosts.md#choose-a-host). Search and page reading prefer
the website. The other five tools prefer the direct API host. If neither
host is available, the extension sends no paid request.

Cancellation, a key change during a network probe, or enabling subscription
mode before submission stops the call. The timeout covers authentication,
probes, connection setup, and response download. Esc also cancels local
output saving.

**After submission, stopping Pi may not stop work or charges.** Tools never
retry automatically. Check usage and any returned job status before deciding
whether to repeat a request.

## Large results

The model sees up to **50 KiB or 2,000 lines**, whichever comes first. If
there is more, look for the path in the result. Pi’s `read` tool can continue
with line offsets and limits.

- The extension saves text in a private `pi-nano-gpt-web-*/output.txt` under
  the operating system’s temporary directory. Long lines are soft-wrapped;
  the file is not machine-readable JSON.
- Files remain after the session ends. Remove them when no longer needed.
- If saving fails, the preview and bounded billing details remain available.
  Don’t repeat a paid request just to recover a file.

The extension rejects responses over 10 MiB, deeper than 64 nested containers,
or above 100,000 JSON values and property names. It also bounds credential
redaction and stored metadata. Formatted output is limited to 16 MiB; the
result indicates when even the saved text is incomplete. These safeguards
limit local processing, not upstream billing.
