# NanoGPT for Pi

Use [NanoGPT](https://nano-gpt.com) models in the [Pi coding agent](https://github.com/earendil-works/pi-mono).
The extension discovers models, prices, and context limits automatically. Switch
between named API keys, choose an upstream provider, or use seven web tools
with any tool-capable model.

[Quick start](#quick-start) · [Commands](#commands) · [Documentation](#documentation) · [Troubleshooting](docs/troubleshooting.md)

## Quick start

You need Pi 1.1.0 or later, Node.js 22.19.0 or later, and a
[NanoGPT API key](https://nano-gpt.com/api). No build step or `npm install` is required.

```sh
pi install git:github.com/idrassi/pi-extension-nano-gpt
pi
```

If Pi is already running, use `/reload` instead of starting a second session.

1. Run `/login nano-gpt` in Pi. Name the key (for example, `Work`) and paste it at the key prompt.
2. Choose **Finish adding keys**, or add more keys and choose a default.
3. Run `/model`, search for `nano-gpt`, and select a model.

> [!IMPORTANT]
> **To prevent balance charges, set the key to “Subscription only” in
> [NanoGPT’s billing settings](https://docs.nano-gpt.com/api-reference/miscellaneous/billing-override#api-key-billing-settings).**
> In Pi, `/nano-gpt-subscription on` filters the catalogue and blocks separately
> billed web tools. It does **not** change the key’s billing policy.

Already using `nano-gpt.json` for inference? [Migrate your existing key](docs/api-keys.md#migrate-a-legacy-key).

## Commands

Run these in Pi. For an interactive picker, omit the arguments (for example, `/nano-gpt-keys`).

| Command | What it does |
| --- | --- |
| `/nano-gpt-keys use Work` | Switch to a [saved key](docs/api-keys.md#switch-keys) for this session. |
| `/nano-gpt-subscription on` | Use the [subscription catalogue](docs/billing.md#subscription-mode) and block paid web tools. |
| `/thinking max` | Use the model’s [highest supported reasoning effort](docs/models.md#thinking-levels). |
| `/nano-gpt-provider` | Compare [upstream providers](docs/models.md#pin-a-provider) by price and privacy. Pinning is pay-as-you-go. |
| `/nano-gpt-suffix fast` | Favor [faster routes](docs/models.md#let-nanogpt-pick) in standard mode. |
| `/nano-gpt-tier status` | Check the [service tier](docs/models.md#service-tiers) requested for this model. |
| `/nano-gpt-zdr status` | Check the active key’s [Zero Data Retention policy](docs/billing.md#zero-data-retention). Requires a management token. |

From a terminal, use `pi --nano-gpt-key Work` to start with a named key or
`pi --list-models nano-gpt` to see the current catalogue.

## Documentation

- **Setup** — [Installation and updates](docs/installation.md) · [Configuration files](docs/installation.md#configuration-files) · [API keys](docs/api-keys.md)
- **Inference** — [Models and routing](docs/models.md) · [Billing and privacy](docs/billing.md) · [Hosts and catalogue cache](docs/hosts.md)
- **Web tools** — [Choosing a tool and controlling costs](docs/web-tools.md) · [Arguments and examples](docs/web-reference.md)
- **Support** — [Troubleshooting](docs/troubleshooting.md) · [Development and testing](docs/development.md)

## License

[MIT](LICENSE)
