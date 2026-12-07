# Claude & Codex Chrome Bridge

Let **Claude Code** and **OpenAI Codex** drive your real Chrome: every tab and every window, several agents at the same time, each with its own visible pointer.

![Claude and Codex working in two windows at once](docs/demo.gif)

> Independent open-source project. Not affiliated with Anthropic or OpenAI.

## What it does

- **Full browser control.** Agents can open, read, click, type, scroll, drag, upload files, fill forms, answer `alert`/`confirm` dialogs, run JavaScript, read console and network logs, send raw DevTools commands, and call any `chrome.*` extension API (cookies, history, bookmarks, downloads, windows…).
- **All your tabs.** Agents can list every tab in every window and work inside your existing tabs, in the background, without switching your view.
- **Many agents, few windows.** Agents share agent windows, each session in its own colored, labeled tab group, so many agents mean many tabs, not a pile of windows. A session opens a separate window only when it must drive several tabs at the very same moment.
- **Visible and smooth.** In the window you are looking at, a labeled pointer (orange for Claude, green for Codex) glides to each target, with a click ripple and a glowing frame around the page.
- **Session list.** The toolbar icon shows how many agent sessions are connected. Click it to see each one (working now, idle, or not using the browser), what it did last, and jump to its window.
- **Text or images, your choice.** In the popup, pick how agents read pages: **DOM → Markdown** (default, cheapest) or **Images**. In Images mode every page read also shows the agent a screenshot, and every action saves one to `~/Pictures/chrome-bridge/<session>/`. Agents can always use either tool when they need it.
- **Light on tokens.** Text tools (`read_page`, `get_text`) come first, results are compact, and screenshots can zoom into a region. Codex loads the tools on demand (measured: +29 input tokens per session).

| Two agents, two windows | The toolbar popup | The pointer |
|---|---|---|
| ![two agents](docs/two-agents.png) | ![popup](docs/popup.png) | ![pointer](docs/pointer.png) |

## How it works

```mermaid
flowchart LR
  A[Codex session] -- MCP over stdio --> M1[host/mcp-server.js]
  B[Claude Code session] -- MCP over stdio --> M2[host/mcp-server.js]
  M1 -- unix socket --> H[host/native-host.js<br/>one hub per browser]
  M2 -- unix socket --> H
  H -- native messaging --> E[Chrome extension]
  E -- chrome.debugger + scripting --> T[Your tabs and windows]
```

- The **extension** does the work inside Chrome (DevTools protocol for real mouse and keyboard input and screenshots, injected scripts for reading pages).
- Chrome starts the **native host** for the extension. It is a small hub that any number of agent sessions connect to through a private unix socket (`/run/user/$UID/codex-chrome-bridge.sock`, mode 0600). No TCP port is opened.
- Every agent session starts its own **MCP server** (stdio), which Codex and Claude Code launch automatically.

## Requirements

