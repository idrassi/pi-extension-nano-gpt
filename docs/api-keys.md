# API keys

[← Documentation](../README.md#documentation) · [Switch keys](#switch-keys) · [Migration](#migrate-a-legacy-key) · [Resolution order](#resolution-order)

## Add a key

1. Get an [inference key from NanoGPT](https://nano-gpt.com/api).
2. Run `/login nano-gpt` in Pi, or choose **API key → Nano-GPT** in `/login`.
3. Enter a name like `Work`, then paste the secret at the API key prompt.
4. Choose **Add another key** or **Finish adding keys**. If you have several
   keys, choose the default for sessions without an explicit selection.

Running `/login` again adds keys without replacing earlier ones. Cancelling
before you finish discards the new entries. No reload is needed.

Names are case-insensitive and unique. Use 1–48 letters, numbers, spaces,
dots, hyphens, or underscores. Start with a letter or number. Names starting
with `sk-` or `sk_` are rejected.

> [!CAUTION]
> Names appear in the UI and completions. Never use a secret as a name or
> pass it on the command line. `/nano-gpt-keys add` masks key entry in Pi’s
> terminal. Pi’s login dialog and RPC clients control their own input display
> and may show pasted text.

## Switch keys

Start a session with a saved **name**:

```sh
pi --nano-gpt-key Work
```

Inside Pi, open `/nano-gpt-keys` or use a command directly:

| Command | Effect |
| --- | --- |
| `/nano-gpt-keys list` | Show the active key, saved names, and default. |
| `/nano-gpt-keys use Work` | Use `Work` from the next request in this session. |
| `/nano-gpt-keys reset` | Stop using a fixed key and follow the default again. |
| `/nano-gpt-keys add` | Prompt for a new name and secret. |
| `/nano-gpt-keys rename Work` | Rename the key without breaking existing selections. |
| `/nano-gpt-keys default Work` | Change the default for sessions that follow it. |
| `/nano-gpt-keys delete Work` | Confirm removal of one saved key from Pi. |

**Session or default?** If you normally use `Personal` but need `Work` for
one project, use `use Work`. Other sessions stay on `Personal`. Use
`default Work` only if you want all sessions following the default to switch.

Pi shows the selected name in the footer while a NanoGPT model is active.
The selection follows the session branch across `/reload` and `/resume`.
Only the key ID is stored in the branch, not the secret.

Chat, [web tools](web-tools.md), and [ZDR commands](billing.md#zero-data-retention)
use the same active inference key. Switching keys does not change requests
already sent, the local subscription mode, or your management token.

## Remove keys

- Deleting the default promotes the next saved key. Deleting the selected
  key in this session returns it to the default after confirmation.
- If another session removes your selected key, new requests stop rather
  than charge another account. Choose another key or run `/nano-gpt-keys reset`.
- **`/logout` → Nano-GPT removes all NanoGPT keys saved in Pi.** It does
  not clear environment variables or legacy configuration.

Removing a key locally does not revoke it. Revoke compromised or unused keys
on [NanoGPT](https://nano-gpt.com/api).

## Migrate a legacy key

Inference keys in `nano-gpt.json` are **deprecated**. The extension can still
read an existing single key during migration, but it won’t offer that key in
the picker, completions, or startup flag.

1. Run `/login nano-gpt` and save the existing key under a name.
2. Check `/nano-gpt-keys list`. If needed, choose the name with `/nano-gpt-keys use Work`.
3. Remove only the old key field from `~/.pi/agent/nano-gpt.json`. Keep
   `managementToken`, routing, and other preferences. If the file contains
   only a bare JSON string, you can remove that file.

The old field may be called `apiKey`, `api_key`, `nanoGptApiKey`,
`nano_gpt_api_key`, or `key`. Pi does not delete it automatically. A leftover
key can become active again after logout.

An older **Pi login** is different: it already lives in `auth.json`. It
appears as `login` and can be renamed with `/nano-gpt-keys rename login`.

## Resolution order

Pi uses the first applicable credential:

1. A Pi runtime override, such as `--api-key`.
2. The session selection from `--nano-gpt-key` or `/nano-gpt-keys use`.
3. The default key saved in Pi.
4. `NANO_GPT_API_KEY`, for example in a non-interactive environment.
5. An existing legacy key, only during migration.

Remove a runtime override before switching named keys. A missing selection
or failed stored credential stops the request instead of silently trying
another account.

Pi stores the named keys together under `nano-gpt` in
`~/.pi/agent/auth.json`. Keep [configuration files](installation.md#configuration-files)
containing secrets private. The extension does not export stored or legacy
keys to subprocesses. A variable you export yourself can still be inherited.
