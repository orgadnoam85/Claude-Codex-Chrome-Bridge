#!/usr/bin/env node
'use strict';
// Checks every piece of the bridge and says what is missing: node, native host manifests,
// Codex / Claude Code registration, and a live round trip to the browser.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync, spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HOST = 'com.codex.chrome_bridge';
const EXT_ID = 'mgdfbhejondfibiokaifcpbpceeffhmd';
const results = [];
const report = (ok, what, fix = '') => results.push({ ok, what, fix });
const which = (cmd) => { try { return execFileSync('sh', ['-c', `command -v ${cmd}`], { encoding: 'utf8' }).trim(); } catch { return ''; } };
const run = (cmd, args) => { try { return { ok: true, out: execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], timeout: 30000 }) }; } catch (e) { return { ok: false, out: String(e.stdout || '') + String(e.stderr || '') }; } };

const major = Number(process.versions.node.split('.')[0]);
report(major >= 18, `node ${process.versions.node}`, 'install Node.js 18 or newer');
report(process.platform === 'linux', `platform ${process.platform}`, 'only Linux is supported for now');

const browsers = ['google-chrome', 'google-chrome-beta', 'google-chrome-unstable', 'chromium', 'BraveSoftware/Brave-Browser', 'microsoft-edge']
  .map((b) => path.join(os.homedir(), '.config', b)).filter((d) => fs.existsSync(d));
report(browsers.length > 0, `browser profiles found: ${browsers.map((b) => path.basename(b)).join(', ') || 'none'}`, 'install Google Chrome or Chromium and start it once');
for (const b of browsers) {
  const f = path.join(b, 'NativeMessagingHosts', `${HOST}.json`);
  let ok = false;
  let detail = 'missing';
  try {
    const m = JSON.parse(fs.readFileSync(f, 'utf8'));
    ok = fs.existsSync(m.path) && (m.allowed_origins || []).includes(`chrome-extension://${EXT_ID}/`);
    detail = ok ? 'ok' : `points to ${m.path}`;
  } catch {}
  report(ok, `native host for ${path.basename(b)}: ${detail}`, 'run ./install.sh');
}

if (which('codex')) {
  const r = run('codex', ['mcp', 'get', 'chrome']);
  report(r.ok && r.out.includes('mcp-server.js'), 'Codex: MCP server "chrome" registered', 'run ./install.sh (or ./install.sh wrapper)');
} else report(true, 'Codex CLI not installed (skipped)');

if (which('claude')) {
  const r = run('claude', ['mcp', 'get', 'chrome-bridge']);
  report(r.ok && r.out.includes('mcp-server.js'), 'Claude Code: MCP server "chrome-bridge" registered', 'run ./install.sh');
} else report(true, 'Claude Code not installed (skipped)');

const { socketPath } = require(path.join(ROOT, 'host', 'common.js'));
const sock = socketPath();
report(fs.existsSync(sock), `browser hub socket ${sock}`, `the extension is not running: load ${path.join(ROOT, 'extension')} with "Load unpacked" in chrome://extensions (Developer mode on), and keep the browser open`);

function live() {
  return new Promise((resolve) => {
    const p = spawn(process.execPath, [path.join(ROOT, 'host', 'mcp-server.js')], { stdio: ['pipe', 'pipe', 'ignore'] });
    let buf = '';
    const t = setTimeout(() => { p.kill(); resolve({ ok: false, text: 'no answer within 15 s' }); }, 15000);
    p.stdout.on('data', (c) => {
      buf += c;
      for (const line of buf.split('\n').slice(0, -1)) {
        const m = JSON.parse(line);
        if (m.id === 2) { clearTimeout(t); p.kill(); resolve({ ok: !m.result.isError, text: m.result.content[0].text }); }
      }
      buf = buf.slice(buf.lastIndexOf('\n') + 1);
    });
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'doctor', version: '1' } } }) + '\n');
    p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'browser_status', arguments: {} } }) + '\n');
  });
}

(async () => {
  if (fs.existsSync(sock)) {
    const r = await live();
    report(r.ok, `live check: ${r.text.split('\n')[0].slice(0, 160)}`, 'reload the extension in chrome://extensions and run this again');
  }
  for (const r of results) console.log(`${r.ok ? '✔' : '✘'} ${r.what}${r.ok || !r.fix ? '' : `\n    → ${r.fix}`}`);
  const bad = results.filter((r) => !r.ok).length;
  console.log(bad ? `\n${bad} problem(s) found.` : '\nEverything is installed and the browser is connected.');
  process.exit(bad ? 1 : 0);
})();
