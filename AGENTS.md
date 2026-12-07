# AGENTS.md: installing Claude & Codex Chrome Bridge

You are an AI agent (Codex, Claude Code, or similar) asked to install this bridge for the user. Install it **globally** for every agent CLI found on the machine, then tell the user exactly what you did and the one step only they can do.

This file is for installing. For what the project does, see `README.md`.

## 1. Check the machine (read-only)

Run these and keep the answers:

```bash
uname -s                                   # must be Linux
node --version                             # must be v18 or newer
command -v codex && codex --version        # Codex CLI present?
command -v claude && claude --version      # Claude Code present?
ls -d ~/.config/google-chrome ~/.config/chromium ~/.config/BraveSoftware/Brave-Browser ~/.config/microsoft-edge 2>/dev/null
pwd                                        # this repo's absolute path
node scripts/doctor.js                     # shows what is already installed (exit 1 = something missing)
```

Stop and tell the user (do not install) if:

- the OS is not Linux: only Linux is supported for now;
- Node.js is missing or older than 18: they must install it first (do not install it yourself unless they ask);
- there is no Chrome-family browser profile in `~/.config`: they must install Chrome or Chromium and open it once;
- neither `codex` nor `claude` is installed: there is nothing to connect the browser to.

Also check where the repo lives. Its absolute path gets registered, so if it sits somewhere temporary (`/tmp`, a Downloads folder the user cleans), suggest a permanent place such as `~/claude-codex-chrome-bridge` before installing, and move it there if they agree.

## 2. Ask the user before installing (one message)

Unless they already told you, ask in one message:

1. **Approval mode.** May agents use the browser without asking each time? Explain that `approve` (the default) lets *every* Codex and Claude Code session, including unattended ones, act in their logged-in browser. The safer choices are `writes` (Codex asks before actions) or `prompt` (Codex asks before every call). With anything other than `approve`, Claude Code keeps its normal prompts.
2. **Only if Codex is installed:** should Codex get the tools in every session (`global`, the default) or only when started as `codex-chrome` (`wrapper`)?

If the user says "just install it" or "whatever you think", use `approve` + `global`.

## 3. Install

From the repo root:

```bash
CODEX_CHROME_APPROVAL=<approve|writes|prompt|auto> ./install.sh <global|wrapper>
```

The installer is safe to run again. It:

- writes `~/.config/<browser>/NativeMessagingHosts/com.codex.chrome_bridge.json` for every browser profile folder found;
- writes `host/native-host.sh` (the launcher Chrome runs, with the absolute path of `node`);
- **Codex, global:** backs up `~/.codex/config.toml` to `config.toml.bak-codex-chrome-<date>` and appends a `[mcp_servers.chrome]` table; restores the backup if Codex rejects the result;
- **Codex, wrapper:** writes `./codex-chrome` and links it as `~/.local/bin/codex-chrome`; the Codex config is not touched;
- **Claude Code:** registers the user-scope MCP server `chrome-bridge` (`claude mcp add -s user`). With `approve` it also backs up `~/.claude/settings.json` and adds `mcp__chrome-bridge` to `permissions.allow`.

Rules:

- Do not edit `~/.codex/config.toml` or `~/.claude/settings.json` by hand. Let the installer do it.
- Do not change the extension `key` in `extension/manifest.json`. The extension ID and the native host allow-list depend on it.
- Do not install npm packages. The project needs none.
- Do not run `test/e2e-chromium.js` unless the user asks. It starts a hidden Chromium and takes a few minutes.

If the installer fails, show the user the error and the backup path it printed. Do not retry with different flags without telling them.

## 4. Tell the user the manual step

An extension cannot be installed silently, so give the user these exact steps, with the real absolute path filled in:

1. Open `chrome://extensions` in the browser they use (Chrome, Chromium, Brave or Edge).
2. Turn on **Developer mode** (top right).
3. Click **Load unpacked** and choose `<repo path>/extension`.
4. Check that the extension ID is `mgdfbhejondfibiokaifcpbpceeffhmd`.
5. Pin the icon (puzzle-piece menu → pin "Claude & Codex Chrome Bridge").
6. Load it in **one browser only**.

Then wait for them to say it is done.

## 5. Verify

```bash
node scripts/doctor.js
```

Every line must start with ✔ and the last line must say the browser is connected. If something is ✘, follow the `→` hint under it. The usual causes:

- **socket missing:** the extension is not loaded, or the browser is closed;
- **native host missing for the browser in use:** that browser's profile folder did not exist when `install.sh` ran; run it again;
- **live check fails:** reload the extension in `chrome://extensions` and run the doctor again.

## 6. Final report to the user

Tell the user, briefly and concretely:

- **What was installed and where:** the native host manifest paths, the Codex config change (or the `codex-chrome` launcher), the Claude Code MCP server and permission rule, and every backup file path.
- **The approval mode they chose**, and how to change it: `CODEX_CHROME_APPROVAL=<mode> ./install.sh`.
- **How to use it:** start a **new** Codex or Claude Code session (old sessions do not see the tools), then ask for example "list my browser tabs". Mention that the toolbar icon shows how many agent sessions are connected.
- **What they will see:** each agent session works in its own window with a labeled pointer, and Chrome shows a yellow "started debugging this browser" bar while an agent controls a tab.
- **How to remove it:** `./uninstall.sh`, then remove the extension in `chrome://extensions`.
