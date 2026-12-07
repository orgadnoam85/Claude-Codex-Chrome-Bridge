// Injected with chrome.scripting.executeScript (isolated world), so it must stay self-contained.
// Refs live in the isolated world and survive between calls until the document changes.
export function pageAgent(op, a) {
  const S = (globalThis.__codexBridge ||= { seq: 0, byRef: new Map(), refOf: new WeakMap() });
  const clean = (s, n = 100) => {
    const t = String(s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n - 1) + '…' : t;
  };
  const refFor = (el) => {
    let r = S.refOf.get(el);
    if (!r) { r = 'e' + (++S.seq); S.refOf.set(el, r); S.byRef.set(r, new WeakRef(el)); }
    return r;
  };
  const SKIP = new Set(['SCRIPT', 'STYLE', 'NOSCRIPT', 'TEMPLATE', 'HEAD', 'svg', 'SVG']);
  function* walk(root) {
    const stack = [root];
    while (stack.length) {
      const node = stack.pop();
      if (node.nodeType === 1) {
        if (SKIP.has(node.tagName)) continue;
        yield node;
      }
      const kids = node.children || [];
      for (let i = kids.length - 1; i >= 0; i--) stack.push(kids[i]);
      if (node.shadowRoot) stack.push(node.shadowRoot);
    }
  }
  const deepQuery = (sel) => {
    const hit = document.querySelector(sel);
    if (hit) return hit;
    for (const el of walk(document)) if (el.matches(sel)) return el;
    return null;
  };
  const resolve = () => {
    if (a.ref) {
      const el = S.byRef.get(a.ref)?.deref();
      if (!el || !el.isConnected) throw new Error(`ref ${a.ref} is gone (page changed); call read_page again`);
      return el;
    }
    if (a.selector) {
      const el = deepQuery(a.selector);
      if (!el) throw new Error(`no element matches selector ${a.selector}`);
      return el;
    }
    throw new Error('pass ref (from read_page) or selector');
  };
  const isVisible = (el) => {
    const r = el.getBoundingClientRect();
    if (r.width < 1 || r.height < 1) return false;
    return el.checkVisibility ? el.checkVisibility({ opacityProperty: true, visibilityProperty: true }) : true;
  };
  const composedContains = (outer, inner) => {
    for (let n = inner; n; n = n.parentNode || n.host) if (n === outer) return true;
    return false;
  };
  const roleOf = (el) => {
    const r = el.getAttribute('role');
    if (r) return r;
    const t = el.tagName.toLowerCase();
    if (t === 'a') return 'link';
    if (t === 'button' || t === 'summary') return 'button';
    if (t === 'select') return 'combobox';
    if (t === 'textarea') return 'textbox';
    if (/^h[1-6]$/.test(t)) return `heading(${t})`;
    if (t === 'img') return 'img';
    if (t === 'input') {
      const ty = (el.type || 'text').toLowerCase();
      return ({ checkbox: 'checkbox', radio: 'radio', submit: 'button', button: 'button', reset: 'button', image: 'button', range: 'slider', search: 'searchbox', file: 'file-input' })[ty] || 'textbox';
    }
    if (el.isContentEditable) return 'textbox';
    return 'clickable';
  };
  const nameOf = (el) => {
    const al = el.getAttribute('aria-label');
    if (al && al.trim()) return clean(al);
    const lb = el.getAttribute('aria-labelledby');
    if (lb) {
      const t = lb.split(/\s+/).map((id) => el.getRootNode().getElementById?.(id)?.innerText || document.getElementById(id)?.innerText || '').join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.tagName === 'INPUT' && ['submit', 'button', 'reset'].includes(el.type)) return clean(el.value);
    if (el.labels && el.labels.length) {
      // A label that wraps its control would otherwise include the control's own text (e.g. a select's options).
      const t = [...el.labels].map((l) => {
        const c = l.cloneNode(true);
        c.querySelectorAll('input,select,textarea,button').forEach((x) => x.remove());
        return c.textContent;
      }).join(' ');
      if (t.trim()) return clean(t);
    }
    if (el.tagName === 'IMG') return clean(el.alt);
    if (!['INPUT', 'TEXTAREA', 'SELECT'].includes(el.tagName)) {
      const t = clean(el.innerText || el.textContent);
      if (t) return t;
    }
    return clean(el.getAttribute('placeholder') || el.getAttribute('title') || el.querySelector?.('img[alt]')?.alt || el.getAttribute('name') || '');
  };
  const describe = (el) => el ? `${roleOf(el)} "${nameOf(el).slice(0, 40)}" <${el.tagName.toLowerCase()}>` : 'nothing';

  // Visual pointer + glow frame. Lives in a closed shadow root in the top layer, ignores the mouse.
  const overlay = () => {
    if (S.ov && S.ov.host.isConnected) return S.ov;
    const host = document.createElement('div');
    for (const [k, v] of Object.entries({ all: 'initial', position: 'fixed', inset: '0', width: '100vw', height: '100vh', margin: '0', padding: '0',
      border: '0', background: 'transparent', overflow: 'visible', 'pointer-events': 'none', 'z-index': '2147483647', display: 'block' })) {
      host.style.setProperty(k, v, 'important');
    }
    host.setAttribute('data-codex-overlay', '');
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>
      .wrap{--accent:#10a37f}
      .frame{position:fixed;inset:0;box-shadow:inset 0 0 0 2px var(--accent),inset 0 0 26px 2px color-mix(in srgb,var(--accent) 40%,transparent);opacity:0;transition:opacity .35s ease}
      .on .frame,.on .cur{opacity:1}
      .cur{position:fixed;left:0;top:0;opacity:0;transition:transform var(--d,0ms) cubic-bezier(.25,.75,.2,1),opacity .35s ease;will-change:transform}
      .cur svg{display:block;filter:drop-shadow(0 2px 3px rgba(0,0,0,.35))}
      .tag{position:absolute;left:20px;top:20px;font:600 11px/1 system-ui,sans-serif;color:#fff;background:var(--accent);padding:4px 7px;border-radius:9px;white-space:nowrap;box-shadow:0 1px 3px rgba(0,0,0,.3)}
      .rip{position:fixed;width:34px;height:34px;margin:-17px 0 0 -17px;border-radius:50%;border:2px solid var(--accent);background:color-mix(in srgb,var(--accent) 18%,transparent);animation:rip .5s ease-out forwards}
      @keyframes rip{from{transform:scale(.25);opacity:1}to{transform:scale(1.5);opacity:0}}
    </style><div class="wrap"><div class="frame"></div><div class="cur"><svg width="22" height="26" viewBox="0 0 22 26">
      <path d="M2 2 L2 21 L7 16.5 L10.5 24 L13.8 22.6 L10.4 15.2 L17 15.2 Z" fill="#111" stroke="#fff" stroke-width="1.6" stroke-linejoin="round"/></svg>
      <div class="tag"></div></div></div>`;
    document.documentElement.appendChild(host);
    try { host.setAttribute('popover', 'manual'); host.showPopover(); } catch {}
    S.ov = { host, wrap: root.querySelector('.wrap'), cur: root.querySelector('.cur'), tag: root.querySelector('.tag'), root };
    return S.ov;
  };
  const ACCENT = { Claude: '#d97757', Codex: '#10a37f' };
  const showCursor = (x, y, click, agent = 'Agent') => {
    const o = overlay();
    o.tag.textContent = agent;
    o.wrap.style.setProperty('--accent', ACCENT[agent] || '#2f6fde');
    const fx = S.cx ?? innerWidth / 2, fy = S.cy ?? innerHeight * 0.75;
    const dist = Math.hypot(x - fx, y - fy);
    const d = Math.round(Math.min(450, 140 + dist * 0.3));
    const place = (px, py, ms) => { o.cur.style.setProperty('--d', ms + 'ms'); o.cur.style.transform = `translate(${px - 2}px,${py - 2}px)`; };
    if (!o.wrap.classList.contains('on')) { place(fx, fy, 0); o.cur.getBoundingClientRect(); }
    o.wrap.classList.add('on');
    place(x, y, d);
    S.cx = x; S.cy = y;
    clearTimeout(S.fade);
    S.fade = setTimeout(() => o.wrap.classList.remove('on'), d + 3500);
    if (click) {
      setTimeout(() => {
        const r = document.createElement('div');
        r.className = 'rip';
        r.style.left = x + 'px';
        r.style.top = y + 'px';
        o.root.appendChild(r);
        setTimeout(() => r.remove(), 600);
      }, d);
    }
    return { from: { x: fx, y: fy }, duration: d };
  };

  try {
    switch (op) {
      case 'snapshot': {
        const INTERACTIVE = 'a[href],button,input:not([type=hidden]),select,textarea,summary,h1,h2,h3,h4,h5,h6,' +
          '[role=button],[role=link],[role=checkbox],[role=radio],[role=tab],[role=menuitem],[role=menuitemcheckbox],[role=option],' +
          '[role=switch],[role=textbox],[role=combobox],[role=searchbox],[role=slider],[role=treeitem],[contenteditable=""],[contenteditable=true],[onclick],[tabindex]:not([tabindex="-1"])';
        const q = (a.query || '').toLowerCase();
        const max = a.maxElements || 200;
        const vw = innerWidth, vh = innerHeight;
        const onScreen = [];
        const offScreen = [];
        let scanned = 0;
        for (const el of walk(document)) {
          if (++scanned > 60000) break;
          if (el.hasAttribute('data-codex-overlay')) continue;
          let interactive = el.matches(INTERACTIVE);
          if (!interactive) {
            // Framework click handlers leave no attribute; a pointer cursor that starts at this element is the best hint.
            const cs = getComputedStyle(el);
            if (cs.cursor !== 'pointer') continue;
            const parent = el.parentElement;
            if (parent && getComputedStyle(parent).cursor === 'pointer') continue;
            interactive = true;
          }
          if (el.closest('[aria-hidden=true]') || !isVisible(el)) continue;
          const role = roleOf(el);
          const name = nameOf(el);
          if (role === 'clickable' && !name) continue;
          const r = el.getBoundingClientRect();
          const inView = r.bottom > 0 && r.right > 0 && r.top < vh && r.left < vw;
          if (a.viewportOnly && !inView) continue;
          let line = `${role} "${name}"`;
          const tag = el.tagName;
          if ((tag === 'INPUT' || tag === 'TEXTAREA') && !['checkbox', 'radio', 'submit', 'button', 'reset', 'file'].includes(el.type)) {
            line += ` value="${el.type === 'password' ? (el.value ? '***' : '') : clean(el.value, 60)}"`;
          }
          if (tag === 'SELECT') line += ` value="${clean(el.selectedOptions[0]?.text || '', 60)}"`;
          if (el.checked || el.getAttribute('aria-checked') === 'true') line += ' [checked]';
          if (el.disabled || el.getAttribute('aria-disabled') === 'true') line += ' [disabled]';
          const ex = el.getAttribute('aria-expanded');
          if (ex) line += ex === 'true' ? ' [expanded]' : ' [collapsed]';
          if (el.getAttribute('aria-selected') === 'true') line += ' [selected]';
          if (tag === 'A' && el.href) {
            const u = new URL(el.href, location.href);
            line += ' → ' + clean(u.origin === location.origin ? u.pathname + u.search + u.hash : u.href, 90);
          }
          if (q && !line.toLowerCase().includes(q)) continue;
          (inView ? onScreen : offScreen).push([el, line]);
        }
        // On-screen elements first; refs are only minted for what is shown.
        const shownOn = onScreen.slice(0, max);
        const shownOff = offScreen.slice(0, Math.max(0, max - shownOn.length));
        const lines = shownOn.map(([el, l]) => `[${refFor(el)}] ${l}`);
        if (shownOff.length) lines.push('-- below/above the fold --', ...shownOff.map(([el, l]) => `[${refFor(el)}] ${l}`));
        const se = document.scrollingElement || document.documentElement;
        return {
          url: location.href, title: document.title, viewport: { width: vw, height: vh },
          scroll: { x: Math.round(scrollX), y: Math.round(scrollY), maxY: Math.max(0, se.scrollHeight - vh) },
          lines, matched: onScreen.length + offScreen.length, shown: shownOn.length + shownOff.length,
        };
      }
      case 'cursor':
        return showCursor(a.x, a.y, !!a.click, a.agent);
      case 'overlay': {
        if (S.ov) S.ov.host.style.setProperty('visibility', a.hidden ? 'hidden' : 'visible', 'important');
        return {};
      }
      case 'point': {
        const el = resolve();
        const r0 = el.getBoundingClientRect();
        const inView = r0.top >= 0 && r0.left >= 0 && r0.bottom <= innerHeight && r0.right <= innerWidth;
        if (!(a.noScroll && inView)) el.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        const r = el.getBoundingClientRect();
        const x = r.left + r.width / 2, y = r.top + r.height / 2;
        let hit = document.elementFromPoint(x, y);
        while (hit && hit.shadowRoot) {
          const inner = hit.shadowRoot.elementFromPoint(x, y);
          if (!inner || inner === hit) break;
          hit = inner;
        }
        const ok = hit && (composedContains(el, hit) || composedContains(hit, el));
        const anim = a.animate ? showCursor(x, y, !!a.click, a.agent) : null;
        return { x, y, target: describe(el), obscuredBy: ok ? null : describe(hit), anim };
      }
      case 'synthDrag': {
        const at = (x, y) => {
          let h = document.elementFromPoint(x, y);
          while (h && h.shadowRoot) { const i = h.shadowRoot.elementFromPoint(x, y); if (!i || i === h) break; h = i; }
          return h;
        };
        let src = a.ref || a.selector ? resolve() : at(a.fromX, a.fromY);
        while (src && !src.draggable) src = src.parentElement || src.getRootNode().host;
        if (!src) return { notDraggable: true };
        const target = at(a.toX, a.toY);
        if (!target) throw new Error('nothing at the drop point');
        const dt = new DataTransfer();
        const fire = (type, el, x, y) => {
          const e = new DragEvent(type, { bubbles: true, cancelable: true, composed: true, clientX: x, clientY: y, dataTransfer: dt });
          el.dispatchEvent(e);
          return e;
        };
        if (fire('dragstart', src, a.fromX, a.fromY).defaultPrevented) throw new Error(`the page cancelled dragging ${describe(src)}`);
        fire('drag', src, a.fromX, a.fromY);
        fire('dragenter', target, a.toX, a.toY);
        // Per the HTML spec, drop only happens when dragover was cancelled by the page.
        const accepted = fire('dragover', target, a.toX, a.toY).defaultPrevented;
        if (accepted) fire('drop', target, a.toX, a.toY);
        else fire('dragleave', target, a.toX, a.toY);
        fire('dragend', src, a.toX, a.toY);
        return { source: describe(src), target: describe(target), dropped: accepted };
      }
      case 'focus': {
        const el = resolve();
        el.scrollIntoView({ block: 'center', behavior: 'instant' });
        el.focus();
        if (a.clear) {
          if (typeof el.select === 'function') el.select();
          else if (el.isContentEditable) {
            const range = document.createRange();
            range.selectNodeContents(el);
            const sel = getSelection();
            sel.removeAllRanges();
            sel.addRange(range);
          }
        }
        return { target: describe(el) };
      }
      case 'setValue': {
        const el = resolve();
        const v = a.value;
        if (el.tagName === 'SELECT') {
          const opts = [...el.options];
          const s = String(v);
          const opt = opts.find((o) => o.value === s) || opts.find((o) => o.text.trim() === s) ||
            opts.find((o) => o.text.trim().toLowerCase().includes(s.toLowerCase()));
          if (!opt) throw new Error(`no option matches "${s}". Options: ${opts.map((o) => o.text.trim()).slice(0, 40).join(' | ')}`);
          el.value = opt.value;
        } else if (el.type === 'checkbox' || el.type === 'radio') {
          const want = v === true || ['true', 'on', '1', 'checked', 'yes'].includes(String(v).toLowerCase());
          if (el.checked !== want) el.click();
          return { target: describe(el), checked: el.checked };
        } else if (el.isContentEditable) {
          el.textContent = String(v);
        } else {
          const proto = el.tagName === 'TEXTAREA' ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
          Object.getOwnPropertyDescriptor(proto, 'value').set.call(el, String(v));
        }
        el.dispatchEvent(new Event('input', { bubbles: true, composed: true }));
        el.dispatchEvent(new Event('change', { bubbles: true }));
        return { target: describe(el), value: el.value ?? el.textContent };
      }
      case 'markUpload': {
        const el = resolve();
        if (el.tagName !== 'INPUT' || el.type !== 'file') throw new Error(`${describe(el)} is not a file input`);
        const token = 'u' + Math.random().toString(36).slice(2);
        el.setAttribute('data-codex-upload', token);
        return { token };
      }
      case 'unmark': {
        for (const el of walk(document)) if (el.getAttribute('data-codex-upload') === a.token) el.removeAttribute('data-codex-upload');
        return {};
      }
      case 'text': {
        const root = a.selector ? deepQuery(a.selector) : document.body;
        if (!root) throw new Error(`no element matches selector ${a.selector}`);
        const t = (root.innerText || '').replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
        const offset = a.offset || 0;
        const maxChars = a.maxChars || 20000;
        return { url: location.href, title: document.title, total: t.length, offset, text: t.slice(offset, offset + maxChars) };
      }
      case 'check': {
        if (a.selector) {
          const el = deepQuery(a.selector);
          return { present: !!el && isVisible(el) };
        }
        return { present: (document.body?.innerText || '').includes(a.text) };
      }
      case 'scrollInfo': {
        const se = document.scrollingElement || document.documentElement;
        return { x: Math.round(scrollX), y: Math.round(scrollY), maxY: Math.max(0, se.scrollHeight - innerHeight) };
      }
      default:
        throw new Error(`unknown page op ${op}`);
    }
  } catch (e) {
    return { __error: String((e && e.message) || e) };
  }
}

// Runs in the page's main world through CDP; finds the element tagged by markUpload, across shadow roots.
export function findUploadTarget(token) {
  const stack = [document];
  while (stack.length) {
    const n = stack.pop();
    if (n.nodeType === 1 && n.getAttribute('data-codex-upload') === token) return n;
    for (const c of n.children || []) stack.push(c);
    if (n.shadowRoot) stack.push(n.shadowRoot);
  }
  return null;
}
