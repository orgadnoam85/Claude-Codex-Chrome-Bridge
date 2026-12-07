#!/usr/bin/env node
'use strict';
// End-to-end: real Chromium (throwaway profile, hidden Xvfb display) + the extension + hub + MCP server.
// Usage: node test/e2e-chromium.js   (CHROME_BIN=/usr/bin/chromium, HEADFUL=1 to use the current DISPLAY)
const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const EXT = path.join(ROOT, 'extension');
const EXT_ID = 'mgdfbhejondfibiokaifcpbpceeffhmd';
const CHROME = process.env.CHROME_BIN || 'chromium';
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ccb-e2e-'));
const SOCK = path.join(tmp, 'hub.sock');
const procs = [];

const PAGE = (name) => `<!doctype html><html style="background:#f7f7f5"><head><title>T-${name}</title></head><body style="height:3000px;margin:0">
<h1>Test ${name}</h1>
<a href="/about">About us</a>
<input id="name" placeholder="Your name">
<select id="color"><option value="r">Red</option><option value="g">Green</option></select>
<label><input type="checkbox" id="agree"> I agree</label>
<button id="btn" onclick="document.getElementById('out').textContent='clicked:'+document.getElementById('name').value">Go</button>
<div id="card" style="cursor:pointer;display:inline-block;padding:8px;border:1px solid #888">Fancy card</div>
<input type="file" id="file">
<custom-el></custom-el>
<button id="ask" onclick="document.getElementById('dlg').textContent = confirm('Sure?') ? 'yes' : 'no'">Ask</button>
<div id="dragsrc" draggable="true" style="display:inline-block;width:80px;height:30px;background:#ddd">Drag me</div>
<div id="dropzone" style="display:inline-block;width:120px;height:40px;border:2px dashed #888">Drop here</div>
<div id="slider" style="position:relative;width:200px;height:20px;background:#eee"><div id="knob" style="position:absolute;left:0;top:0;width:20px;height:20px;background:#333"></div></div>
<div id="out"></div><div id="out2"></div><div id="keys"></div><div id="dlg"></div>
<p id="bottom" style="position:absolute;top:2800px">Bottom marker</p>
<script>
document.getElementById('card').addEventListener('click', () => { document.getElementById('out2').textContent = 'card clicked'; });
document.getElementById('name').addEventListener('keydown', (e) => { if (e.key === 'Enter') document.getElementById('keys').textContent = 'enter:' + e.target.value; });
document.getElementById('file').addEventListener('change', (e) => { document.getElementById('out').textContent = 'file:' + e.target.files[0].name; });
customElements.define('custom-el', class extends HTMLElement { connectedCallback() {
  const s = this.attachShadow({ mode: 'open' }); s.innerHTML = '<button>Shadow Btn</button>';
  s.querySelector('button').onclick = () => { document.title += ' shadow'; }; } });
const $ = (id) => document.getElementById(id);
$('dragsrc').addEventListener('dragstart', (e) => e.dataTransfer.setData('text/plain', 'payload'));
$('dropzone').addEventListener('dragover', (e) => e.preventDefault());
$('dropzone').addEventListener('drop', (e) => { e.preventDefault(); $('dropzone').textContent = 'dropped:' + e.dataTransfer.getData('text/plain'); });
let sliding = false;
$('knob').addEventListener('mousedown', () => { sliding = true; });
document.addEventListener('mousemove', (e) => { if (sliding) $('knob').style.left = Math.max(0, Math.min(180, e.clientX - $('slider').getBoundingClientRect().left - 10)) + 'px'; });
document.addEventListener('mouseup', () => { if (sliding) { sliding = false; $('slider').dataset.v = $('knob').style.left; } });
console.log('page loaded', location.search);
fetch('/ping?' + Date.now());
setTimeout(() => { const p = document.createElement('p'); p.textContent = 'late text'; document.body.appendChild(p); }, 1500);
</script></body></html>`;

