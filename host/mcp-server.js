#!/usr/bin/env node
'use strict';
// MCP stdio server started by an agent (Codex or Claude Code; one per session). Talks to the hub that Chrome's extension starts.
// stdout carries only JSON-RPC; diagnostics go to stderr.
const fs = require('fs');
const net = require('net');
const path = require('path');
const crypto = require('crypto');
const { socketPath, lineReader } = require('./common');

const VERSION = '1.0.0';
const SOCK = socketPath();
const SHOTS_DIR = path.join(path.dirname(SOCK), 'codex-chrome-shots');
// Images mode (chosen in the extension popup) keeps every screenshot here, one folder per session.
const KEEP_DIR = process.env.CODEX_CHROME_SHOTS_DIR
  || (fs.existsSync(path.join(require('os').homedir(), 'Pictures')) ? path.join(require('os').homedir(), 'Pictures', 'chrome-bridge')
    : path.join(require('os').homedir(), '.local', 'share', 'chrome-bridge', 'screenshots'));
const SESSION = crypto.randomUUID();
let clientName = '';
// Which agent is driving (shown on the pointer, tab group and window): from the MCP handshake.
const agentName = () => process.env.CODEX_CHROME_AGENT
  || (/claude/i.test(clientName) ? 'Claude' : /codex/i.test(clientName) ? 'Codex' : 'Agent');
const sessionLabel = () => process.env.CODEX_CHROME_LABEL || `${agentName()} · ${path.basename(process.cwd())}`;
const MAX_TEXT = 40000;
const CALL_TIMEOUT_MS = 55000;
const ANIMATE = process.env.CODEX_CHROME_ANIMATE !== '0';

const INSTRUCTIONS = `Controls the user's real Chrome (all windows and tabs, logged-in sessions) through the Chrome Bridge extension.
For new work open a tab with tab_create; to find one of the user's tabs use tabs_list with query. Every page tool takes an explicit tabId, so several tabs can be driven in parallel, even in the background.
Save tokens: read_page (refs like "e12") and get_text are cheap; act with refs in click/type/form_input. Take a screenshot only when layout or visuals matter, and use region to zoom into a part instead of re-capturing everything.
Several agents (Claude, Codex) can work at once: they share agent windows (one tab group per session) instead of opening window after window, so prefer tabs over windows. If the user picked Images mode in the extension, page reads come with a screenshot and every action keeps one on disk. The user's own tabs are real: change them only when the task calls for it (they are driven in the background).
If an action reports an open alert/confirm dialog, call handle_dialog.
evaluate runs JavaScript in the page, cdp sends raw DevTools Protocol commands, chrome_api calls any chrome.* extension API (windows, cookies, history, bookmarks, downloads...).`;

const tabId = { type: 'integer', description: 'Tab id from tabs_list or tab_create' };
const ref = { type: 'string', description: 'Element ref from read_page, e.g. "e12"' };
const selector = { type: 'string', description: 'CSS selector (alternative to ref; searches open shadow roots too)' };
const timeoutMs = { type: 'integer', description: 'Max wait in ms (capped at 50000)' };
const saveTo = { type: 'string', description: 'Write the whole result to this local file (any length) and return only a short summary: saves tokens when scraping' };
const obj = (properties, required = []) => ({ type: 'object', properties, required, additionalProperties: false });

