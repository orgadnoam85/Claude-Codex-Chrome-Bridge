#!/usr/bin/env node
'use strict';
// Started by Chrome (native messaging). Bridges the extension to any number of
// local MCP clients over a unix socket. stdout is reserved for Chrome frames.
const fs = require('fs');
const net = require('net');
const path = require('path');
const { socketPath, lineReader } = require('./common');

const SOCK = socketPath();
const LOG_FILE = path.join(path.dirname(SOCK), 'codex-chrome-bridge.log');
const MAX_TO_CHROME = 1024 * 1024 - 64;

let logFd = null;
try { logFd = fs.openSync(LOG_FILE, 'w', 0o600); } catch {}
function log(...a) {
  const line = `[hub ${new Date().toISOString()}] ${a.join(' ')}\n`;
  if (logFd !== null) try { fs.writeSync(logFd, line); } catch {}
}

const clients = new Map();
const pending = new Map();
let nextGid = 1;
let nextCid = 1;
let extInfo = null;
let sockIno = null;

function toExtension(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  if (body.length > MAX_TO_CHROME) throw new Error(`message too large for Chrome (${body.length} bytes, limit 1 MB)`);
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  process.stdout.write(Buffer.concat([head, body]));
}

function sendClient(client, msg) {
  if (!client.sock.destroyed) client.sock.write(JSON.stringify(msg) + '\n');
}

function onExtensionMessage(msg) {
  if (msg.type === 'hello') {
    extInfo = { version: msg.version, userAgent: msg.userAgent, connectedAt: new Date().toISOString() };
    log('extension hello', msg.version);
    toExtension({ type: 'welcome' });
    return;
  }
  const p = pending.get(msg.id);
  if (!p) return;
  pending.delete(msg.id);
  const client = clients.get(p.cid);
  if (!client) return;
  sendClient(client, msg.error ? { id: p.id, error: msg.error } : { id: p.id, result: msg.result });
}

let inBuf = Buffer.alloc(0);
process.stdin.on('data', (chunk) => {
  inBuf = Buffer.concat([inBuf, chunk]);
  while (inBuf.length >= 4) {
    const len = inBuf.readUInt32LE(0);
    if (inBuf.length < 4 + len) break;
    const body = inBuf.subarray(4, 4 + len).toString('utf8');
    inBuf = inBuf.subarray(4 + len);
    try { onExtensionMessage(JSON.parse(body)); } catch (e) { log('bad frame from extension', e.message); }
  }
});
process.stdin.on('end', () => shutdown('chrome closed the port'));
process.stdout.on('error', () => shutdown('stdout closed'));

// The extension shows the open sessions in its popup and badge.
function announceClients() {
  const list = [...clients.values()].filter((c) => c.hello)
    .map((c) => ({ id: c.id, label: c.label, agent: c.agent, session: c.session, connectedAt: c.connectedAt, shotsDir: c.shotsDir, ppid: c.ppid }));
  try { toExtension({ type: 'clients', clients: list }); } catch {}
}

function onClientRequest(client, req) {
  if (req.method === 'hub.hello') {
    client.label = String(req.params?.label || client.label);
    client.session = String(req.params?.session || client.session);
    client.agent = String(req.params?.agent || client.agent);
    client.caps = Array.isArray(req.params?.caps) ? req.params.caps.map(String) : [];
    client.shotsDir = req.params?.shotsDir ? String(req.params.shotsDir) : null;
    client.ppid = Number(req.params?.ppid) || null;
    client.hello = true;
    sendClient(client, { id: req.id, result: { clientId: client.id, extension: extInfo, clients: clients.size } });
    announceClients();
    return;
  }
  const gid = nextGid++;
  pending.set(gid, { cid: client.id, id: req.id });
  try {
    toExtension({ id: gid, method: req.method, params: req.params || {}, client: { id: client.id, label: client.label, session: client.session, agent: client.agent, caps: client.caps } });
  } catch (e) {
    pending.delete(gid);
    sendClient(client, { id: req.id, error: { message: e.message } });
  }
}

const server = net.createServer((sock) => {
  const client = { id: nextCid++, sock, label: 'Agent', agent: 'Agent', session: `c${nextCid}-${Date.now()}`, connectedAt: Date.now(), hello: false };
  clients.set(client.id, client);
  log('client connected', client.id);
  sock.setEncoding('utf8');
  sock.on('data', lineReader((line) => {
    let req;
    try { req = JSON.parse(line); } catch { return; }
    onClientRequest(client, req);
  }));
  sock.on('error', () => {});
  sock.on('close', () => {
    clients.delete(client.id);
    for (const [gid, p] of pending) if (p.cid === client.id) pending.delete(gid);
    log('client closed', client.id);
    if (client.hello && !down) announceClients();
  });
});

function probe(p) {
  return new Promise((resolve) => {
    const s = net.connect(p);
    s.on('connect', () => { s.destroy(); resolve(true); });
    s.on('error', () => resolve(false));
  });
}

async function listen() {
  if (fs.existsSync(SOCK)) {
    // A previous hub may still be exiting after an extension reload; give it a moment, then take over.
    for (let i = 0; i < 10 && await probe(SOCK); i++) await new Promise((r) => setTimeout(r, 200));
    try { fs.unlinkSync(SOCK); } catch {}
  }
  server.listen(SOCK, () => {
    fs.chmodSync(SOCK, 0o600);
    sockIno = fs.statSync(SOCK).ino;
    log('listening on', SOCK);
  });
  server.on('error', (e) => { log('server error', e.message); shutdown('server error'); });
}

let down = false;
function shutdown(why) {
  if (down) return;
  down = true;
  log('shutdown:', why);
  try { if (sockIno !== null && fs.statSync(SOCK).ino === sockIno) fs.unlinkSync(SOCK); } catch {}
  for (const c of clients.values()) c.sock.destroy();
  process.exit(0);
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

listen();
