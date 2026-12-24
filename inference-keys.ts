import type { ApiKeyAuth, ApiKeyCredential, Credential, Provider } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

const PROVIDER = "nano-gpt";
const SELECTION = "nano-gpt-key";
const COMMAND = "nano-gpt-keys";
const MENU = new Map([
  ["Add key", "add"], ["List keys", "list"], ["Rename key", "rename"], ["Delete key", "delete"],
  ["Set default", "default"], ["Reset session to default", "reset"],
]);
const ACTIONS = ["use", ...MENU.values()];

// Pi has one credential per provider. Keep the original Pi key in its normal
// slot (including !command/$VAR resolution). Exactly one entry refers to that
// slot by omitting its key. Other keys are literals, NOT provider env values.
// Order determines the default; sessions only store the stable id.
interface KeyEntry { id: string; name: string; key?: string }
interface NanoCredential extends ApiKeyCredential { nanoGptKeys?: KeyEntry[] }

export interface KeyStore {
  read(): Credential | undefined;
  save(provider: Provider, credential: NanoCredential | undefined, before: Credential | undefined): Promise<void>;
}

// ModelRegistry exposes request auth, not credential mutations. For edits from
// the command use Pi's public login/logout writer, with the normal auth.json
// lock, merge and permissions. Never rewrite the file or touch other entries.
export function piKeyStore(directory: string): KeyStore {
  const authPath = join(directory, "auth.json");
  return {
    read() {
      try {
        const data = JSON.parse(readFileSync(authPath, "utf8").replace(/^\uFEFF/, ""));
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new Error();
        return data[PROVIDER];
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw new KeyError("Cannot read Pi's auth.json. Check its permissions and JSON syntax.");
      }
    },
    async save(provider, credential, before) {
      const { ModelRuntime } = await import("@earendil-works/pi-coding-agent");
      const writer = await ModelRuntime.create({ authPath, modelsPath: null, refreshOnCreate: false, allowModelNetwork: false });
      try {
        // Loading the SDK and initializing the writer can take long enough
        // for another session to complete an edit.
        checkUnchanged(this, before);
        if (!credential) {
          await writer.logout(PROVIDER);
          return;
        }
        writer.registerNativeProvider({
          ...provider,
          auth: { apiKey: { ...provider.auth.apiKey!, login: async () => credential } },
        });
        await writer.login(PROVIDER, "api_key", {
          prompt: async () => { throw new Error("Unexpected credential prompt"); }, notify() {},
        });
      } finally {
        // Pi added ModelRuntime.dispose after 1.10.
        if ("dispose" in writer && typeof writer.dispose === "function") await writer.dispose();
      }
    },
  };
}

class KeyError extends Error {}

function checkUnchanged(store: KeyStore, before: Credential | undefined) {
  if (!isDeepStrictEqual(store.read(), before)) {
    throw new KeyError("NanoGPT credentials changed during setup. Please try again.");
  }
}

function validName(name: string): boolean {
  return typeof name === "string" && name === name.trim() && /^[\p{L}\p{N}][\p{L}\p{N} ._-]{0,47}$/u.test(name)
    && !/^sk[-_]/i.test(name);
}

function usable(key: unknown): key is string {
  return typeof key === "string" && /^[\x21-\x7e]+$/.test(key) && !/^REPLACE_WITH/i.test(key);
}

function literal(key: unknown): key is string {
  return usable(key) && !key.startsWith("!") && !key.includes("$");
}

function findName(keys: KeyEntry[], name: string) {
  return keys.find((entry) => entry.name.toLowerCase() === name.toLowerCase());
}

function entries(credential: Credential | undefined): KeyEntry[] {
  if (credential === undefined) return [];
  const invalid = new KeyError("Invalid NanoGPT credential in auth.json. Check it before editing keys.");
  if (credential?.type !== "api_key") throw invalid;
  const keys = (credential as NanoCredential).nanoGptKeys;
  if (keys === undefined) {
    if (!credential.key) throw invalid;
    return [{ name: "login", id: "login" }];
  }
  if (!Array.isArray(keys) || keys.filter((k) => k?.key === undefined).length !== 1) throw invalid;
  const ids = new Set<string>();
  const names = new Set<string>();
  for (const k of keys) {
    if (!k || !validName(k.name) || names.has(k.name.toLowerCase())) throw invalid;
    if (typeof k.id !== "string" || !/^(?:login|[0-9a-f-]{36})$/.test(k.id) || ids.has(k.id)) throw invalid;
    if (k.key !== undefined && !literal(k.key)) throw invalid;
    ids.add(k.id);
    names.add(k.name.toLowerCase());
  }
  return keys;
}