const TOOLS = [
  { name: 'browser_status', description: 'Check the connection to Chrome: Chrome version, window/tab counts, which tabs are under control.', inputSchema: obj({}) },
  { name: 'tabs_list', description: 'List open tabs in all Chrome windows with tab id, title, URL and flags (active, pinned, group, loading, controlled). Use query to find a tab; shows 60 by default.',
    inputSchema: obj({ windowId: { type: 'integer', description: 'Only this window' }, query: { type: 'string', description: 'Filter by text in title or URL' }, limit: { type: 'integer', description: 'Max tabs listed (default 60)' } }) },
  { name: 'tab_create', description: 'Open a new tab and wait for it to load; returns its tabId. It goes into an agent window that already exists (this session\'s, or one another agent opened, as a new tab group there), so many agents mean many tabs, not many windows. A new window is opened only when none exists.',
    inputSchema: obj({
      url: { type: 'string', description: 'URL to open (scheme optional). Default about:blank' },
      windowId: { type: 'integer', description: 'Open in this existing window instead (as a background tab)' },
      newWindow: { type: 'boolean', description: 'Force a separate new window. Actions on tabs of one window take turns (the tab is brought to the front), so use this only when you must drive several tabs at the very same moment' },
      active: { type: 'boolean', description: 'Also focus the window so it comes to the front (default false)' },
      group: { type: 'boolean', description: 'Put it in this session\'s tab group (default true)' },
      waitForLoad: { type: 'boolean', description: 'Wait for load to complete (default true)' }, timeoutMs,
    }) },
  { name: 'tab_close', description: 'Close one or more tabs.', inputSchema: obj({ tabIds: { type: 'array', items: { type: 'integer' } } }, ['tabIds']) },
  { name: 'tab_activate', description: 'Bring a tab and its window to the front (only needed when the user should see it).', inputSchema: obj({ tabId }, ['tabId']) },
  { name: 'navigate', description: 'Load a URL in a tab, or go back / forward / reload. Waits for the load to finish.',
    inputSchema: obj({ tabId, url: { type: 'string' }, action: { type: 'string', enum: ['back', 'forward', 'reload'] }, waitForLoad: { type: 'boolean' }, bypassCache: { type: 'boolean' }, timeoutMs }, ['tabId']) },
  { name: 'screenshot', description: 'Capture a tab as an image (works for background tabs). Viewport by default; click coordinates are CSS pixels of the viewport, and the result says how image pixels map to them. Also saved to a file whose path is returned.',
    inputSchema: obj({
      tabId, fullPage: { type: 'boolean', description: 'Whole page instead of the viewport (for reading, not for click coordinates)' },
      region: { ...obj({ x: { type: 'number' }, y: { type: 'number' }, width: { type: 'number' }, height: { type: 'number' } }, ['x', 'y', 'width', 'height']),
        description: 'Zoom: only this part of the viewport (CSS px), at full resolution and fewer tokens than a whole screenshot' },
      maxWidth: { type: 'integer', description: 'Downscale to this width (default 1280)' },
      format: { type: 'string', enum: ['jpeg', 'png'] }, quality: { type: 'integer', description: 'JPEG quality 1-100 (default 70)' },
    }, ['tabId']) },
  { name: 'read_page', description: 'List the visible interactive elements (links, buttons, inputs, headings, clickable items) with refs like [e12] to use in click/type/form_input; on-screen ones first. Refs stay valid until the page changes.',
    inputSchema: obj({
      tabId, query: { type: 'string', description: 'Only elements whose role/name/value/link contains this text' },
      viewportOnly: { type: 'boolean', description: 'Only elements currently on screen' }, maxElements: { type: 'integer', description: 'Default 200' },
    }, ['tabId']) },
  { name: 'get_text', description: 'Read the visible page (or one element) as Markdown: headings, links with URLs, lists, tables, form fields. Paginated.',
    inputSchema: obj({ tabId, selector, offset: { type: 'integer' }, maxChars: { type: 'integer', description: 'Default 8000' }, format: { type: 'string', enum: ['markdown', 'text'], description: 'markdown (default) or plain text' }, saveTo }, ['tabId']) },
  { name: 'click', description: 'Click an element (by ref or selector, scrolled into view first) or a viewport point (x, y in CSS pixels) with real mouse events. Also double-click, right-click, hover, modifier-click.',
    inputSchema: obj({
      tabId, ref, selector, x: { type: 'number' }, y: { type: 'number' },
      button: { type: 'string', enum: ['left', 'right', 'middle'] }, clickCount: { type: 'integer', description: '2 = double click' },
      modifiers: { type: 'array', items: { type: 'string', enum: ['Alt', 'Control', 'Meta', 'Shift'] } },
      hover: { type: 'boolean', description: 'Only move the mouse there' },
    }, ['tabId']) },
  { name: 'drag', description: 'Drag from one element/point to another with the mouse (sliders, kanban cards, canvas, and HTML5 drag and drop). Points are CSS pixels of the viewport.',
    inputSchema: obj({
      tabId, fromRef: ref, fromSelector: selector, fromX: { type: 'number' }, fromY: { type: 'number' },
      toRef: ref, toSelector: selector, toX: { type: 'number' }, toY: { type: 'number' },
    }, ['tabId']) },
  { name: 'handle_dialog', description: 'Accept or dismiss an open alert/confirm/prompt/beforeunload dialog in a tab.',
    inputSchema: obj({ tabId, accept: { type: 'boolean', description: 'Default true (OK); false = Cancel' }, promptText: { type: 'string', description: 'Answer for a prompt() dialog' } }, ['tabId']) },
  { name: 'type', description: 'Type text. With ref/selector the element is focused first; otherwise types into whatever has focus.',
    inputSchema: obj({
      tabId, text: { type: 'string' }, ref, selector,
      clear: { type: 'boolean', description: 'Replace the current content' }, submit: { type: 'boolean', description: 'Press Enter afterwards' },
      perKey: { type: 'boolean', description: 'Send a key event per character (for fields that ignore pasted text)' },
    }, ['tabId', 'text']) },
  { name: 'press_key', description: 'Press keys in the page. Space-separated sequence of keys or combos, e.g. "Enter", "Escape", "Control+a Backspace", "Shift+Tab", "ArrowDown ArrowDown Enter". Browser-level shortcuts (new tab etc.) do not work here; use the tab tools.',
    inputSchema: obj({ tabId, keys: { type: 'string' }, repeat: { type: 'integer' } }, ['tabId', 'keys']) },
  { name: 'scroll', description: 'Scroll with the mouse wheel at a point (default: viewport center), or scroll an element into view (ref/selector).',
    inputSchema: obj({ tabId, deltaY: { type: 'number', description: 'Pixels, positive = down (default 600)' }, deltaX: { type: 'number' }, x: { type: 'number' }, y: { type: 'number' }, ref, selector }, ['tabId']) },
  { name: 'form_input', description: 'Set a form control directly: choose a <select> option (by value or visible text), check/uncheck a checkbox or radio (true/false), or set an input/textarea value. Fires input and change events.',
    inputSchema: obj({ tabId, ref, selector, value: { type: 'string', description: 'Option value/text, "true"/"false" for checkboxes, or the text to set' } }, ['tabId', 'value']) },
  { name: 'file_upload', description: 'Attach local files to an <input type=file>.',
    inputSchema: obj({ tabId, ref, selector, paths: { type: 'array', items: { type: 'string' }, description: 'Local file paths' } }, ['tabId', 'paths']) },
  { name: 'wait_for', description: 'Wait until text appears in the page or a selector becomes visible (or, with gone=true, disappears). With neither, just sleeps timeoutMs.',
    inputSchema: obj({ tabId, text: { type: 'string' }, selector, gone: { type: 'boolean' }, timeoutMs }, ['tabId']) },
  { name: 'evaluate', description: 'Run JavaScript in the page (main world, ignores CSP, top-level await allowed) and return the JSON result.',
    inputSchema: obj({ tabId, expression: { type: 'string' }, awaitPromise: { type: 'boolean' }, timeoutMs, saveTo }, ['tabId', 'expression']) },
  { name: 'read_console', description: 'Read console messages and JS exceptions of a tab. The first call starts recording; call again after reproducing.',
    inputSchema: obj({ tabId, pattern: { type: 'string', description: 'Regex filter' }, onlyErrors: { type: 'boolean' }, limit: { type: 'integer' }, clear: { type: 'boolean' } }, ['tabId']) },
  { name: 'read_network', description: 'Read network requests of a tab (method, status, type, URL). The first call starts recording; call again after reproducing.',
    inputSchema: obj({ tabId, pattern: { type: 'string', description: 'Regex filter on URL' }, limit: { type: 'integer' }, clear: { type: 'boolean' } }, ['tabId']) },
  { name: 'cdp', description: 'Send a raw Chrome DevTools Protocol command to a tab, e.g. Page.printToPDF, Emulation.setDeviceMetricsOverride, Network.getCookies, Input.dispatchDragEvent.',
    inputSchema: obj({ tabId, method: { type: 'string' }, params: { type: 'string', description: 'Command params as a JSON object string, e.g. {"landscape":true}' } }, ['tabId', 'method']) },
  { name: 'chrome_api', description: 'Call any chrome.* extension API and get its result, e.g. path "windows.create" args [{"url":"https://x.com"}], "cookies.getAll" [{"domain":"github.com"}], "history.search" [{"text":"","maxResults":20}], "bookmarks.getTree" [], "downloads.download" [{"url":"..."}], "windows.remove" [123].',
    inputSchema: obj({ path: { type: 'string', description: 'API path without "chrome.", e.g. "cookies.getAll"' }, args: { type: 'string', description: 'JSON array of arguments, e.g. [{"domain":"github.com"}]' } }, ['path']) },
];
const JSON_ARGS = { cdp: ['params', {}], chrome_api: ['args', []] };
const READ_ONLY = new Set(['browser_status', 'tabs_list', 'screenshot', 'read_page', 'get_text', 'wait_for', 'read_console', 'read_network']);
const DESTRUCTIVE = new Set(['tab_close', 'evaluate', 'cdp', 'chrome_api']);
for (const t of TOOLS) {
  t.annotations = READ_ONLY.has(t.name)
    ? { readOnlyHint: true, openWorldHint: true }
    : { readOnlyHint: false, destructiveHint: DESTRUCTIVE.has(t.name), openWorldHint: true };
}
const TOOL_NAMES = new Set(TOOLS.map((t) => t.name));

