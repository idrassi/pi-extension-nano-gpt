# Models and routing

[← Documentation](../README.md#documentation) · [Thinking](#thinking-levels) · [Routing](#routing-preferences) · [Tiers](#service-tiers) · [Output limits](#output-limits)

## Choose a model

Run `/model` in Pi and search for `nano-gpt`. To see the catalogue in a
terminal, run:

```sh
pi --list-models nano-gpt
```

You can also use an exact ID in Pi. These are examples; availability depends
on the [host](hosts.md) and [catalogue mode](billing.md#subscription-mode).

```text
/model nano-gpt/openai/gpt-5
/model nano-gpt/anthropic/claude-opus-4.6:thinking
```

The footer shows the current route, requested tier, and named key when set.
For example, `nano-gpt · :fast · tier priority · key Work` means NanoGPT picks
a fast route, Pi requests priority processing, and the session uses `Work`.

## Thinking levels

Open `/thinking` to see the levels available for the selected model. When a
model reports reasoning efforts, `/thinking max` chooses its highest supported
level. On a model that tops out at `xhigh`, for example, Pi sends `xhigh`.

The extension uses reported capabilities and recognizes reasoning variants
such as `:thinking` and o-series models. It maps `reasoning_efforts` to Pi’s
thinking levels, hides unsupported choices, and translates `off` to `none`.

For a startup default, merge the following into `~/.pi/agent/settings.json`.
The optional per-model entry uses the full Pi provider/model ID.

```json
{
  "defaultThinkingLevel": "max",
  "modelThinkingLevels": {
    "nano-gpt/openai/gpt-5": "medium"
  }
}
```

## Routing preferences

Select a NanoGPT model first. Choose **either** a provider pin or a routing
suffix. Setting either clears the other because NanoGPT rejects the
combination. Both commands are disabled in [subscription mode](billing.md#subscription-mode).

| Goal | Command |
| --- | --- |
| Compare providers and select one | `/nano-gpt-provider` |
| Let NanoGPT optimize for a preference | `/nano-gpt-suffix` |
| Return to automatic routing | `/nano-gpt-provider off` or `/nano-gpt-suffix off` |

Routes persist under `routing` in [`nano-gpt.json`](installation.md#configuration-files)
for the **exact model ID**. A preference for `vendor/model` does not apply
to `vendor/model:thinking`. Subscription mode leaves preferences saved but
doesn’t apply them.

### Pin a provider

> [!WARNING]
> Pinning a provider bypasses subscription coverage. NanoGPT bills at that
> provider’s pay-as-you-go price, including markup.

Run `/nano-gpt-provider` to compare live prices, cheapest first. If a provider
is listed, you can pin it directly, for example `/nano-gpt-provider deepinfra`.
The extension sends the pin in the `X-Provider` header.

The picker also shows route privacy: `ZDR`, `non-ZDR · no training`,
`non-ZDR · logs · training unknown`, `non-ZDR · logs + training`, or
`ZDR unknown`. These labels describe the route. To require ZDR, set the
[key’s policy](billing.md#zero-data-retention).

Pi verifies new pins against `GET /api/models/{encoded-model-id}/providers`
on each host listing the model. The model must support provider selection.
A website-only pin can move the model to the website host. If no host
advertises a saved pin, Pi blocks the model instead of silently rerouting it.
Choose another provider or run `/nano-gpt-provider off`.

### Let NanoGPT pick

For example, `/nano-gpt-suffix fast` favors the shortest estimated completion
time. Use `latency` instead if you care most about the first token.

| Suffix | Preference | Aliases |
| --- | --- | --- |
| `fast` | Best estimated total completion time | `speed` |
| `cheap` | Lowest combined base input and output price | `price`, `floor` |
| `throughput` | Most tokens per second | — |
| `latency` | Shortest time to first token | — |
| `tools` | Tool-capable route | — |
| `caching` | Cache-capable route | `cache`, `cached` |

[Routing suffixes](https://docs.nano-gpt.com/api-reference/miscellaneous/model-suffixes)
compose with thinking variants, such as `vendor/model:thinking:fast`.
Models without provider selection may ignore them. The `caching` suffix
alone does not enable [Claude prompt caching](billing.md#claude-prompt-caching).

## Service tiers

Use `/nano-gpt-tier` to open the picker or `/nano-gpt-tier status` to inspect
the current choice. Tiers work in both catalogue modes and apply to the next
request without a reload.

| Command | Request |
| --- | --- |
| `/nano-gpt-tier auto` | Clear the override and omit `service_tier`. This is the default. |
| `/nano-gpt-tier default` | Explicitly request standard processing. |
| `/nano-gpt-tier flex` | Request lower cost where supported; responses may take longer. |
| `/nano-gpt-tier priority` | Request faster processing at priority rates where supported. |

Pi saves the requested tier per exact model ID under `serviceTiers` in
`nano-gpt.json`. The [routed provider determines availability](https://docs.nano-gpt.com/api-reference/endpoint/chat-completion).
A pin may prevent a tier from taking effect, and priority can change routing.
The footer shows the **request**, not proof of the tier billed. Check
NanoGPT usage for the actual charge.

## Output limits

The model’s advertised maximum can exceed a particular
[route’s output limit](https://docs.nano-gpt.com/api-reference/miscellaneous/provider-selection#output-limits).
The extension starts with Pi’s normal budget and adjusts it only for a
specific rejection **before streaming starts**.

Recovery requires HTTP 400, code `unsupported_parameter` or
`model_parameter_incompatible`, and a parameter of `max_tokens`,
`max_completion_tokens`, or `max_output_tokens`.

1. Use the smaller ceiling in the error, if present. Otherwise check the
   catalogue or the pinned provider’s published limit.
2. If no smaller ceiling is available, halve the rejected value.
3. If a smaller budget still fails, an unmodified full catalogue default
   can be omitted so NanoGPT chooses. Explicit or context-limited budgets
   are never dropped or increased.

Recovery makes at most three retries on the same host. Only the budget
changes. The extension does not cache a route’s limit or replay a started
stream. See [Interrupted requests](hosts.md#interrupted-requests) for lost replies.

A full **context window** is a different error. The extension normalizes
upstream context-length errors so Pi can compact the conversation and retry.
