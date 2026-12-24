# Troubleshooting

[← Documentation](../README.md#documentation) · [Setup](#setup-and-keys) · [Models](#models-and-routing) · [Network](#network-and-delivery) · [Billing](#billing-and-web-tools)

> [!WARNING]
> **If a reply was interrupted or a paid job timed out, check NanoGPT usage
> before trying again.** A missing response does not mean the request was free.

## Setup and keys

### NanoGPT is missing from Pi

1. For a package install, run `pi list` in a terminal. Check that the
   [extension is installed](installation.md#install-with-pi) only once.
2. Restart Pi or run `/reload`. Check startup messages for a configuration
   or extension loading error.
3. Run `/login nano-gpt`, then `/model` and search for `nano-gpt`.

You don’t need an existing environment variable or config file to log in.
If another extension manages the same provider, choose one provider setup.

### The selected key is unavailable

Run `/nano-gpt-keys list`. Select an existing name with `/nano-gpt-keys use Work`
or run `/nano-gpt-keys reset` to follow the default. Recreating a deleted key
with the same name does not restore the old session selection.

If switching has no effect, check for a Pi runtime override such as
`--api-key`. For authentication errors, verify the active credential on
NanoGPT and review the [resolution order](api-keys.md#resolution-order).

### Pi warns about a deprecated key or invalid JSON

[Migrate the old inference key](api-keys.md#migrate-a-legacy-key). Don’t delete
your routing, billing, or management settings. For a file error, check JSON
syntax and permissions in the [active Pi directory](installation.md#configuration-files).
Never paste the contents of `auth.json` into a support request.

## Models and routing

### A model is missing or unavailable after a switch

Run `/reload`, allow the [catalogue refresh](hosts.md#catalogue-cache) to
finish, then reopen `/model`. Check `pi --list-models nano-gpt` in a terminal.
A fixed host, subscription mode, or a paused listing may limit availability.
After a mode change, choose a model listed in the new catalogue.

### Saved provider unavailable

The extension won’t silently replace a [pinned provider](models.md#pin-a-provider).
In standard mode, run `/nano-gpt-provider` to choose a verified provider or
`/nano-gpt-provider off` to restore automatic routing. If you restricted
`apiHost`, check whether the other host lists that provider.

### No route satisfies ZDR

For `zdr_provider_required`, check `/nano-gpt-zdr status`. Choose a
ZDR-eligible model or provider, or clear an incompatible provider pin.
Team minimums can still require ZDR. For a management API error, verify
the [token scope and account](billing.md#management-token).

## Network and delivery

| Symptom | What to check |
| --- | --- |
| Neither host connects | Check DNS and network access. IPv6-only networks may require DNS64/NAT64 or a proxy with IPv4 access. Switching to `website` alone won’t fix IPv4 reachability. |
| HTTP 413 | Reduce the request size or use [the direct host](hosts.md#choose-a-host) if it offers the model. |
| Output budget rejected | Check [route-specific limits](models.md#output-limits). A lower explicit output cap may be necessary. |
| `UND_ERR_SOCKET` or `other side closed` | Pi [retries the chat turn](hosts.md#interrupted-requests) automatically. If it stops, check `retry.enabled` and `retry.maxRetries` in Pi’s `settings.json`. |
| Billing is uncertain | Pi won’t retry this lost reply automatically. Check usage before resubmitting. |

## Billing and web tools

- **Unexpected balance charge:** check the active key’s [server-side billing
  policy](billing.md#prevent-balance-charges). Review provider pins, Claude
  caching, service tiers, and separately billed web requests.
- **Paid web tools blocked:** `/nano-gpt-subscription on` blocks them even
  with another provider’s model. Run `/nano-gpt-subscription off` only if
  you accept paid requests and want the standard model catalogue.
- **Truncated result:** read the [saved text file](web-tools.md#large-results)
  at the path in the result. Do not repeat a paid call to recover a missing file.
- **Pending map or crawl:** check the [job status guidance](web-reference.md#firecrawl-limits).
  The extension does not poll or resume jobs.

## Report a problem

If the issue persists, [open an issue](https://github.com/idrassi/pi-extension-nano-gpt/issues)
with your Pi and Node.js versions, the model ID, catalogue mode, host policy,
steps to reproduce, and the redacted error. Remove keys, tokens, private URLs,
and sensitive prompt or tool output.
