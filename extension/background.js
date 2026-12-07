import { pageAgent, findUploadTarget } from './page-agent.js';

const HOST = 'com.codex.chrome_bridge';
const VERSION = chrome.runtime.getManifest().version;
const IDLE_DETACH_MS = 5 * 60 * 1000;
const MAX_WAIT_MS = 50000;
const GROUP_COLORS = ['blue', 'purple', 'cyan', 'green', 'orange', 'pink', 'yellow', 'red', 'grey'];

// ---------- native host connection ----------
let port = null;
let retryMs = 1000;
let retryTimer = null;
let hostConnected = false;
let sessions = [];
const lastAction = new Map();

function setBadge() {
  const n = sessions.length;
  chrome.action.setBadgeText({ text: hostConnected ? (n ? String(n) : '') : '!' });
  chrome.action.setBadgeBackgroundColor({ color: hostConnected ? '#2f6fde' : '#c62828' });
  chrome.action.setTitle({
    title: hostConnected ? `Chrome Bridge: ${n} open session${n === 1 ? '' : 's'}` : 'Chrome Bridge: not connected to the native host (run install.sh)',
  });
}

function connect() {
  if (port) return;
  clearTimeout(retryTimer);
  retryTimer = null;
  let p;
  try { p = chrome.runtime.connectNative(HOST); } catch { scheduleRetry(); return; }
  port = p;
  p.onMessage.addListener((m) => {
    if (m.type === 'welcome') { retryMs = 1000; hostConnected = true; setBadge(); return; }
    if (m.type === 'clients') {
      const before = sessions;
      sessions = m.clients || [];
      for (const k of lastAction.keys()) if (!sessions.some((s) => s.session === k)) lastAction.delete(k);
      for (const gone of before.filter((b) => !sessions.some((s) => s.session === b.session))) scheduleCleanup(gone);
      setBadge();
      return;
    }
    onHostMessage(m);
  });
  p.onDisconnect.addListener(() => {
    console.warn('[codex-bridge] native host disconnected:', chrome.runtime.lastError?.message);
    if (port === p) port = null;
    hostConnected = false;
    sessions = [];
    setBadge();
    scheduleRetry();
  });
  p.postMessage({ type: 'hello', version: VERSION, userAgent: navigator.userAgent });
}

function scheduleRetry() {
  if (retryTimer) return;
  retryTimer = setTimeout(() => { retryTimer = null; connect(); }, retryMs);
  retryMs = Math.min(retryMs * 2, 60000);
}

function post(msg) {
  try { port?.postMessage(msg); } catch (e) { console.warn('[codex-bridge] post failed', e); }
}

// Tools that need the tab drawn. In an agent window the tab is brought to the front of that window first
// (the user's own windows are never touched), and calls on one window run one at a time.
const NEEDS_SHOWN = new Set(['click', 'type', 'press_key', 'scroll', 'drag', 'screenshot']);

// Reading mode chosen in the popup: 'text' (DOM → Markdown) or 'images'. In images mode every page read
// also shows the agent a screenshot, and every action saves one (MCP servers that say they can store them).
const SHOT_INLINE = new Set(['read_page', 'get_text']);
const SHOT_AFTER = new Set(['click', 'type', 'press_key', 'scroll', 'drag', 'form_input', 'navigate', 'tab_create', 'file_upload', 'handle_dialog']);
let readMode = 'text';
chrome.storage.local.get('readMode').then(({ readMode: m }) => { if (m) readMode = m; });
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.readMode) readMode = ch.readMode.newValue || 'text'; });

async function onHostMessage({ id, method, params, client }) {
  if (id === undefined) return;
  try {
    const fn = handlers[method];
    if (!fn) throw new Error(`unknown method ${method}`);
    params = params || {};
    client = client || {};
    if (client.session) lastAction.set(client.session, { method, tabId: params.tabId, at: Date.now() });
    const images = readMode === 'images' && (client.caps || []).includes('autoShot') && (SHOT_INLINE.has(method) || SHOT_AFTER.has(method));
    const tabId = Number(params.tabId);
    const tab = (NEEDS_SHOWN.has(method) || images) && Number.isInteger(tabId) ? await chrome.tabs.get(tabId).catch(() => null) : null;
    const work = async () => {
      const result = await fn(params, client);
      if (images && result && typeof result.text === 'string') {
        const shotTab = Number.isInteger(tabId) ? tabId : Number(result.text.match(/tabId=(\d+)/)?.[1]);
        if (Number.isInteger(shotTab)) {
          const shot = await captureViewport(shotTab, { maxWidth: 1280, quality: 60 }).catch(() => null);
          if (shot) result.autoShot = { image: shot.data, mimeType: 'image/jpeg', inline: SHOT_INLINE.has(method), tool: method };
        }
      }
      return result;
    };
    let result;
    if (tab && codexWindows.has(tab.windowId)) {
      const key = `win:${tab.windowId}`;
      result = await withLock(key, async () => {
        // Others are queued on this window: skip the pointer glide so everyone gets their turn fast.
        if ((lockWaiters.get(key) || 0) > 0) params.animate = false;
        const t = await chrome.tabs.get(tabId);
        if (!t.active) { await chrome.tabs.update(tabId, { active: true }); await sleep(80); }
        return work();
      });
    } else {
      result = await work();
    }
    const dlg = tabState.get(tabId)?.dialog;
    if (dlg && result && typeof result.text === 'string') result.text += `\n[${dialogMsg(dlg)}]`;
    post({ id, result });
  } catch (e) {
    post({ id, error: { message: String(e?.message || e) } });
  }
}

// ---------- debugger (CDP) per tab ----------
const tabState = new Map();
const attaching = new Map();

async function attach(tabId) {
  const st = tabState.get(tabId);
  if (st) { st.lastUsed = Date.now(); return st; }
  if (attaching.has(tabId)) return attaching.get(tabId);
  const p = (async () => {
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      if (!/already attached/i.test(e.message)) throw new Error(`cannot control tab ${tabId}: ${e.message}`);
      // "Already attached" is fine if the session is ours (left from a worker restart), not if another extension holds the tab.
      const probe = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: '1', returnByValue: true }).catch((err) => err);
      if (probe instanceof Error) throw new Error(`tab ${tabId} is held by another debugger (another extension such as Claude in Chrome, or DevTools automation); release it or use another tab`);
    }
    // Hidden tabs drop mouse and key events; focus emulation makes Chrome treat the tab as visible
    // (it stays in the background) so real input works in any tab.
    await chrome.debugger.sendCommand({ tabId }, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    for (let i = 0; i < 20; i++) {
      const v = await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: 'document.visibilityState', returnByValue: true }).catch(() => null);
      if (!v || v.result?.value === 'visible') break;
      await sleep(50);
    }
    // The first debugger attached makes Chrome show its "debugging this browser" bar a moment later,
    // which shrinks every viewport; wait for it so the first click lands where it was aimed.
    if (tabState.size === 0) {
      const height = async () => (await chrome.debugger.sendCommand({ tabId }, 'Runtime.evaluate', { expression: 'innerHeight', returnByValue: true }).catch(() => null))?.result?.value;
      const h0 = await height();
      let h = h0;
      for (let waited = 0; h === h0 && waited < 800; waited += 50) { await sleep(50); h = await height(); }
      for (let i = 0; i < 6; i++) { await sleep(60); const h2 = await height(); if (h2 === h) break; h = h2; }
    }
    await chrome.debugger.sendCommand({ tabId }, 'Page.enable').catch(() => {});
    const s = { lastUsed: Date.now(), console: null, network: null, dialog: null, dragData: null, overlay: false };
    resetDialogSignal(s);
    tabState.set(tabId, s);
    return s;
  })();
  attaching.set(tabId, p);
  try { return await p; } finally { attaching.delete(tabId); }
}

