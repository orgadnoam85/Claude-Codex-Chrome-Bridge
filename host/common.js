'use strict';
const fs = require('fs');
const path = require('path');

const HOST_NAME = 'com.codex.chrome_bridge';

// Codex starts MCP servers with a trimmed env (no XDG_RUNTIME_DIR), so derive the path from the uid.
function socketPath() {
  if (process.env.CODEX_CHROME_SOCKET) return process.env.CODEX_CHROME_SOCKET;
  const uid = process.getuid();
  const runDir = `/run/user/${uid}`;
  if (fs.existsSync(runDir)) return path.join(runDir, 'codex-chrome-bridge.sock');
  const dir = path.join('/tmp', `codex-chrome-bridge-${uid}`);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return path.join(dir, 'hub.sock');
}

function lineReader(onLine) {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
    }
  };
}

module.exports = { HOST_NAME, socketPath, lineReader };
