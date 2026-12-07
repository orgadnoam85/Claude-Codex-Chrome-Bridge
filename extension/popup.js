const $ = (id) => document.getElementById(id);

const STR = {
  en: {
    dir: 'ltr', toggle: 'עב', connected: 'Connected', disconnected: 'Not connected',
    sessions: (n) => (n === 1 ? 'open session' : 'open sessions'),
    showWindow: 'Show window', connectedFor: (t) => `connected ${t}`, tabsInWindow: (n) => `${n} tab${n === 1 ? '' : 's'} in its window`,
    last: (m, t) => `last action: ${m} ${t}`, idle: 'no action yet',
    none: 'No Claude or Codex session is connected to the browser right now.',
    noHost: 'The extension cannot reach its native host. Run install.sh.',
    controlled: (n, v) => `${n} tab${n === 1 ? '' : 's'} under control · v${v}`,
    release: 'Release tabs', releaseTitle: 'Detach from every tab and remove the yellow debugging bar',
    ago: (s) => (s < 60 ? `${s}s ago` : s < 3600 ? `${Math.round(s / 60)}m ago` : `${Math.round(s / 3600)}h ago`),
  },
  he: {
    dir: 'rtl', toggle: 'EN', connected: 'מחובר', disconnected: 'לא מחובר',
    sessions: (n) => (n === 1 ? 'סשן פתוח' : 'סשנים פתוחים'),
    showWindow: 'הצג חלון', connectedFor: (t) => `מחובר ${t}`, tabsInWindow: (n) => `${n} טאבים בחלון שלו`,
    last: (m, t) => `פעולה אחרונה: ${m} ${t}`, idle: 'עוד לא פעל',
    none: 'אין כרגע סשן של Claude או Codex שמחובר לדפדפן.',
    noHost: 'התוסף לא מחובר ל-native host. הרץ install.sh.',
    controlled: (n, v) => `${n} טאבים בשליטה · v${v}`,
    release: 'שחרר טאבים', releaseTitle: 'מנתק את השליטה מכל הטאבים ומעלים את הפס הצהוב',
    ago: (s) => (s < 60 ? `לפני ${s} שנ׳` : s < 3600 ? `לפני ${Math.round(s / 60)} דק׳` : `לפני ${Math.round(s / 3600)} שע׳`),
  },
};

let lang = (navigator.languages || [navigator.language]).some((l) => /^he|^iw/i.test(l)) ? 'he' : 'en';
let last = null;
const ago = (ms) => STR[lang].ago(Math.max(0, Math.round((Date.now() - ms) / 1000)));

function render(st) {
  last = st;
  const T = STR[lang];
  document.documentElement.lang = lang;
  document.documentElement.dir = T.dir;
  $('lang').textContent = T.toggle;
  $('release').textContent = T.release;
  $('release').title = T.releaseTitle;
  $('dot').classList.toggle('on', !!st.connected);
  $('state').textContent = st.connected ? T.connected : T.disconnected;
  const n = st.sessions?.length || 0;
  const small = document.createElement('small');
  small.textContent = T.sessions(n);
  $('count').replaceChildren(String(n), ' ', small);
  const list = $('list');
  list.replaceChildren();
  for (const s of st.sessions || []) {
    const li = document.createElement('li');
    const row = document.createElement('div');
    row.className = 'row';
    const agent = document.createElement('span');
    agent.className = `agent ${s.agent}`;
    agent.textContent = s.agent;
    const name = document.createElement('span');
    name.className = 'name';
    name.textContent = s.label.replace(/^(Claude|Codex|Agent) · /, '');
    row.append(agent, name);
    if (s.windowId) {
      const btn = document.createElement('button');
      btn.textContent = T.showWindow;
      btn.onclick = () => chrome.runtime.sendMessage({ type: 'showWindow', windowId: s.windowId });
      row.append(btn);
    }
    const meta = document.createElement('div');
    meta.className = 'meta';
    const parts = [T.connectedFor(ago(s.connectedAt))];
    if (s.windowId) parts.push(T.tabsInWindow(s.tabs));
    parts.push(s.last ? T.last(s.last.method, ago(s.last.at)) : T.idle);
    meta.textContent = parts.join(' · ');
    li.append(row, meta);
    list.append(li);
  }
  $('empty').hidden = n > 0;
  $('empty').textContent = st.connected ? T.none : T.noHost;
  $('tabs').textContent = T.controlled(st.controlledTabs || 0, st.version || '');
}

async function refresh() {
  try { render(await chrome.runtime.sendMessage({ type: 'status' })); } catch { render({ connected: false, sessions: [] }); }
}

$('lang').onclick = () => {
  lang = lang === 'he' ? 'en' : 'he';
  chrome.storage.local.set({ popupLang: lang });
  if (last) render(last);
};
$('release').onclick = async () => { await chrome.runtime.sendMessage({ type: 'releaseAll' }); refresh(); };
chrome.storage.local.get('popupLang').then(({ popupLang }) => { if (popupLang) lang = popupLang; refresh(); });
setInterval(refresh, 1000);