function resetDialogSignal(s) {
  s.dialogOpened = new Promise((r) => { s.signalDialog = r; });
}

function dialogMsg(d) {
  return `A ${d.type} dialog is open: ${JSON.stringify(d.message.slice(0, 300))}. Call handle_dialog to accept or dismiss it`;
}

async function cdp(tabId, method, params = {}) {
  let s = await attach(tabId);
  if (s.dialog && method !== 'Page.handleJavaScriptDialog') throw new Error(dialogMsg(s.dialog));
  let p = chrome.debugger.sendCommand({ tabId }, method, params).catch(async (e) => {
    if (!/not attached/i.test(e.message)) throw e;
    tabState.delete(tabId);
    s = await attach(tabId);
    return chrome.debugger.sendCommand({ tabId }, method, params);
  });
  // alert/confirm/prompt block the page: input and script calls would never return.
  if (/^(Input|Runtime)\./.test(method)) p = Promise.race([p, s.dialogOpened.then(() => ({ dialogOpened: true }))]);
  return p;
}

chrome.debugger.onDetach.addListener(({ tabId }) => tabState.delete(tabId));
chrome.tabs.onRemoved.addListener((tabId) => tabState.delete(tabId));

function fmtArg(o) {
  if (o.value !== undefined) return typeof o.value === 'string' ? o.value : JSON.stringify(o.value);
  if (o.unserializableValue) return o.unserializableValue;
  if (o.preview?.properties) {
    const inner = o.preview.properties.map((p) => (o.preview.subtype === 'array' ? p.value : `${p.name}: ${p.value}`)).join(', ');
    return o.preview.subtype === 'array' ? `[${inner}]` : `{${inner}}`;
  }
  return o.description || o.type;
}

function pushCapped(arr, item, cap) {
  arr.push(item);
  if (arr.length > cap) arr.splice(0, arr.length - cap);
}

chrome.debugger.onEvent.addListener(({ tabId }, method, p) => {
  const s = tabState.get(tabId);
  if (!s) return;
  if (method === 'Page.javascriptDialogOpening') {
    s.dialog = { type: p.type, message: p.message || '', defaultPrompt: p.defaultPrompt };
    s.signalDialog();
    return;
  }
  if (method === 'Page.javascriptDialogClosed') {
    s.dialog = null;
    resetDialogSignal(s);
    return;
  }
  if (method === 'Input.dragIntercepted') { s.dragData = p.data; return; }
  if (s.console) {
    if (method === 'Runtime.consoleAPICalled') {
      const f = p.stackTrace?.callFrames?.[0];
      pushCapped(s.console, { t: Date.now(), level: p.type, text: p.args.map(fmtArg).join(' '), where: f ? `${f.url}:${f.lineNumber + 1}` : '' }, 1000);
    } else if (method === 'Runtime.exceptionThrown') {
      const d = p.exceptionDetails;
      pushCapped(s.console, { t: Date.now(), level: 'exception', text: d.exception?.description || d.text, where: d.url ? `${d.url}:${d.lineNumber + 1}` : '' }, 1000);
    } else if (method === 'Log.entryAdded') {
      pushCapped(s.console, { t: Date.now(), level: p.entry.level, text: p.entry.text, where: p.entry.url || '' }, 1000);
    }
  }
  if (s.network && method.startsWith('Network.')) {
    const n = s.network;
    if (method === 'Network.requestWillBeSent') {
      n.set(p.requestId, { t: Date.now(), method: p.request.method, url: p.request.url, type: p.type, status: null });
      if (n.size > 500) n.delete(n.keys().next().value);
    } else if (method === 'Network.responseReceived') {
      const r = n.get(p.requestId);
      if (r) { r.status = p.response.status; r.mime = p.response.mimeType; }
    } else if (method === 'Network.loadingFailed') {
      const r = n.get(p.requestId);
      if (r) r.failed = p.errorText;
    }
  }
});

// ---------- helpers ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clampWait = (ms, def) => Math.max(0, Math.min(Number(ms ?? def), MAX_WAIT_MS));

function withTimeout(promise, ms, what) {
  let t;
  return Promise.race([
    promise.finally(() => clearTimeout(t)),
    new Promise((_, rej) => { t = setTimeout(() => rej(new Error(`${what} timed out after ${ms} ms`)), ms); }),
  ]);
}

function needTab(params) {
  const tabId = Number(params.tabId);
  if (!Number.isInteger(tabId)) throw new Error('tabId is required (get one from tabs_list or tab_create)');
  return tabId;
}

async function page(tabId, op, args = {}) {
  const dlg = tabState.get(tabId)?.dialog;
  if (dlg) throw new Error(dialogMsg(dlg));
  // A navigation that has not committed yet would make us read the page that is about to go away.
  for (let i = 0; i < 100; i++) {
    const t = await chrome.tabs.get(tabId).catch(() => null);
    if (!t?.pendingUrl) break;
    await sleep(100);
  }
  let res;
  try {
    [res] = await chrome.scripting.executeScript({ target: { tabId }, func: pageAgent, args: [op, args] });
  } catch (e) {
    throw new Error(`cannot read tab ${tabId}: ${e.message}`);
  }
  const v = res?.result;
  if (v && v.__error) throw new Error(v.__error);
  return v;
}

function normalizeUrl(u) {
  if (!u) return 'about:blank';
  if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return u;
  if (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(u)) return 'http://' + u;
  return 'https://' + u;
}

// Resolves on the next load-complete; the grace period skips the old page's "complete" right after a navigation starts.
function waitLoad(tabId, timeoutMs, graceMs) {
  const start = Date.now();
  return new Promise((resolve) => {
    let done = false;
    const finish = (s) => {
      if (done) return;
      done = true;
      chrome.tabs.onUpdated.removeListener(onUpd);
      clearInterval(iv);
      resolve(s);
    };
    const onUpd = (id, info) => { if (id === tabId && info.status === 'complete') finish('complete'); };
    chrome.tabs.onUpdated.addListener(onUpd);
    const iv = setInterval(async () => {
      if (Date.now() - start > timeoutMs) return finish('timeout');
      try {
        const t = await chrome.tabs.get(tabId);
        if (t.status === 'complete' && Date.now() - start >= graceMs) finish('complete');
      } catch { finish('closed'); }
    }, 250);
  });
}

async function tabInfo(tabId, loadStatus) {
  const t = await chrome.tabs.get(tabId);
  const status = loadStatus === 'timeout' ? 'still loading (wait timed out)' : t.status;
  return { text: `tabId=${t.id} window=${t.windowId} ${status} ${JSON.stringify(t.title || '')} ${t.url || t.pendingUrl}` };
}