function cleanup() {
  for (const p of procs.reverse()) try { p.kill('SIGKILL'); } catch {}
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch {}
}

function mcpClient(extraEnv = { CODEX_CHROME_LABEL: 'Codex · e2e' }) {
  const p = spawn(process.execPath, [path.join(ROOT, 'host', 'mcp-server.js')], { env: { ...process.env, CODEX_CHROME_SOCKET: SOCK, CODEX_CHROME_SHOTS_DIR: path.join(tmp, 'kept'), ...extraEnv }, stdio: ['pipe', 'pipe', 'inherit'] });
  procs.push(p);
  const waiters = new Map();
  let buf = '';
  let nextId = 1;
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
  const rpc = (method, params) => new Promise((res) => { const id = nextId++; waiters.set(id, res); p.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n'); });
  const call = async (name, args = {}) => {
    const t = Date.now();
    const r = (await rpc('tools/call', { name, arguments: args })).result;
    const txt = r.content.filter((c) => c.type === 'text').map((c) => c.text).join('\n');
    if (r.isError) throw new Error(`${name} failed: ${txt}`);
    return { txt, r, ms: Date.now() - t };
  };
  return { rpc, call, kill: () => p.kill() };
}

const refOf = (snapshot, re) => {
  const m = snapshot.match(new RegExp(`\\[(e\\d+)\\] ${re}`));
  assert.ok(m, `no element matching /${re}/ in:\n${snapshot}`);
  return m[1];
};
const ok = (msg, ms) => console.log(`ok  ${msg}${ms !== undefined ? ` (${ms} ms)` : ''}`);

async function main() {
  const server = http.createServer((req, res) => {
    if (req.url.startsWith('/ping')) { res.end('pong'); return; }
    res.setHeader('content-type', 'text/html');
    res.end(PAGE(new URL(req.url, 'http://x').searchParams.get('n') || 'x'));
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${server.address().port}/`;

  const profile = path.join(tmp, 'profile');
  fs.mkdirSync(path.join(profile, 'NativeMessagingHosts'), { recursive: true });
  const wrapper = path.join(tmp, 'host.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.execPath}" "${path.join(ROOT, 'host', 'native-host.js')}" "$@"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(profile, 'NativeMessagingHosts', 'com.codex.chrome_bridge.json'), JSON.stringify({
    name: 'com.codex.chrome_bridge', description: 'test', path: wrapper, type: 'stdio', allowed_origins: [`chrome-extension://${EXT_ID}/`],
  }));

  const env = { ...process.env, CODEX_CHROME_SOCKET: SOCK };
  if (!process.env.HEADFUL) {
    const xvfb = spawn('Xvfb', [':97', '-screen', '0', '1400x900x24', '-nolisten', 'tcp'], { stdio: 'ignore' });
    procs.push(xvfb);
    env.DISPLAY = ':97';
    await new Promise((r) => setTimeout(r, 800));
  }
  const chrome = spawn(CHROME, [
    `--user-data-dir=${profile}`, `--load-extension=${EXT}`, `--disable-extensions-except=${EXT}`,
    '--disable-features=DisableLoadExtensionCommandLineSwitch', '--no-first-run', '--no-default-browser-check',
    '--password-store=basic', '--window-size=1280,800', 'about:blank',
  ], { env, stdio: ['ignore', 'ignore', 'pipe'] });
  procs.push(chrome);
  let chromeErr = '';
  chrome.stderr.on('data', (c) => { chromeErr += c; });

  const t0 = Date.now();
  while (!fs.existsSync(SOCK)) {
    if (Date.now() - t0 > 25000) throw new Error(`hub socket never appeared. Chromium stderr:\n${chromeErr.slice(-3000)}`);
    await new Promise((r) => setTimeout(r, 200));
  }
  ok('Chromium started the extension, which started the hub', Date.now() - t0);

  const { rpc, call } = mcpClient();
  await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'codex-mcp-client', version: '0' } });

  let r = await call('browser_status');
  assert.match(r.txt, /Connected to Chrome/);
  ok('browser_status: ' + r.txt.split('.')[0], r.ms);

  const userWin = JSON.parse((await call('chrome_api', { path: 'windows.getAll', args: '[]' })).txt)[0].id;
  const [c1, c2] = await Promise.all([call('tab_create', { url: base + '?n=one' }), call('tab_create', { url: base + '?n=two' })]);
  const tabIdOf = (txt) => Number(txt.match(/tabId=(\d+)/)[1]);
  const winOf = (txt) => Number(txt.match(/window=(\d+)/)[1]);
  const t1 = tabIdOf(c1.txt);
  const t2 = tabIdOf(c2.txt);
  assert.match(c1.txt, /complete "T-one"/);
  assert.equal(winOf(c1.txt), winOf(c2.txt), 'both tabs in one session window');
  assert.notEqual(winOf(c1.txt), userWin, 'session window is not the user window');
  ok(`two tabs created in parallel in the session's own window: ${t1}, ${t2}`, Math.max(c1.ms, c2.ms));

  r = await call('tabs_list');
  assert.match(r.txt, new RegExp(`tab ${t1} \\[[^\\]]*group "Codex · e2e"`));
  assert.match(r.txt, /\(agent window\)/);
  assert.match(r.txt, /about:blank/);
  ok('tabs_list sees every tab and marks the agent window and group', r.ms);

  const [s1, s2] = await Promise.all([call('read_page', { tabId: t1 }), call('read_page', { tabId: t2 })]);
  const name1 = refOf(s1.txt, 'textbox "Your name"');
  const go1 = refOf(s1.txt, 'button "Go"');
  const shadow1 = refOf(s1.txt, 'button "Shadow Btn"');
  const name2 = refOf(s2.txt, 'textbox "Your name"');
  const card2 = refOf(s2.txt, 'clickable "Fancy card"');
  ok('read_page in parallel: inputs, buttons, shadow-DOM button, cursor:pointer card', Math.max(s1.ms, s2.ms));

  const [ty1, ty2] = await Promise.all([
    call('type', { tabId: t1, ref: name1, text: 'Alice' }),
    call('type', { tabId: t2, ref: name2, text: 'Bob', submit: true }),
  ]);
  ok('typed into both background tabs at once', Math.max(ty1.ms, ty2.ms));

  r = await call('click', { tabId: t1, ref: go1 });
  assert.doesNotMatch(r.txt, /warning/);
  r = await call('get_text', { tabId: t1 });
  assert.match(r.txt, /clicked:Alice/);
  ok('real mouse click in the agent window', r.ms);

  const tu = tabIdOf((await call('tab_create', { url: base + '?n=user', windowId: userWin })).txt);
  const su = await call('read_page', { tabId: tu });
  await call('type', { tabId: tu, ref: refOf(su.txt, 'textbox "Your name"'), text: 'Dana' });
  await call('click', { tabId: tu, ref: refOf(su.txt, 'button "Go"') });
  r = await call('get_text', { tabId: tu });
  assert.match(r.txt, /clicked:Dana/);
  ok("type + real click in a background tab of the user's window");

  r = await call('get_text', { tabId: t2 });
  assert.match(r.txt, /enter:Bob/);
  await call('click', { tabId: t2, ref: card2 });
  r = await call('get_text', { tabId: t2 });
  assert.match(r.txt, /card clicked/);
  ok('Enter key and framework-style click handler work');

  await call('click', { tabId: t1, ref: shadow1 });
  r = await call('evaluate', { tabId: t1, expression: 'document.title' });
  assert.equal(r.txt, 'T-one shadow');
  ok('click inside shadow DOM');

  await call('form_input', { tabId: t1, selector: '#color', value: 'Green' });
  await call('form_input', { tabId: t1, selector: '#agree', value: 'true' });
  r = await call('evaluate', { tabId: t1, expression: '({c: color.value, a: agree.checked})' });
  assert.deepEqual(JSON.parse(r.txt), { c: 'g', a: true });
  ok('form_input: select by visible text, checkbox');

  await call('type', { tabId: t1, selector: '#name', text: 'Carol', clear: true });
  await call('press_key', { tabId: t1, keys: 'End Shift+ArrowLeft Backspace' });
  r = await call('evaluate', { tabId: t1, expression: 'document.getElementById("name").value' });
  assert.equal(r.txt, 'Caro');
  await call('type', { tabId: t1, selector: '#name', text: 'Zé שלום', clear: true, perKey: true });
  r = await call('evaluate', { tabId: t1, expression: 'document.getElementById("name").value' });
  assert.equal(r.txt, 'Zé שלום');
  ok('clear + key combos + per-key typing (Hebrew included)');

  const [sh2, sh1] = await Promise.all([call('screenshot', { tabId: t2 }), call('screenshot', { tabId: t1, fullPage: true, maxWidth: 800 })]);
  assert.equal(sh2.r.content[0].type, 'image');
  const dims = sh2.txt.match(/Image (\d+)x(\d+)/);
  assert.ok(Number(dims[1]) > 100 && Number(dims[2]) > 100, sh2.txt);
  const saved = sh2.txt.match(/Saved: (.+)$/m)[1];
  assert.ok(fs.statSync(saved).size > 1000);
  fs.copyFileSync(saved, path.join(os.tmpdir(), 'ccb-e2e-last-shot.jpg'));
  assert.match(sh1.txt, /Image 800x/);
  ok(`screenshots of background tabs: ${dims[1]}x${dims[2]} viewport, full page at 800px wide`, Math.max(sh1.ms, sh2.ms));

  r = await call('scroll', { tabId: t1, deltaY: 900 });
  assert.match(r.txt, /y=(?!0 )\d+/);
  r = await call('scroll', { tabId: t1, selector: '#bottom' });
  r = await call('evaluate', { tabId: t1, expression: 'scrollY > 2000' });
  assert.equal(r.txt, 'true');
  ok('wheel scroll and scroll-into-view');

  r = await call('read_console', { tabId: t1 });
  r = await call('read_network', { tabId: t1 });
  await call('navigate', { tabId: t1, action: 'reload' });
  r = await call('wait_for', { tabId: t1, text: 'late text', timeoutMs: 8000 });
  ok('reload + wait_for late text: ' + r.txt, r.ms);
  r = await call('read_console', { tabId: t1 });
  assert.match(r.txt, /\[log\] page loaded \?n=one/);
  r = await call('read_network', { tabId: t1 });
  assert.match(r.txt, /GET 200 \w+ http:\/\/127\.0\.0\.1:\d+\/ping/);
  ok('console + network capture after reload');

  const upload = path.join(tmp, 'hello.txt');
  fs.writeFileSync(upload, 'hi');
  await call('file_upload', { tabId: t1, selector: '#file', paths: [upload] });
  r = await call('get_text', { tabId: t1 });
  assert.match(r.txt, /file:hello\.txt/);
  ok('file_upload');

  r = await call('evaluate', { tabId: t1, expression: 'await new Promise(r => setTimeout(() => r(6 * 7), 50))' });
  assert.equal(r.txt, '42');
  r = await call('cdp', { tabId: t1, method: 'Page.getFrameTree', params: '{}' });
  assert.match(r.txt, /frameTree/);
  r = await call('chrome_api', { path: 'windows.getAll', args: '[{"populate":false}]' });
  assert.ok(JSON.parse(r.txt).length >= 1);
  ok('evaluate (top-level await), raw cdp, chrome_api');

  r = await call('evaluate', { tabId: t1, expression: 'fetch("/ping").then(r => r.text())' });
  assert.equal(r.txt, 'pong');
  ok('evaluate awaits a returned promise');

  r = await call('get_text', { tabId: t1 });
  assert.match(r.txt, /^# Test one$/m);
  assert.match(r.txt, /\[About us\]\(http:\/\/127\.0\.0\.1:\d+\/about\)/);
  assert.match(r.txt, /\[select "" = "(Red|Green)"\]|\[select "[^"]*" = "/);
  r = await call('get_text', { tabId: t1, format: 'text' });
  assert.doesNotMatch(r.txt, /\]\(http/);
  ok('get_text: DOM → Markdown (headings, links with URLs, form fields), plain text on request');
  const savedMd = path.join(tmp, 'saved', 'page.md');
  r = await call('get_text', { tabId: t1, saveTo: savedMd });
  assert.match(r.txt, /^saved \d+ chars to /);
  assert.ok(fs.readFileSync(savedMd, 'utf8').includes('# Test one'));
  r = await call('evaluate', { tabId: t1, expression: '"x".repeat(100000)', saveTo: path.join(tmp, 'saved', 'big.txt') });
  assert.equal(fs.readFileSync(path.join(tmp, 'saved', 'big.txt'), 'utf8').length, 100000);
  assert.ok(r.txt.length < 400, 'saveTo result should be a short summary');
  ok('saveTo writes get_text / evaluate output straight to a file (100k chars, no truncation)');

  await call('chrome_api', { path: 'storage.local.set', args: '[{"readMode":"images"}]' });
  r = await call('read_page', { tabId: t1 });
  assert.equal(r.r.content[0].type, 'image');
  const kept1 = r.txt.match(/screenshot saved: ([^\]\n]+)\]/)[1];
  r = await call('click', { tabId: t1, selector: '#btn' });
  assert.equal(r.r.content[0].type, 'text');
  const kept2 = r.txt.match(/screenshot saved: ([^\]\n]+)\]/)[1];
  assert.ok(fs.existsSync(kept1) && fs.existsSync(kept2) && /-read_page\.jpg$/.test(kept1) && /-click\.jpg$/.test(kept2), `${kept1} ${kept2}`);
  await call('chrome_api', { path: 'storage.local.set', args: '[{"readMode":"text"}]' });
  r = await call('read_page', { tabId: t1 });
  assert.equal(r.r.content[0].type, 'text');
  assert.doesNotMatch(r.txt, /screenshot saved/);
  ok('Images mode: reads come with a screenshot, actions keep one on disk; Text mode is text only');

  r = await call('click', { tabId: t1, selector: '#ask' });
  assert.match(r.txt, /confirm dialog is open/);
  await assert.rejects(call('get_text', { tabId: t1 }), /dialog is open/);
  await call('handle_dialog', { tabId: t1, accept: true });
  r = await call('get_text', { tabId: t1, selector: '#dlg' });
  assert.match(r.txt, /yes/);
  ok('confirm() dialog is reported, blocks page tools, then accepted');

  r = await call('drag', { tabId: t1, fromSelector: '#dragsrc', toSelector: '#dropzone' });
  assert.match(r.txt, /HTML5/);
  r = await call('get_text', { tabId: t1, selector: '#dropzone' });
  assert.match(r.txt, /dropped:payload/);
  await call('scroll', { tabId: t1, selector: '#slider' });
  const rect = JSON.parse((await call('evaluate', { tabId: t1, expression: 'JSON.stringify(document.getElementById("slider").getBoundingClientRect())' })).txt);
  await call('drag', { tabId: t1, fromSelector: '#knob', toX: rect.left + 150, toY: rect.top + 10 });
  r = await call('evaluate', { tabId: t1, expression: 'document.getElementById("slider").dataset.v' });
  assert.equal(r.txt, '140px');
  ok('drag: HTML5 drag and drop, and a mouse-driven slider');

  await new Promise((res) => setTimeout(res, 5000));
  r = await call('screenshot', { tabId: t2 });
  assert.ok(r.ms < 3000, `idle background screenshot took ${r.ms} ms`);
  ok('screenshot of a background tab idle for 5 s', r.ms);

  const activeId = async () => JSON.parse((await call('chrome_api', { path: 'tabs.query', args: JSON.stringify([{ active: true, windowId: userWin }]) })).txt)[0].id;
  const userTab = await activeId();
  const extra = [];
  for (let i = 0; i < 2; i++) extra.push(tabIdOf((await call('tab_create', { url: base + '?n=p' + i })).txt));
  await new Promise((res) => setTimeout(res, 3000));
  const par = await Promise.all([t1, t2, tu, ...extra].map((tabId) => call('screenshot', { tabId })));
  assert.equal(await activeId(), userTab, "parallel screenshots changed the user window's active tab");
  await call('tab_close', { tabIds: [...extra, tu] });
  ok(`5 parallel screenshots, agent window + user-window background tab (${par.map((p) => p.ms).join('/')} ms), user's tab unchanged`);


  // Two agents (Codex + Claude), two tabs each, all four driven at the same time.
  const claude = mcpClient({ CODEX_CHROME_LABEL: 'Claude · e2e' });
  await claude.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
  r = await claude.call('browser_status');
  assert.match(r.txt, /2 agent session\(s\) connected/);
  const agents = [{ name: 'codex', call }, { name: 'claude', call: claude.call }];
  const tStart = Date.now();
  const jobs = await Promise.all(agents.flatMap((ag) => [0, 1].map(async (i) => {
    const t0 = Date.now();
    const created = (await ag.call('tab_create', { url: base + `?n=${ag.name}${i}`, newWindow: i === 1 })).txt;
    const tab = tabIdOf(created);
    if (i === 0) assert.equal(winOf(created), winOf(c1.txt), `${ag.name} should share the existing agent window`);
    const snap = await ag.call('read_page', { tabId: tab });
    await ag.call('type', { tabId: tab, ref: refOf(snap.txt, 'textbox "Your name"'), text: `${ag.name}-${i}` });
    await ag.call('click', { tabId: tab, ref: refOf(snap.txt, 'button "Go"') });
    const out = await ag.call('get_text', { tabId: tab, selector: '#out' });
    assert.match(out.txt, new RegExp(`clicked:${ag.name}-${i}`));
    await ag.call('screenshot', { tabId: tab });
    return { tab, ms: Date.now() - t0, ag };
  })));
  const wall = Date.now() - tStart;
  const sum = jobs.reduce((n, j) => n + j.ms, 0);
  r = await call('tabs_list');
  assert.match(r.txt, /group "Claude · e2e"/);
  for (const j of jobs) await j.ag.call('tab_close', { tabIds: [j.tab] });
  assert.ok(wall < sum * 0.7, `not parallel: wall ${wall} ms vs sum ${sum} ms`);
  ok(`2 agents x 2 tabs at once (shared agent window + newWindow), each correct: ${wall} ms wall vs ${sum} ms if run one by one`);

  const many = [];
  for (let i = 0; i < 70; i++) many.push(JSON.parse((await call('chrome_api', { path: 'tabs.create', args: '[{"url":"about:blank","active":false}]' })).txt).id);
  r = await call('tabs_list');
  assert.match(r.txt, /more tabs not listed/);
  const listChars = r.txt.length;
  r = await call('tabs_list', { query: 'T-one' });
  assert.match(r.txt, /^1 tabs/);
  await call('tab_close', { tabIds: many });
  ok(`tabs_list with 70+ tabs stays small (${listChars} chars) and query finds the one tab`);
  r = await call('screenshot', { tabId: t2, region: { x: 0, y: 0, width: 300, height: 120 } });
  assert.match(r.txt, /Image 300x120, region/);
  ok('zoomed region screenshot', r.ms);

  await call('tab_activate', { tabId: t1 });
  await call('scroll', { tabId: t1, selector: '#btn' });
  const tA = Date.now();
  await call('click', { tabId: t1, selector: '#btn' });
  const glideMs = Date.now() - tA;
  r = await call('evaluate', { tabId: t1, expression: 'document.querySelector("[data-codex-overlay]")?.matches(":popover-open")' });
  assert.equal(r.txt, 'true');
  assert.ok(glideMs >= 150, `click in the visible tab took only ${glideMs} ms; no glide?`);
  const br = JSON.parse((await call('evaluate', { tabId: t1, expression: 'JSON.stringify(document.getElementById("btn").getBoundingClientRect())' })).txt);
  const clip = { x: Math.max(0, br.left - 160), y: Math.max(0, br.top - 70) + (await call('evaluate', { tabId: t1, expression: 'scrollY' }).then((x) => Number(x.txt))), width: 360, height: 170, scale: 1 };
  const raw = await call('cdp', { tabId: t1, method: 'Page.captureScreenshot', params: JSON.stringify({ format: 'jpeg', quality: 85, clip }) });
  fs.writeFileSync(path.join(os.tmpdir(), 'ccb-e2e-pointer.jpg'), Buffer.from(JSON.parse(raw.txt).data, 'base64'));
  r = await call('screenshot', { tabId: t1 });
  fs.copyFileSync(r.txt.match(/Saved: (.+)$/m)[1], path.join(os.tmpdir(), 'ccb-e2e-active-shot.jpg'));
  ok(`visible tab: pointer overlay in the top layer, glide + click took ${glideMs} ms`);

  await call('navigate', { tabId: t2, url: base + '?n=three' });
  r = await call('navigate', { tabId: t2, action: 'back' });
  assert.match(r.txt, /n=two/);
  ok('navigate + back', r.ms);

  r = await call('tab_activate', { tabId: t2 });
  await call('tab_close', { tabIds: [t1, t2] });
  r = await call('tabs_list');
  assert.doesNotMatch(r.txt, new RegExp(`tab ${t1} `));
  ok('tab_activate + tab_close');

  // A finished session leaves nothing behind: its tabs close after the grace period.
  await call('chrome_api', { path: 'storage.local.set', args: '[{"closeEndedDelayMs":1500}]' });
  const temp = mcpClient({ CODEX_CHROME_LABEL: 'Agent · temp' });
  await temp.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'temp-agent', version: '0' } });
  const tempTab = tabIdOf((await temp.call('tab_create', { url: base + '?n=temp' })).txt);
  temp.kill();
  await new Promise((res) => setTimeout(res, 3500));
  r = await call('tabs_list');
  assert.doesNotMatch(r.txt, new RegExp(`tab ${tempTab} `), 'tab of the ended session is still open');
  ok('tabs of an ended session are closed after the grace period');

  // Windows the worker does not remember (opened before a reload) are recognised by their agent tab groups.
  for (const w of JSON.parse((await call('chrome_api', { path: 'windows.getAll', args: '[]' })).txt)) {
    if (w.id !== userWin) await call('chrome_api', { path: 'windows.remove', args: JSON.stringify([w.id]) });
  }
  const manual = JSON.parse((await call('chrome_api', { path: 'windows.create', args: JSON.stringify([{ url: base + '?n=manual', focused: false }]) })).txt);
  const gid = JSON.parse((await call('chrome_api', { path: 'tabs.group', args: JSON.stringify([{ tabIds: [manual.tabs[0].id], createProperties: { windowId: manual.id } }]) })).txt);
  await call('chrome_api', { path: 'tabGroups.update', args: JSON.stringify([gid, { title: 'Codex · opened-before-reload' }]) });
  const fresh = mcpClient({ CODEX_CHROME_LABEL: 'Claude · after-reload' });
  await fresh.rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'claude-code', version: '0' } });
  const after = (await fresh.call('tab_create', { url: base + '?n=after' })).txt;
  assert.equal(winOf(after), manual.id, 'a new session should reuse the window that holds an agent tab group');
  ok('agent windows the worker forgot (e.g. after a reload) are reused, not duplicated');

  console.log(`ALL PASSED (screenshot copy: ${path.join(os.tmpdir(), 'ccb-e2e-last-shot.jpg')})`);
  server.close();
}

main().then(() => { cleanup(); process.exit(0); }, (e) => { console.error('FAILED:', e.message); cleanup(); process.exit(1); });
