#!/usr/bin/env node
'use strict';
// Save a tab's page to a file from the shell (no MCP reconnect needed, nothing passes through an agent's context):
//   node scripts/save-page.js --tab <tabId> [--url <url>] --out <file> [--format markdown|text]
const path = require('path');
const { spawn } = require('child_process');

const args = Object.fromEntries(process.argv.slice(2).reduce((a, v, i, all) => (v.startsWith('--') ? [...a, [v.slice(2), all[i + 1]]] : a), []));
if (!args.tab || !args.out) {
  console.error('usage: node scripts/save-page.js --tab <tabId> [--url <url>] --out <file> [--format markdown|text]');
  process.exit(2);
}

const p = spawn(process.execPath, [path.join(__dirname, '..', 'host', 'mcp-server.js')], {
  stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, CODEX_CHROME_LABEL: process.env.CODEX_CHROME_LABEL || 'Agent · save-page' },
});
let buf = '';
let id = 0;
const waiting = new Map();
p.stdout.on('data', (c) => {
  buf += c;
  let i;
  while ((i = buf.indexOf('\n')) >= 0) {
    const m = JSON.parse(buf.slice(0, i));
    buf = buf.slice(i + 1);
    waiting.get(m.id)?.(m);
  }
});
const rpc = (method, params) => new Promise((r) => { const k = ++id; waiting.set(k, r); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: k, method, params }) + '\n'); });
const call = async (name, a) => {
  const r = (await rpc('tools/call', { name, arguments: a })).result;
  const t = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
  if (r.isError) throw new Error(`${name}: ${t}`);
  return t;
};

(async () => {
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'save-page', version: '1' } });
  const tabId = Number(args.tab);
  if (args.url) console.log(await call('navigate', { tabId, url: args.url }));
  console.log(await call('get_text', { tabId, saveTo: path.resolve(args.out), ...(args.format ? { format: args.format } : {}) }));
  p.kill();
})().catch((e) => { console.error(e.message); p.kill(); process.exit(1); });