const groupBySession = new Map();
const AGENT_GROUP = /^(Claude|Codex|Agent) · /;

// Windows holding agent tab groups (also those opened before a reload, which this worker no longer remembers).
async function agentWindowsByGroups() {
  const groups = await chrome.tabGroups.query({}).catch(() => []);
  return [...new Set(groups.filter((g) => AGENT_GROUP.test(g.title || '')).map((g) => g.windowId))];
}

// When a session ends its tabs are closed after a grace period, so finished agents do not leave tabs and
// windows behind. Skipped if the same agent process reconnected, or if the user is looking at the tab.
async function scheduleCleanup(gone) {
  const { closeEndedTabs = true, closeEndedDelayMs = 60000 } = await chrome.storage.local.get(['closeEndedTabs', 'closeEndedDelayMs']);
  if (!closeEndedTabs) return;
  const groupIds = [...groupBySession].filter(([k]) => k.startsWith(`${gone.session}:`)).map(([, g]) => g);
  if (!groupIds.length) return;
  setTimeout(async () => {
    const back = sessions.find((s) => s.session === gone.session || (gone.ppid && s.ppid === gone.ppid && s.agent === gone.agent));
    if (back) {
      for (const [k, g] of [...groupBySession]) {
        if (!k.startsWith(`${gone.session}:`)) continue;
        groupBySession.delete(k);
        groupBySession.set(`${back.session}:${k.split(':').pop()}`, g);
      }
      return;
    }
    const focused = await chrome.windows.getLastFocused().catch(() => null);
    for (const gid of groupIds) {
      const tabs = await chrome.tabs.query({ groupId: gid }).catch(() => []);
      const closing = tabs.filter((t) => !(t.active && focused?.focused && t.windowId === focused.id)).map((t) => t.id);
      if (closing.length) await chrome.tabs.remove(closing).catch(() => {});
    }
    for (const k of [...groupBySession.keys()]) if (k.startsWith(`${gone.session}:`)) groupBySession.delete(k);
  }, Math.max(0, Number(closeEndedDelayMs)));
}
async function addToSessionGroup(tab, client) {
  const key = `${client.session}:${tab.windowId}`;
  const existing = groupBySession.get(key);
  if (existing !== undefined) {
    try { await chrome.tabs.group({ groupId: existing, tabIds: [tab.id] }); return; } catch { groupBySession.delete(key); }
  }
  const groupId = await chrome.tabs.group({ tabIds: [tab.id], createProperties: { windowId: tab.windowId } });
  const color = { Claude: 'orange', Codex: 'green' }[client.agent] || GROUP_COLORS[(client.id || 0) % GROUP_COLORS.length];
  await chrome.tabGroups.update(groupId, { title: client.label || 'Agent', color });
  groupBySession.set(key, groupId);
}

// ---------- keyboard ----------
const KEY_ALIASES = {
  esc: 'Escape', return: 'Enter', del: 'Delete', up: 'ArrowUp', down: 'ArrowDown', left: 'ArrowLeft', right: 'ArrowRight',
  ctrl: 'Control', control: 'Control', cmd: 'Meta', command: 'Meta', meta: 'Meta', super: 'Meta', win: 'Meta',
  option: 'Alt', alt: 'Alt', shift: 'Shift', space: ' ', pgup: 'PageUp', pgdn: 'PageDown',
};
const KEY_DEFS = {
  Enter: { code: 'Enter', keyCode: 13, text: '\r' }, Tab: { code: 'Tab', keyCode: 9 }, Backspace: { code: 'Backspace', keyCode: 8 },
  Delete: { code: 'Delete', keyCode: 46 }, Escape: { code: 'Escape', keyCode: 27 }, ' ': { code: 'Space', keyCode: 32, text: ' ' },
  ArrowUp: { code: 'ArrowUp', keyCode: 38 }, ArrowDown: { code: 'ArrowDown', keyCode: 40 }, ArrowLeft: { code: 'ArrowLeft', keyCode: 37 },
  ArrowRight: { code: 'ArrowRight', keyCode: 39 }, Home: { code: 'Home', keyCode: 36 }, End: { code: 'End', keyCode: 35 },
  PageUp: { code: 'PageUp', keyCode: 33 }, PageDown: { code: 'PageDown', keyCode: 34 }, Insert: { code: 'Insert', keyCode: 45 },
  Shift: { code: 'ShiftLeft', keyCode: 16, mod: 8 }, Control: { code: 'ControlLeft', keyCode: 17, mod: 2 },
  Alt: { code: 'AltLeft', keyCode: 18, mod: 1 }, Meta: { code: 'MetaLeft', keyCode: 91, mod: 4 },
};
for (let i = 1; i <= 12; i++) KEY_DEFS['F' + i] = { code: 'F' + i, keyCode: 111 + i };
const KEY_BY_LOWER = Object.fromEntries(Object.keys(KEY_DEFS).map((k) => [k.toLowerCase(), k]));

function keyDef(name) {
  const k = KEY_ALIASES[name.toLowerCase()] || name;
  if ([...k].length > 1 && KEY_BY_LOWER[k.toLowerCase()]) {
    const canon = KEY_BY_LOWER[k.toLowerCase()];
    return { key: canon, ...KEY_DEFS[canon] };
  }
  if (KEY_DEFS[k]) return { key: k, ...KEY_DEFS[k] };
  if ([...k].length === 1) {
    if (/[a-z]/i.test(k)) return { key: k, code: 'Key' + k.toUpperCase(), keyCode: k.toUpperCase().charCodeAt(0), text: k };
    if (/[0-9]/.test(k)) return { key: k, code: 'Digit' + k, keyCode: 48 + Number(k), text: k };
    return { key: k, code: '', keyCode: 0, text: k };
  }
  throw new Error(`unknown key "${name}"`);
}

async function pressCombo(tabId, combo) {
  const parts = combo === '+' ? ['+'] : combo.split('+').filter(Boolean);
  const defs = parts.map(keyDef);
  const main = defs.pop();
  let mods = 0;
  for (const d of defs) {
    mods |= d.mod || 0;
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'rawKeyDown', key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: mods });
  }
  let text = main.text;
  if (text && (mods & 8) && /^[a-z]$/.test(text)) text = text.toUpperCase();
  const withText = text && !(mods & (1 | 2 | 4));
  const key = withText ? text === '\r' ? 'Enter' : text : main.key;
  await cdp(tabId, 'Input.dispatchKeyEvent', {
    type: withText ? 'keyDown' : 'rawKeyDown', key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers: mods,
    ...(withText ? { text, unmodifiedText: text } : {}),
  });
  await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key, code: main.code, windowsVirtualKeyCode: main.keyCode, modifiers: mods });
  for (const d of defs.reverse()) {
    mods &= ~(d.mod || 0);
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: d.key, code: d.code, windowsVirtualKeyCode: d.keyCode, modifiers: mods });
  }
}

// ---------- mouse ----------
const MOD_BITS = { alt: 1, control: 2, ctrl: 2, meta: 4, cmd: 4, shift: 8 };
const BUTTON_BITS = { left: 1, right: 2, middle: 4 };