// ---------- hub connection ----------
let hub = null;

function notConnected(e) {
  return new Error(`Chrome is not connected (${e.code || e.message}). Make sure Chrome is running and the "Claude & Codex Chrome Bridge" extension ` +
    `is installed and enabled at chrome://extensions (its icon shows "!" if it cannot reach the native host; then run install.sh). Socket: ${SOCK}`);
}

function hubRequest(h, method, params, timeout) {
  return new Promise((resolve, reject) => {
    const id = h.nextId++;
    const timer = setTimeout(() => { h.pending.delete(id); reject(new Error(`Chrome did not answer ${method} within ${timeout / 1000}s`)); }, timeout);
    h.pending.set(id, { resolve, reject, timer });
    h.sock.write(JSON.stringify({ id, method, params }) + '\n');
  });
}

function connectHub() {
  if (hub) return hub.ready;
  const h = { pending: new Map(), nextId: 1 };
  hub = h;
  h.ready = new Promise((resolve, reject) => {
    const sock = net.connect(SOCK);
    h.sock = sock;
    const t = setTimeout(() => { sock.destroy(); reject(new Error('timed out connecting to the Chrome bridge')); }, 3000);
    sock.setEncoding('utf8');
    sock.on('connect', () => {
      clearTimeout(t);
      hubRequest(h, 'hub.hello', { label: sessionLabel(), session: SESSION, agent: agentName(), caps: ['autoShot'], shotsDir: KEEP_DIR, pid: process.pid, ppid: process.ppid }, 5000).then(() => resolve(h), reject);
    });
    sock.on('data', lineReader((line) => {
      let m;
      try { m = JSON.parse(line); } catch { return; }
      const p = h.pending.get(m.id);
      if (!p) return;
      h.pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(new Error(m.error.message)); else p.resolve(m.result);
    }));
    sock.on('error', (e) => { clearTimeout(t); reject(notConnected(e)); });
    sock.on('close', () => {
      if (hub === h) hub = null;
      for (const p of h.pending.values()) { clearTimeout(p.timer); p.reject(new Error('connection to Chrome closed (extension reloaded or Chrome exited); retry')); }
      h.pending.clear();
    });
  });
  h.ready.catch(() => { if (hub === h) hub = null; });
  return h.ready;
}

