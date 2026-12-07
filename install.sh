#!/usr/bin/env bash
# Installs the Codex Chrome Bridge for this user: native messaging host for Chrome/Chromium
# and the "chrome" MCP server for Codex. Safe to run again.
#   ./install.sh global   register in ~/.codex/config.toml (every Codex session gets the tools)
#   ./install.sh wrapper  leave the config alone; `codex-chrome` starts Codex with the tools
set -euo pipefail

MODE="${1:-global}"
if [[ "$MODE" != "global" && "$MODE" != "wrapper" ]]; then echo "usage: $0 [global|wrapper]" >&2; exit 2; fi
DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_NAME="com.codex.chrome_bridge"
EXT_ID="mgdfbhejondfibiokaifcpbpceeffhmd"
MCP_NAME="${CODEX_CHROME_MCP_NAME:-chrome}"
NODE="$(command -v node || true)"

if [[ -z "$NODE" ]]; then echo "node was not found in PATH" >&2; exit 1; fi
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
if (( NODE_MAJOR < 18 )); then echo "node 18 or newer is needed (found $("$NODE" --version))" >&2; exit 1; fi

WRAPPER="$DIR/host/native-host.sh"
cat > "$WRAPPER" <<EOF
#!/bin/sh
exec "$NODE" "$DIR/host/native-host.js" "\$@"
EOF
chmod 755 "$WRAPPER"
echo "wrote   $WRAPPER"

MANIFEST=$(cat <<EOF
{
  "name": "$HOST_NAME",
  "description": "Codex Chrome Bridge native host",
  "path": "$WRAPPER",
  "type": "stdio",
  "allowed_origins": ["chrome-extension://$EXT_ID/"]
}
EOF
)

installed=0
for browser_dir in \
  "$HOME/.config/google-chrome" \
  "$HOME/.config/google-chrome-beta" \
  "$HOME/.config/google-chrome-unstable" \
  "$HOME/.config/chromium" \
  "$HOME/.config/BraveSoftware/Brave-Browser" \
  "$HOME/.config/microsoft-edge"; do
  [[ -d "$browser_dir" ]] || continue
  mkdir -p "$browser_dir/NativeMessagingHosts"
  printf '%s\n' "$MANIFEST" > "$browser_dir/NativeMessagingHosts/$HOST_NAME.json"
  echo "wrote   $browser_dir/NativeMessagingHosts/$HOST_NAME.json"
  installed=1
done
if (( ! installed )); then echo "no Chrome/Chromium profile folder found under ~/.config" >&2; exit 1; fi

# approve = Codex uses the browser tools without asking each time; prompt = ask every call; writes = ask only for actions.
APPROVAL="${CODEX_CHROME_APPROVAL:-approve}"
CFG="$HOME/.codex/config.toml"
if [[ "$MODE" == "wrapper" ]]; then
  LAUNCHER="$DIR/codex-chrome"
  cat > "$LAUNCHER" <<EOF
#!/bin/sh
# Codex with the Chrome tools for this session only.
exec codex -c 'mcp_servers.$MCP_NAME.command="$NODE"' -c 'mcp_servers.$MCP_NAME.args=["$DIR/host/mcp-server.js"]' -c 'mcp_servers.$MCP_NAME.default_tools_approval_mode="$APPROVAL"' "\$@"
EOF
  chmod 755 "$LAUNCHER"
  mkdir -p "$HOME/.local/bin"
  ln -sf "$LAUNCHER" "$HOME/.local/bin/codex-chrome"
  echo "wrote   $LAUNCHER (linked as ~/.local/bin/codex-chrome); ~/.codex/config.toml untouched"
elif command -v codex >/dev/null 2>&1; then
  mkdir -p "$HOME/.codex"
  touch "$CFG"
  BACKUP="$CFG.bak-codex-chrome-$(date +%Y%m%d-%H%M%S)"
  cp "$CFG" "$BACKUP"
  echo "backup  $BACKUP"
  if codex mcp get "$MCP_NAME" >/dev/null 2>&1; then
    codex mcp remove "$MCP_NAME" >/dev/null
  fi
  [[ -s "$CFG" && "$(tail -c1 "$CFG")" != "" ]] && echo >> "$CFG"
  cat >> "$CFG" <<EOF

[mcp_servers.$MCP_NAME]
command = "$NODE"
args = ["$DIR/host/mcp-server.js"]
default_tools_approval_mode = "$APPROVAL"
EOF
  if ! codex mcp get "$MCP_NAME" >/dev/null 2>&1; then
    cp "$BACKUP" "$CFG"
    echo "Codex rejected the new config; restored $CFG from the backup" >&2
    exit 1
  fi
  echo "codex   MCP server \"$MCP_NAME\" registered in $CFG (tool approval: $APPROVAL)"
else
  echo "codex not found; add to ~/.codex/config.toml later:"
  printf '[mcp_servers.%s]\ncommand = "%s"\nargs = ["%s"]\ndefault_tools_approval_mode = "%s"\n' "$MCP_NAME" "$NODE" "$DIR/host/mcp-server.js" "$APPROVAL"
fi

if command -v claude >/dev/null 2>&1; then
  claude mcp remove -s user chrome-bridge >/dev/null 2>&1 || true
  claude mcp add -s user chrome-bridge -- "$NODE" "$DIR/host/mcp-server.js" >/dev/null
  echo "claude  MCP server \"chrome-bridge\" registered for Claude Code (user scope)"
  if [[ "$APPROVAL" == "approve" ]]; then
    # Same choice as for Codex: let Claude Code use the browser tools without a prompt each time.
    SETTINGS="$HOME/.claude/settings.json"
    mkdir -p "$HOME/.claude"
    [[ -f "$SETTINGS" ]] && cp "$SETTINGS" "$SETTINGS.bak-chrome-bridge-$(date +%Y%m%d-%H%M%S)"
    "$NODE" -e '
      const fs = require("fs"); const f = process.argv[1];
      const s = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, "utf8")) : {};
      s.permissions = s.permissions || {}; s.permissions.allow = s.permissions.allow || [];
      if (!s.permissions.allow.includes("mcp__chrome-bridge")) s.permissions.allow.push("mcp__chrome-bridge");
      fs.writeFileSync(f, JSON.stringify(s, null, 2) + "\n");' "$SETTINGS"
    echo "claude  allowed mcp__chrome-bridge in $SETTINGS (no prompts)"
  fi
fi

cat <<EOF

Last step, in the browser (only a person can do this):
  1. open chrome://extensions and turn on "Developer mode" (top right)
  2. click "Load unpacked" and choose $DIR/extension
  3. check that the extension id is $EXT_ID, then pin its icon (puzzle-piece menu)
Load it in one browser only: Chrome and Chromium would share one connection.

Then check everything with:  node $DIR/scripts/doctor.js
and start a NEW Codex$([[ "$MODE" == "wrapper" ]] && echo " (run: codex-chrome)") or Claude Code session; try: "list my browser tabs".
EOF