// Tabs opened by other tabs (target=_blank, window.open), so an action can report what it opened.
const openedBy = [];
chrome.tabs.onCreated.addListener((t) => {
  if (t.openerTabId === undefined) return;
  openedBy.push({ opener: t.openerTabId, id: t.id, at: Date.now() });
  if (openedBy.length > 50) openedBy.shift();
});

// Clicks and Enter often start a navigation or open a tab a moment later; say so in the result.
async function afterAction(tabId, urlBefore, since) {
  await sleep(150);
  const t = await chrome.tabs.get(tabId).catch(() => null);
  if (!t) return ' (the tab closed)';
  const opened = openedBy.filter((o) => o.opener === tabId && o.at >= since).map((o) => o.id);
  let note = opened.length ? ` → opened new tab ${opened.join(', ')}` : '';
  if (t.pendingUrl && t.pendingUrl !== urlBefore) note += ` → navigating to ${t.pendingUrl}`;
  else if (t.url !== urlBefore) note += ` → now at ${t.url}`;
  return note;
}

// The pointer animation only plays where the user can see it; background tabs act at once.
async function userCanSee(tabId) {
  try {
    const t = await chrome.tabs.get(tabId);
    if (!t.active) return false;
    return (await chrome.windows.get(t.windowId)).state !== 'minimized';
  } catch { return false; }
}

async function resolvePoint(tabId, params, anim, extra = {}) {
  let p;
  if (params.ref || params.selector) {
    p = await page(tabId, 'point', { ref: params.ref, selector: params.selector, animate: !!anim, click: anim?.click, agent: anim?.agent, ...extra });
  } else {
    if (params.x === undefined || params.y === undefined) throw new Error('pass ref, selector, or x and y (CSS pixels in the viewport)');
    p = { x: Number(params.x), y: Number(params.y), target: `point (${params.x}, ${params.y})`, obscuredBy: null };
    if (anim) p.anim = await page(tabId, 'cursor', { x: p.x, y: p.y, click: anim.click, agent: anim.agent }).catch(() => null);
  }
  if (p.anim) tabState.get(tabId).overlay = true;
  return p;
}

// Moves the real mouse along the same eased path the visible pointer takes, so hover effects follow it.
async function glide(tabId, from, to, duration, buttons = 0) {
  const steps = Math.max(1, Math.round(duration / 32));
  for (let i = 1; i <= steps; i++) {
    const e = 1 - Math.pow(1 - i / steps, 3);
    await cdp(tabId, 'Input.dispatchMouseEvent', {
      type: 'mouseMoved', x: from.x + (to.x - from.x) * e, y: from.y + (to.y - from.y) * e, buttons, ...(buttons ? { button: 'left' } : {}),
    });
    if (duration) await sleep(duration / steps);
  }
}

async function moveTo(tabId, p, buttons = 0) {
  if (p.anim) await glide(tabId, p.anim.from, p, p.anim.duration, buttons);
  else await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y, buttons });
}

async function transcode(b64, crop, outWidth, format, quality) {
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  const bmp = await createImageBitmap(new Blob([bytes]));
  const c = crop
    ? { x: Math.max(0, crop.x), y: Math.max(0, crop.y), w: Math.min(crop.w, bmp.width - Math.max(0, crop.x)), h: Math.min(crop.h, bmp.height - Math.max(0, crop.y)) }
    : { x: 0, y: 0, w: bmp.width, h: bmp.height };
  if (c.w < 1 || c.h < 1) throw new Error('region is outside the viewport');
  const w = Math.max(1, Math.round(Math.min(outWidth, c.w)));
  const canvas = new OffscreenCanvas(w, Math.max(1, Math.round(c.h * w / c.w)));
  const ctx = canvas.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bmp, c.x, c.y, c.w, c.h, 0, 0, canvas.width, canvas.height);
  bmp.close();
  const blob = await canvas.convertToBlob({ type: `image/${format}`, ...(format === 'jpeg' ? { quality: quality / 100 } : {}) });
  const out = new Uint8Array(await blob.arrayBuffer());
  let s = '';
  for (let i = 0; i < out.length; i += 0x8000) s += String.fromCharCode.apply(null, out.subarray(i, i + 0x8000));
  return btoa(s);
}

// Plain viewport JPEG (no clip, see screenshot), with the agent pointer hidden.
async function captureViewport(tabId, { maxWidth = 1280, quality = 60 } = {}) {
  const s = await attach(tabId);
  const [dpr, iw] = (await cdp(tabId, 'Runtime.evaluate', { expression: '[devicePixelRatio, innerWidth]', returnByValue: true })).result?.value || [1, maxWidth];
  if (s.overlay) await page(tabId, 'overlay', { hidden: true }).catch(() => {});
  try {
    const outWidth = Math.min(maxWidth, iw);
    const exact = Math.round(iw * dpr) === Math.round(outWidth);
    const shot = await captureFrame(tabId, { format: 'jpeg', quality: exact ? quality : 92, fromSurface: true });
    return { data: exact ? shot.data : await transcode(shot.data, null, outWidth, 'jpeg', quality) };
  } finally {
    if (s.overlay) page(tabId, 'overlay', { hidden: false }).catch(() => {});
  }
}

const locks = new Map();
const lockWaiters = new Map();
function withLock(key, fn) {
  lockWaiters.set(key, (lockWaiters.get(key) || 0) + 1);
  const start = () => { lockWaiters.set(key, lockWaiters.get(key) - 1); return fn(); };
  const run = (locks.get(key) || Promise.resolve()).then(start, start);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => { if (locks.get(key) === tail) locks.delete(key); });
  return run;
}

// Agent windows: windowId -> { session, label } of the session that opened it. Sessions share them
// (one tab group each), so many agents mean many tabs, not many windows. Kept in session storage.
const MAX_TABS_PER_AGENT_WINDOW = 15;
const codexWindows = new Map();
const sessionWindow = new Map();
const saveWindows = () => chrome.storage.session.set({ codexWindows: [...codexWindows] }).catch(() => {});
chrome.storage.session.get('codexWindows').then(({ codexWindows: saved }) => {
  for (const [w, info] of saved || []) {
    if (codexWindows.has(w)) continue;
    codexWindows.set(w, info);
    if (!sessionWindow.has(info.session)) sessionWindow.set(info.session, w);
  }
}).catch(() => {});
chrome.windows.onRemoved.addListener((w) => {
  const info = codexWindows.get(w);
  if (!info) return;
  codexWindows.delete(w);
  if (sessionWindow.get(info.session) === w) sessionWindow.delete(info.session);
  saveWindows();
});