// Reloading the extension restarts the hub for a second or two: wait for it instead of failing the call.
// Only failures to connect are retried, never a request that was already sent.
async function callChrome(method, params) {
  const deadline = Date.now() + 8000;
  for (;;) {
    let h;
    try {
      h = await connectHub();
    } catch (e) {
      if (Date.now() > deadline) throw e;
      await new Promise((r) => setTimeout(r, 400));
      continue;
    }
    return hubRequest(h, method, params, CALL_TIMEOUT_MS);
  }
}

// ---------- result formatting ----------
function imageSize(buf, mime) {
  if (mime === 'image/png') return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20) };
  let i = 2;
  while (i + 9 < buf.length) {
    if (buf[i] !== 0xff) { i++; continue; }
    const marker = buf[i + 1];
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
      return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    }
    i += 2 + buf.readUInt16BE(i + 2);
  }
  return { width: 0, height: 0 };
}

function saveShot(buf, ext) {
  fs.mkdirSync(SHOTS_DIR, { recursive: true, mode: 0o700 });
  const file = path.join(SHOTS_DIR, `shot-${Date.now()}-${crypto.randomBytes(3).toString('hex')}.${ext}`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  const old = fs.readdirSync(SHOTS_DIR).sort();
  for (const f of old.slice(0, Math.max(0, old.length - 200))) fs.rmSync(path.join(SHOTS_DIR, f), { force: true });
  return file;
}

let keptCount = 0;
let sessionDir = null;
function keepShot(buf, tool) {
  if (!sessionDir) {
    const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 19);
    sessionDir = path.join(KEEP_DIR, `${stamp}_${sessionLabel().replace(/[^\w.-]+/g, '-').replace(/^-+|-+$/g, '')}`);
  }
  fs.mkdirSync(sessionDir, { recursive: true, mode: 0o700 });
  const file = path.join(sessionDir, `${String(++keptCount).padStart(4, '0')}-${tool}.jpg`);
  fs.writeFileSync(file, buf, { mode: 0o600 });
  return file;
}