function pack(previous: Credential | undefined, keys: KeyEntry[]): NanoCredential {
  const base = previous?.type === "api_key" ? previous : undefined;
  // On first add or deletion of the original key, move one remaining literal
  // into Pi's slot. Never re-save a resolved !command as a literal secret.
  if (!keys.some((k) => k.key === undefined)) {
    const [{ id, name, key }, ...rest] = keys;
    return { ...base, type: "api_key", key, nanoGptKeys: [{ id, name }, ...rest] };
  }
  if (!base?.key) throw new KeyError("Missing NanoGPT key in auth.json.");
  return { ...base, nanoGptKeys: keys };
}

function checkName(keys: KeyEntry[], name: string, except?: KeyEntry) {
  if (!validName(name)) throw new KeyError("Use a short name (1–48 letters, numbers, spaces, dots, - or _), not an API key.");
  const existing = findName(keys, name);
  if (existing && existing !== except) throw new KeyError("That NanoGPT key name is already in use.");
}

function add(keys: KeyEntry[], name: string, key: string) {
  if (!literal(key)) throw new KeyError("Enter a non-empty, literal NanoGPT API key, not a placeholder, variable or command.");
  keys.push({ id: randomUUID(), name, key });
}

// Avoid the main editor, command history and terminal echo. RPC clients own
// their input dialog; the native /login flow uses Pi's secret prompt instead.
async function promptKey(ctx: ExtensionContext) {
  const title = "NanoGPT API key";
  if (ctx.mode !== "tui") return ctx.ui.input(title);
  const { Input, truncateToWidth } = await import("@earendil-works/pi-tui");
  return ctx.ui.custom<string | undefined>((tui, theme, _bindings, done) => {
    const input = new Input();
    input.onSubmit = (value) => done(value);
    input.onEscape = () => done(undefined);
    return {
      get focused() { return input.focused; },
      set focused(value) { input.focused = value; },
      render(width) {
        return [truncateToWidth(theme.fg("accent", `${title} · Enter to save, Esc to cancel`), width),
          truncateToWidth(`> ${"•".repeat(input.getValue().length)}`, width)];
      },
      handleInput(data) { input.handleInput(data); tui.requestRender(); },
      invalidate() { input.invalidate(); },
    };
  });
}

