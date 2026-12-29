'use strict';
(function () {
  try {
    const t = localStorage.getItem('bc.theme');
    if (t === 'light' || t === 'dark') document.documentElement.dataset.theme = t;
  } catch { /* ignore */ }
  const form = document.getElementById('loginForm');
  const err = document.getElementById('err');
  const btn = document.getElementById('btnLogin');
  const user = document.getElementById('username');
  const pw = document.getElementById('password');
  const toggle = document.getElementById('togglePw');
  const caps = document.getElementById('caps');
  const remEl = document.getElementById('rememberCred');
  const clrEl = document.getElementById('clearCred');

  const credStore = (function () {
    const PREF = 'tt.login.rem', DATA = 'tt.login.cred', DB = 'tt-secure-cred', ST = 'keys';
    const canCrypt = () => !!(window.isSecureContext && window.crypto && window.crypto.subtle && window.indexedDB);
    const b64 = (buf) => { const b = new Uint8Array(buf); let s = ''; for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]); return btoa(s); };
    const unb64 = (s) => Uint8Array.from(atob(s), c => c.charCodeAt(0));
    const getKey = (create) => new Promise((res, rej) => {
      const req = indexedDB.open(DB, 1);
      req.onupgradeneeded = () => { if (!req.result.objectStoreNames.contains(ST)) req.result.createObjectStore(ST); };
      req.onerror = () => rej(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const q = db.transaction(ST, 'readonly').objectStore(ST).get('k');
        q.onsuccess = () => {
          if (q.result || !create) { db.close(); res(q.result || null); return; }
          crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']).then(k => {
            const tx = db.transaction(ST, 'readwrite'); tx.objectStore(ST).put(k, 'k');
            tx.oncomplete = () => { db.close(); res(k); }; tx.onerror = () => { db.close(); rej(tx.error); };
          }, e => { db.close(); rej(e); });
        };
        q.onerror = () => { db.close(); rej(q.error); };
      };
    });
    return {
      async load() {
        try {
          if (localStorage.getItem(PREF) !== '1') return null;
          const raw = localStorage.getItem(DATA); if (!raw) return null;
          const o = JSON.parse(raw);
          if (!o || !o.u || (o.exp && Date.now() > o.exp)) { this.clear(); return null; }
          if (!o.iv || !o.ct || !canCrypt()) return { u: o.u, p: '' };
          const k = await getKey(false); if (!k) return { u: o.u, p: '' };
          const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv: unb64(o.iv) }, k, unb64(o.ct));
          return { u: o.u, p: new TextDecoder().decode(pt) };
        } catch { return null; }
      },
      async save(rem, u, p) {
        try {
          localStorage.setItem(PREF, rem ? '1' : '0');
          if (!rem || !u) { this.clear(); return; }
          const exp = Date.now() + 30 * 86400000;
          if (!canCrypt() || !p) { localStorage.setItem(DATA, JSON.stringify({ u, exp })); return; }
          const k = await getKey(true), iv = crypto.getRandomValues(new Uint8Array(12));
          const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, k, new TextEncoder().encode(p));
          localStorage.setItem(DATA, JSON.stringify({ u, iv: b64(iv), ct: b64(ct), exp }));
        } catch { /* ignore */ }
      },
      forgetPw(u) { try { if (localStorage.getItem(PREF) === '1' && u) localStorage.setItem(DATA, JSON.stringify({ u, exp: Date.now() + 30 * 86400000 })); } catch { /* ignore */ } },
      clear() { try { localStorage.removeItem(DATA); localStorage.setItem(PREF, '0'); } catch { /* ignore */ } },
    };
  })();
  if (clrEl) clrEl.addEventListener('click', () => { credStore.clear(); if (remEl) remEl.checked = false; user.value = ''; pw.value = ''; clrEl.hidden = true; });
  credStore.load().then(c => {
    if (c && c.u && remEl) {
      remEl.checked = true;
      if (!user.value) user.value = c.u;
      if (!pw.value && c.p) pw.value = c.p;
      if (clrEl) clrEl.hidden = false;
    }
  });
  /**
   * 公开演示站点：服务端返回演示账号（只读）时，在登录按钮下方显示用户名与密码，并可一键填入。
   * 用 textContent 写入（不拼接 HTML），用户名 / 密码来自部署配置
   */
  function showDemo(d) {
    if (document.getElementById('demoLogin')) return;
    const box = document.createElement('div');
    box.className = 'demo-login';
    box.id = 'demoLogin';
    const t = document.createElement('div');
    t.className = 'demo-t';
    t.textContent = '演示账号（只读，数据为虚构的演示数据）';
    const row = (label, value) => {
      const r = document.createElement('div');
      r.className = 'demo-r';
      const k = document.createElement('span'); k.textContent = label;
      const v = document.createElement('code'); v.textContent = value;
      r.append(k, v);
      return r;
    };
    const fill = document.createElement('button');
    fill.type = 'button';
    fill.className = 'btn sm';
    fill.textContent = '填入演示账号';
    fill.addEventListener('click', () => { user.value = d.username; pw.value = d.password || ''; err.textContent = ''; btn.focus(); });
    box.append(t, row('用户名', d.username), row('密码', d.password || ''), fill);
    form.after(box);
    const sub = document.querySelector('.login-card > p');
    if (sub) sub.textContent = '可使用下方的演示账号直接登录体验';
  }
  // 品牌名称（管理员可在“系统管理 → 品牌与备份”中修改）
  fetch('/api/branding', { credentials: 'same-origin' }).then(r => (r.ok ? r.json() : null)).then(b => {
    if (!b) return;
    var acc = ['indigo', 'violet', 'teal', 'graphite'].indexOf(b.accent) >= 0 ? b.accent : '';
    if (acc) document.documentElement.dataset.accent = acc; else delete document.documentElement.dataset.accent;
    try { localStorage.setItem('bc.accent', acc || 'blue'); } catch (e) { /* ignore */ }
    if (b.demoLogin && b.demoLogin.username) showDemo(b.demoLogin);
    if (!b.name) return;
    document.title = '登录 · ' + b.name;
    const h = document.getElementById('loginBrand');
    if (h) h.textContent = b.name;
  }).catch(() => { /* ignore */ });
  try {
    const m = sessionStorage.getItem('bc.loginMsg');
    if (m) { err.textContent = m.slice(0, 120); sessionStorage.removeItem('bc.loginMsg'); }
  } catch { /* ignore */ }
  const capsCheck = e => { if (e.getModifierState) caps.hidden = !e.getModifierState('CapsLock'); };
  pw.addEventListener('keydown', capsCheck);
  pw.addEventListener('keyup', capsCheck);
  pw.addEventListener('blur', () => { caps.hidden = true; });
  toggle.addEventListener('click', () => {
    const show = pw.type === 'password';
    pw.type = show ? 'text' : 'password';
    toggle.setAttribute('aria-label', show ? '隐藏密码' : '显示密码');
    pw.focus();
  });
  form.addEventListener('submit', async e => {
    e.preventDefault();
    err.textContent = '';
    if (!user.value.trim() || !pw.value) { err.textContent = '请输入用户名和密码'; (user.value.trim() ? pw : user).focus(); return; }
    btn.disabled = true;
    btn.textContent = '登录中…';
    try {
      const res = await fetch('/api/login', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'same-origin',
        body: JSON.stringify({ username: user.value.trim(), password: pw.value }),
      });
      const j = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(j.error || '登录失败，请稍后重试');
      await credStore.save(!!(remEl && remEl.checked), user.value.trim(), pw.value);
      location.replace('/' + (location.hash || ''));
    } catch (ex) {
      credStore.forgetPw(user.value.trim());
      err.textContent = ex.message;
      pw.value = '';
      pw.focus();
    } finally {
      btn.disabled = false;
      btn.textContent = '登录';
    }
  });
})();