function text(t, isError = false) {
  let s = String(t);
  if (s.length > MAX_TEXT) s = s.slice(0, MAX_TEXT) + `\n…[truncated ${s.length - MAX_TEXT} chars]`;
  return { content: [{ type: 'text', text: s }], ...(isError ? { isError: true } : {}) };
}

function formatResult(name, r) {
  if (name === 'screenshot' && r && r.image) {
    const buf = Buffer.from(r.image, 'base64');
    const { width, height } = imageSize(buf, r.mimeType);
    const file = r.persist ? keepShot(buf, 'screenshot') : saveShot(buf, r.mimeType === 'image/png' ? 'png' : 'jpg');
    const k = +(width ? r.cssWidth / width : 1).toFixed(4);
    let how;
    if (r.fullPage) how = 'Full-page image (page coordinates, not for clicking).';
    else if (r.region) how = `Zoomed region at (${r.region.x}, ${r.region.y}): a point at image (ix, iy) is x = ${r.region.x} + ix * ${k}, y = ${r.region.y} + iy * ${k}.`;
    else how = k === 1 ? 'Image pixels = click coordinates.' : `To click a point seen at image (ix, iy), pass x = ix * ${k}, y = iy * ${k}.`;
    return {
      content: [
        { type: 'image', data: r.image, mimeType: r.mimeType },
        { type: 'text', text: `${r.title} — ${r.url}\nImage ${width}x${height}, ${r.region ? 'region' : r.fullPage ? 'page' : 'viewport'} ${Math.round(r.cssWidth)}x${Math.round(r.cssHeight)} CSS px, scroll (${Math.round(r.scrollX)}, ${Math.round(r.scrollY)}). ${how}\nSaved: ${file}${process.env.CODEX_CHROME_DEBUG ? `\n[frame after ${r.nudges}]` : ''}` },
      ],
    };
  }
  if (r && r.autoShot) {
    // Images mode: the user wants screenshots; reads show one to the agent, actions just keep one on disk.
    const { image, mimeType, inline, tool } = r.autoShot;
    const file = keepShot(Buffer.from(image, 'base64'), tool || name);
    const out = text(`${r.text}\n[screenshot saved: ${file}]`);
    if (inline) out.content.unshift({ type: 'image', data: image, mimeType });
    return out;
  }
  if (r && typeof r.text === 'string' && Object.keys(r).length === 1) return text(r.text);
  return text(JSON.stringify(r));
}