// Background tabs make no frames, so a capture would wait forever; each nudge makes Chrome draw one.
async function captureFrame(tabId, params) {
  const shot = cdp(tabId, 'Page.captureScreenshot', params);
  shot.catch(() => {});
  // A frame drawn before the capture is armed does not count, so the pixel keeps flipping until it lands.
  let flip = 0;
  const repaint = () => cdp(tabId, 'Runtime.evaluate', { expression: pixelExpr(++flip) });
  let done = false;
  shot.then(() => { done = true; }, () => { done = true; });
  try {
    const t0 = Date.now();
    let n = 0;
    while (!done && Date.now() - t0 < 1500) {
      await repaint();
      n++;
      await Promise.race([shot, sleep(30)]).catch(() => {});
    }
    if (done) return { ...(await shot), nudges: `${n}x repaint` };
    // Last resort (rare): show the tab for a moment, then give the user's tab back.
    // One window at a time, so parallel captures never restore each other's tab.
    const { windowId, active } = await chrome.tabs.get(tabId);
    if (!active) {
      await withLock(`flash:${windowId}`, async () => {
        if (done) return;
        const [prev] = await chrome.tabs.query({ active: true, windowId });
        await chrome.tabs.update(tabId, { active: true });
        await Promise.race([shot, sleep(3000)]).catch(() => {});
        if (prev && prev.id !== tabId) await chrome.tabs.update(prev.id, { active: true }).catch(() => {});
      });
    }
    return { ...(await withTimeout(shot, 5000, 'screenshot')), nudges: 'last-resort' };
  } finally {
    if (flip) removePixel(tabId);
  }
}

// Idle background tabs draw no frames, and Chrome delivers mouse moves and wheel events on the next frame,
// so a 1px, 1%-opacity pixel flips colour to keep frames coming (whatever the page itself paints).
const pixelExpr = (n) => `(() => { let d = document.getElementById('__codex_px'); if (!d) { d = document.createElement('div'); d.id = '__codex_px';
  d.style.cssText = 'position:fixed;right:0;bottom:0;width:1px;height:1px;opacity:.01;pointer-events:none;z-index:2147483647';
  document.documentElement.appendChild(d); } d.style.background = '${n % 2 ? '#000' : '#fff'}'; })()`;
const removePixel = (tabId) => cdp(tabId, 'Runtime.evaluate', { expression: "document.getElementById('__codex_px')?.remove()" }).catch(() => {});

async function withFrames(tabId, fn) {
  if (await userCanSee(tabId)) return fn();
  let on = true;
  let n = 0;
  const pump = (async () => {
    while (on) {
      await cdp(tabId, 'Runtime.evaluate', { expression: pixelExpr(++n) }).catch(() => {});
      await sleep(16);
    }
  })();
  try {
    return await fn();
  } finally {
    on = false;
    await pump;
    removePixel(tabId);
  }
}