- Linux (tested on Kali Linux with Chromium 144 and Google Chrome 155, X11)
- Node.js 18 or newer
- Google Chrome, Chromium, Brave or Microsoft Edge
- [Codex CLI](https://github.com/openai/codex) and/or [Claude Code](https://docs.anthropic.com/en/docs/claude-code) (either one or both)

No npm packages. Everything runs on Node.js built-ins.

## Install

### Option A: let your AI agent install it

Clone the repo, open Codex or Claude Code inside the folder, and say:

> Install this bridge globally by following AGENTS.md.

The agent checks what you have (Codex, Claude Code, which browsers), asks you one or two questions, installs everything, and tells you the single step only you can do (loading the extension).

### Option B: install it yourself

```bash
git clone https://github.com/orgadnoam85/Claude-Codex-Chrome-Bridge.git ~/claude-codex-chrome-bridge
cd ~/claude-codex-chrome-bridge
./install.sh
```

`install.sh` does the following:

1. writes the native host manifest for every Chrome-family browser it finds in `~/.config`
2. if Codex is installed: adds `[mcp_servers.chrome]` to `~/.codex/config.toml` (after making a backup)
3. if Claude Code is installed: registers the user-scope MCP server `chrome-bridge`, and adds `mcp__chrome-bridge` to `permissions.allow` in `~/.claude/settings.json` (after making a backup)

Then load the extension. Chrome only lets a person do this:

1. Open `chrome://extensions` and turn on **Developer mode** (top right).
2. Click **Load unpacked** and choose the `extension` folder of this repo.
3. Check that the ID is `mgdfbhejondfibiokaifcpbpceeffhmd`. Pin the icon from the puzzle-piece menu.

Load it in **one browser only**, because all browsers would share one connection.

Check that everything works:

```bash
node scripts/doctor.js
```

```
✔ node 22.22.0
✔ native host for chromium: ok
✔ Codex: MCP server "chrome" registered
✔ Claude Code: MCP server "chrome-bridge" registered
✔ browser hub socket /run/user/1000/codex-chrome-bridge.sock
✔ live check: Connected to Chrome 144.0.0.0 (extension v1.1.0). 3 windows, 4 tabs. …
Everything is installed and the browser is connected.
```

The repo folder must stay where it is, because its absolute path is registered. If you move it, run `./install.sh` again.

### Choosing how much to trust the agents

By default (`approve`) agents use the browser tools without asking each time. That is what makes them useful for long tasks, but it also means **any** Codex or Claude Code session, including unattended ones, can act in your logged-in browser.

```bash
CODEX_CHROME_APPROVAL=approve ./install.sh   # default: no prompts (Codex and Claude Code)
CODEX_CHROME_APPROVAL=writes  ./install.sh   # Codex asks before actions, reads are free
CODEX_CHROME_APPROVAL=prompt  ./install.sh   # Codex asks before every browser call
./install.sh wrapper                          # Codex gets the tools only when started as `codex-chrome`
```

With any mode other than `approve`, Claude Code keeps its normal permission prompts.

## Use it

Start a **new** Codex or Claude Code session (sessions started before the install do not see the tools) and ask in plain language:

- "List my browser tabs."
- "Find my GitHub tab and tell me what the open pull request says."
- "Open the staging site, sign up with a test user, and tell me if the welcome email page loads."
- "In my YouTube tab, pause the video."
- "Open three product pages in parallel and compare their prices."

In Codex the tools are named `chrome.*`. In Claude Code they are named `mcp__chrome-bridge__*`.

### Several agents at once

- A session's first tab goes into an **agent window that already exists** (opened by any agent), as a new tab group labeled with the agent and project (for example `Claude · onboarding-qa`). A new window is opened only when there is none, or when one already holds 15 tabs.
- Actions on tabs of one window take turns, because the tab being driven is brought to the front of that window. While others wait, the pointer animation is skipped so turns stay short. When an agent must drive several tabs at the very same moment, it opens them with `newWindow: true` and they run fully in parallel.
- When a session ends, its tabs close a minute later (switch in the popup), so finished agents do not leave tabs and windows behind. If the same agent reconnects in the meantime, it keeps them.
- After a reload of the extension, windows that hold agent tab groups are recognised and reused.
- Your own tabs are driven **in the background**: your view never changes, and agent windows are never focused unless asked.

Measured on a real browser: Codex and Claude, two tabs each, all at once. Each finished in about 1.7 s, and so did all four together.

## Tools

| Tool | What it does |
|---|---|
| `browser_status` | Connection check: browser version, window and tab counts, connected sessions |
| `tabs_list` | Every tab in every window (id, title, URL, flags), with optional `query` filter |
| `tab_create` | Open a tab in a shared agent window (own tab group), a given window, or a new window; wait for load |
| `tab_activate` | Bring a tab and its window to the front |
| `tab_close` | Close tabs |
| `navigate` | Go to a URL, back, forward, or reload, and wait for load |
| `read_page` | Visible interactive elements with refs (`[e12] button "Sign in"`), on-screen ones first |
| `get_text` | Visible page as Markdown (headings, links with URLs, lists, tables, form fields), or plain text; paginated, or written straight to a file with `saveTo` |
| `screenshot` | Viewport, full page, or a zoomed `region`; works on background tabs |
| `click` | Real mouse click by ref, selector or coordinates (double, right, hover, modifiers); reports navigations and new tabs |
| `type` | Type into an element or the focused field (`clear`, `submit`, per-key mode for picky inputs) |
| `press_key` | Keys and combos: `Enter`, `Control+a Backspace`, `Shift+Tab`… |
| `scroll` | Mouse-wheel scroll, or scroll an element into view |
| `form_input` | Set a select option, checkbox, radio or input value directly |
| `drag` | Drag and drop (HTML5 and mouse-driven, such as sliders or kanban boards) |
| `file_upload` | Attach local files to a file input |
| `wait_for` | Wait for text or a selector to appear or disappear |
| `handle_dialog` | Accept or dismiss `alert` / `confirm` / `prompt` / `beforeunload` |
| `evaluate` | Run JavaScript in the page (main world, ignores CSP, top-level `await`); `saveTo` writes the result to a file |
| `read_console` | Console messages and exceptions |
| `read_network` | Network requests (method, status, type, URL) |
| `cdp` | Any Chrome DevTools Protocol command (for example `Page.printToPDF`) |
| `chrome_api` | Any `chrome.*` extension API (cookies, history, bookmarks, downloads, windows…) |

From a shell (for example in an agent's Bash tool) a page can be saved straight to a file, without its text passing through the agent's context:

```bash
node scripts/save-page.js --tab <tabId> [--url <url>] --out page.md [--format text]
```

## Configuration

Environment variables for the MCP server (set them in the Codex or Claude Code MCP config):

| Variable | Effect |
|---|---|
| `CODEX_CHROME_ANIMATE=0` | No pointer animation (actions run instantly everywhere) |
| `CODEX_CHROME_LABEL` | Name shown on the window, tab group and popup (default: `<Agent> · <project folder>`) |
| `CODEX_CHROME_AGENT` | Force the agent name (`Claude`, `Codex`, …) instead of detecting it |
| `CODEX_CHROME_SOCKET` | Use another socket path (must match the browser's environment) |
| `CODEX_CHROME_SHOTS_DIR` | Where Images mode keeps screenshots (default `~/Pictures/chrome-bridge`) |
| `CODEX_CHROME_DEBUG=1` | Extra details in screenshot results |

Installer variables: `CODEX_CHROME_APPROVAL` (see above) and `CODEX_CHROME_MCP_NAME` (Codex server name, default `chrome`).

## Limitations

- Linux only for now (the socket path and native host locations are Linux-specific).
- Chrome does not let extensions control `chrome://` pages or the Chrome Web Store.
- Incognito windows are visible only if you enable **Allow in Incognito** for the extension.
- While an agent controls a tab, Chrome shows the yellow "started debugging this browser" bar. It goes away 5 minutes after the last action, or at once with **Release tabs** in the popup.
- Background tabs in a minimized window are not drawn by Chrome. Screenshots of such tabs may briefly show the tab.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Icon shows a red `!` | The native host is not installed for this browser: run `./install.sh`, then reload the extension |
| Agent says "Chrome is not connected" | The browser is closed or the extension is off. Open the browser and run `node scripts/doctor.js` |
| Agent has no browser tools | Start a new session; check `codex mcp get chrome` / `claude mcp get chrome-bridge` |
| Something else | Run `node scripts/doctor.js`. The hub log is at `/run/user/$UID/codex-chrome-bridge.log` |

## Security

- The native host only accepts the extension with ID `mgdfbhejondfibiokaifcpbpceeffhmd` (pinned by the key in `manifest.json`).
- The socket is private to your user (mode 0600) and nothing listens on the network.
- The agents act with your logged-in sessions. Prefer `writes` or `prompt` mode, or the `wrapper` install, if you run agents you do not supervise.

## Development

```bash
node test/hub-test.js        # hub + MCP protocol with a fake extension (no browser needed)
node test/e2e-chromium.js    # 34 end-to-end checks in a real Chromium on a hidden Xvfb display
```

The end-to-end test needs `chromium` and `Xvfb`. It uses a throwaway profile and never touches your browser.

After changing extension code, reload it in `chrome://extensions`. An agent can also call `chrome_api` with `runtime.reload`.

## Uninstall

```bash
./uninstall.sh
```

Then remove the extension in `chrome://extensions`.
