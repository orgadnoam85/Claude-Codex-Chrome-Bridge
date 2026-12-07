#!/usr/bin/env node
'use strict';
// Runs the real hub and two real MCP servers against a fake extension (no Chrome needed).
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const HOST = path.join(__dirname, '..', 'host');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-test-'));
const env = { ...process.env, CODEX_CHROME_SOCKET: path.join(tmp, 'hub.sock') };

function mcp(label) {
  const p = spawn(process.execPath, [path.join(HOST, 'mcp-server.js')], { env: { ...env, CODEX_CHROME_LABEL: label }, stdio: ['pipe', 'pipe', 'inherit'] });
  const waiters = new Map();
  let buf = '';
  p.stdout.setEncoding('utf8');
  p.stdout.on('data', (c) => {
    buf += c;
    let i;
    while ((i = buf.indexOf('\n')) >= 0) {
      const m = JSON.parse(buf.slice(0, i));
      buf = buf.slice(i + 1);
      waiters.get(m.id)?.(m);
    }
  });
  const rpc = (id, method, params) => new Promise((res) => { waiters.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  return { p, rpc };
}

async function main() {
  // 1. MCP server with no hub: protocol answers instantly, tool calls fail fast and clearly.
  const lone = mcp('lone');
  let t = Date.now();
  const init = await lone.rpc(1, 'initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '0' } });
  assert.equal(init.result.serverInfo.name, 'codex-chrome-bridge');
  const list = await lone.rpc(2, 'tools/list', {});
  assert.ok(list.result.tools.length >= 20, 'tools listed');
  const fail = await lone.rpc(3, 'tools/call', { name: 'tabs_list', arguments: {} });
  assert.equal(fail.result.isError, true);
  assert.match(fail.result.content[0].text, /Chrome is not connected/);
  console.log(`ok  no-hub: initialize + tools/list + clear error in ${Date.now() - t} ms (${list.result.tools.length} tools)`);
  lone.p.kill();

  // 2. Hub + fake extension speaking native-messaging framing.
  const hub = spawn(process.execPath, [path.join(HOST, 'native-host.js')], { env, stdio: ['pipe', 'pipe', 'inherit'] });
  const seen = [];
  let inBuf = Buffer.alloc(0);
  const toHub = (msg) => {
    const b = Buffer.from(JSON.stringify(msg));
    const h = Buffer.alloc(4);
    h.writeUInt32LE(b.length);
    hub.stdin.write(Buffer.concat([h, b]));
  };
  hub.stdout.on('data', (c) => {
    inBuf = Buffer.concat([inBuf, c]);
    while (inBuf.length >= 4) {
      const len = inBuf.readUInt32LE(0);
      if (inBuf.length < 4 + len) break;
      const m = JSON.parse(inBuf.subarray(4, 4 + len));
      inBuf = inBuf.subarray(4 + len);
      if (m.type) continue;
      seen.push(m);
      const delay = m.params.delay || 0;
      setTimeout(() => {
        if (m.method === 'get_text') toHub({ id: m.id, result: { text: 'x'.repeat(m.params.size) } });
        else if (m.method === 'evaluate') toHub({ id: m.id, error: { message: 'boom' } });
        else toHub({ id: m.id, result: { text: `${m.client.label}:${m.method}:${m.params.tag}` } });
      }, delay);
    }
  });
  toHub({ type: 'hello', version: 'test' });
  for (let i = 0; i < 50 && !fs.existsSync(env.CODEX_CHROME_SOCKET); i++) await new Promise((r) => setTimeout(r, 50));
  assert.equal((fs.statSync(env.CODEX_CHROME_SOCKET).mode & 0o777).toString(8), '600', 'socket is 0600');

  const a = mcp('A');
  const b = mcp('B');
  await Promise.all([a.rpc(1, 'initialize', {}), b.rpc(1, 'initialize', {})]);
  // Same JSON-RPC ids in both sessions, out-of-order replies.
  const [ra, rb] = await Promise.all([
    a.rpc(7, 'tools/call', { name: 'tabs_list', arguments: { tag: 'one', delay: 150 } }),
    b.rpc(7, 'tools/call', { name: 'tabs_list', arguments: { tag: 'two', delay: 0 } }),
  ]);
  assert.equal(ra.result.content[0].text, 'A:tabs_list:one');
  assert.equal(rb.result.content[0].text, 'B:tabs_list:two');
  console.log('ok  two sessions, same request ids, replies routed to the right session');

  const sizes = [3 * 1024 * 1024];
  const big = await a.rpc(8, 'tools/call', { name: 'get_text', arguments: { tabId: 1, size: sizes[0] } });
  assert.match(big.result.content[0].text, /truncated/);
  const bigSeen = seen.find((m) => m.method === 'get_text');
  assert.ok(bigSeen.client.session && bigSeen.client.label === 'A');
  console.log('ok  3 MB reply from the extension crosses the hub intact (truncated only at the MCP edge)');

  const err = await b.rpc(9, 'tools/call', { name: 'evaluate', arguments: { tabId: 1, expression: '1' } });
  assert.equal(err.result.isError, true);
  assert.equal(err.result.content[0].text, 'boom');
  const badJson = await b.rpc(10, 'tools/call', { name: 'chrome_api', arguments: { path: 'tabs.query', args: '[{' } });
  assert.equal(badJson.result.isError, true);
  console.log('ok  extension errors and bad JSON args come back as tool errors');

  const huge = await b.rpc(11, 'tools/call', { name: 'evaluate', arguments: { tabId: 1, expression: 'x'.repeat(1100 * 1024) } });
  assert.match(huge.result.content[0].text, /too large for Chrome/);
  console.log('ok  request over Chrome\'s 1 MB limit is rejected cleanly');

  // Hub exit (Chrome closed the port) removes the socket; clients get a clear error.
  hub.stdin.end();
  await new Promise((r) => hub.on('exit', r));
  assert.ok(!fs.existsSync(env.CODEX_CHROME_SOCKET), 'socket removed on exit');
  const after = await a.rpc(12, 'tools/call', { name: 'tabs_list', arguments: {} });
  assert.match(after.result.content[0].text, /not connected/);
  console.log('ok  hub exit cleans the socket; next call says Chrome is not connected');

  a.p.kill();
  b.p.kill();
  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('ALL PASSED');
}

main().catch((e) => { console.error('FAILED:', e); process.exit(1); });