// ---------- tool handlers ----------
const handlers = {
  async browser_status(_, client) {
    const wins = await chrome.windows.getAll({ populate: true });
    const tabs = wins.reduce((n, w) => n + w.tabs.length, 0);
    const chromeVer = navigator.userAgent.match(/Chrome\/([\d.]+)/)?.[1];
    return {
      text: `Connected to Chrome ${chromeVer} (extension v${VERSION}). ${wins.length} windows, ${tabs} tabs. ` +
        `Debugger attached to tabs: ${[...tabState.keys()].join(', ') || 'none'}. This session: "${client.label}"; ${sessions.length} agent session(s) connected.`,
    };
  },

  async tabs_list({ windowId, query, limit }) {
    const wins = await chrome.windows.getAll({ populate: true });
    const groups = new Map((await chrome.tabGroups.query({})).map((g) => [g.id, g.title || g.color]));
    const q = (query || '').toLowerCase();
    const max = Math.max(1, Number(limit || 60));
    const lines = [];
    let n = 0;
    let hidden = 0;
    for (const w of wins) {
      if (windowId !== undefined && w.id !== Number(windowId)) continue;
      lines.push(`Window ${w.id}${codexWindows.has(w.id) ? ' (agent window)' : ''}${w.focused ? ' (focused)' : ''}${w.incognito ? ' (incognito)' : ''} ${w.type}/${w.state}`);
      for (const t of w.tabs) {
        if (q && !`${t.title} ${t.url}`.toLowerCase().includes(q)) continue;
        if (++n > max) { hidden++; continue; }
        const flags = [t.active && 'active', t.pinned && 'pinned', t.audible && 'audio', t.discarded && 'sleeping',
          t.status === 'loading' && 'loading', tabState.has(t.id) && 'controlled',
          t.groupId >= 0 && `group "${groups.get(t.groupId)}"`].filter(Boolean);
        const url = t.url || t.pendingUrl || '';
        lines.push(`  tab ${t.id}${flags.length ? ` [${flags.join(', ')}]` : ''} ${JSON.stringify((t.title || '').slice(0, 60))} ${url.length > 100 ? url.slice(0, 99) + '…' : url}`);
      }
    }
    const more = hidden ? `\n(${hidden} more tabs not listed: narrow with query or windowId, or raise limit)` : '';
    return { text: `${n} tabs in ${wins.length} windows\n${lines.join('\n')}${more}` };
  },

  async tab_create({ url, windowId, newWindow = false, active = false, group = true, waitForLoad = true, timeoutMs }, client) {
    const target = normalizeUrl(url);
    let tab;
    if (windowId !== undefined) {
      tab = await chrome.tabs.create({ url: target, windowId: Number(windowId), active: !!active });
    } else {
      // Agents work in agent windows (never the user's): this session's window, else a window another agent
      // already opened (a new tab group there), and only then a new window. newWindow forces a fresh one.
      tab = await withLock('agent-windows', async () => {
        const usable = async (w) => {
          const win = w !== undefined && await chrome.windows.get(w, { populate: true }).catch(() => null);
          return win && win.state !== 'minimized' && win.tabs.length < MAX_TABS_PER_AGENT_WINDOW;
        };
        let win;
        if (!newWindow) {
          if (await usable(sessionWindow.get(client.session))) win = sessionWindow.get(client.session);
          else for (const w of [...codexWindows.keys(), ...await agentWindowsByGroups()]) if (await usable(w)) { win = w; break; }
          if (win !== undefined && !codexWindows.has(win)) { codexWindows.set(win, { session: client.session, label: client.label }); saveWindows(); }
        }
        if (win !== undefined) {
          sessionWindow.set(client.session, win);
          return chrome.tabs.create({ url: target, windowId: win, active: true });
        }
        const w = await chrome.windows.create({ url: target, focused: !!active, state: 'normal' });
        codexWindows.set(w.id, { session: client.session, label: client.label });
        sessionWindow.set(client.session, w.id);
        saveWindows();
        return w.tabs[0];
      });
      if (active) await chrome.windows.update(tab.windowId, { focused: true });
    }
    if (group) await addToSessionGroup(tab, client).catch((e) => console.warn('[codex-bridge] group failed', e));
    const status = waitForLoad ? await waitLoad(tab.id, clampWait(timeoutMs, 30000), 0) : undefined;
    return tabInfo(tab.id, status);
  },

  async tab_close({ tabIds, tabId }) {
    const ids = (tabIds || [tabId]).map(Number).filter(Number.isInteger);
    if (!ids.length) throw new Error('pass tabIds');
    await chrome.tabs.remove(ids);
    return { text: `closed tabs ${ids.join(', ')}` };
  },

  async tab_activate(params) {
    const tabId = needTab(params);
    const t = await chrome.tabs.update(tabId, { active: true });
    await chrome.windows.update(t.windowId, { focused: true });
    return tabInfo(tabId);
  },

  async navigate(params) {
    const tabId = needTab(params);
    const { url, action, waitForLoad = true, timeoutMs } = params;
    const wait = waitForLoad ? waitLoad(tabId, clampWait(timeoutMs, 30000), 1000) : null;
    if (url) await chrome.tabs.update(tabId, { url: normalizeUrl(url) });
    else if (action === 'back') await chrome.tabs.goBack(tabId);
    else if (action === 'forward') await chrome.tabs.goForward(tabId);
    else if (action === 'reload') await chrome.tabs.reload(tabId, { bypassCache: !!params.bypassCache });
    else throw new Error('pass url, or action: back | forward | reload');
    return tabInfo(tabId, wait ? await wait : undefined);
  },

  async screenshot(params) {
    const tabId = needTab(params);
    const s = await attach(tabId);
    const { fullPage = false, region } = params;
    const format = params.format === 'png' ? 'png' : 'jpeg';
    const quality = Number(params.quality || 70);
    const maxWidth = Number(params.maxWidth || 1280);
    const m = await cdp(tabId, 'Page.getLayoutMetrics');
    const vv = m.cssVisualViewport;
    const [dpr, iw, ih] = (await cdp(tabId, 'Runtime.evaluate', { expression: '[devicePixelRatio, innerWidth, innerHeight]', returnByValue: true })).result?.value
      || [1, vv.clientWidth, vv.clientHeight];
    if (region && !(Number(region.width) > 0 && Number(region.height) > 0)) throw new Error('region needs x, y, width, height in viewport CSS pixels');
    if (s.overlay) await page(tabId, 'overlay', { hidden: true }).catch(() => {});
    let data, cssWidth, cssHeight, nudges;
    try {
      if (fullPage) {
        const cs = m.cssContentSize;
        const clip = { x: 0, y: 0, width: cs.width, height: Math.min(cs.height, 16000) };
        clip.scale = Math.min(clip.width, maxWidth) / clip.width / dpr;
        const shot = await captureFrame(tabId, { format, ...(format === 'jpeg' ? { quality } : {}), clip, captureBeyondViewport: true, fromSurface: true });
        ({ data, nudges } = shot);
        cssWidth = clip.width;
        cssHeight = clip.height;
      } else {
        // A clip makes Chrome re-emulate the viewport, which stalls on idle background tabs;
        // so capture the plain viewport and crop/scale here.
        const crop = region ? { x: region.x * dpr, y: region.y * dpr, w: region.width * dpr, h: region.height * dpr } : null;
        const outWidth = region ? Math.min(maxWidth, region.width * dpr) : Math.min(maxWidth, iw);
        const exact = !crop && Math.round(iw * dpr) === Math.round(outWidth);
        const shot = await captureFrame(tabId, { format, ...(format === 'jpeg' ? { quality: exact ? quality : 92 } : {}), fromSurface: true });
        nudges = shot.nudges;
        data = exact ? shot.data : await transcode(shot.data, crop, outWidth, format, quality);
        cssWidth = region ? Number(region.width) : iw;
        cssHeight = region ? Number(region.height) : ih;
      }
    } finally {
      if (s.overlay) page(tabId, 'overlay', { hidden: false }).catch(() => {});
    }
    const t = await chrome.tabs.get(tabId);
    return {
      image: data, mimeType: `image/${format}`, url: t.url, title: t.title, fullPage: !!fullPage,
      region: region ? { x: Number(region.x || 0), y: Number(region.y || 0) } : null, nudges,
      cssWidth, cssHeight, scrollX: vv.pageX, scrollY: vv.pageY, persist: readMode === 'images',
    };
  },

  async read_page(params) {
    const tabId = needTab(params);
    const r = await page(tabId, 'snapshot', { query: params.query, viewportOnly: !!params.viewportOnly, maxElements: Number(params.maxElements || 200) });
    const more = r.matched > r.shown ? `\n(${r.matched - r.shown} more not shown: use query or viewportOnly, or scroll)` : '';
    return {
      text: `Title: ${r.title}\nURL: ${r.url}\nViewport ${r.viewport.width}x${r.viewport.height}, scroll y=${r.scroll.y} of ${r.scroll.maxY}\n` +
        `${r.lines.join('\n') || '(no matching elements)'}${more}`,
    };
  },

  async get_text(params) {
    const tabId = needTab(params);
    const r = await page(tabId, 'text', {
      selector: params.selector, offset: Number(params.offset || 0), maxChars: Number(params.maxChars || 8000), markdown: params.format !== 'text',
    });
    const end = r.offset + r.text.length;
    const tail = end < r.total ? `\n\n[showing ${r.offset}-${end} of ${r.total} chars; call again with offset=${end} for more]` : '';
    return { text: `Title: ${r.title}\nURL: ${r.url}\n\n${r.text}${tail}` };
  },

  async click(params, client) {
    const tabId = needTab(params);
    await attach(tabId);
    const animate = params.animate !== false && await userCanSee(tabId);
    const p = await resolvePoint(tabId, params, animate ? { click: !params.hover, agent: client.agent } : null);
    const button = params.button || 'left';
    const clickCount = Number(params.clickCount || 1);
    const modifiers = (params.modifiers || []).reduce((m, k) => m | (MOD_BITS[String(k).toLowerCase()] || 0), 0);
    const { url: urlBefore } = await chrome.tabs.get(tabId);
    const since = Date.now();
    await withFrames(tabId, async () => {
      await moveTo(tabId, p);
      // The page may have shifted meanwhile (late images, banners, Chrome's debugging bar): aim again.
      if (params.ref || params.selector) {
        const again = await page(tabId, 'point', { ref: params.ref, selector: params.selector, noScroll: true }).catch(() => null);
        if (again && Math.hypot(again.x - p.x, again.y - p.y) > 1) {
          p.x = again.x;
          p.y = again.y;
          p.obscuredBy = again.obscuredBy;
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: p.x, y: p.y });
        }
      }
      if (!params.hover) {
        for (let i = 1; i <= clickCount; i++) {
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: p.x, y: p.y, button, buttons: BUTTON_BITS[button], clickCount: i, modifiers });
          await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: p.x, y: p.y, button, buttons: 0, clickCount: i, modifiers });
        }
      }
    });
    const warn = p.obscuredBy ? ` (warning: covered by ${p.obscuredBy}; that element got the click)` : '';
    const nav = params.hover ? '' : await afterAction(tabId, urlBefore, since);
    return { text: `${params.hover ? 'hovered' : 'clicked'} ${p.target} at (${Math.round(p.x)}, ${Math.round(p.y)})${warn}${nav}` };
  },

  async type(params, client) {
    const tabId = needTab(params);
    const text = String(params.text ?? '');
    let target = 'the focused element';
    await attach(tabId);
    if (params.ref || params.selector) {
      if (params.animate !== false && await userCanSee(tabId)) await moveTo(tabId, await resolvePoint(tabId, params, { click: true, agent: client.agent }));
      target = (await page(tabId, 'focus', { ref: params.ref, selector: params.selector, clear: !!params.clear })).target;
    }
    if (params.clear && !text) await pressCombo(tabId, 'Backspace');
    if (params.perKey) {
      for (const ch of text) await pressCombo(tabId, ch === '\n' ? 'Enter' : ch === '+' ? '+' : ch);
    } else if (text) {
      await cdp(tabId, 'Input.insertText', { text });
    }
    let nav = '';
    if (params.submit) {
      const { url: urlBefore } = await chrome.tabs.get(tabId);
      const since = Date.now();
      await pressCombo(tabId, 'Enter');
      nav = await afterAction(tabId, urlBefore, since);
    }
    return { text: `typed ${text.length} chars into ${target}${params.submit ? ' and pressed Enter' : ''}${nav}` };
  },

  async drag(params, client) {
    const tabId = needTab(params);
    const s = await attach(tabId);
    const animate = params.animate !== false && await userCanSee(tabId);
    const from = await resolvePoint(tabId, { ref: params.fromRef, selector: params.fromSelector, x: params.fromX, y: params.fromY }, animate ? { click: false, agent: client.agent } : null);
    const to = await resolvePoint(tabId, { ref: params.toRef, selector: params.toSelector, x: params.toX, y: params.toY }, null, { noScroll: true });
    // A native drag start in a background tab can make Chrome switch to that tab, so there
    // HTML5 drag and drop is replayed as DOM drag events; mouse-driven drags still use the real mouse.
    if (!animate && !(await userCanSee(tabId))) {
      const r = await page(tabId, 'synthDrag', { ref: params.fromRef, selector: params.fromSelector, fromX: from.x, fromY: from.y, toX: to.x, toY: to.y });
      if (!r.notDraggable) {
        return { text: `dragged ${r.source} to ${r.target} (HTML5 drag and drop${r.dropped ? '' : '; the target did not accept the drop'})` };
      }
    }
    await withFrames(tabId, async () => {
      await moveTo(tabId, from);
      s.dragData = null;
      await cdp(tabId, 'Input.setInterceptDrags', { enabled: true });
      try {
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', buttons: 1, clickCount: 1 });
        const a = animate ? await page(tabId, 'cursor', { x: to.x, y: to.y, agent: client.agent }).catch(() => null) : null;
        await glide(tabId, from, to, a ? a.duration : 160, 1);
        await sleep(30);
        if (s.dragData) {
          for (const type of ['dragEnter', 'dragOver', 'drop']) await cdp(tabId, 'Input.dispatchDragEvent', { type, x: to.x, y: to.y, data: s.dragData });
        }
        await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: to.x, y: to.y, button: 'left', buttons: 0, clickCount: 1 });
      } finally {
        await cdp(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
      }
    });
    return { text: `dragged ${from.target} to ${to.target}${s.dragData ? ' (HTML5 drag and drop)' : ''}` };
  },

  async handle_dialog(params) {
    const tabId = needTab(params);
    const s = await attach(tabId);
    const d = s.dialog;
    if (!d) return { text: 'no dialog is open in this tab' };
    const accept = params.accept !== false;
    await cdp(tabId, 'Page.handleJavaScriptDialog', { accept, ...(params.promptText !== undefined ? { promptText: String(params.promptText) } : {}) });
    s.dialog = null;
    resetDialogSignal(s);
    return { text: `${accept ? 'accepted' : 'dismissed'} ${d.type} dialog ${JSON.stringify(d.message.slice(0, 200))}` };
  },

  async press_key(params) {
    const tabId = needTab(params);
    const seq = String(params.keys || '').trim().split(/\s+/).filter(Boolean);
    if (!seq.length) throw new Error('pass keys, e.g. "Enter" or "Control+a Backspace"');
    const repeat = Math.max(1, Math.min(Number(params.repeat || 1), 100));
    const { url: urlBefore } = await chrome.tabs.get(tabId);
    const since = Date.now();
    for (let i = 0; i < repeat; i++) for (const combo of seq) await pressCombo(tabId, combo);
    const nav = seq.some((k) => /enter|return|space|^ $/i.test(k)) ? await afterAction(tabId, urlBefore, since) : '';
    return { text: `pressed ${seq.join(' ')}${repeat > 1 ? ` x${repeat}` : ''}${nav}` };
  },

  async scroll(params) {
    const tabId = needTab(params);
    if (params.ref || params.selector) {
      const p = await page(tabId, 'point', { ref: params.ref, selector: params.selector });
      return { text: `scrolled ${p.target} into view` };
    }
    let { x, y } = params;
    if (x === undefined || y === undefined) {
      const m = await cdp(tabId, 'Page.getLayoutMetrics');
      x = m.cssVisualViewport.clientWidth / 2;
      y = m.cssVisualViewport.clientHeight / 2;
    }
    await withFrames(tabId, async () => {
      await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x: Number(x), y: Number(y), deltaX: Number(params.deltaX || 0), deltaY: Number(params.deltaY ?? 600) });
      await sleep(250);
    });
    const s = await page(tabId, 'scrollInfo');
    return { text: `page scroll now x=${s.x} y=${s.y} (max y ${s.maxY})` };
  },

  async form_input(params) {
    const tabId = needTab(params);
    const r = await page(tabId, 'setValue', { ref: params.ref, selector: params.selector, value: params.value });
    return { text: `set ${r.target} → ${JSON.stringify(r.checked ?? r.value)}` };
  },

  async file_upload(params) {
    const tabId = needTab(params);
    const paths = params.paths || [];
    if (!paths.length) throw new Error('pass paths (absolute file paths)');
    const { token } = await page(tabId, 'markUpload', { ref: params.ref, selector: params.selector });
    try {
      const r = await cdp(tabId, 'Runtime.evaluate', { expression: `(${findUploadTarget})(${JSON.stringify(token)})` });
      if (!r.result?.objectId) throw new Error('could not locate the file input');
      await cdp(tabId, 'DOM.setFileInputFiles', { files: paths, objectId: r.result.objectId });
    } finally {
      await page(tabId, 'unmark', { token }).catch(() => {});
    }
    return { text: `attached ${paths.length} file(s)` };
  },

  async wait_for(params) {
    const tabId = needTab(params);
    const timeout = clampWait(params.timeoutMs, 10000);
    const start = Date.now();
    if (!params.text && !params.selector) { await sleep(timeout); return { text: `waited ${timeout} ms` }; }
    const what = params.selector ? `selector ${params.selector}` : `text "${params.text}"`;
    const gone = !!params.gone;
    for (;;) {
      let present = null;
      try { present = (await page(tabId, 'check', { text: params.text, selector: params.selector })).present; } catch {}
      if (present !== null && present !== gone) return { text: `${what} ${gone ? 'is gone' : 'found'} after ${Date.now() - start} ms` };
      if (Date.now() - start > timeout) throw new Error(`timed out after ${timeout} ms waiting for ${what}${gone ? ' to disappear' : ''}`);
      await sleep(300);
    }
  },

  async evaluate(params) {
    const tabId = needTab(params);
    const limit = clampWait(params.timeoutMs, 20000) || 20000;
    const fail = (r) => { if (r.exceptionDetails) throw new Error(`JS exception: ${r.exceptionDetails.exception?.description || r.exceptionDetails.text}`); };
    const r = await withTimeout(cdp(tabId, 'Runtime.evaluate', {
      expression: String(params.expression || ''), awaitPromise: true, returnByValue: false, objectGroup: 'codex',
      userGesture: true, replMode: true, allowUnsafeEvalBlockedByCSP: true,
    }), limit, 'evaluate').catch((e) => {
      if (/context was destroyed|Cannot find context/i.test(e.message)) {
        throw new Error('the page navigated while the script was running; evaluate cannot span a page load: call navigate first, then evaluate on the new page');
      }
      throw e;
    });
    if (r.dialogOpened) return { text: '(the script opened a dialog)' };
    fail(r);
    let v = r.result;
    if (v.objectId) {
      // REPL mode hands back a returned promise unawaited, and objects need a second call to serialize.
      const desc = v.description;
      const out = v.subtype === 'promise' && params.awaitPromise !== false
        ? await withTimeout(cdp(tabId, 'Runtime.awaitPromise', { promiseObjectId: v.objectId, returnByValue: true }), limit, 'evaluate')
        : await cdp(tabId, 'Runtime.callFunctionOn', { objectId: v.objectId, functionDeclaration: 'function () { return this; }', returnByValue: true });
      if (out.dialogOpened) return { text: '(the script opened a dialog)' };
      cdp(tabId, 'Runtime.releaseObjectGroup', { objectGroup: 'codex' }).catch(() => {});
      fail(out);
      v = { ...out.result, description: out.result.description ?? desc };
    }
    if (v.type === 'undefined') return { text: 'undefined' };
    if (v.value !== undefined) {
      if (typeof v.value === 'string') return { text: v.value };
      const json = JSON.stringify(v.value);
      return { text: json === '{}' && v.description && v.description !== 'Object' ? `${v.description} (not serializable)` : json };
    }
    return { text: v.unserializableValue || v.description || v.type };
  },

  async read_console(params) {
    const tabId = needTab(params);
    const s = await attach(tabId);
    let note = '';
    if (!s.console) {
      s.console = [];
      await cdp(tabId, 'Runtime.enable');
      await cdp(tabId, 'Log.enable');
      await sleep(300);
      note = `[console capture started now for tab ${tabId}; earlier messages may be missing. Reload or reproduce, then call again.]\n`;
    }
    let items = s.console;
    if (params.onlyErrors) items = items.filter((e) => ['error', 'exception', 'assert'].includes(e.level));
    if (params.pattern) { const re = new RegExp(params.pattern, 'i'); items = items.filter((e) => re.test(e.text) || re.test(e.where)); }
    items = items.slice(-Number(params.limit || 100));
    if (params.clear) s.console = [];
    return { text: note + (items.length ? items.map((e) => `[${e.level}] ${e.text}${e.where ? `  (${e.where})` : ''}`).join('\n') : '(no console messages)') };
  },

  async read_network(params) {
    const tabId = needTab(params);
    const s = await attach(tabId);
    if (!s.network) {
      s.network = new Map();
      await cdp(tabId, 'Network.enable');
      return { text: `[network capture started now for tab ${tabId}; requests from now on are recorded. Reload or reproduce, then call read_network again.]` };
    }
    let items = [...s.network.values()];
    if (params.pattern) { const re = new RegExp(params.pattern, 'i'); items = items.filter((r) => re.test(r.url)); }
    items = items.slice(-Number(params.limit || 100));
    if (params.clear) s.network.clear();
    return { text: items.length ? items.map((r) => `${r.method} ${r.status ?? (r.failed ? 'FAILED ' + r.failed : 'pending')} ${r.type || ''} ${r.url}`).join('\n') : '(no requests)' };
  },

  async cdp(params) {
    const tabId = needTab(params);
    if (!params.method) throw new Error('pass method, e.g. "Page.printToPDF"');
    return (await cdp(tabId, params.method, params.params || {})) ?? { text: 'ok' };
  },

  async chrome_api({ path, args = [] }) {
    const parts = String(path || '').replace(/^chrome\./, '').split('.');
    let obj = chrome;
    for (const p of parts.slice(0, -1)) obj = obj?.[p];
    const fn = obj?.[parts.at(-1)];
    if (typeof fn !== 'function') throw new Error(`chrome.${parts.join('.')} is not a function. Namespaces: ${Object.keys(chrome).sort().join(', ')}`);
    const r = await fn.apply(obj, Array.isArray(args) ? args : [args]);
    return r === undefined ? { text: 'ok' } : r;
  },
};