export function createInferenceKeys(pi: ExtensionAPI, store: KeyStore, legacyKey: () => string | undefined,
  ensureCatalogue: (signal?: AbortSignal) => Promise<void>, updateStatus: (ctx: ExtensionContext) => void) {
  let selected: string | undefined;
  let registry: ExtensionContext["modelRegistry"] | undefined;

  function runtimeOverride() {
    return registry?.getProviderAuthStatus?.(PROVIDER)?.source === "runtime";
  }

  // The deprecated config key is read-only compatibility for users who
  // haven't migrated. It is never an entry, a selection, or part of a login.
  function ambient(env: string | undefined) {
    const key = env || legacyKey();
    if (!usable(key)) return undefined;
    return { auth: { apiKey: key }, source: env ? "NANO_GPT_API_KEY" : "legacy key (deprecated)" };
  }

  const auth: ApiKeyAuth = {
    name: "Nano-GPT named API keys",
    async login({ prompt, signal }) {
      signal.throwIfAborted();
      const before = store.read();
      const keys = [...entries(before)];
      while (true) {
        const name = (await prompt({ type: "text", message: "Name for a new NanoGPT key", placeholder: "work" })).trim();
        signal.throwIfAborted();
        checkName(keys, name);
        const key = (await prompt({ type: "secret", message: `NanoGPT API key for ${name}` })).trim();
        signal.throwIfAborted();
        add(keys, name, key);
        const action = await prompt({ type: "select", message: "NanoGPT API keys", options: [
          { id: "done", label: "Finish adding keys" }, { id: "add", label: "Add another key" },
        ] });
        signal.throwIfAborted();
        if (action === "done") break;
        if (action !== "add") throw new Error("Login cancelled");
      }
      if (keys.length > 1) {
        const id = await prompt({ type: "select", message: "Default key for sessions without a selection",
          options: keys.map((k) => ({ id: k.id, label: k.name })) });
        signal.throwIfAborted();
        const index = keys.findIndex((k) => k.id === id);
        if (index < 0) throw new Error("Login cancelled");
        keys.unshift(...keys.splice(index, 1));
      }
      await ensureCatalogue(signal);
      signal.throwIfAborted();
      checkUnchanged(store, before);
      return pack(before, keys);
    },
    async resolve({ credential, ctx, signal }) {
      signal.throwIfAborted();
      if (credential) {
        if (!("nanoGptKeys" in credential)) {
          // Pi supplies overrides as plain credentials even when a collection
          // is stored. Don't let a plain legacy login replace a missing pin.
          if (selected && selected !== "login" && !runtimeOverride()) {
            const stored = store.read();
            if (stored?.type !== "api_key" || !("nanoGptKeys" in stored)) return undefined;
          }
          const key = credential.key?.trim();
          return usable(key) ? { auth: { apiKey: key }, env: credential.env, source: "stored credential" } : undefined;
        }
        let keys;
        try { keys = entries(credential); } catch { return undefined; }
        const entry = selected ? keys.find((k) => k.id === selected) : keys[0];
        if (!entry) return undefined;
        const key = entry.key ?? credential.key?.trim();
        return usable(key) ? { auth: { apiKey: key }, env: credential.env, source: `NanoGPT: ${entry.name}` } : undefined;
      }
      if (selected) return undefined;
      const env = (await ctx.env("NANO_GPT_API_KEY"))?.trim();
      signal.throwIfAborted();
      return ambient(env);
    },
  };

  function fallback() {
    // Without Pi's resolver, never bypass a selection or a saved login
    // by sending a different (possibly pre-migration) key.
    if (selected || store.read()) return undefined;
    return ambient(process.env.NANO_GPT_API_KEY?.trim())?.auth.apiKey;
  }

  function label() {
    if (runtimeOverride()) return "runtime override";
    try {
      const keys = entries(store.read());
      return selected ? keys.find((k) => k.id === selected)?.name ?? "(unavailable)" : keys[0]?.name;
    } catch { return "(unavailable)"; }
  }

  function ambientLabel() {
    return ambient(process.env.NANO_GPT_API_KEY?.trim())?.source ?? "none";
  }

  function choose(id: string | undefined) {
    pi.appendEntry(SELECTION, { id: id ?? null });
    selected = id;
  }

  function restore(ctx: ExtensionContext, startup = false) {
    registry = ctx.modelRegistry;
    const last = ctx.sessionManager?.getBranch().findLast((e) => e.type === "custom" && e.customType === SELECTION);
    const id = last?.type === "custom" ? (last.data as { id?: unknown })?.id : undefined;
    selected = typeof id === "string" && id ? id : undefined;
    const flag = startup && pi.getFlag?.(SELECTION);
    if (typeof flag === "string" && flag.trim()) {
      // Persist even a missing selection: reloading must not silently start
      // spending on the default. Never save a user-supplied flag value.
      let key;
      try { key = findName(entries(store.read()), flag.trim()); } catch { /* fail closed on unreadable keys too */ }
      choose(key?.id ?? "missing");
    }
    if (ctx.hasUI && selected && label() === "(unavailable)") {
      ctx.ui.notify(`[nano-gpt] Selected key unavailable. Use /${COMMAND} to choose another key or reset.`, "warning");
    }
  }

  pi.registerFlag?.(SELECTION, { type: "string", description: "NanoGPT key name for this session (not the API key)" });
  pi.on("session_tree", (_event, ctx) => { restore(ctx); updateStatus(ctx); });
  pi.registerCommand(COMMAND, {
    description: `Choose this session's NanoGPT key or manage saved keys: ${ACTIONS.join("|")}`,
    getArgumentCompletions(prefix) {
      let values = ACTIONS;
      const match = /^(use|rename|delete|default) /i.exec(prefix);
      if (match) {
        try { values = entries(store.read()).map((k) => `${match[1]} ${k.name}`); } catch { return null; }
      }
      return values.filter((v) => v.toLowerCase().startsWith(prefix.toLowerCase())).map((v) => ({ value: v, label: v }));
    },
    async handler(args, ctx) {
      const notify = (message: string) => ctx.ui.notify(`[nano-gpt] ${message}`, "info");
      try {
        const before = store.read();
        const keys = entries(before).map((k) => ({ ...k }));
        const names = keys.map((k, i) => k.name + (i === 0 ? " (default)" : ""));
        const current = label() ?? ambientLabel();
        const defaultName = () => keys[0]?.name ?? ambientLabel();
        let [action, name = ""] = args.trim().split(/\s+(.*)/s, 2);
        action = action.toLowerCase();
        let deletingPin = false;
        if (!action && ctx.hasUI) {
          const choices = names.map((name) => `Use ${name}`);
          const choice = await ctx.ui.select(`NanoGPT · active: ${current}`, [...choices, ...MENU.keys()]);
          if (!choice) return;
          action = MENU.get(choice) ?? "use";
          if (action === "use") name = keys[choices.indexOf(choice)].name;
        }
        if (!action || action === "list") {
          notify(`Active: ${current}. Saved keys: ${names.join(", ") || "none"}. /${COMMAND} ${ACTIONS.join("|")}`);
          return;
        }
        if (!ACTIONS.includes(action) || (name && (action === "reset" || action === "add"))) {
          throw new KeyError(`Usage: /${COMMAND} ${ACTIONS.join("|")}. Enter secrets only at the prompt.`);
        }
        if (!ctx.hasUI && action !== "reset" && (action !== "use" || !name)) {
          throw new KeyError("This action requires an interactive session.");
        }
        const provider = ctx.modelRegistry.getProvider(PROVIDER);
        if (!provider || provider.auth?.apiKey?.login !== auth.login) {
          throw new KeyError("NanoGPT inference is managed by another provider.");
        }
        if (action === "add") {
          const newName = (await ctx.ui.input("Name for the new NanoGPT key", "work"))?.trim();
          if (newName === undefined) return;
          checkName(keys, newName);
          const key = await promptKey(ctx);
          if (key === undefined) return;
          add(keys, newName, key.trim());
        } else if (action === "reset") {
          choose(undefined);
        } else {
          if (!keys.length) throw new KeyError(`No saved keys. Run /login nano-gpt or /${COMMAND} add.`);
          const target = name || await ctx.ui.select(`NanoGPT · ${action} key`, keys.map((k) => k.name));
          if (!target) return;
          const entry = findName(keys, target);
          if (!entry) throw new KeyError(`Unknown key name. Run /${COMMAND} list.`);
          if (action === "use") {
            if (runtimeOverride()) throw new KeyError("Pi's runtime API key overrides stored keys. Remove the override to switch.");
            checkUnchanged(store, before);
            choose(entry.id);
          } else if (action === "rename") {
            const newName = (await ctx.ui.input(`New name for ${entry.name}`))?.trim();
            if (newName === undefined) return;
            checkName(keys, newName, entry);
            entry.name = newName;
          } else if (action === "default") {
            keys.unshift(...keys.splice(keys.indexOf(entry), 1));
          } else if (action === "delete") {
            deletingPin = selected === entry.id;
            keys.splice(keys.indexOf(entry), 1);
            if (!await ctx.ui.confirm(`Delete ${entry.name} from Pi?`,
              `This does not revoke the key on NanoGPT. Default after deletion: ${defaultName()}.` +
              (deletingPin ? " This session will return to the default." : ""))) return;
          }
        }
        const sessionOnly = action === "use" || action === "reset";
        if (!sessionOnly) {
          checkUnchanged(store, before);
          await store.save(provider, keys.length ? pack(before, keys) : undefined, before);
          if (deletingPin) choose(undefined);
          if (keys.length) await ensureCatalogue();
        }
        // Update Pi's availability snapshot after edits or recovery from a
        // missing pin. An ordinary switch needs no refresh or registration.
        if (!sessionOnly || ctx.modelRegistry.getProviderAuthStatus?.(PROVIDER)?.configured === false) {
          await ctx.modelRegistry.refresh({ providers: [PROVIDER], allowNetwork: false });
        }
        updateStatus(ctx);
        notify(`Session key: ${label() ?? ambientLabel()}. Default: ${defaultName()}.`);
      } catch (err) {
        ctx.ui.notify(`[nano-gpt] ${err instanceof KeyError ? err.message : "Could not manage NanoGPT keys. Check Pi authentication and try again."}`, "error");
      }
    },
  });
  return { auth, fallback, restore, label };
}
