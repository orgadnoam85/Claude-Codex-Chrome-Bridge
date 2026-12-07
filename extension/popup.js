const $ = (id) => document.getElementById(id);

const STR = {
  en: {
    dir: 'ltr', toggle: 'עב', connected: 'Connected', disconnected: 'Not connected',
    sessions: (n) => (n === 1 ? 'open session' : 'open sessions'), working: (n) => `${n} working now`,
    stWorking: 'working now', stIdle: 'idle', stNever: "hasn't used the browser",
    showWindow: 'Show window', connectedFor: (t) => `connected ${t}`, tabsInWindow: (n) => `${n} tab${n === 1 ? '' : 's'} in its window`,
    last: (m, t) => `last action: ${m} ${t}`, idle: 'no action yet',
    none: 'No Claude or Codex session is connected to the browser right now.',
    noHost: 'The extension cannot reach its native host. Run install.sh.',
    controlled: (n, v) => `${n} tab${n === 1 ? '' : 's'} under control · v${v}`,
    release: 'Release tabs', releaseTitle: 'Detach from every tab and remove the yellow debugging bar',
    modeLbl: 'How agents read pages', images: 'Images',
    hintText: 'Text from the page structure; screenshots only when an agent asks for one.',
    hintImages: 'Every page read also shows the agent a screenshot, and every action saves one.',
    savedTo: 'Saved to', open: 'Open', afterReload: '(takes effect after the extension is reloaded in chrome://extensions)',
    closeEnded: 'Close an agent\'s tabs a minute after its session ends',
    ago: (s) => (s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`),
  },
  he: {
    dir: 'rtl', toggle: 'EN', connected: 'מחובר', disconnected: 'לא מחובר',
    sessions: (n) => (n === 1 ? 'סשן פתוח' : 'סשנים פתוחים'), working: (n) => (n === 1 ? '1 עובד עכשיו' : `${n} עובדים עכשיו`),
    stWorking: 'עובד עכשיו', stIdle: 'ממתין', stNever: 'לא השתמש בדפדפן',
    showWindow: 'הצג חלון', connectedFor: (t) => `מחובר ${t}`, tabsInWindow: (n) => `${n} טאבים בחלון שלו`,
    last: (m, t) => `פעולה אחרונה: ${m} ${t}`, idle: 'עוד לא פעל',
    none: 'אין כרגע סשן של Claude או Codex שמחובר לדפדפן.',
    noHost: 'התוסף לא מחובר ל-native host. הרץ install.sh.',
    controlled: (n, v) => `${n} טאבים בשליטה · v${v}`,
    release: 'שחרר טאבים', releaseTitle: 'מנתק את השליטה מכל הטאבים ומעלים את הפס הצהוב',
    modeLbl: 'איך הסוכנים קוראים דפים', images: 'תמונות',
    hintText: 'טקסט ממבנה הדף. צילומי מסך רק כשסוכן מבקש.',
    hintImages: 'כל קריאה של דף מראה לסוכן גם צילום מסך, וכל פעולה שומרת צילום.',
    savedTo: 'נשמרים ב', open: 'פתח', afterReload: '(ייכנס לתוקף אחרי רענון התוסף ב-chrome://extensions)',
    closeEnded: 'לסגור את הטאבים של סוכן דקה אחרי שהסשן שלו נגמר',
    ago: (s) => (s < 60 ? `לפני ${s} שנ׳` : s < 3600 ? `לפני ${Math.round(s / 60)} דק׳` : `לפני ${Math.round(s / 3600)} שע׳`),
  },
};

let lang = (navigator.languages || [navigator.language]).some((l) => /^he|^iw/i.test(l)) ? 'he' : 'en';
let last = null;
const ago = (ms) => STR[lang].ago(Math.max(0, Math.round((Date.now() - ms) / 1000)));

let readMode = 'text';
let closeEnded = true;
// One element per session, updated in place: rebuilding the list every second would swallow clicks.
const items = new Map();
const keyOf = (s) => (s.ppid ? `${s.agent}:${s.ppid}` : s.session);

function renderList(sessions, T, state) {
  const list = $('list');
  const keys = new Set(sessions.map(keyOf));
  for (const [k, it] of items) if (!keys.has(k)) { it.li.remove(); items.delete(k); }
  sessions.forEach((s, idx) => {
    const k = keyOf(s);
    let it = items.get(k);
    if (!it) {
      it = { li: document.createElement('li') };
      const row = document.createElement('div');
      row.className = 'row';
      it.agent = document.createElement('span');
      it.name = document.createElement('span');
      it.name.className = 'name';
      it.badge = document.createElement('span');
      row.append(it.agent, it.name, it.badge);
      const meta = document.createElement('div');
      meta.className = 'meta';
      it.metaText = document.createElement('span');
      it.btn = document.createElement('button');
      it.btn.onclick = () => it.windowId && chrome.runtime.sendMessage({ type: 'showWindow', windowId: it.windowId });
      meta.append(it.metaText, it.btn);
      it.li.append(row, meta);
      items.set(k, it);
    }
    it.windowId = s.windowId;
    it.agent.className = `agent ${s.agent}`;
    it.agent.textContent = s.agent;
    it.name.textContent = s.label.replace(/^(Claude|Codex|Agent) · /, '');
    const stt = state(s);
    it.badge.className = `st ${stt}`;
    it.badge.textContent = stt === 'working' ? T.stWorking : stt === 'idle' ? T.stIdle : T.stNever;
    const parts = [T.connectedFor(ago(s.connectedAt))];
    if (s.ppid) parts.push(`pid ${s.ppid}`);
    if (s.windowId) parts.push(T.tabsInWindow(s.tabs));
    parts.push(s.last ? T.last(s.last.method, ago(s.last.at)) : T.idle);
    it.metaText.textContent = parts.join(' · ');
    it.btn.textContent = T.showWindow;
    it.btn.hidden = !s.windowId;
    if (list.children[idx] !== it.li) list.insertBefore(it.li, list.children[idx] || null);
  });
}

function render(st) {
  last = st;
  const T = STR[lang];
  document.documentElement.lang = lang;
  document.documentElement.dir = T.dir;
  $('lang').textContent = T.toggle;
  $('release').textContent = T.release;
  $('release').title = T.releaseTitle;
  $('modeLbl').textContent = T.modeLbl;
  $('modeImages').textContent = T.images;
  const images = readMode === 'images';
  $('modeText').classList.toggle('on', !images);
  $('modeImages').classList.toggle('on', images);
  // An older background worker (until the extension is reloaded) does not report readMode and ignores it.
  const pending = st.connected && st.readMode === undefined;
  $('modeHint').textContent = (images ? T.hintImages : T.hintText) + (pending ? ` ${T.afterReload}` : '');
  $('dirRow').hidden = !(images && st.shotsDir);
  $('dirLbl').textContent = T.savedTo;
  $('dir').textContent = st.shotsDir || '';
  $('openDir').textContent = T.open;
  $('closeEndedLbl').textContent = T.closeEnded;
  $('closeEnded').checked = closeEnded;
  $('dot').classList.toggle('on', !!st.connected);
  $('state').textContent = st.connected ? T.connected : T.disconnected;
  const n = st.sessions?.length || 0;
  // Open is not the same as working: a session counts from the moment it starts, even if it never uses the browser.
  const WORKING_MS = 30000;
  const state = (s) => (!s.last ? 'never' : Date.now() - s.last.at < WORKING_MS ? 'working' : 'idle');
  const order = { working: 0, idle: 1, never: 2 };
  const sessions = [...(st.sessions || [])].sort((a, b) => order[state(a)] - order[state(b)] || (b.last?.at || 0) - (a.last?.at || 0));
  const busy = sessions.filter((s) => state(s) === 'working').length;
  const small = document.createElement('small');
  small.textContent = `${T.sessions(n)}${n ? ` · ${T.working(busy)}` : ''}`;
  $('count').replaceChildren(String(n), ' ', small);
  renderList(sessions, T, state);
  $('empty').hidden = n > 0;
  $('empty').textContent = st.connected ? T.none : T.noHost;
  $('tabs').textContent = T.controlled(st.controlledTabs || 0, st.version || '');
}

async function refresh() {
  try { render(await chrome.runtime.sendMessage({ type: 'status' })); } catch { render({ connected: false, sessions: [] }); }
}

async function setMode(mode) {
  readMode = mode;
  await chrome.storage.local.set({ readMode: mode });
  if (last) render(last);
}

$('lang').onclick = () => {
  lang = lang === 'he' ? 'en' : 'he';
  chrome.storage.local.set({ popupLang: lang });
  if (last) render(last);
};
$('release').onclick = async () => { await chrome.runtime.sendMessage({ type: 'releaseAll' }).catch(() => {}); refresh(); };
$('modeText').onclick = () => setMode('text');
$('closeEnded').onchange = (e) => { closeEnded = e.target.checked; chrome.storage.local.set({ closeEndedTabs: closeEnded }); };
$('modeImages').onclick = () => setMode('images');
$('openDir').onclick = () => last?.shotsDir && chrome.runtime.sendMessage({ type: 'openShots', dir: last.shotsDir });
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch.readMode) { readMode = ch.readMode.newValue || 'text'; if (last) render(last); } });
chrome.storage.local.get(['popupLang', 'readMode', 'closeEndedTabs']).then(({ popupLang, readMode: m, closeEndedTabs }) => {
  if (popupLang) lang = popupLang;
  if (m) readMode = m;
  if (closeEndedTabs === false) closeEnded = false;
  refresh();
});
setInterval(refresh, 1000);