async function callTool(name, args) {
  if (!TOOL_NAMES.has(name)) return text(`unknown tool ${name}`, true);
  try {
    const j = JSON_ARGS[name];
    if (j && typeof args[j[0]] === 'string') {
      const raw = args[j[0]].trim();
      try { args = { ...args, [j[0]]: raw ? JSON.parse(raw) : j[1] }; } catch (e) { return text(`${j[0]} must be valid JSON: ${e.message}`, true); }
    }
    if (!ANIMATE) args = { ...args, animate: false };
    if (typeof args.saveTo === 'string' && args.saveTo && (name === 'get_text' || name === 'evaluate')) {
      // Save straight to disk: the page content never has to pass through the agent's context.
      const file = path.resolve(args.saveTo);
      const { saveTo: _, ...rest } = args;
      const r = await callChrome(name, name === 'get_text' ? { ...rest, offset: rest.offset || 0, maxChars: 20000000 } : rest);
      const body = r && typeof r.text === 'string' ? r.text : JSON.stringify(r);
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, body);
      const first = body.split('\n').find((l) => l.trim()) || '';
      return text(`saved ${body.length} chars to ${file}\nstarts with: ${first.slice(0, 160)}`);
    }
    if (name === 'file_upload' && Array.isArray(args.paths)) {
      args = { ...args, paths: args.paths.map((p) => path.resolve(p)) };
      const missing = args.paths.filter((p) => !fs.existsSync(p));
      if (missing.length) return text(`file not found: ${missing.join(', ')}`, true);
    }
    return formatResult(name, await callChrome(name, args));
  } catch (e) {
    return text(e.message, true);
  }
}

// ---------- MCP stdio ----------
function send(msg) { process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...msg }) + '\n'); }

async function handle(msg) {
  const { id, method, params } = msg;
  if (id === undefined || id === null) return;
  try {
    switch (method) {
      case 'initialize':
        clientName = String(params?.clientInfo?.name || '');
        // Connect right away (and again whenever Chrome restarts) so the extension popup lists every open session.
        setTimeout(() => connectHub().catch(() => {}), 50);
        setInterval(() => { if (!hub) connectHub().catch(() => {}); }, 10000).unref();
        return send({ id, result: {
          protocolVersion: typeof params?.protocolVersion === 'string' ? params.protocolVersion : '2025-06-18',
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: 'codex-chrome-bridge', version: VERSION },
          instructions: INSTRUCTIONS,
        } });
      case 'ping':
        return send({ id, result: {} });
      case 'tools/list':
        return send({ id, result: { tools: TOOLS } });
      case 'tools/call':
        return send({ id, result: await callTool(params?.name, params?.arguments || {}) });
      default:
        return send({ id, error: { code: -32601, message: `method not found: ${method}` } });
    }
  } catch (e) {
    send({ id, error: { code: -32603, message: e.message } });
  }
}

process.stdin.setEncoding('utf8');
process.stdin.on('data', lineReader((line) => {
  let msg;
  try { msg = JSON.parse(line); } catch { return send({ id: null, error: { code: -32700, message: 'parse error' } }); }
  for (const m of Array.isArray(msg) ? msg : [msg]) handle(m);
}));
process.stdin.on('end', () => process.exit(0));
process.on('uncaughtException', (e) => process.stderr.write(`[codex-chrome mcp] ${e.stack}\n`));
