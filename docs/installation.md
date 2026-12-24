# Installation and configuration

[← Documentation](../README.md#documentation) · [Updates](#update-or-remove) · [Manual installation](#manual-installation) · [Configuration files](#configuration-files)

## Install with Pi

Use Pi 1.1.0 or later (`@earendil-works/pi-coding-agent`) and Node.js 22.19.0
or later. Pi loads the TypeScript source directly. This extension has no npm
dependencies or build step.

```sh
pi install git:github.com/idrassi/pi-extension-nano-gpt
```

Start Pi or run `/reload` in an existing session. Run `/login nano-gpt` to
[save an API key](api-keys.md), then `/model` to choose a NanoGPT model.
You don’t need to create a configuration file.

## Update or remove

Run these commands in your terminal, not in the Pi prompt.

| Task | Command |
| --- | --- |
| Check installed packages | `pi list` |
| Update this extension | `pi update git:github.com/idrassi/pi-extension-nano-gpt` |
| Update all Pi packages | `pi update --extensions` |
| Remove this extension | `pi remove git:github.com/idrassi/pi-extension-nano-gpt` |

Reload or restart Pi after changing packages. Removing the package does not
revoke a key on NanoGPT. To remove saved credentials from Pi, use
[`/logout` before uninstalling](api-keys.md#remove-keys).

## Manual installation

Choose **one** installation method. Loading a package and a local copy together
can register the same provider, tools, and commands twice.

### Load a working copy

For development, clone the repository and add its absolute path to the
`extensions` array in `~/.pi/agent/settings.json`. Keep any existing entries.

```sh
git clone https://github.com/idrassi/pi-extension-nano-gpt.git
```

```json
{
  "extensions": ["/absolute/path/to/pi-extension-nano-gpt"]
}
```

Restart Pi after editing the source if `/reload` does not pick up the change.

### Use the extensions directory

Pi discovers packages under `~/.pi/agent/extensions/` without a settings entry.
To copy just the runtime files, run this from the root of a clone:

```sh
mkdir -p ~/.pi/agent/extensions/nano-gpt
cp ./*.ts package.json ~/.pi/agent/extensions/nano-gpt/
```

Run `/reload`. Repeat the copy after pulling updates.

## Configuration files

Paths below are relative to `~/.pi/agent/`. If you set `PI_CODING_AGENT_DIR`,
use that directory instead.

| File | Purpose |
| --- | --- |
| `auth.json` | Pi stores [named inference keys](api-keys.md) here. Use `/login nano-gpt` or `/nano-gpt-keys`. |
| `nano-gpt.json` | Extension preferences and the optional [management token](billing.md#management-token). |
| `settings.json` | Pi settings, including extension paths and [thinking defaults](models.md#thinking-levels). |
| `models.json` | Optional Pi model overrides. Use `modelOverrides` for custom limits; don’t replace the NanoGPT API or base URL. |
| `nano-gpt-catalogue-*.json` | Generated [catalogue snapshots](hosts.md#catalogue-cache). Safe to regenerate. |

Prefer the commands for everyday changes. They apply immediately and save the
relevant setting. After editing `nano-gpt.json` by hand, run `/reload`.
This example limits the local catalogue and blocks paid web tools:

```json
{
  "apiHost": "auto",
  "subscriptionOnly": true
}
```

| Setting | Default | Change it with |
| --- | --- | --- |
| `apiHost` | `"auto"` | Edit the [host policy](hosts.md#choose-a-host). |
| `subscriptionOnly` | `false` | [`/nano-gpt-subscription`](billing.md#subscription-mode) |
| `routing` | No preferences | [`/nano-gpt-provider` or `/nano-gpt-suffix`](models.md#routing-preferences) |
| `serviceTiers` | Automatic | [`/nano-gpt-tier`](models.md#service-tiers) |
| `managementToken` | Unset | Set `NANO_GPT_MANAGEMENT_TOKEN` or [configure the token](billing.md#management-token). |

`subscriptionOnly` is a local setting, **not a spending limit**. See
[Prevent balance charges](billing.md#prevent-balance-charges).