// ---------- lifecycle ----------
chrome.alarms.create('codex-bridge-tick', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener(() => {
  connect();
  const now = Date.now();
  for (const [tabId, s] of tabState) {
    if (!s.console && !s.network && now - s.lastUsed > IDLE_DETACH_MS) {
      tabState.delete(tabId);
      chrome.debugger.detach({ tabId }).catch(() => {});
    }
  }
});
chrome.runtime.onStartup.addListener(connect);
chrome.runtime.onInstalled.addListener(connect);

// The toolbar popup asks for the live state here.
chrome.runtime.onMessage.addListener((msg, sender, reply) => {
  if (sender.id !== chrome.runtime.id) return false;
  (async () => {
    if (msg.type === 'status') {
      if (!port) { retryMs = 1000; connect(); }
      const each = await Promise.all(sessions.map(async (s) => {
        const windowId = sessionWindow.get(s.session);
        const win = windowId !== undefined ? await chrome.windows.get(windowId, { populate: true }).catch(() => null) : null;
        const groupId = groupBySession.get(`${s.session}:${windowId}`);
        const tabs = win ? win.tabs.filter((t) => groupId === undefined || t.groupId === groupId).length : 0;
        return { ...s, windowId: win ? windowId : null, tabs, last: lastAction.get(s.session) || null };
      }));
      // An agent can start more than one bridge server for the same session; show it once.
      const byAgent = new Map();
      for (const s of each) {
        const key = s.ppid ? `${s.agent}:${s.ppid}` : s.session;
        const m = byAgent.get(key);
        if (!m) { byAgent.set(key, s); continue; }
        m.connectedAt = Math.min(m.connectedAt, s.connectedAt);
        m.windowId = m.windowId || s.windowId;
        m.tabs += s.tabs;
        if (s.last && (!m.last || s.last.at > m.last.at)) m.last = s.last;
      }
      const list = [...byAgent.values()];
      const shotsDir = sessions.find((s) => s.shotsDir)?.shotsDir || null;
      return { connected: hostConnected, sessions: list, controlledTabs: tabState.size, version: VERSION, readMode, shotsDir };
    }
    if (msg.type === 'setReadMode') { await chrome.storage.local.set({ readMode: msg.mode === 'images' ? 'images' : 'text' }); return { ok: true }; }
    if (msg.type === 'openShots' && msg.dir) { await chrome.tabs.create({ url: `file://${encodeURI(msg.dir)}` }); return { ok: true }; }
    if (msg.type === 'showWindow') { await chrome.windows.update(Number(msg.windowId), { focused: true, state: 'normal' }); return { ok: true }; }
    if (msg.type === 'releaseAll') {
      for (const tabId of [...tabState.keys()]) { tabState.delete(tabId); await chrome.debugger.detach({ tabId }).catch(() => {}); }
      return { ok: true };
    }
    return { error: 'unknown' };
  })().then(reply, (e) => reply({ error: String(e?.message || e) }));
  return true;
});

// A restarted worker has no record of earlier attachments; release them so the debugging bar can go away.
chrome.debugger.getTargets().then((targets) => {
  for (const t of targets) {
    if (t.attached && t.tabId !== undefined && !tabState.has(t.tabId) && !attaching.has(t.tabId)) chrome.debugger.detach({ tabId: t.tabId }).catch(() => {});
  }
});

connect();
