#!/usr/bin/env bash
# Removes what install.sh added. The unpacked extension is removed from chrome://extensions by hand.
set -uo pipefail

DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
HOST_NAME="com.codex.chrome_bridge"
MCP_NAME="${CODEX_CHROME_MCP_NAME:-chrome}"

for f in "$HOME"/.config/{google-chrome,google-chrome-beta,google-chrome-unstable,chromium,BraveSoftware/Brave-Browser,microsoft-edge}/NativeMessagingHosts/$HOST_NAME.json; do
  [[ -f "$f" ]] && rm -f "$f" && echo "removed $f"
done
rm -f "$DIR/host/native-host.sh" "$DIR/codex-chrome"
[[ -L "$HOME/.local/bin/codex-chrome" ]] && rm -f "$HOME/.local/bin/codex-chrome" && echo "removed ~/.local/bin/codex-chrome"
if command -v codex >/dev/null 2>&1 && codex mcp get "$MCP_NAME" >/dev/null 2>&1; then
  codex mcp remove "$MCP_NAME" && echo "codex   MCP server \"$MCP_NAME\" removed"
fi
if command -v claude >/dev/null 2>&1; then
  claude mcp remove -s user chrome-bridge >/dev/null 2>&1 && echo "claude  MCP server \"chrome-bridge\" removed"
fi
echo "Remove the extension in chrome://extensions to finish."
