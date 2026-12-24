# Billing and privacy

[← Documentation](../README.md#documentation) · [Subscription mode](#subscription-mode) · [Cost estimates](#cost-estimates) · [Zero Data Retention](#zero-data-retention)

## Prevent balance charges

Two settings have different jobs. If you want to use only your subscription:

1. **On NanoGPT**, set each inference key you use to **Subscription only**
   in the [API key billing settings](https://docs.nano-gpt.com/api-reference/miscellaneous/billing-override#api-key-billing-settings).
   This is the setting that prevents charges to your balance.
2. **In Pi**, run `/nano-gpt-subscription on`. This narrows the model list
   and blocks all seven paid web tools.

Both [Chat Completions URLs](https://docs.nano-gpt.com/api-reference/endpoint/chat-completion)
use the same billing rules. A standard request can consume subscription
quota. A request to the subscription URL can still draw from your balance
if the key allows it and the request isn’t covered.

## Subscription mode

Run `/nano-gpt-subscription` for the current mode and picker, or switch directly:

| Behavior | `/nano-gpt-subscription off` (default) | `/nano-gpt-subscription on` |
| --- | --- | --- |
| Model list | Standard catalogue | Subscription models only |
| Chat base path | `/api/v1` | `/api/subscription/v1` |
| Provider pins and suffixes | Available | Ignored; commands blocked |
| Explicit Claude caching | Enabled for Claude | Not requested |
| Paid web tools | Allowed | Blocked, even with another provider’s model |
| Service tiers | Available | Available |

Pi saves the choice as `subscriptionOnly` in [`nano-gpt.json`](installation.md#configuration-files).
It is **not per key**. Switching [keys](api-keys.md#switch-keys) does not switch
catalogues or change the billing policy on either key.

The web tool restriction takes effect immediately. New chat requests wait for
fresh discovery. This also applies to models selected before the switch.
If your model isn’t in the new catalogue, use `/model` to choose another.
If subscription discovery fails, inference stays blocked; try `/reload`.
Changing modes cannot cancel charges for requests already sent.

The command only changes inference for models this extension registers.
Without a local catalogue it still saves the web tool restriction, but does
not reconfigure another extension’s provider.

## Cost estimates

Pi estimates token costs from the serving host’s model data. Check NanoGPT’s
usage records for actual charges, especially when using:

- **[Provider pins](models.md#pin-a-provider).** Explicit selection always
  uses pay-as-you-go pricing, including the provider’s markup.
- **[Service tiers](models.md#service-tiers).** Flex or priority pricing can
  differ from the catalogue’s base rate.
- **Long prompts.** Some routes charge different rates above an input-token
  threshold. For example, Haiku 5.5 can have higher rates above 100K input
  tokens, including cache reads. Pi uses reported tier prices when available
  and the base rate for any missing component.
- **[Web tools](web-tools.md#costs).** These are billed separately. Their
  reported costs are not included in Pi’s model-token estimate.

### Claude prompt caching

Many OpenAI, Gemini, and open-source routes cache automatically. Claude needs
explicit cache controls. A `:caching` suffix selects a cache-capable provider
but does not write a cache entry.

In standard mode the extension adds the following to Claude requests,
including `:thinking` variants:

```json
{ "promptCaching": { "enabled": true, "ttl": "5m" } }
```

NanoGPT places the cache breakpoints. A five-minute write costs 1.25× the
input rate; reads of a matching prefix typically cost 0.1×, with model-specific
exceptions. A one-hour write costs 2× and Pi’s usage parser would price it
as a five-minute write, so the extension does not request it.

A short prefix may not qualify. Check `cache_read_input_tokens` or Pi’s
cache-read usage to verify hits. A write without a later read costs more
than uncached input.

**Explicit Claude caching bypasses subscription coverage.** Subscription
mode omits the helper.

## Zero Data Retention

Zero Data Retention (ZDR) is a **server-side policy on the active inference
key**. Changes take effect immediately for every client using that key,
not just the current Pi session. You need a [management token](#management-token)
even to check status.

| Command | Effect |
| --- | --- |
| `/nano-gpt-zdr status` | Read the active key’s live policy and key ID. |
| `/nano-gpt-zdr` | Show the policy and open the picker. |
| `/nano-gpt-zdr on` | Require ZDR routes, including pinned providers and fallbacks. |
| `/nano-gpt-zdr off` | Restore Anonymized routing. Team minimums still apply. |

If no route qualifies, NanoGPT returns `zdr_provider_required`. A status of
`UNSET` means the legacy account default applies. Classifications reflect
[provider commitments](https://nano-gpt.com/blog/zero-data-retention-routing-controls),
not an independent audit. **Inference ZDR does not cover web tools.**

### Management token

Create a token with `api_keys:write` under [NanoGPT Settings → Security](https://nano-gpt.com/settings#management-api-tokens).
This scope also allows key creation, updates, and revocation. Protect the
token separately from your inference keys.

Set `NANO_GPT_MANAGEMENT_TOKEN` in Pi’s environment, or add `managementToken`
to `~/.pi/agent/nano-gpt.json`:

```json
{ "managementToken": "REPLACE_WITH_YOUR_MANAGEMENT_TOKEN" }
```

The environment variable takes precedence. The extension does not copy the
file token to the environment. Switching inference keys does not switch tokens;
the token must have access to the selected key.

### How an update works

The command resolves the [current NanoGPT key](api-keys.md#resolution-order)
even if a different provider’s model is active. It looks up the key ID via
`GET /api/v1/usage`, then reads or updates that ID through the
[Management API](https://docs.nano-gpt.com/api-reference/management-api).
Both calls use `https://nano-gpt.com` regardless of `apiHost`. They use
separate credentials and do not follow redirects.

If the inference key changes while the command reads the policy or waits
for input, it stops before sending an update. Run the command again for
the new key. A change already submitted still applies to the original key.
