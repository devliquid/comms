// comms client. Plain JavaScript; talks to one or more comms hosts at once.
'use strict';

// ---------- small helpers ----------
const $ = (sel, el = document) => el.querySelector(sel);
const $$ = (sel, el = document) => [...el.querySelectorAll(sel)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const store = {
  get: (k, d) => { try { const v = localStorage.getItem('comms.' + k); return v == null ? d : JSON.parse(v); } catch (e) { return d; } },
  set: (k, v) => localStorage.setItem('comms.' + k, JSON.stringify(v)),
};
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function hue(s) { let h = 0; for (const c of String(s)) h = (h * 31 + c.charCodeAt(0)) >>> 0; return h % 360; }
// The public comms host (a DigitalOcean server since 0.1.18; Render before).
const PUBLIC_HOST = 'comms.kb3dprints.com';
// The old public host (Render, up to 0.1.17) is switched off. The sign-in form remembers the last
// host even across a reinstall (the app's storage stays), so point those memories at the new one.
const OLD_PUBLIC_HOSTS = ['comms-host.onrender.com', 'https://comms-host.onrender.com'];
(() => {
  if (OLD_PUBLIC_HOSTS.includes(store.get('lastHost', ''))) store.set('lastHost', PUBLIC_HOST);
  const si = store.get('signin', null);
  if (si && OLD_PUBLIC_HOSTS.includes(si.host)) store.set('signin', { ...si, host: PUBLIC_HOST, name: '' });
  // Accounts of the old host can never connect again: set them aside (not deleted, their keys are in them).
  const all = store.get('accounts', []), gone = all.filter((a) => OLD_PUBLIC_HOSTS.includes(String(a.url || '').replace(/\/+$/, '')));
  if (gone.length) {
    store.set('oldAccounts', store.get('oldAccounts', []).concat(gone));
    store.set('accounts', all.filter((a) => !gone.includes(a)));
  }
})();
const UpdateNote = { latest: null }; // a newer comms, when one is available (see checkUpdateQuietly)
// A round icon: the person's own picture when they chose one (uid given), otherwise their initials.
function avatar(name, cls = '', extra = '', uid = null, acc = null) {
  const n = String(name || '?');
  const letters = n.replace(/[^\p{L}\p{N}]/gu, '').slice(0, 2).toUpperCase() || '?';
  let style = `background:hsl(${hue(n)} 45% 42%)`, pic = '';
  // drawn again while the person is talking: it stays lit
  const sk = /data-speak="([^"]*)"/.exec(extra); if (sk && typeof Voice !== 'undefined' && Voice.call && Voice.call.speaking.has(sk[1])) cls += ' speaking';
  if (uid) {
    acc = acc || (typeof curAcc === 'function' ? curAcc() : null);
    if (acc && acc.url) {
      pic = ` data-pic="${esc(acc.host + '|' + uid)}"`;
      const p = picOf(acc, +uid);
      if (p) { cls += ' has-pic'; style += `;background-image:url('${esc(acc.url + p)}')`; }
    }
  }
  return `<div class="avatar ${cls}" style="${style}"${pic} ${extra}>${esc(letters)}</div>`;
}
// Profile pictures: known ones are drawn at once; others are looked up in one go, then filled in.
const Pics = { want: new Map(), timer: null };
function picOf(acc, uid) {
  if (!acc.pics) acc.pics = new Map();
  if (acc.pics.has(uid)) return acc.pics.get(uid);
  let s = Pics.want.get(acc); if (!s) Pics.want.set(acc, (s = new Set()));
  s.add(uid);
  if (!Pics.timer) Pics.timer = setTimeout(fetchPics, 60);
  return null;
}
async function fetchPics() {
  Pics.timer = null;
  const want = Pics.want; Pics.want = new Map();
  for (const [acc, ids] of want) {
    const list = [...ids].filter((id) => !acc.pics.has(id));
    if (!list.length) continue;
    for (const id of list) acc.pics.set(id, '');
    try { const v = await acc.api('GET', '/api/pics?ids=' + list.join(',')); for (const [id, p] of Object.entries(v.pics || {})) setPic(acc, +id, p); }
    catch (e) { for (const id of list) acc.pics.delete(id); }
  }
}
function setPic(acc, uid, p) {
  if (!acc.pics) acc.pics = new Map();
  acc.pics.set(uid, p || '');
  document.querySelectorAll(`.avatar[data-pic="${CSS.escape(acc.host + '|' + uid)}"]`).forEach((el) => {
    el.classList.toggle('has-pic', !!p);
    el.style.backgroundImage = p ? `url('${acc.url + p}')` : '';
  });
}
function fmtTime(ms) { return new Date(ms).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }); }
function fmtDay(ms) {
  const d = new Date(ms), t = new Date();
  if (d.toDateString() === t.toDateString()) return 'Today';
  const y = new Date(t); y.setDate(t.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return 'Yesterday';
  return d.toLocaleDateString([], { weekday: 'long', year: 'numeric', month: 'long', day: 'numeric' });
}
function fmtSize(n) { if (n < 1024) return n + ' B'; if (n < 1048576) return (n / 1024).toFixed(1) + ' KB'; if (n < 1073741824) return (n / 1048576).toFixed(1) + ' MB'; return (n / 1073741824).toFixed(2) + ' GB'; }
// actions: [label, fn, 'plain'?] buttons; opts.open: clicking the text goes there; opts.key tags it
// (dropToast(key) takes it away, e.g. when an invite was answered somewhere else); opts.ms: how long.
function toast(text, bad, actions, opts = {}) {
  const t = document.createElement('div');
  t.className = 'toast' + (bad ? ' bad' : '') + (opts.open ? ' opens' : '');
  if (opts.key) t.dataset.key = opts.key;
  const msg = document.createElement('div'); msg.innerHTML = esc(text); t.appendChild(msg);
  if (opts.open) { msg.title = 'Open'; msg.onclick = () => { t.remove(); opts.open(); }; }
  if (actions) {
    const row = document.createElement('div'); row.className = 'row'; row.style.marginTop = '8px';
    for (const [label, fn, kind] of actions) { const b = document.createElement('button'); b.textContent = label; if (kind !== 'plain') b.className = 'primary'; b.onclick = () => { t.remove(); fn(); }; row.appendChild(b); }
    t.appendChild(row);
  }
  $('#toasts').appendChild(t);
  setTimeout(() => t.remove(), opts.ms || (actions ? 30000 : Math.max(5000, String(text).length * 70)));
  return t;
}
function dropToast(key) { document.querySelectorAll('#toasts .toast').forEach((t) => { if (t.dataset.key === key) t.remove(); }); }
function hostUrl(host) {
  if (/^https?:\/\//i.test(host)) return host.replace(/\/+$/, '');
  const bare = host.replace(/:\d+$/, '');
  const local = bare === 'localhost' || /^[\d.]+$/.test(bare) || bare.includes(':') || bare.endsWith('.local');
  return (local ? 'http://' : 'https://') + host.replace(/\/+$/, '');
}


// ---------- invite links: one link holds the server and the group's code ----------
// https://server/#join=CODE opens comms in a web browser, and can be pasted into the app too.
function inviteLink(acc, code) { return acc.url.replace(/\/+$/, '') + '/#join=' + encodeURIComponent(code); }
function parseInvite(text) {
  const t = String(text || '').trim(); if (!t) return null;
  const m = /^((?:https?:\/\/)?[^\s#/?]+)[^#\s]*#join=([A-Za-z0-9_-]+)$/i.exec(t);
  if (m) return { url: hostUrl(m[1]), code: m[2] };
  if (/^[A-Za-z0-9_-]{4,64}$/.test(t)) return { code: t };
  return null;
}
let pendingInvite = null; // { url, code }: joined right after signing in
function accountFor(url) { let h = ''; try { h = new URL(url).host; } catch (e) {} return accounts.find((a) => a.url === url || (h && a.host === h)) || null; }
async function joinWithCode(acc, code) {
  const sp = await acc.api('POST', '/api/spaces/join', { code });
  if (!acc.space(sp.id)) acc.state.spaces.push(sp);
  showMain(true);
  go({ acc: accounts.indexOf(acc), kind: 'space', spaceId: sp.id, channelId: null, tab: 'channels', stage: false });
  toast(`Welcome to ${sp.name}!`);
  return sp;
}
async function usePendingInvite() {
  const inv = pendingInvite; if (!inv) return;
  const a = inv.url ? accountFor(inv.url) : curAcc();
  if (!a || !a.state) return;
  pendingInvite = null;
  try { await joinWithCode(a, inv.code); } catch (e) { toast(e.message, true); }
}

// ---------- markdown (a small, safe subset) ----------
function md(text, opts = {}) {
  const slots = [];
  const keep = (html) => { slots.push(html); return '\u0000' + (slots.length - 1) + '\u0000'; };
  let s = String(text || '');
  s = s.replace(/```([\w+#.-]*)[ \t]*\n?([\s\S]*?)```/g, (m, lang, code) => keep(Code.block(code, lang)));
  s = s.replace(/`([^`\n]+)`/g, (m, code) => keep('<code>' + esc(code) + '</code>'));
  s = esc(s);
  s = s.replace(/¯\\_\(ツ\)_\/¯/g, (m) => keep(m)); // the shrug's _ are not italics
  s = s.replace(/\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g, (m, label, url) => keep(`<a href="${url}" data-ext target="_blank" rel="noopener noreferrer">${label}</a>`));
  s = s.replace(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g, (m, pre, url) => pre + keep(`<a href="${url}" data-ext target="_blank" rel="noopener noreferrer">${url}</a>`));
  if (opts.wiki) s = s.replace(/\[\[([a-z0-9-]+)(?:\|([^\]]+))?\]\]/gi, (m, slug, label) => keep(`<a href="#" data-wiki="${slug.toLowerCase()}">${label || slug}</a>`));
  // ||spoiler|| stays hidden until clicked; :name: is one of the space's own emojis.
  s = s.replace(/\|\|([^|\n](?:[^\n]*?[^|\n])?)\|\|/g, '<span class="spoiler" data-act="spoiler" title="Spoiler: click to show">$1</span>');
  const emo = opts.emojis || (typeof emojiMap === 'function' ? emojiMap() : null);
  if (emo) s = s.replace(/:([a-z0-9_]{2,32}):/g, (m, n) => emo.has(n) ? keep(`<img class="cemoji${/^\s*:[a-z0-9_]+:\s*$/.test(text) ? ' big' : ''}" src="${esc(emo.get(n))}" alt=":${n}:" title=":${n}:">`) : m);
  s = s.replace(/\*\*([^*\n]+)\*\*/g, '<b>$1</b>').replace(/(^|[^*\w])\*([^*\n]+)\*/g, '$1<i>$2</i>').replace(/(^|\W)_([^_\n]+)_(?=\W|$)/g, '$1<i>$2</i>').replace(/~~([^~\n]+)~~/g, '<s>$1</s>');
  s = s.replace(/(^|\s)@([a-z0-9_.-]{2,32}(?:@[a-z0-9.:-]+)?)/gi, (m, pre, n) => pre + `<span class="mention">@${n}</span>`);
  if (opts.wiki) {
    const out = []; let list = null, para = [];
    const flushP = () => { if (para.length) { out.push('<p>' + para.join('<br>') + '</p>'); para = []; } };
    const flushL = () => { if (list) { out.push(list.tag === 'ol' ? '<ol>' + list.items.join('') + '</ol>' : '<ul>' + list.items.join('') + '</ul>'); list = null; } };
    for (const line of s.split('\n')) {
      let m;
      if ((m = line.match(/^(#{1,4})\s+(.*)$/))) { flushP(); flushL(); out.push(`<h${m[1].length}>${m[2]}</h${m[1].length}>`); }
      else if ((m = line.match(/^\s*[-*]\s+(.*)$/))) { flushP(); if (!list || list.tag !== 'ul') { flushL(); list = { tag: 'ul', items: [] }; } list.items.push('<li>' + m[1] + '</li>'); }
      else if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) { flushP(); if (!list || list.tag !== 'ol') { flushL(); list = { tag: 'ol', items: [] }; } list.items.push('<li>' + m[1] + '</li>'); }
      else if ((m = line.match(/^&gt;\s?(.*)$/))) { flushP(); flushL(); out.push('<blockquote>' + m[1] + '</blockquote>'); }
      else if (/^\s*(---|\*\*\*)\s*$/.test(line)) { flushP(); flushL(); out.push('<hr>'); }
      else if (!line.trim()) { flushP(); flushL(); }
      else { flushL(); para.push(line); }
    }
    flushP(); flushL();
    s = out.join('');
  } else {
    s = s.replace(/^&gt;\s?(.*)$/gm, '<blockquote>$1</blockquote>').replace(/<\/blockquote>\n/g, '</blockquote>');
  }
  return s.replace(/\u0000(\d+)\u0000/g, (m, i) => slots[+i]);
}

// ---------- phones ----------
const isPhone = () => matchMedia('(max-width: 760px)').matches;
// On a phone one panel shows at a time: the lists, or the open chat (body.m-main).
function showMain(on) { document.body.classList.toggle('m-main', !!on); }
const Android = window.CommsAndroid || null; // the Android app's bridge (notifications, files, calls, updates)
const canShareScreen = () => !!(navigator.mediaDevices && navigator.mediaDevices.getDisplayMedia);

// ---------- local app (desktop) ----------
const Local = { app: false, info: null, served: null };
async function localInfo() {
  try { const r = await fetch('/local/info'); if (r.ok) { Local.info = await r.json(); Local.app = true; } } catch (e) {}
  // In a browser on a host, the version is the host's own.
  if (!Local.app && !Local.served) try { const r = await fetch('/api/info'); if (r.ok) Local.served = (await r.json()).version || null; } catch (e) {}
  return Local.info;
}
async function localPost(path, body) { const r = await fetch(path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body || {}) }); return r.json(); }

// ---------- accounts (one per host) ----------
const known = store.get('known', {}); // addr -> public key first seen (trust on first use)
class Account {
  constructor(saved) {
    Object.assign(this, saved);
    this.state = null; this.ws = null; this.conn = 0; this.info = {};
    this.msgs = new Map(); this.threads = new Map(); this.dms = new Map(); this.plain = new Map();
    this.online = new Set(); this.typing = new Map(); this.keys = new Map();
    this.more = new Map(); this.pins = new Map(); this.dmShown = new Map();
    this.wiki = new Map(); this.backoff = 1000; this.signedOut = false;
  }
  save() { return { url: this.url, host: this.host, token: this.token, name: this.name, addr: this.addr, priv: this.priv, pub: this.pub }; }
  async api(method, path, body) {
    const r = await fetch(this.url + path, { method, headers: { Authorization: 'Bearer ' + this.token, ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
    let v = {}; try { v = await r.json(); } catch (e) {}
    if (r.status === 401) { this.signedOut = true; render(); }
    // A host on an older comms doesn't have newer features: say so instead of a bare "Not Found".
    if (r.status === 404 && !v.error) throw new Error(`${this.host} runs comms ${(this.info && this.info.version) || '(an older version)'}, which doesn't have this yet. Whoever runs the host needs to update it.`);
    if (!r.ok) throw new Error(v.error || r.statusText);
    return v;
  }
  async start() {
    try { this.info = await (await fetch(this.url + '/api/info')).json(); } catch (e) { this.info = {}; }
    await this.load();
    this.connect();
  }
  async load() {
    try {
      this.state = await this.api('GET', '/api/state');
      this.online = new Set(this.state.online);
      this.offline = false;
    } catch (e) { this.offline = true; this.error = e.message; }
    render();
  }
  connect() {
    const ws = new WebSocket(this.url.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(this.token));
    this.ws = ws;
    ws.onopen = () => { this.backoff = 1000; if (this.wasDown) { this.wasDown = false; this.msgs.clear(); this.load(); } };
    ws.onmessage = (e) => { try { onEvent(this, JSON.parse(e.data)); } catch (err) { console.error(err); } };
    ws.onclose = () => {
      if (this.closed || this.signedOut) return;
      this.wasDown = true; this.offline = true;
      if (Voice.call && Voice.call.acc === this) { Voice.call.leave(); Voice.call = null; toast('Lost the connection to ' + this.host + '; the call ended.', true); }
      render();
      setTimeout(() => this.connect(), this.backoff);
      this.backoff = Math.min(this.backoff * 2, 30000);
    };
  }
  send(obj) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(obj)); }
  close() { this.closed = true; if (this.ws) this.ws.close(); }
  space(id) { return this.state?.spaces.find((s) => s.id === id); }
  conv(id) { return this.state?.convs.find((c) => c.id === id); }
  // Public key of an address, with a warning when it changed since first seen.
  async pubOf(addr) {
    if (addr === this.addr) return this.pub;
    if (this.keys.has(addr)) return this.keys.get(addr);
    const v = await this.api('GET', '/api/lookup?addr=' + encodeURIComponent(addr));
    this.keys.set(addr, v.identity_pub);
    if (!known[addr]) { known[addr] = v.identity_pub; store.set('known', known); }
    return v.identity_pub;
  }
  keyChanged(addr) { return this.keys.has(addr) && known[addr] && known[addr] !== this.keys.get(addr); }
}

let accounts = (store.get('accounts', [])).map((a) => new Account(a));
function saveAccounts() { store.set('accounts', accounts.map((a) => a.save())); }

// ---------- what is on screen ----------
const view = store.get('view', { acc: 0, kind: 'home' });
let adding = accounts.length === 0;
function go(patch) {
  // opening anything but the friends page leaves it
  if (!('friends' in patch) && (patch.convId !== undefined || patch.kind === 'space')) view.friends = false;
  Object.assign(view, patch);
  if (patch.kind || patch.channelId !== undefined || patch.convId !== undefined) { view.thread = null; if (!('shelf' in patch)) view.shelf = false; }
  store.set('view', { acc: view.acc, kind: view.kind, spaceId: view.spaceId, channelId: view.channelId, convId: view.convId, tab: view.tab, wikiSlug: view.wikiSlug });
  render();
  afterNavigate();
}
const curAcc = () => accounts[view.acc] || accounts[0];

// ---------- events from hosts ----------
function onEvent(acc, ev) {
  const st = acc.state;
  if (typeof socialEvent === 'function' && socialEvent(acc, ev)) return;
  switch (ev.t) {
    case 'hello': acc.conn = ev.conn; acc.offline = false; render(); break;
    case 'message': {
      const m = ev.message;
      if (m.thread_root) { const t = acc.threads.get(m.thread_root); if (t && !t.some((x) => x.id === m.id)) t.push(m); }
      else { const list = acc.msgs.get(m.channel_id); if (list && !acc.more.get('after:' + m.channel_id) && !list.some((x) => x.id === m.id)) list.push(m); }
      const open = acc === curAcc() && view.kind === 'space' && view.channelId === m.channel_id && !document.hidden;
      const sp = st.spaces.find((x) => x.channels.some((c) => c.id === m.channel_id));
      const ch = sp && sp.channels.find((c) => c.id === m.channel_id);
      const mine = m.author.id === st.user.id, ment = !mine && mentions(acc, m.body);
      if (!m.thread_root && ch) { if (open) markRead(acc, m.channel_id, m.id); else if (!mine) { ch.unread = (ch.unread || 0) + 1; if (ment) ch.mentions = (ch.mentions || 0) + 1; } }
      acc.typing.delete(m.channel_id + ':' + m.author.id);
      if (ch && ch.kind === 'forum') forumTouched(acc, ch.id);
      if (ment) { notify(acc, m.author.display + ' mentioned you', m.body); sfx('mention', acc); }
      else if (!mine && !open && !m.thread_root && ch && !chMuted(acc, sp, ch)) { notify(acc, m.author.display + ' in #' + ch.name, m.body, true); sfx('message', acc); }
      refreshMain(); renderSide(); renderRail();
      break;
    }
    case 'ready_check': onReadyCheck(acc, ev); break;
    case 'message_changed': {
      const m = ev.message;
      for (const list of [acc.msgs.get(m.channel_id), m.thread_root ? acc.threads.get(m.thread_root) : acc.threads.get(m.id)]) {
        if (!list) continue; const i = list.findIndex((x) => x.id === m.id); if (i >= 0) list[i] = m;
      }
      if (m.title) forumTouched(acc, m.channel_id);
      refreshMain();
      break;
    }
    case 'message_deleted': {
      const list = acc.msgs.get(ev.channel_id); if (list) acc.msgs.set(ev.channel_id, list.filter((x) => x.id !== ev.id));
      if (ev.thread_root) { const t = acc.threads.get(ev.thread_root); if (t) acc.threads.set(ev.thread_root, t.filter((x) => x.id !== ev.id)); }
      if (view.thread === ev.id) view.thread = null;
      forumTouched(acc, ev.channel_id);
      refreshMain();
      break;
    }
    case 'space_changed': acc.api('GET', '/api/spaces/' + ev.space).then((sp) => {
      const i = st.spaces.findIndex((s) => s.id === sp.id); if (i >= 0) st.spaces[i] = sp; else st.spaces.push(sp);
      render();
    }).catch(() => {}); break;
    case 'space_removed':
      st.spaces = st.spaces.filter((s) => s.id !== ev.space);
      if (acc === curAcc() && view.spaceId === ev.space) go({ kind: 'home' }); else render();
      break;
    case 'servers_changed': if (acc.servers) acc.servers.delete(ev.space); if (acc === curAcc() && view.spaceId === ev.space && view.tab === 'servers') loadServers(acc, ev.space, true); break;
    case 'pins_changed': acc.pins.delete(ev.channel_id); if (acc === curAcc() && view.panel === 'pins') renderRight(); break;
    case 'mutes': { const set = new Set(st.mutes || []); if (ev.muted) set.add(ev.target); else set.delete(ev.target); st.mutes = [...set]; renderSide(); renderRail(); if (acc === curAcc()) renderMain(); break; }
    case 'saved': { const set = savedSet(acc); if (ev.saved) set.add(String(ev.id)); else set.delete(String(ev.id)); acc.savedList = null; refreshMain(); break; }
    case 'my_status': st.status = ev.status; st.status_text = ev.status_text; renderSide(); break;
    case 'wiki_changed': acc.wiki.delete(ev.space); if (acc === curAcc() && view.spaceId === ev.space && view.tab === 'wiki') loadWiki(acc, ev.space); break;
    case 'conv': if (!acc.conv(ev.conv.id)) st.convs.push(ev.conv); render(); break;
    case 'dm': {
      const m = ev.message;
      if (ev.conv) { const i = st.convs.findIndex((c) => c.id === m.conv); if (i >= 0) st.convs[i] = Object.assign(st.convs[i], ev.conv, { last_read: st.convs[i].last_read }); else st.convs.push(ev.conv); }
      const list = acc.dms.get(m.conv); if (list && !list.some((x) => x.id === m.id)) list.push(m);
      const c = acc.conv(m.conv);
      const open = acc === curAcc() && view.kind === 'home' && view.convId === m.conv && !document.hidden;
      if (m.sender === acc.addr || open) { c.last_read = m.seq; if (open) acc.api('POST', `/api/convs/${m.conv}/read`, { seq: m.seq }).catch(() => {}); }
      else openDm(acc, m).then((p) => {
        if (p.kind || m.quiet || isMuted(acc, 'conv:' + m.conv)) return;
        notify(acc, 'Message from ' + m.sender.split('@')[0], p.text || 'sent a file'); sfx('message', acc);
      });
      refreshMain(); renderSide(); renderRail();
      break;
    }
    case 'pic': setPic(acc, ev.user, ev.pic); if (ev.user === st.user.id) st.pic = ev.pic; break;
    case 'presence':
      if (ev.online) acc.online.add(ev.user); else acc.online.delete(ev.user);
      if ('status' in ev) for (const sp of st.spaces) for (const mb of sp.members) if (mb.id === ev.user) { mb.status = ev.status; mb.status_text = ev.status_text; }
      if ('status' in ev) for (const f of st.friends || []) if (f.id === ev.user) { f.status = ev.status; f.status_text = ev.status_text; }
      renderSide(); renderMembers(); renderTopbar();
      // the Friends page and Home show who is on: keep them current
      if (acc === curAcc() && view.kind === 'home' && (view.friends || onHome())) renderMain();
      break;
    case 'typing': {
      const k = ev.channel + ':' + ev.user.id;
      acc.typing.set(k, { name: ev.user.display, until: Date.now() + 6000, channel: ev.channel });
      renderTyping(); setTimeout(renderTyping, 6100);
      break;
    }
    case 'voice':
      st.voice[ev.room] = ev.users;
      if (!ev.users.length) delete st.voice[ev.room];
      if (Voice.call && Voice.call.acc === acc && Voice.call.room === ev.room) Voice.call.onRoom(ev.users, ev.relay);
      renderSide(); renderStage(); renderRail();
      if (onHome()) renderMain();
      break;
    case 'watch': onWatch(acc, ev); break;
    case 'together': case 'together_sync': onTogether(acc, ev); break;
    case 'voice_joined': if (Voice.call && Voice.call.acc === acc && Voice.call.room === ev.room) Voice.call.onJoined(ev.peers, ev.relay); break;
    case 'relay_answer': if (Voice.call && Voice.call.acc === acc && Voice.call.room === ev.room) Voice.call.onRelayAnswer(ev.sdp); break;
    case 'relay_error': if (Voice.call && Voice.call.acc === acc && Voice.call.room === ev.room) { console.warn('relay', ev.error); Voice.call.relayFailed(); } break;
    case 'voice_full': if (Voice.call && Voice.call.acc === acc && Voice.call.room === ev.room) { leaveCall(); toast(ev.error, true); } break;
    case 'sound': playPadSound(acc, ev); break;
    case 'rtc': if (Voice.call && Voice.call.acc === acc) Voice.call.onSignal(ev.from, ev.from_conn, ev.data); break;
    case 'ring': {
      const c = acc.conv(ev.conv);
      if (Voice.call) break;
      notify(acc, ev.from.display + ' is calling', 'Open comms to answer');
      const openConv = () => { showMain(true); go({ acc: accounts.indexOf(acc), kind: 'home', convId: ev.conv }); };
      toast(ev.from.display + ' is calling' + (c && c.title ? ' in ' + c.title : ''), false, [['Join call', () => { openConv(); joinCall(acc, 'conv:' + ev.conv, convTitle(acc, c)); }], ['Decline', () => {}, 'plain']], { open: openConv });
      break;
    }
  }
}

function mentions(acc, body) { return new RegExp('(^|\\s)@(' + acc.name + '|' + acc.addr.replace(/[.]/g, '\\.') + '|everyone)\\b', 'i').test(body || ''); }
function notify(acc, title, body, quietly) {
  if (acc && acc.state && acc.state.status === 'dnd') return; // do not disturb
  if (quietly && !store.get('notifyAll', false)) return; // ordinary channel messages only when asked for
  if (Android) {
    // with alerts while closed on, the phone's alert service shows mentions and private messages
    if (!quietly && Android.alertsOn && Android.alertsOn()) return;
    if (store.get('notify', true)) Android.notify(String(title), String(body).slice(0, 140));
    return;
  }
  if (!document.hidden && document.hasFocus()) return;
  if (store.get('notify', true) && Local.info && Local.info.native_notify) { localPost('/local/notify', { title: String(title), body: String(body).slice(0, 140) }).catch(() => {}); return; } // Mac app
  if (store.get('notify', true) && 'Notification' in window) {
    if (Notification.permission === 'granted') new Notification(title, { body: String(body).slice(0, 140), icon: 'icon.svg', silent: false });
    else if (Notification.permission === 'default') Notification.requestPermission();
  }
}

// ---------- rendering ----------
function render() {
  const root = $('#root');
  if (adding || !accounts.length) {
    // Accounts reconnecting in the background redraw the screen too: never over a form someone is filling in.
    if (!$('.auth', root) || authShown !== authKey()) renderAuth(root);
    return;
  }
  if (!root.querySelector('.app')) {
    root.innerHTML = `<div class="app"><nav class="rail"></nav><header class="topbar"></header><aside class="side"></aside><main class="main"></main><div id="right"></div></div>`;
  }
  renderRail(); renderSide(); renderMain();
}

// ---------- version and what's new ----------
const Changes = { list: null, async load() { if (!this.list) { try { this.list = await (await fetch('changes.json', { cache: 'no-cache' })).json(); } catch (e) { this.list = []; } } return this.list; } };
function appVersion() {
  try { if (Local.info && Local.info.version) return Local.info.version; } catch (e) {}
  try { if (Android) return Android.version(); } catch (e) {}
  if (Local.served) return Local.served;
  const dated = (Changes.list || []).find((c) => c.date);
  return dated ? dated.version : '';
}
function showVersion() {
  const v = appVersion(); if (!v) return;
  document.title = 'comms ' + v + (!Local.app && !Android ? ' · ' + location.host : '');
  const el = $('.rail .ver'); if (el) el.textContent = 'v' + v;
}
function changesHtml(list, current) {
  if (!list || !list.length) return '<p class="dim">The list of changes could not be loaded.</p>';
  const day = (d) => new Date(d + 'T12:00:00').toLocaleDateString(undefined, { year: 'numeric', month: 'long', day: 'numeric' });
  return list.map((v) => `<div class="chg ${v.version === current ? 'cur' : ''}"><h4>comms ${esc(v.version)} <span class="small dim">${v.date ? day(v.date) : 'not released yet'}</span>${v.version === current ? ' <span class="chip">you have this one</span>' : ''}</h4>
    ${v.groups.map((g) => `<div class="small dim chg-g">${esc(g.title)}</div><ul>${g.items.map((i) => `<li>${esc(i)}</li>`).join('')}</ul>`).join('')}</div>`).join('');
}
// After an update: say so once, with a way to see what changed.
async function whatsNewOnce() {
  await Changes.load(); showVersion();
  const v = appVersion(); if (!v) return;
  const seen = store.get('seenVersion', null);
  store.set('seenVersion', v);
  if (seen && seen !== v) {
    toast(`comms was updated to ${v}.`, false, [["See what's new", () => settingsDialog('changes')]]);
  }
}

// ---------- easier for new people: Home, Live now, More menus, helpful empty rooms ----------
const isTalk = (c) => c.kind === 'voice' || c.kind === 'stage';
const onHome = () => !adding && view.kind === 'home' && !view.convId && !view.friends && !view.stage;
// Every talk room with people in it, on every server and in every group.
function liveRooms() {
  const out = [];
  accounts.forEach((a, i) => { for (const sp of a.state?.spaces || []) for (const ch of sp.channels) if (isTalk(ch)) { const users = a.state.voice['ch:' + ch.id] || []; if (users.length) out.push({ a, i, sp, ch, users }); } });
  return out;
}
// Everyone you know: your friends and the people in your groups, once each.
function peopleAround() {
  const out = [];
  accounts.forEach((a, i) => {
    if (!a.state) return;
    const me = a.state.user?.id, seen = new Map();
    for (const f of (typeof friendsOf === 'function' ? friendsOf(a) : [])) if (f.state === 'yes' && f.id !== me) seen.set(f.id, { id: f.id, display: f.display, status: f.status, status_text: f.status_text });
    for (const sp of a.state.spaces || []) for (const m of sp.members || []) if (m.id !== me && !seen.has(m.id) && !m.bot) seen.set(m.id, { id: m.id, display: m.display, status: m.status, status_text: m.status_text });
    for (const p of seen.values()) out.push({ ...p, a, i, on: a.online.has(p.id) });
  });
  return out;
}
// Where someone is right now, in words.
function whereIs(p) {
  if (!p.on) return '<span class="faint">offline</span>';
  for (const sp of p.a.state.spaces || []) for (const c of sp.channels) if (isTalk(c) && (p.a.state.voice['ch:' + c.id] || []).some((u) => u.user_id === p.id)) return `talking in <b>${esc(c.name)}</b> · ${esc(sp.name)}`;
  const st = p.status === 'away' ? 'away' : p.status === 'dnd' ? 'busy, no alerts' : 'online';
  return st + (p.status_text ? ' · ' + esc(p.status_text) : '');
}
function renderTopbar() {
  const tb = $('.topbar'); if (!tb) return;
  const live = liveRooms().length, on = peopleAround().filter((p) => p.on).length;
  tb.innerHTML = `<span class="tb-mark">◢◤</span><span class="tb-name"><b>DEVLIQUID</b> COMMS <span class="tb-glow">// TALK TOGETHER</span></span><span class="grow"></span>
    <span class="tb-stat" data-act="who" title="Who's around"><span class="led ${on ? 'ok' : ''}"></span>${on} online</span><span class="tb-stat" data-act="who" title="Talk rooms with people in them"><span class="led ${live ? 'cy' : ''}"></span>${live} live ${live === 1 ? 'room' : 'rooms'}</span>`;
}
// Home: who is online and where, the talk rooms going on, and how many new messages.
function renderHome(main) {
  const live = liveRooms(), ppl = peopleAround(), on = ppl.filter((p) => p.on);
  let unread = 0;
  for (const a of accounts) {
    for (const c of a.state?.convs || []) if (c.last_seq > c.last_read && !isMuted(a, 'conv:' + c.id)) unread++;
    for (const sp of a.state?.spaces || []) for (const c of sp.channels) if (c.unread && !chMuted(a, sp, c)) unread++;
  }
  const c = Voice.call;
  const mic = c ? (c.muted ? ['OFF', 'bad'] : ['ON', 'ok']) : ['READY', 'ok'];
  const order = [...ppl].sort((x, y) => (y.on - x.on) || String(x.display).localeCompare(String(y.display)));
  const card = ({ a, i, sp, ch, users }) => {
    const mine = c && c.acc === a && c.room === 'ch:' + ch.id;
    const ppl = [...new Map(users.map((u) => [u.user_id, u])).values()];
    return `<div class="lcard"><div class="row"><span class="led ok"></span><b class="grow">🔊 ${esc(ch.name)}</b><span class="faint small">${esc(sp.name)}</span></div>
      <div class="faces">${ppl.slice(0, 8).map((u) => avatar(u.display, 'sm', '', u.user_id, a)).join('')}<span class="small dim">${esc(ppl.map((u) => u.display + (mine && u.user_id === a.state.user.id ? ' (you)' : '')).join(', '))}</span></div>
      ${mine ? `<button data-act="show-stage">You're here · Open</button>` : `<button class="primary" data-act="join-room" data-acc="${i}" data-sp="${sp.id}" data-id="${ch.id}">🔊 Join</button>`}</div>`;
  };
  main.innerHTML = `<div class="main-head"><span class="title">⌂ Who's around</span><span class="topic">Your people, and where they are right now</span></div>
    <div class="home-dash">
      <div class="dials">
        <div class="dial"><div class="kick">Online now</div><div class="digits ok">${on.length}<small> of ${ppl.length}</small></div></div>
        <div class="dial"><div class="kick">Talking now</div><div class="digits cy">${live.length}<small> ${live.length === 1 ? 'room' : 'rooms'}</small></div></div>
        <div class="dial"><div class="kick">New messages</div><div class="digits warm">${unread}<small> ${unread === 1 ? 'place' : 'places'}</small></div></div>
        <div class="dial"><div class="kick">Your microphone</div><div class="digits ${mic[1]}">${mic[0]}</div></div>
      </div>
      <section><h3 class="kick"><span class="led ${live.length ? 'ok' : ''}"></span> Live now${live.length ? ': click to join' : ''}</h3>
        ${live.length ? `<div class="live-cards">${live.map(card).join('')}</div>` : '<p class="dim small">Nobody is in a talk room right now. When someone joins one, it shows up here, ready to join.</p>'}</section>
      <section><h3 class="kick">Your people</h3>
        ${order.length ? `<div class="people-list">${order.map((p) => `<div class="prow ${p.on ? '' : 'off'}" ${p.i === view.acc ? `data-act="profile" data-uid="${p.id}"` : ''}><span class="led ${p.on ? (p.status === 'away' ? 'warn' : p.status === 'dnd' ? 'bad' : 'ok') : ''}"></span>${avatar(p.display, 'sm', '', p.id, p.a)}<b class="nm">${esc(p.display)}</b><span class="where">${whereIs(p)}</span>${accounts.length > 1 ? `<span class="faint small">${esc(p.a.host)}</span>` : ''}</div>`).join('')}</div>`
          : `<div class="helpful"><h2>Nobody here yet</h2><p>Join a group with an invite from a friend, or make your own group and invite your people. Friends you add show up here too.</p><div class="acts"><button class="primary" data-act="new-space">＋ Join or make a group</button><button data-act="friends">👥 Add friends</button></div></div>`}</section>
    </div>`;
  $('#right').innerHTML = '';
}
// One room in the list. A talk room under "Live now" also lists who is in it.
function talkRow(acc, sp, c, admin, live, caret = '', acts = '') {
  const call = isTalk(c);
  const ico = c.kind === 'voice' ? '🔊' : c.kind === 'stage' ? '🎤' : c.kind === 'forum' ? '🗂' : '#';
  const inCall = call ? (acc.state.voice['ch:' + c.id] || []) : [];
  const n = new Set(inCall.map((u) => u.user_id)).size;
  const mine = !!Voice.call && Voice.call.acc === acc && Voice.call.room === 'ch:' + c.id;
  const count = call && (c.user_limit || n) ? `<span class="vcount small faint" title="${c.user_limit ? 'At most ' + c.user_limit + ' people' : 'People in the talk room'}">${n}${c.user_limit ? '/' + c.user_limit : ''}</span>` : '';
  const muted = chMuted(acc, sp, c);
  const badge = c.mentions ? `<span class="badge sm" title="${c.mentions} mention${c.mentions === 1 ? '' : 's'}">${c.mentions}</span>` : '';
  const title = esc(c.topic || c.name) + (c.kind === 'stage' ? ' (Podium: speakers talk, everyone else listens)' : call ? (mine ? " · you're in this talk room" : ' · talk room: click to join') : '');
  let out = `<div class="ch ${view.channelId === c.id ? 'on' : ''} ${c.unread && !muted ? 'unread' : ''} ${muted ? 'muted' : ''} ${mine ? 'mine' : ''}" data-act="${call ? 'voice' : 'channel'}" data-id="${c.id}" title="${title}">${caret}<span class="ico">${ico}</span><span class="name">${esc(c.name)}</span>${muted ? '<span class="faint" title="No alerts from this room">🔕</span>' : ''}${badge}${live ? `<span class="join-hint">${mine ? "you're here" : 'join'}</span>` : count}${acts}</div>`;
  if (call && live) {
    const users = c.kind === 'stage' ? [...inCall].sort((a, b) => (b.speaker ? 1 : 0) - (a.speaker ? 1 : 0)) : inCall;
    if (users.length) out += `<div class="voice-users">${users.map((u) => `<div class="vu ${c.kind === 'stage' && !u.speaker ? 'listener' : ''}" data-act="user-menu" data-uid="${u.user_id}" data-conn="${u.conn}"${can(sp, 'move_members') ? ' draggable="true" title="Drag onto another talk room to move them"' : ''}>${u.mod_muted || u.mod_deafened ? `<span class="held" title="${u.mod_deafened ? 'Sound turned off' : 'Microphone turned off'} by a moderator">${u.mod_deafened ? '🔕' : '🔇'}</span>` : ''}${avatar(u.display, 'sm', `data-speak="${u.user_id}:${u.conn}"`, u.user_id)}<span class="grow">${esc(u.display)}${u.user_id === acc.state.user.id ? ' (you)' : ''}</span>${u.hand ? '<span title="Hand raised">✋</span>' : ''}${c.kind === 'stage' && u.speaker ? '<span title="On the podium">🎤</span>' : ''}${u.sharing ? '<span title="Sharing the screen">📺</span>' : ''}${u.deafened ? '<span title="Hears nothing">🔇</span>' : u.muted && (c.kind !== 'stage' || u.speaker) ? '<span title="Microphone off"><span class="mic-off">🎙</span></span>' : ''}</div>`).join('')}</div>`;
  }
  return out;
}
// A "More" button: the buttons in it stay in the page (hidden) and show as a list when it is clicked.
function moreBox(items, label = '▾ More', title = 'More', cls = 'hbtn') {
  const list = items.filter(Boolean);
  if (!list.length) return '';
  return `<button class="${cls} more-btn" data-act="more-box" title="${esc(title)}">${label}</button><span class="more-items" hidden>${list.join('')}</span>`;
}
let moreAt = null; // where the More button was, for anything that opens next to the button picked from it
function rectOf(el) { const r = el.getBoundingClientRect(); return r.width || r.height || !moreAt ? r : moreAt; }
function moreMenu(el) {
  const box = el.nextElementSibling; if (!box || !box.classList.contains('more-items')) return;
  const r = el.getBoundingClientRect();
  const items = [...box.querySelectorAll('[data-act]')].filter((b) => !b.parentElement.closest('[data-act]')).map((b) => ({
    label: [(b.textContent || '').trim(), b.title || b.dataset.label || ''].filter(Boolean).join(' '),
    fn: () => { moreAt = r; try { b.click(); } finally { setTimeout(() => (moreAt = null), 0); } },
  }));
  menu(r.left, r.bottom + 4, items);
}
// An empty room says what to do next.
function emptyRoom(acc) {
  if (view.kind === 'home') return `<div class="empty helpful"><h2>Say hello</h2><p>Only the people in this private chat can read what you write here. Not even the server can.</p></div>`;
  const sp = acc.space(view.spaceId), ch = sp && curChannel(acc, sp);
  if (!sp) return '';
  const inv = can(sp, 'invite');
  if (sp.members.length <= 1) return `<div class="empty helpful"><div class="kick"><span class="led cy"></span> ${esc(sp.name)} is ready</div><h2>Three steps to get going</h2>
    <ol class="steps"><li><b>Invite people</b>: send them a link. They open it, choose a name, and they're in.</li><li><b>Say hello</b> here, so there is something to see when they arrive.</li><li><b>Talk</b>: click a 🔊 talk room on the left to talk out loud. Everyone sees you're there.</li></ol>
    <div class="acts">${inv ? '<button class="primary" data-act="invite-people">＋ Invite people</button>' : ''}<button data-act="say-hi">👋 Say hello</button></div>
    <p class="small dim">Everything else (who can do what, emojis, filters, bots) is under <b>▾ More</b> at the top left, for when you need it.</p></div>`;
  return `<div class="empty helpful"><div class="kick">#${esc(ch ? ch.name : '')} · no messages yet</div><h2>Be the first to say something</h2>
    <p>Everyone in ${esc(sp.name)} can read what's written here, now and later. Drop pictures, videos or files anywhere in the window to share them.</p>
    <div class="acts"><button class="primary" data-act="say-hi">👋 Say hello</button>${inv ? '<button data-act="invite-people">＋ Invite people</button>' : ''}</div></div>`;
}

function renderRail() {
  const rail = $('.rail'); if (!rail) return;
  let dmUnread = 0;
  for (const a of accounts) for (const c of a.state?.convs || []) if (c.last_seq > c.last_read && !isMuted(a, 'conv:' + c.id)) dmUnread++;
  let h = `<div class="ver" data-act="whats-new" title="What's new in each version">${appVersion() ? 'v' + esc(appVersion()) : ''}</div>${UpdateNote.latest ? `<button class="upd-note" data-act="update-note" title="comms ${esc(UpdateNote.latest)} is available. Click to update.">⬆ ${esc(UpdateNote.latest)}</button>` : ''}<div class="tile ${view.kind === 'home' ? 'on' : ''}" data-act="home" title="Home: who's online, where they are, and your private chats">⌂${dmUnread ? `<span class="badge">${dmUnread}</span>` : ''}</div><div class="tile-label">Home</div><div class="sep"></div>`;
  accounts.forEach((a, i) => {
    if (accounts.length > 1 || a.offline || a.signedOut) h += `<div class="host-label" title="${esc(a.host)}">${a.signedOut ? '⚠ ' : a.offline ? '○ ' : ''}${esc(a.info.name && a.info.name !== 'comms' ? a.info.name : a.host)}</div>`;
    for (const sp of a.state?.spaces || []) {
      const on = view.kind === 'space' && view.acc === i && view.spaceId === sp.id;
      const ment = sp.channels.reduce((n, c) => n + (c.mentions || 0), 0);
      const un = sp.channels.some((c) => c.unread && !chMuted(a, sp, c));
      const live = sp.channels.some((c) => isTalk(c) && (a.state.voice['ch:' + c.id] || []).length);
      h += `<div class="tile ${on ? 'on' : ''} ${isMuted(a, 'sp:' + sp.id) ? 'muted' : ''}" data-act="space" data-acc="${i}" data-id="${sp.id}" title="${esc(sp.name)} (${esc(a.host)})${live ? ': someone is in a talk room' : ''}">${esc(initials(sp.name))}${live ? '<span class="live-led"></span>' : ''}${ment ? `<span class="badge">${ment}</span>` : un && !on ? '<span class="badge" style="padding:0;min-width:8px;height:8px;background:var(--text)"></span>' : ''}</div>`;
    }
    // spaces someone invited you to: they wait here until you join or say no
    for (const iv of a.state?.space_invites || []) h += `<div class="tile invite" data-act="space-invite" data-acc="${i}" data-id="${iv.space_id}" title="${esc(iv.from.display)} invited you to ${esc(iv.name)}: click to join">${esc(initials(iv.name))}<span class="badge">✉</span></div>`;
  });
  h += `<div class="tile add" data-act="new-space" title="Join a group, or make your own">+</div><div class="tile-label">Join or<br>make</div>`;
  h += `<div style="flex:1"></div><div class="tile" data-act="add-account" title="Sign in to another server too">⇄</div><div class="tile" data-act="settings" title="Settings">⚙</div>`;
  rail.innerHTML = h;
  renderTopbar();
}
const initials = (n) => n.split(/\s+/).filter(Boolean).slice(0, 2).map((w) => [...w][0]).join('').toUpperCase() || '?';

function channelTree(sp) {
  const kids = new Map();
  for (const c of sp.channels) { const k = c.parent_id || 0; if (!kids.has(k)) kids.set(k, []); kids.get(k).push(c); }
  return kids;
}

function renderSide() {
  const side = $('.side'); if (!side) return;
  const acc = curAcc();
  let h = '';
  if (view.kind === 'home') {
    const reqs = friendRequests(acc);
    h += `<div class="side-head"><span class="title">Home</span><button class="icon" data-act="new-conv" title="Start a private chat">＋</button></div><div class="list">
      <div class="ch ${!view.friends && !view.convId && !view.stage ? 'on' : ''}" data-act="who"><span class="ico">⌂</span><span class="name">Who's around</span></div>
      <div class="ch ${view.friends ? 'on' : ''}" data-act="friends"><span class="ico">👥</span><span class="name">Friends</span>${reqs ? `<span class="badge sm" title="Friend requests">${reqs}</span>` : ''}</div>
      <div class="ch cat"><span class="name">Private chats</span></div>`;
    const all = [];
    accounts.forEach((a, i) => (a.state?.convs || []).forEach((c) => all.push({ a, i, c })));
    all.sort((x, y) => y.c.last_at - x.c.last_at);
    if (!all.length) h += `<div class="dim small" style="padding:6px 12px">No private chats yet. Start one with ＋ at the top. Only the people in a private chat can read it.</div>`;
    for (const { a, i, c } of all) {
      const on = !view.friends && view.acc === i && view.convId === c.id;
      const title = convTitle(a, c);
      const live = a.state.voice['conv:' + c.id];
      const cm = isMuted(a, 'conv:' + c.id);
      h += `<div class="ch ${on ? 'on' : ''} ${c.last_seq > c.last_read && !cm ? 'unread' : ''} ${cm ? 'muted' : ''}" data-act="conv" data-acc="${i}" data-id="${c.id}">${avatar(title, 'sm')}<span class="name">${esc(title)}${accounts.length > 1 ? ` <span class="faint small">· ${esc(a.host)}</span>` : ''}</span>${cm ? '<span title="Muted">🔕</span>' : ''}${live ? '<span title="A call is going on: click to see it">🔊</span>' : ''}</div>`;
    }
    h += '</div>';
  } else {
    const sp = acc.space(view.spaceId);
    if (!sp) { view.kind = 'home'; return renderSide(); }
    const admin = can(sp, 'manage_channels'), wikiAdmin = can(sp, 'manage_wiki');
    const tab = view.tab || 'channels';
    h += `<div class="side-head"><span class="title" title="${esc(sp.name)}">${esc(sp.name)}</span>${can(sp, 'invite') ? '<button class="hbtn" data-act="invite-people" title="Invite people to this group">＋ Invite</button>' : ''}<button class="hbtn" data-act="space-menu" title="Everything else for this group">▾ More</button></div>
      <div class="subtabs"><button class="${tab === 'channels' ? 'on' : ''}" data-act="tab" data-tab="channels" title="Chat rooms and talk rooms">Rooms</button><button class="${tab === 'wiki' ? 'on' : ''}" data-act="tab" data-tab="wiki" title="Group notes: rules, guides and answers that should not get lost in chat">Notes</button><button class="${tab === 'servers' ? 'on' : ''}" data-act="tab" data-tab="servers" title="Game servers: who is playing, and the address to join">Game servers</button></div><div class="list">`;
    if (tab === 'channels') {
      const kids = channelTree(sp);
      const closed = store.get('closed', {});
      // Live now: talk rooms with people in them come first, with who is in them.
      const liveCh = sp.channels.filter((c) => isTalk(c) && (acc.state.voice['ch:' + c.id] || []).length);
      if (liveCh.length) h += `<div class="live-head"><span class="led ok"></span>Live now</div>${liveCh.map((c) => `<div class="live-room">${talkRow(acc, sp, c, admin, true)}</div>`).join('')}`;
      const draw = (parent, depth) => {
        let out = '';
        for (const c of kids.get(parent) || []) {
          const has = kids.has(c.id);
          const isClosed = closed[acc.host + ':' + c.id];
          const caret = has ? `<span class="caret ${isClosed ? 'closed' : ''}" data-act="toggle" data-id="${c.id}">▼</span>` : '';
          const acts = admin ? `<span class="acts"><button class="icon" data-act="add-sub" data-id="${c.id}" title="Add a room inside">＋</button><button class="icon" data-act="edit-ch" data-id="${c.id}" title="Edit">⚙</button></span>` : '';
          if (c.kind === 'category') {
            out += `<div class="ch cat" data-act="toggle" data-id="${c.id}">${caret || '<span class="caret"></span>'}<span class="name">${esc(c.name)}</span>${acts}</div>`;
          } else {
            out += talkRow(acc, sp, c, admin, false, caret, acts);
          }
          if (has && !isClosed) out += `<div class="${c.kind === 'category' ? '' : 'children'}">${draw(c.id, depth + 1)}</div>`;
        }
        return out;
      };
      h += draw(0, 0);
      if (admin) h += `<div class="ch" data-act="add-sub" data-id="" style="margin-top:10px" title="A chat room (to write) or a talk room (to talk out loud)"><span class="ico">＋</span><span class="name">New room</span></div>`;
    } else if (tab === 'servers') {
      const data = acc.servers?.get(sp.id);
      if (!data) h += '<div class="dim small" style="padding:10px">Checking…</div>';
      else for (const g of data.list) h += `<div class="ch" data-act="server-jump" data-gid="${g.id}"><span class="gdot ${g.status?.online ? 'up' : g.status && g.status.online == null ? 'idle' : ''}"></span><span class="name">${esc(g.name)}</span>${g.status?.online && g.status.players != null ? `<span class="faint small">${g.status.players}/${g.status.max}</span>` : ''}</div>`;
      if (data && !data.list.length) h += '<div class="dim small" style="padding:10px">No game servers yet.</div>';
    } else {
      const pages = acc.wiki.get(sp.id);
      h += helpList();
      if (!pages) { h += '<div class="dim small" style="padding:10px">Loading…</div>'; loadWiki(acc, sp.id); }
      else {
        h += `<div class="wiki-head small faint">${esc(sp.name)}</div>`;
        if (!pages.length) h += '<div class="dim small" style="padding:4px 10px">No pages yet.</div>';
        for (const p of pages) h += `<div class="ch ${view.wikiSlug === p.slug ? 'on' : ''}" data-act="wiki-page" data-slug="${esc(p.slug)}"><span class="ico">📄</span><span class="name">${esc(p.title)}</span></div>`;
 if (wikiAdmin) h += `<div class="ch" data-act="wiki-new" style="margin-top:8px"><span class="ico">＋</span><span class="name">New page</span></div>`;
      }
    }
    h += '</div>';
  }
  h += meBar(acc);
  side.innerHTML = h;
}

function meBar(acc) {
  const c = Voice.call;
  let h = '<div class="me-bar">';
  if (c) {
    const peers = [...c.peers.values()];
    const bad = peers.some((p) => ['failed', 'disconnected'].includes(p.pc.connectionState));
    const connecting = peers.some((p) => ['new', 'connecting'].includes(p.pc.connectionState));
    h += `<div class="voice-box" title="Your voice keeps going to the talk room while you read or write anywhere else"><div class="row"><span class="led ${bad ? 'bad' : connecting ? 'warn' : 'ok'}"></span><div class="grow" style="min-width:0"><div class="status ${bad || connecting ? 'warn' : ''}">${bad ? 'Connection trouble' : connecting ? 'Connecting…' : 'In a talk room'}</div><div class="small dim vb-label" style="cursor:pointer" data-act="show-stage" title="Open the talk room">${esc(c.label)}</div></div></div>
      <div class="row vb-acts"><button data-act="show-stage" title="Open the talk room">Open</button>${canShareScreen() ? `<button class="${c.screen ? 'on' : ''}" data-act="share" title="Share your screen">📺 ${c.screen ? 'Stop' : 'Share'}</button>` : ''}<button class="danger" data-act="hangup" title="Leave the talk room">Leave</button></div>${c.micError ? `<div class="small" style="color:var(--warm)">${esc(c.micError)}</div>` : c.muted ? `<div class="small" style="color:var(--warm)">You're muted: nobody hears you</div>` : ''}</div>`;
  }
  const u = acc.state?.user;
  const stv = acc.state?.status || '', stt = acc.state?.status_text || '';
  h += `<div class="who"><div class="me-av" data-act="status-menu" title="Set your status">${avatar(u?.display || acc.name, '', `data-speak="${acc.state?.user?.id}:${acc.conn}"`, acc.state?.user?.id, acc)}<span class="sdot ${statusClass(stv, true)}"></span></div><div class="grow" data-act="status-menu" style="cursor:pointer;min-width:0" title="Set your status"><div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(u?.display || acc.name)}</div><div class="small faint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap" title="Your address: friends on any host can message you here">${stt ? esc(stt) : stv ? STATUS[stv] : esc(acc.addr)}</div></div>
    <button class="icon ${c && c.muted ? 'red' : ''}" data-act="mute" title="${c && c.muted ? 'Your microphone is off: click to turn it on' : 'Microphone: click to turn it off'}">${c && c.muted ? '<span class="mic-off">🎙</span>' : '🎙'}</button><button class="icon ${c && c.deafened ? 'red' : ''}" data-act="deafen" title="${c && c.deafened ? 'You hear nothing: click to hear again' : 'Turn off all sound (and your microphone)'}">${c && c.deafened ? '🔇' : '🎧'}</button><button class="icon" data-act="settings" title="Settings">⚙</button></div></div>`;
  return h;
}

function convTitle(acc, c) {
  if (!c) return '';
  if (c.title) return c.title;
  const others = c.members.filter((m) => m !== acc.addr).map((m) => (m.endsWith('@' + acc.host) ? m.split('@')[0] : m));
  return others.join(', ') || 'Just you';
}

// The main area keeps the composer's text and the scroll position across redraws.
function renderMain() {
  renderMainInner();
  const head = $('.main .main-head');
  if (head && !head.querySelector('.m-back')) head.insertAdjacentHTML('afterbegin', '<button class="icon m-back" data-act="m-back" title="Back">←</button>');
}
let lastPlace = '';
function renderMainInner() {
  const main = $('.main'); if (!main) return;
  const acc = curAcc();
  const drafts = {};
  const place = [view.acc, view.kind, view.spaceId, view.channelId, view.convId, view.stage ? 's' : ''].join(':');
  // In a call with a push-to-talk key that types (a letter, say), the cursor doesn't follow you to
  // another channel: there the key talks, until you click into the message box yourself.
  const keepCursor = place === lastPlace || !pttTypes();
  lastPlace = place;
  $$('textarea[data-draft]').forEach((t) => (drafts[t.dataset.draft] = { v: t.value, f: keepCursor && document.activeElement === t, s: t.selectionStart }));
  if (acc.signedOut) { main.innerHTML = `<div class="empty"><h2>Signed out of ${esc(acc.host)}</h2><p>Sign in again to keep using it.</p><button class="primary" data-act="reauth">Sign in</button> <button data-act="remove-acc">Remove this server</button></div>`; $('#right').innerHTML = ''; return; }
  if (!acc.state) { main.innerHTML = `<div class="empty"><h2>${acc.offline ? 'Cannot reach ' + esc(acc.host) : 'Loading…'}</h2><p class="dim">${esc(acc.error || '')}</p></div>`; return; }
  let h = '';
  if (view.stage && Voice.call) {
    h = `<div class="main-head"><span class="title">🔊 ${esc(Voice.call.label)}</span><span class="topic call-topic">${callTopic()}</span><button class="hbtn" data-act="hide-stage">Show the chat</button></div>${Watch.state ? '<div class="watch-host"></div>' : ''}${tgHostHtml()}<div class="stage ${Watch.state || (Together.act && !Together.hidden) ? 'small' : ''}"></div>${typeof captionsHtml === 'function' ? captionsHtml() : ''}${callBar()}`;
    main.innerHTML = h; renderWatch(); renderStage(); tgRender(); $('#right').innerHTML = ''; return;
  }
  if (view.kind === 'home' && view.friends) { renderFriends(main, acc); return; }
  if (view.kind === 'home') {
    const c = acc.conv(view.convId);
    if (!c) { renderHome(main); return; }
    const title = convTitle(acc, c);
    const live = acc.state.voice['conv:' + c.id];
    h = `<div class="main-head">${avatar(title, 'sm')}<span class="title">${esc(title)}</span><span class="lock" data-act="safety" title="Only the people here can read it. Click to check the safety numbers.">🔒 Private</span><span class="grow"></span>
      <button class="hbtn ${live ? 'go' : ''}" data-act="call-conv" title="${live ? 'Join the call' : 'Start a call'}">${live ? '🔊 Join the call' : '📞 Call'}</button><button class="hbtn ${view.shelf ? 'on' : ''}" data-act="shelf" title="Every picture, video, sound and file here">🗂 Files</button><button class="hbtn ${view.panel === 'search' ? 'on' : ''}" data-act="search" title="Find in this chat">🔍 Find</button>${moreBox([
        `<button class="icon ${view.panel === 'pins' ? 'on' : ''}" data-act="pins" title="Pinned messages">📌</button>`,
        `<button class="icon ${view.panel === 'saved' ? 'on' : ''}" data-act="saved" title="Saved messages">🔖</button>`,
        `<button class="icon" data-act="conv-menu" title="Safety numbers, alerts and hiding this chat">⚙</button>`])}</div>
      <div class="messages" id="msgs"></div><div class="typing"></div>${composer('main', 'Message ' + title)}`;
  } else {
    const sp = acc.space(view.spaceId);
    if (!sp) return;
    if ((view.tab || 'channels') === 'wiki') { renderWiki(main, acc, sp); return; }
    if (view.tab === 'servers') { renderServers(main, acc, sp); return; }
    const ch = sp.channels.find((c) => c.id === view.channelId && (c.kind === 'text' || c.kind === 'forum'));
    if (!ch) {
      const first = sp.channels.find((c) => c.kind === 'text' || c.kind === 'forum');
      if (first) { view.channelId = first.id; return renderMain(); }
      main.innerHTML = `<div class="empty helpful"><h2>${esc(sp.name)} has no chat rooms yet</h2><p>${can(sp, 'manage_channels') ? 'Add one with <b>＋ New room</b> on the left.' : 'Whoever runs this group can add one.'} Talk rooms are on the left too.</p></div>`; return;
    }
    if (ch.kind === 'forum') { renderForum(main, acc, sp, ch); return; }
    h = `<div class="main-head"><span class="title"># ${esc(ch.name)}</span>${slowNote(ch)}<span class="topic">${esc(ch.topic || '')}</span><button class="hbtn ${view.shelf ? 'on' : ''}" data-act="shelf" title="Every picture, video, sound and file in this room">🗂 Files</button><button class="hbtn ${view.panel === 'search' ? 'on' : ''}" data-act="search" title="Find in ${esc(sp.name)}">🔍 Find</button>${moreBox([
        `<button class="icon ${view.panel === 'pins' ? 'on' : ''}" data-act="pins" title="Pinned messages">📌</button>`,
        `<button class="icon ${view.panel === 'saved' ? 'on' : ''}" data-act="saved" title="Saved messages">🔖</button>`,
        `<button class="icon ${chMuted(acc, sp, ch) ? 'on' : ''}" data-act="mute-ch" data-id="${ch.id}" title="${isMuted(acc, 'ch:' + ch.id) ? 'Turn alerts for this room back on' : 'No alerts from this room'}">${chMuted(acc, sp, ch) ? '🔔' : '🔕'}</button>`,
        `<button class="icon ${store.get('members', !isPhone()) && !view.panel ? 'on' : ''}" data-act="toggle-members" title="${store.get('members', !isPhone()) && !view.panel ? 'Hide' : 'Show'} the people in this group">👥</button>`])}</div>
      <div class="messages" id="msgs"></div><div class="typing"></div>${myQuiet(acc, sp) ? quietNote(acc, sp) : can(sp, 'send', ch) ? composer('main', 'Message #' + ch.name) : '<div class="readonly">🔒 You can read this room but not write in it.</div>'}`;
  }
  main.innerHTML = h;
  if (view.shelf && typeof renderShelf === 'function') { renderShelf(main, acc); renderRight(); return; }
  for (const [k, d] of Object.entries(drafts)) { const t = $(`textarea[data-draft="${k}"]`); if (t) { t.value = d.v; autoGrow(t); if (d.f) { t.focus(); t.selectionStart = t.selectionEnd = d.s; } } }
  renderMessages(); renderTyping(); renderRight();
}

function composer(id, placeholder) {
  const files = pending[id] || [];
  const rp = replying[id];
  return `<div class="composer" data-composer="${id}">${rp ? `<div class="replying">↩ Replying to <b>${esc(rp.author)}</b> <span class="faint">${esc(rp.text.slice(0, 80))}</span><button class="icon" data-act="cancel-reply" data-c="${id}" title="Cancel the reply">✕</button></div>` : ''}${files.length ? `<div class="pending">${files.map((f, i) => `<span class="chip">📎 ${esc(f.name)} <span class="faint">${fmtSize(f.size)}</span><button class="icon" data-act="unattach" data-c="${id}" data-i="${i}">✕</button></span>`).join('')}</div>` : ''}
    <div class="box">${moreBox([
      `<button class="icon" data-act="attach" data-c="${id}" title="${esc(`A file or picture (up to ${fmtSize(curAcc().info.max_upload || 524288000)}; or drop it anywhere in the window)` + (curAcc().info.upload_note ? '. ' + curAcc().info.upload_note : ''))}">📎</button>`,
      id === 'main' && view.kind === 'space' ? '<button class="icon" data-act="new-event" title="An event (game night, raid, meetup)">📅</button>' : '',
      view.kind === 'space' ? `<button class="icon" data-act="new-poll" data-c="${id}" title="A poll">📊</button>` : '',
      stickerButton(id)], '＋ Add', 'Add a file, picture, poll, event or sticker', 'hbtn add-btn')}<textarea rows="1" data-draft="${id}" placeholder="${esc(placeholder)}${id === 'main' ? ' (type / for commands)' : ''}"></textarea>${voiceButton(id)}${canDictate() ? `<button class="icon dict ${Dict.cid === id ? Dict.state : ''}" data-act="dictate" data-c="${id}" title="${Dict.cid === id && Dict.state === 'rec' ? 'Stop and type what I said' : 'Voice typing: click, talk, click again'}">${Dict.cid === id && Dict.state === 'busy' ? '…' : '🎤'}</button>` : ''}<button class="hbtn go send-btn" data-act="send" data-c="${id}" title="Send (Enter)">Send</button></div><div class="upl"></div></div>`;
}
const pending = {};
const replying = {}; // composer id -> the message being replied to

function refreshMain() { renderMessages(); renderRight(); }

function nearBottom(el) { return el.scrollHeight - el.scrollTop - el.clientHeight < 80; }

async function renderMessages() {
  if (view.shelf && $('.shelf') && typeof shelfChanged === 'function') shelfChanged();
  const box = $('#msgs'); if (!box) return;
  const acc = curAcc();
  const stick = nearBottom(box) || !box.dataset.ready;
  let list, html = '';
  if (view.kind === 'home') {
    list = acc.dms.get(view.convId);
    if (!list) { box.innerHTML = '<div class="empty">Loading…</div>'; return; }
    const shown = await dmView(acc, view.convId, list);
    if ($('#msgs') !== box) return;
    html = drawMessages(acc, shown, { e2e: true });
    if (!shown.length) list = [];
  } else {
    list = acc.msgs.get(view.channelId);
    if (!list) { box.innerHTML = '<div class="empty">Loading…</div>'; return; }
    html = (acc.more.get(view.channelId) ? '<div class="older"><button data-act="older">Load older messages</button></div>' : '') + drawMessages(acc, list, {});
    if (acc.more.get('after:' + view.channelId)) html += '<div class="older"><button data-act="newest">Jump to the newest messages</button></div>';
  }
  if (!list.length) html = emptyRoom(acc);
  const keepFrom = box.dataset.keep ? box.scrollHeight - box.scrollTop : null;
  box.innerHTML = html;
  box.dataset.ready = '1';
  hydrateMedia(box, acc);
  hydratePreviews(box, acc);
  if (keepFrom != null) { box.scrollTop = box.scrollHeight - keepFrom; delete box.dataset.keep; }
  else if (view.jump) { const el = box.querySelector(`[data-mid="${view.jump}"]`); if (el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2500); } view.jump = null; }
  else if (stick) box.scrollTop = box.scrollHeight;
  const ed = box.querySelector('textarea.edit'); if (ed && document.activeElement !== ed) { ed.focus(); ed.selectionStart = ed.selectionEnd = ed.value.length; autoGrow(ed); }
}

function drawMessages(acc, list, opts) {
  let html = '', prev = null;
  const me = opts.e2e ? acc.addr : acc.state.user.id;
  const sp = view.kind === 'space' ? acc.space(view.spaceId) : null;
  const chan = sp && curChannel(acc, sp);
  const mod = opts.e2e || can(sp, 'pin', chan), cleaner = can(sp, 'manage_messages', chan);
  const saved = savedSet(acc);
  for (const m of list) {
    const day = fmtDay(m.created);
    if (!prev || fmtDay(prev.created) !== day) html += `<div class="day">${day}</div>`;
    if (!m.error && isBlocked(acc, m)) { html += blockedLine(m); prev = null; continue; }
    const follow = prev && prev.author.id === m.author.id && m.created - prev.created < 5 * 60000 && fmtDay(prev.created) === day && !opts.thread && !m.reply;
    const mine = opts.e2e ? m.sender === acc.addr : m.author.id === me;
    const mid = esc(m.id);
    const tools = [];
    const first = [];
    if (!m.error) first.push(`<button class="tbtn" data-act="react-pick" data-id="${mid}" title="Add a reaction">🙂 React</button>`);
    if (!opts.thread && !m.error) first.push(`<button class="tbtn" data-act="reply" data-id="${mid}" title="Reply">↩ Reply</button>`);
    if (!opts.e2e && !opts.thread && !m.thread_root && chan && chan.kind !== 'forum') tools.push(`<button class="icon" data-act="thread" data-id="${mid}" title="Reply in a thread">💬</button>`);
    if (!m.error) tools.push(`<button class="icon ${saved.has(String(m.id)) ? 'on' : ''}" data-act="save-msg" data-id="${mid}" title="${saved.has(String(m.id)) ? 'Remove from Saved' : 'Save for later'}">🔖</button>`);
    if (mine && !m.error && !m.event && !m.poll) tools.push(`<button class="icon" data-act="edit-msg" data-id="${mid}" title="Edit">✎</button>`);
    if (mod && !opts.thread && !m.error) tools.push(`<button class="icon" data-act="pin" data-id="${mid}" title="${m.pinned_at ? 'Unpin' : 'Pin to the top'}">${m.pinned_at ? '📍' : '📌'}</button>`);
    if (mine || (!opts.e2e && cleaner)) tools.push(`<button class="icon" data-act="del-msg" data-id="${mid}" title="Delete">🗑</button>`);
    tools.push(`<button class="icon" data-act="copy-msg" data-text="${esc(m.body)}" title="Copy text">⧉</button>`);
    if (!m.error && !m.poll && !m.event) tools.push(`<button class="icon" data-act="forward-msg" data-id="${mid}" title="Forward to another room or chat">↪</button>`);
    if (!opts.e2e && !mine && !m.error && sp) tools.push(`<button class="icon" data-act="report-msg" data-id="${mid}" title="Report to the moderators">🚩</button>`);
    const editing = view.editing === String(m.id);
    const reply = m.reply ? (m.reply.gone ? '<div class="reply gone">↩ <i>The original message was deleted</i></div>' : `<div class="reply" data-act="jump" data-id="${esc(m.reply.id)}" title="Show the original message">↩ <b>${esc(m.reply.author)}</b> ${esc((m.reply.body || (m.reply.files ? '📎 a file' : '')).slice(0, 120))}</div>`) : '';
    const reacts = (m.reactions || []).length ? `<div class="reacts">${m.reactions.map((r) => `<button class="react ${r.users.includes(me) ? 'mine' : ''}" data-act="react" data-id="${mid}" data-emoji="${esc(r.emoji)}" title="${esc(r.emoji + ' · ' + reactNames(acc, r.users, opts.e2e))}">${reactEmoji(r.emoji)} <b>${r.users.length}</b></button>`).join('')}<button class="react add" data-act="react-pick" data-id="${mid}" title="Add a reaction">＋</button></div>` : '';
    html += `<div class="msg ${follow ? 'follow' : ''} ${!mine && mentions(acc, m.body) ? 'mentioned' : ''} ${m.pinned_at ? 'pinned' : ''}" data-mid="${mid}">${avatar(m.as_name || m.author.display, '', '', m.as_name ? null : m.author && m.author.id)}<div class="grow">
      ${reply}${m.title && !m.thread_root ? `<div class="post-title">${esc(m.title)}</div>${(m.tags || []).length ? `<div class="tags">${m.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}` : ''}${follow ? '' : `<div class="head"><span class="author" ${roleColor(sp, m.author.id)} ${!opts.e2e && !m.as_name ? `data-act="profile" data-uid="${m.author.id}"` : ''}>${esc(m.as_name || m.author.display)}</span>${m.bot === 'bot' ? '<span class="botag" title="A bot: a program, not a person">BOT</span>' : m.bot === 'hook' ? `<span class="botag hook" title="Posted by a webhook${m.as_name ? ' (' + esc(m.author.display) + ')' : ''}">HOOK</span>` : ''}<span class="time" title="${new Date(m.created).toLocaleString()}">${fmtTime(m.created)}</span>${m.pinned_at ? '<span class="pin-tag" title="Pinned">📌 pinned</span>' : ''}</div>`}
      ${editing ? `<div class="editbox"><textarea class="edit" data-id="${mid}">${esc(m.body)}</textarea><div class="small faint">Enter to save · Esc to cancel · <a href="#" data-act="edit-save" data-id="${mid}">save</a> · <a href="#" data-act="edit-cancel">cancel</a></div></div>`
        : m.error ? `<div class="body err">${esc(m.error)}</div>`
        : m.fwd ? `${fwdLine(m.fwd)}${m.body ? `<div class="body fwd-body">${md(m.body)}</div>` : ''}` : m.event ? eventCard(acc, m) : m.poll ? pollCard(acc, m) : m.body ? `<div class="body">${md(m.body)}${m.edited ? ' <span class="faint small">(edited)</span>' : ''}</div>` : ''}
      ${(m.files || []).map((f, i) => fileHtml(f, opts.e2e, m.id, i, m)).join('')}
      ${editing || m.error ? '' : linkSlots(m, opts)}
      ${reacts}
      ${m.replies && !opts.thread ? threadChip(acc, m) : ''}
      </div>${editing ? '' : `<div class="tools">${first.join('')}${moreBox(tools, '⋯ More', 'More for this message', 'tbtn')}</div>`}</div>`;
    prev = m;
  }
  return html;
}

// A file's type, from what the app said or else from its name. Files dropped into the desktop app
// arrive with no type, and without one a video or a song showed only as a download.
const TYPE_BY_EXT = { mp4: 'video/mp4', m4v: 'video/mp4', webm: 'video/webm', mkv: 'video/x-matroska', mov: 'video/quicktime', ogv: 'video/ogg', avi: 'video/x-msvideo', wmv: 'video/x-ms-wmv', flv: 'video/x-flv', '3gp': 'video/3gpp',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', flac: 'audio/flac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', weba: 'audio/webm', wma: 'audio/x-ms-wma', aif: 'audio/aiff', aiff: 'audio/aiff', mid: 'audio/midi',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };
function fileType(f) {
  const t = f.type || '';
  if (t && t !== 'application/octet-stream') return t;
  return TYPE_BY_EXT[String(f.name || '').split('.').pop().toLowerCase()] || t;
}
// Files that are text: they get a View button that shows them in comms, as well as Download.
const TEXT_EXT = new Set('txt text md markdown log csv tsv json jsonl xml xsd xsl svg html htm css js mjs cjs ts tsx jsx py rs c h cpp cc hpp cs java kt kts go rb php pl lua sh bash zsh ps1 psm1 bat cmd sql yml yaml toml ini cfg conf config properties env gitignore dockerfile makefile cmake gradle srt vtt nfo rtf tex diff patch gcode nc scad'.split(' '));
const LANG_OF_EXT = { mjs: 'js', cjs: 'js', jsx: 'js', tsx: 'ts', h: 'c', hpp: 'cpp', cc: 'cpp', kts: 'kt', bash: 'sh', zsh: 'sh', ps1: 'ps', psm1: 'ps', bat: 'text', yml: 'yaml', htm: 'html', svg: 'xml', xsd: 'xml', xsl: 'xml', config: 'xml', jsonl: 'json', patch: 'diff' };
function isText(f) {
  const n = String(f.name || '').toLowerCase(), ext = n.includes('.') ? n.split('.').pop() : n;
  const t = fileType(f);
  return TEXT_EXT.has(ext) || t.startsWith('text/') || /\b(json|xml|javascript|x-sh|yaml|toml)\b/.test(t);
}
const TEXT_VIEW_MAX = 2 * 1048576;
async function viewText(el) {
  const name = el.dataset.name, size = +el.dataset.size || 0;
  const w = modal(`<div class="tv-head"><b class="grow tv-name">${esc(name)}</b><span class="small faint">${fmtSize(size)}</span></div><div class="tv-body"><div class="small dim">Opening…</div></div><div class="actions"><button data-x="d">Download</button><button data-x="c" class="primary">Close</button></div>`, 'wide text-view');
  w.querySelector('[data-x=c]').onclick = closeModal;
  w.querySelector('[data-x=d]').onclick = () => { const b = document.querySelector(`.file [data-act=download][data-url="${CSS.escape(el.dataset.url)}"]`); if (b) b.click(); };
  try {
    let buf;
    if (el.dataset.key) buf = await (await fetch(await decryptedBlob(el.dataset.url, el.dataset.key, el.dataset.iv, 'text/plain'))).arrayBuffer();
    else {
      const r = await fetch(el.dataset.url, { headers: { Range: `bytes=0-${TEXT_VIEW_MAX - 1}` } });
      if (!r.ok) throw new Error('Could not open the file (' + r.status + ')');
      buf = await r.arrayBuffer();
    }
    const cut = buf.byteLength > TEXT_VIEW_MAX || size > TEXT_VIEW_MAX;
    let text = new TextDecoder('utf-8').decode(new Uint8Array(buf, 0, Math.min(buf.byteLength, TEXT_VIEW_MAX)));
    if (cut) text = text.replace(/[^\n]*$/, '');
    if (/\u0000/.test(text.slice(0, 4000))) throw new Error('This file is not text, so it can only be downloaded.');
    const ext = name.toLowerCase().split('.').pop();
    const lang = text.length > 400000 ? 'text' : (LANG_OF_EXT[ext] || (Code.langOf(ext) ? ext : ['md', 'txt', 'log', 'csv', 'tsv', 'text', 'nfo', 'srt', 'vtt', 'gcode', 'nc'].includes(ext) ? 'text' : ''));
    const body = w.querySelector('.tv-body');
    body.innerHTML = Code.block(text, lang || 'text') + (cut ? `<div class="small faint" style="margin-top:6px">Showing the first ${fmtSize(TEXT_VIEW_MAX)} of ${fmtSize(size)}. Download it to see the rest.</div>` : '');
  } catch (err) {
    w.querySelector('.tv-body').innerHTML = `<div class="small" style="color:var(--danger, #e66)">${esc(err.message)}</div>`;
  }
}
function fileCard(f, e2e, note) {
  const enc = e2e ? `data-key="${esc(f.key)}" data-iv="${esc(f.iv)}"` : '';
  const type = fileType(f);
  return `<div class="file"><span class="fi">📄</span><div class="grow"><div style="overflow:hidden;text-overflow:ellipsis">${esc(f.name)}</div><div class="small faint">${fmtSize(f.size)}${e2e ? ' · encrypted' : ''}${note ? ' · ' + esc(note) : ''}</div></div>${isText(f) && (!e2e || f.size < 20 * 1048576) ? `<button data-act="view-text" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-size="${f.size}" ${enc}>View</button>` : ''}<button data-act="download" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-type="${esc(type)}" ${enc}>Download</button></div>`;
}
function fileHtml(f, e2e, mid, i, msg) {
  const who = msg ? `data-by="${esc(msg.as_name || (msg.author && msg.author.display) || '')}" data-when="${+msg.created || 0}"` : '';
  const type = fileType(f);
  const enc = e2e ? `data-key="${esc(f.key)}" data-iv="${esc(f.iv)}"` : '';
  const src = e2e ? '' : `src="${esc(f.url)}"`;
  // what to show if the player can't play it (AVI, WMV, or a codec this device lacks)
  const back = `data-card="${esc(JSON.stringify({ url: f.url, name: f.name, size: f.size, type: f.type || '', key: f.key, iv: f.iv }))}" data-e2e="${e2e ? 1 : ''}"`;
  if (f.voice) return voiceCard(f, src, enc, back, type);
  if (f.sticker && !e2e) return stickerImg(f);
  if (View3D.can(f.name)) return playLine(f, e2e, mid, i, '3d', type, who);
  if (type.startsWith('image/') && f.size < 30 * 1048576) return `<img class="media" ${src} ${enc} ${back} data-kind="image" data-mid="${esc(String(mid ?? ''))}" data-i="${i ?? 0}" ${who} data-url="${esc(f.url)}" data-type="${esc(type)}" data-name="${esc(f.name)}" alt="${esc(f.name)}" data-act="open-media">`;
  // Videos and sounds are a line with ▶ that opens the big player (encrypted ones are decrypted in
  // memory, so very big ones are only offered as a download).
  if (type.startsWith('video/') && (!e2e || f.size < 200 * 1048576)) return playLine(f, e2e, mid, i, 'video', type, who);
  if (type.startsWith('audio/') && (!e2e || f.size < 200 * 1048576)) return playLine(f, e2e, mid, i, 'audio', type, who);
  return fileCard(f, e2e);
}
const PLAY_ICON = { video: '🎬', audio: '🎵', '3d': '🧊' };
function playLine(f, e2e, mid, i, kind, type, who = '') {
  const enc = e2e ? `data-key="${esc(f.key)}" data-iv="${esc(f.iv)}"` : '';
  const card = esc(JSON.stringify({ url: f.url, name: f.name, size: f.size, type: type || '', key: f.key, iv: f.iv }));
  const what = kind === '3d' ? 'Open in 3D' : kind === 'audio' ? 'Play' : 'Play';
  return `<div class="file play-file" data-kind="${kind}" data-card="${card}" data-e2e="${e2e ? 1 : ''}" data-mid="${esc(String(mid ?? ''))}" data-i="${i ?? 0}" ${who}><span class="fi">${PLAY_ICON[kind]}</span><div class="grow" style="min-width:0"><div class="pf-name">${esc(f.name)}</div><div class="small faint">${fmtSize(f.size)}${e2e ? ' · encrypted' : ''}</div></div><button class="play-btn primary" data-act="play-file" title="${what}" aria-label="${what} ${esc(f.name)}">▶</button><button data-act="download" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-type="${esc(type)}" ${enc}>Download</button></div>`;
}
// The big player (openPlayer) lives in media.js.

// Android: plain files go to the phone's download manager; decrypted ones are written in parts.
async function androidSave(el) {
  try {
    if (!el.dataset.key) { Android.download(el.dataset.url, el.dataset.name, el.dataset.type || ''); toast('Downloading ' + el.dataset.name); return; }
    el.textContent = 'Decrypting…';
    const blobUrl = await decryptedBlob(el.dataset.url, el.dataset.key, el.dataset.iv, el.dataset.type);
    const buf = new Uint8Array(await (await fetch(blobUrl)).arrayBuffer());
    const id = Android.saveStart(el.dataset.name, el.dataset.type || 'application/octet-stream');
    for (let i = 0; i < buf.length; i += 1 << 20) Android.saveChunk(id, CX.b64(buf.subarray(i, i + (1 << 20))));
    const where = Android.saveEnd(id);
    el.textContent = 'Download';
    toast(where ? 'Saved to ' + where : 'Could not save the file', !where);
  } catch (err) { toast(err.message, true); el.textContent = 'Download'; }
}

// Encrypted pictures and videos are fetched and opened in the client.
const blobCache = new Map();
async function decryptedBlob(url, key, iv, type) {
  if (blobCache.has(url)) return blobCache.get(url);
  const p = (async () => {
    const r = await fetch(url); if (!r.ok) throw new Error('download failed');
    const plain = await CX.decryptFile(await r.arrayBuffer(), key, iv);
    return URL.createObjectURL(new Blob([plain], { type: type || 'application/octet-stream' }));
  })();
  blobCache.set(url, p);
  p.catch(() => blobCache.delete(url));
  return p;
}
function hydrateMedia(box) {
  for (const el of $$('[data-key]', box)) {
    if (el.tagName === 'BUTTON' || el.classList.contains('model3d') || el.src) continue;
    decryptedBlob(el.dataset.url, el.dataset.key, el.dataset.iv, el.dataset.type).then((u) => { el.src = u; }).catch(() => { el.replaceWith(Object.assign(document.createElement('div'), { className: 'small faint', textContent: 'Could not open this file.' })); });
  }
  View3D.hydrate(box);
}

async function openDm(acc, m) {
  if (acc.plain.has(m.id)) return acc.plain.get(m.id);
  let res;
  try {
    const senderPub = await acc.pubOf(m.sender);
    res = await CX.open(m.envelope, { msgId: m.id, sender: m.sender, senderPub, me: acc.addr, myPriv: acc.priv });
  } catch (e) {
    res = { error: '🔒 This message could not be decrypted (' + (e.message || 'wrong key') + ').' };
  }
  acc.plain.set(m.id, res);
  return res;
}

function renderTyping() {
  const el = $('.typing'); if (!el) return;
  const acc = curAcc(); const now = Date.now();
  const names = [...acc.typing.values()].filter((t) => t.until > now && view.kind === 'space' && t.channel === view.channelId).map((t) => t.name);
  el.textContent = names.length ? names.slice(0, 3).join(', ') + (names.length === 1 ? ' is typing…' : ' are typing…') : '';
}

function renderRight() {
  const right = $('#right'); if (!right) return;
  const acc = curAcc();
  if (view.kind === 'space' && view.thread) {
    const drafts = {}; $$('#right textarea[data-draft]').forEach((t) => (drafts[t.dataset.draft] = t.value));
    const list = acc.threads.get(view.thread);
    if (!$('#right .panel') || right.dataset.thread !== String(view.thread)) {
      right.innerHTML = `<div class="panel"><div class="main-head"><span class="title">Thread</span><span class="grow"></span><button class="icon" data-act="close-thread">✕</button></div><div class="messages" id="thread-msgs"></div>${composer('thread', 'Reply in thread')}</div>`;
      right.dataset.thread = String(view.thread);
    }
    for (const [k, v] of Object.entries(drafts)) { const t = $(`#right textarea[data-draft="${k}"]`); if (t) t.value = v; }
    const box = $('#thread-msgs');
    if (!list) { box.innerHTML = '<div class="empty">Loading…</div>'; loadThread(acc, view.thread); return; }
    const stick = nearBottom(box) || !box.dataset.ready;
    box.innerHTML = drawMessages(acc, list, { thread: true });
    box.dataset.ready = '1';
    if (stick) box.scrollTop = box.scrollHeight;
    return;
  }
  right.dataset.thread = '';
  if (view.panel && !view.stage) { renderPanel(right, acc); return; }
  if (view.kind === 'space' && store.get('members', !isPhone()) && (view.tab || 'channels') === 'channels' && !view.stage) { right.innerHTML = '<div class="members"></div>'; renderMembers(); }
  else right.innerHTML = '';
}

function renderMembers() {
  const box = $('.members'); if (!box) return;
  const acc = curAcc(); const sp = acc.space(view.spaceId); if (!sp) return;
  // you are always in your own list as online (with your status), even though the host doesn't send you your own presence
  const me = acc.state?.user?.id, isOn = (m) => acc.online.has(m.id) || (m.id === me && !!acc.conn);
  const on = sp.members.filter(isOn), off = sp.members.filter((m) => !isOn(m));
  const row = (m, isOn) => `<div class="member ${isOn ? '' : 'off'}" data-act="member" data-uid="${m.id}"><div style="position:relative">${avatar(m.display, '', '', m.id)}<span class="sdot ${statusClass(m.status, isOn)}" title="${isOn ? STATUS[m.status || ''] : 'Offline'}"></span></div><div class="grow" style="min-width:0"><div ${roleColor(sp, m.id)}>${esc(m.display)}${m.bot === 'bot' ? ' <span class="botag">BOT</span>' : ''}</div><div class="small faint" style="overflow:hidden;text-overflow:ellipsis;white-space:nowrap">${esc(m.status_text || (isOn && m.status ? STATUS[m.status] : m.name))}</div></div>${m.role !== 'member' ? `<span class="role">${m.role}</span>` : topRole(sp, m) ? `<span class="role" ${roleColor(sp, m.id)}>${esc(topRole(sp, m).name)}</span>` : ''}</div>`;
  box.innerHTML = (isPhone() ? '<div class="row"><b class="grow">Members</b><button class="icon" data-act="close-members">✕</button></div>' : '') + `<h4>Online — ${on.length}</h4>${on.map((m) => row(m, true)).join('')}<h4>Offline — ${off.length}</h4>${off.map((m) => row(m, false)).join('')}`;
}

// ---------- wiki ----------
async function loadWiki(acc, spaceId) {
  if (acc.wikiLoading === spaceId) return;
  acc.wikiLoading = spaceId;
  try { const v = await acc.api('GET', `/api/spaces/${spaceId}/wiki`); acc.wiki.set(spaceId, v.pages); } catch (e) { toast(e.message, true); }
  acc.wikiLoading = null;
  renderSide(); renderMain();
}

// ---------- "How to use comms": the manual, built into every space's wiki ----------
const Help = { chapters: null, loading: null, open: localStorage.getItem('comms.helpOpen') === '1' };
function loadHelp() {
  if (Help.chapters || Help.loading) return Help.loading;
  Help.loading = fetch('help.json').then((r) => r.json()).then((c) => { Help.chapters = c; renderSide(); if (view.wikiSlug && view.wikiSlug.startsWith('help:')) renderMain(); }).catch(() => { Help.chapters = []; }).finally(() => { Help.loading = null; });
  return Help.loading;
}
function helpList() {
  if (!Help.chapters) loadHelp();
  const list = Help.chapters || [];
  return `<details class="help-group" ${Help.open || (view.wikiSlug || '').startsWith('help:') ? 'open' : ''}><summary class="ch" data-act="help-toggle"><span class="ico">📘</span><span class="name">How to use comms</span></summary>${
    list.map((c) => `<div class="ch sub ${view.wikiSlug === 'help:' + c.id ? 'on' : ''}" data-act="wiki-page" data-slug="help:${esc(c.id)}"><span class="name">${esc(c.title)}</span></div>`).join('') || '<div class="dim small" style="padding:4px 10px">Loading…</div>'}</details>`;
}
function toggleHelp(el) { const d = el.closest('.help-group'); Help.open = !d.open; localStorage.setItem('comms.helpOpen', Help.open ? '1' : '0'); d.open = Help.open; }
function renderHelp(main, id) {
  const list = Help.chapters;
  if (!list) { main.innerHTML = '<div class="empty">Loading…</div>'; loadHelp(); return; }
  const i = list.findIndex((c) => c.id === id); const c = list[i];
  if (!c) { main.innerHTML = '<div class="empty">That help page isn\'t there any more.</div>'; return; }
  const nav = (j, label) => list[j] ? `<button class="ghost" data-act="wiki-page" data-slug="help:${esc(list[j].id)}">${label.replace('%', esc(list[j].title))}</button>` : '<span></span>';
  main.innerHTML = `<div class="main-head"><span class="title">📘 ${esc(c.title)}</span><span class="grow"></span><span class="small faint">How to use comms · ${i + 1} of ${list.length}</span></div>
    <div class="wiki"><div class="page help-page"><div class="meta">Built into comms: the same in every group, and it updates with comms.</div><div class="body">${c.html}</div>
    <div class="help-nav">${nav(i - 1, '← %')}${nav(i + 1, '% →')}</div></div></div>`;
  main.querySelector('.wiki').scrollTop = 0;
}

function renderWiki(main, acc, sp) {
  if (!view.wikiEdit && view.wikiSlug && view.wikiSlug.startsWith('help:')) { $('#right').innerHTML = ''; renderHelp(main, view.wikiSlug.slice(5)); return; }
  const pages = acc.wiki.get(sp.id);
  $('#right').innerHTML = '';
  if (!pages) { main.innerHTML = '<div class="empty">Loading…</div>'; return; }
  const admin = can(sp, 'manage_wiki');
  if (view.wikiEdit) {
    const p = pages.find((x) => x.slug === view.wikiSlug) || { slug: '', title: '', body: '' };
    main.innerHTML = `<div class="main-head"><span class="title">${p.slug ? 'Edit page' : 'New page'}</span><span class="grow"></span><button class="ghost" data-act="wiki-cancel">Cancel</button><button class="primary" data-act="wiki-save">Save</button></div>
      <div class="wiki"><div class="page"><label>Title</label><input id="wk-title" value="${esc(p.title)}"><label>Short name (used in links like [[${esc(p.slug || 'rules')}]])</label><input id="wk-slug" value="${esc(p.slug)}" ${p.slug ? 'disabled' : ''} placeholder="rules"><label>Page (Markdown: # heading, **bold**, - lists, [[other-page]])</label><textarea class="editor" id="wk-body">${esc(p.body)}</textarea></div></div>`;
    return;
  }
  const p = pages.find((x) => x.slug === view.wikiSlug) || pages[0];
  if (!p) { main.innerHTML = `<div class="empty"><h2>No notes yet</h2><p>Notes keep rules, guides and FAQs where they will not get buried in chat.</p><p class="small dim">To learn comms itself, open <b>📘 How to use comms</b> on the left.</p>${admin ? '<button class="primary" data-act="wiki-new">Write the first page</button>' : ''}</div>`; return; }
  view.wikiSlug = p.slug;
  main.innerHTML = `<div class="main-head"><span class="title">📄 ${esc(p.title)}</span><span class="grow"></span>${admin ? '<button class="ghost" data-act="wiki-edit">Edit</button><button class="ghost" data-act="wiki-del">Delete</button>' : ''}</div>
    <div class="wiki"><div class="page"><div class="meta">Last changed ${new Date(p.updated).toLocaleString()}${p.updated_by ? ' by ' + esc(p.updated_by) : ''}</div><div class="body">${md(p.body, { wiki: true })}</div></div></div>`;
}

// ---------- loading ----------
async function afterNavigate() {
  const acc = curAcc(); if (!acc || !acc.state) return;
  if (view.kind === 'space' && view.channelId && (view.tab || 'channels') === 'channels') {
    if (!acc.msgs.has(view.channelId)) {
      const id = view.channelId;
      try { const v = await acc.api('GET', `/api/channels/${id}/messages`); acc.msgs.set(id, v.messages); acc.more.set(id, !!v.more_before); } catch (e) { acc.msgs.set(id, []); toast(e.message, true); }
      if (view.channelId === id) renderMessages();
    }
    const list = acc.msgs.get(view.channelId);
    if (!document.hidden) markRead(acc, view.channelId, list && list.length ? list[list.length - 1].id : null);
  }
  if (view.kind === 'home' && view.convId) {
    const id = view.convId;
    if (!acc.dms.has(id)) {
      try { const v = await acc.api('GET', `/api/convs/${id}/messages`); acc.dms.set(id, v.messages); } catch (e) { acc.dms.set(id, []); }
      if (view.convId === id) renderMessages();
    }
    const c = acc.conv(id), list = acc.dms.get(id);
    if (c && list && list.length) { const seq = list[list.length - 1].seq; if (seq > c.last_read) { c.last_read = seq; acc.api('POST', `/api/convs/${id}/read`, { seq }).catch(() => {}); renderRail(); renderSide(); } }
  }
}
async function loadThread(acc, root) {
  try { const v = await acc.api('GET', `/api/channels/${view.channelId}/messages?thread=${root}`); acc.threads.set(root, v.messages); } catch (e) { toast(e.message, true); }
  renderRight();
}

// ---------- sending ----------
let lastTyping = 0;
async function send(cid) {
  const acc = curAcc();
  const ta = $(`textarea[data-draft="${cid}"]`); if (!ta) return;
  let text = ta.value.trim(); const files = pending[cid] || [];
  if (!text && !files.length) return;
  if (text.startsWith('/')) {
    const out = await slashCommand(acc, cid, text);
    if (out == null) { ta.value = ''; autoGrow(ta); closeSlash(); return; }
    text = out;
  }
  const up = ta.closest('.composer').querySelector('.upl');
  ta.value = ''; autoGrow(ta);
  pending[cid] = [];
  try {
    if (view.kind === 'home') {
      const c = acc.conv(view.convId);
      const recipients = [];
      for (const a of c.members) recipients.push({ addr: a, pub: await acc.pubOf(a) });
      const changed = c.members.filter((a) => acc.keyChanged(a));
      if (changed.length && !confirm('The security key of ' + changed.join(', ') + ' has changed since you first talked. This happens when they set up their account again, or if someone is listening in. Send anyway (and trust the new key)?')) { ta.value = text; return; }
      for (const a of changed) { known[a] = acc.keys.get(a); store.set('known', known); }
      const sealedFiles = [];
      for (const f of files) {
        const e = await CX.encryptFile(await f.arrayBuffer());
        const r = await upload(acc, new Blob([e.data]), f.name + '.enc', up);
        sealedFiles.push({ url: r.url, name: f.name, size: f.size, type: fileType(f), key: e.key, iv: e.iv, ...voiceMeta(f) });
      }
      const id = CX.newId();
      const content = { text, files: sealedFiles };
      if (replying[cid]) content.reply_to = replying[cid].id;
      const envelope = await CX.seal(content, { msgId: id, sender: acc.addr, myPriv: acc.priv, recipients });
      acc.plain.set(id, content);
      await acc.api('POST', `/api/convs/${c.id}/messages`, { id, envelope });
    } else {
      const done = [];
      for (const f of files) { const r = await upload(acc, f, f.name, up); done.push({ url: r.url, name: r.name, size: r.size, type: fileType(f), ...voiceMeta(f) }); }
      await acc.api('POST', `/api/channels/${view.channelId}/messages`, { body: text, thread_root: cid === 'thread' ? view.thread : null, files: done, reply_to: replying[cid] ? replying[cid].id : null });
    }
    delete replying[cid];
  } catch (e) { toast('Not sent: ' + e.message, true); if (!ta.value) ta.value = text; }
  up.innerHTML = '';
  renderMain();
}

function upload(acc, blob, name, el) {
  const max = acc.info.max_upload || 524288000;
  if (blob.size > max) return Promise.reject(new Error(`${name} is ${fmtSize(blob.size)}, but files on ${acc.host} can be up to ${fmtSize(max)}.${acc.info.upload_note ? ' ' + acc.info.upload_note : ''}`));
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', acc.url + '/api/files?name=' + encodeURIComponent(name));
    x.setRequestHeader('Authorization', 'Bearer ' + acc.token);
    x.upload.onprogress = (e) => { if (el) el.innerHTML = `<div class="small dim">Uploading ${esc(name)} — ${Math.round((e.loaded / e.total) * 100)}%</div><div class="progress"><div style="width:${(e.loaded / e.total) * 100}%"></div></div>`; };
    x.onload = () => { let v = {}; try { v = JSON.parse(x.responseText); } catch (e) {} if (x.status === 200) resolve(v); else reject(new Error(v.error || 'upload failed')); };
    x.onerror = () => reject(new Error('upload failed'));
    x.send(blob);
  });
}

function autoGrow(t) { t.style.height = 'auto'; t.style.height = Math.min(t.scrollHeight, 220) + 'px'; }

// ---------- ranks, mutes and read marks ----------
const RANKS = { owner: 3, admin: 2, moderator: 1, member: 0 };
function rank(role) { return RANKS[role] || 0; }
// What you may do in a space (or in one of its channels), as the host worked it out from your roles.
function can(sp, perm, ch) { if (!sp) return false; if (ch && ch.perms) return ch.perms.includes(perm); return (sp.perms || []).includes(perm); }
const curChannel = (acc, sp) => sp && sp.channels.find((c) => c.id === view.channelId);
function isMuted(acc, target) { return !!(acc && acc.state && (acc.state.mutes || []).includes(target)); }
function chMuted(acc, sp, ch) { return isMuted(acc, 'ch:' + ch.id) || (!!sp && isMuted(acc, 'sp:' + sp.id)); }
async function setMute(acc, target, on) {
  try { await acc.api(on ? 'PUT' : 'DELETE', '/api/mutes/' + encodeURIComponent(target)); } catch (e) { toast(e.message, true); return; }
  const set = new Set(acc.state.mutes || []); if (on) set.add(target); else set.delete(target); acc.state.mutes = [...set];
  toast(on ? 'Muted. Mentions of you still show.' : 'Unmuted');
  renderSide(); renderRail(); if (acc === curAcc()) renderMain();
}
// Tells the host how far this person has read a channel (the newest message when upto is left out).
function markRead(acc, channelId, upto) {
  const sp = acc.state.spaces.find((x) => x.channels.some((c) => c.id === channelId));
  const ch = sp && sp.channels.find((c) => c.id === channelId); if (!ch) return;
  const had = ch.unread || ch.mentions;
  ch.unread = 0; ch.mentions = 0;
  if (had || upto == null || (ch.readSent || 0) < upto) {
    if (upto != null) ch.readSent = upto;
    acc.api('POST', `/api/channels/${channelId}/read`, upto != null ? { id: upto } : {}).catch(() => {});
  }
  if (had) { renderSide(); renderRail(); }
}

// ---------- status ----------
const STATUS = { '': 'Online', away: 'Away', dnd: 'Do not disturb', invisible: 'Invisible' };
function statusClass(st, on) { return !on ? 'off' : st === 'away' ? 'away' : st === 'dnd' ? 'dnd' : st === 'invisible' ? 'inv' : 'on'; }
async function setStatus(acc, status, text) {
  const body = { status }; if (text !== undefined) body.status_text = text;
  try { await acc.api('PATCH', '/api/me', body); } catch (e) { toast(e.message, true); return; }
  acc.state.status = status; if (text !== undefined) acc.state.status_text = text.trim().slice(0, 80);
  Idle.auto.delete(acc);
  renderSide();
}
function statusMenu(acc, x, y) {
  const icon = { '': '🟢', away: '🌙', dnd: '⛔', invisible: '⚪' };
  menu(x, Math.max(8, y), [
    ...Object.keys(STATUS).map((k) => ({ label: `${icon[k]} ${STATUS[k]}${(acc.state.status || '') === k ? '  ✓' : ''}`, fn: () => setStatus(acc, k) })),
    { label: '✎ Custom status…', fn: async () => { const v = await ask('Custom status', [{ id: 't', label: 'What are you up to? Leave it empty to clear it.', value: acc.state.status_text || '', placeholder: 'Playing games until 9' }], 'Save'); if (v) setStatus(acc, acc.state.status || '', v.t); } },
    ...(acc.state.status_text ? [{ label: '✕ Clear custom status', fn: () => setStatus(acc, acc.state.status || '', '') }] : []),
  ]);
}
// After a while with no mouse or keys, people show as Away; they come back by themselves.
const Idle = { last: Date.now(), auto: new Set() };
window.commsIdle = Idle;
for (const t of ['mousemove', 'keydown', 'pointerdown', 'touchstart', 'wheel']) document.addEventListener(t, () => {
  Idle.last = Date.now();
  for (const acc of [...Idle.auto]) { Idle.auto.delete(acc); if (acc.state && acc.state.status === 'away') acc.api('PATCH', '/api/me', { status: '' }).then(() => { acc.state.status = ''; renderSide(); }).catch(() => {}); }
}, { passive: true, capture: true });
Idle.check = () => {
  const mins = +store.get('awayMinutes', 10);
  if (!mins || Date.now() - Idle.last < mins * 60000 || (Voice.call && !Voice.call.muted)) return;
  for (const acc of accounts) if (acc.state && !acc.state.status && !Idle.auto.has(acc)) {
    Idle.auto.add(acc);
    acc.api('PATCH', '/api/me', { status: 'away' }).then(() => { acc.state.status = 'away'; renderSide(); }).catch(() => Idle.auto.delete(acc));
  }
};
setInterval(Idle.check, 30000);

// ---------- sound effects ----------
// Short tones made on the spot, so there are no sound files to ship.
const Sfx = { ctx: null, count: 0, last: '' };
window.commsSfx = Sfx;
const SFX = {
  join: [[523, 0, 0.1], [784, 0.09, 0.16]],
  leave: [[659, 0, 0.1], [392, 0.09, 0.18]],
  mute: [[440, 0, 0.07], [311, 0.06, 0.09]],
  unmute: [[311, 0, 0.07], [440, 0.06, 0.09]],
  message: [[880, 0, 0.08], [1175, 0.07, 0.12]],
  mention: [[988, 0, 0.08], [1319, 0.08, 0.08], [1760, 0.16, 0.16]],
};
function sfx(kind, acc) {
  if (!store.get('sounds', true) || !SFX[kind]) return;
  if ((kind === 'message' || kind === 'mention') && accounts.some((a) => a.state && a.state.status === 'dnd') && (!acc || acc.state?.status === 'dnd')) return;
  if (kind === 'message' && !store.get('soundMessages', true)) return;
  if ((kind === 'join' || kind === 'leave') && !store.get('soundCalls', true)) return;
  if ((kind === 'mute' || kind === 'unmute') && !store.get('soundMute', true)) return;
  Sfx.last = kind; Sfx.count++;
  try {
    const ctx = Sfx.ctx || (Sfx.ctx = new (window.AudioContext || window.webkitAudioContext)());
    if (ctx.state === 'suspended') ctx.resume();
    const vol = (store.get('soundVolume', 60) / 100) * 0.3;
    const t0 = ctx.currentTime + 0.01;
    for (const [f, at, len] of SFX[kind]) {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = 'sine'; o.frequency.value = f;
      g.gain.setValueAtTime(0.0001, t0 + at); g.gain.exponentialRampToValueAtTime(Math.max(vol, 0.0002), t0 + at + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t0 + at + len);
      o.connect(g).connect(ctx.destination); o.start(t0 + at); o.stop(t0 + at + len + 0.03);
    }
  } catch (e) {}
}

// ---------- reactions, replies, editing ----------
const EMOJI = ['👍', '❤️', '😂', '🎉', '😮', '😢', '🔥', '👀', '✅', '❌', '🙏', '💯', '🤔', '😎', '🥳', '👏', '👎', '😡', '🍕', '🎮', '⭐', '🚀', '💀', '🤝'];
function emojiPicker(x, y, pick) {
  $$('.emoji-pick').forEach((e) => e.remove());
  const recent = store.get('recentEmoji', []);
  const list = [...new Set([...recent, ...EMOJI])].slice(0, 32);
  const el = document.createElement('div'); el.className = 'emoji-pick';
  const own = emojiMap();
  el.innerHTML = list.filter((e) => !/^:\w+:$/.test(e) || (own && own.has(e.slice(1, -1)))).map((e) => `<button data-e="${esc(e)}">${reactEmoji(e)}</button>`).join('')
    + (own ? `<div class="emoji-own"><div class="small faint">This group's emojis</div>${[...own.keys()].map((n) => `<button data-e=":${n}:" title=":${n}:">${reactEmoji(':' + n + ':')}</button>`).join('')}</div>` : '')
    + '<input placeholder="or type any emoji" maxlength="34">';
  document.body.appendChild(el);
  const r = rectOf(el);
  el.style.left = Math.max(8, Math.min(x, innerWidth - r.width - 8)) + 'px';
  el.style.top = Math.max(8, Math.min(y, innerHeight - r.height - 8)) + 'px';
  const out = (ev) => { if (!el.contains(ev.target)) done(); };
  const done = (e) => {
    el.remove(); document.removeEventListener('pointerdown', out, true);
    if (e) { store.set('recentEmoji', [e, ...recent.filter((x) => x !== e)].slice(0, 8)); pick(e); }
  };
  setTimeout(() => document.addEventListener('pointerdown', out, true), 0);
  el.addEventListener('click', (ev) => { const b = ev.target.closest('button[data-e]'); if (b) done(b.dataset.e); });
  el.querySelector('input').addEventListener('keydown', (ev) => { if (ev.key === 'Enter' && ev.target.value.trim()) done(ev.target.value.trim()); if (ev.key === 'Escape') done(); });
}
function reactNames(acc, users, e2e) {
  if (e2e) return users.map((a) => (a === acc.addr ? 'You' : a.endsWith('@' + acc.host) ? a.split('@')[0] : a)).join(', ');
  const sp = acc.space(view.spaceId);
  return users.map((id) => (id === acc.state.user.id ? 'You' : (sp && sp.members.find((m) => m.id === id)?.display) || 'someone')).join(', ');
}
async function toggleReaction(acc, id, emoji) {
  if (view.kind === 'home') return sendControl(acc, { kind: 'react', target: id, emoji });
  try { await acc.api('POST', `/api/messages/${id}/reactions`, { emoji }); } catch (e) { toast(e.message, true); }
}
function findMsg(acc, id) {
  const same = (m) => String(m.id) === String(id);
  if (view.kind === 'home') return (acc.dmShown.get(view.convId) || []).find(same);
  return (acc.msgs.get(view.channelId) || []).find(same) || (acc.threads.get(view.thread) || []).find(same);
}
function startReply(acc, id) {
  const m = findMsg(acc, id); if (!m) return;
  replying.main = { id: m.id, author: m.author.display, text: m.body || ((m.files || []).length ? '📎 a file' : '') };
  renderMain();
  setTimeout(() => { const t = $('textarea[data-draft=main]'); if (t) t.focus(); }, 0);
}
function startEdit(id) { view.editing = String(id); refreshMain(); }
async function saveEdit(acc, id, text) {
  if (text == null) return;
  const m = findMsg(acc, id);
  view.editing = null;
  text = text.trim();
  if (!m || text === (m.body || '')) { refreshMain(); return; }
  if (!text) { refreshMain(); if (confirm('Delete this message?')) { if (view.kind === 'home') sendControl(acc, { kind: 'delete', target: id }); else acc.api('DELETE', '/api/messages/' + id).catch((e) => toast(e.message, true)); } return; }
  if (view.kind === 'home') { m.body = text; refreshMain(); await sendControl(acc, { kind: 'edit', target: id, text }); return; }
  m.body = text; refreshMain();
  acc.api('PATCH', '/api/messages/' + id, { body: text }).catch((e) => toast(e.message, true));
}
function lastOwnMessage(acc) {
  if (view.kind === 'home') { const l = acc.dmShown.get(view.convId) || []; for (let i = l.length - 1; i >= 0; i--) if (l[i].sender === acc.addr && !l[i].error) return l[i]; return null; }
  const l = acc.msgs.get(view.channelId) || []; for (let i = l.length - 1; i >= 0; i--) if (l[i].author.id === acc.state.user.id) return l[i];
  return null;
}
async function togglePin(acc, id) {
  const m = findMsg(acc, id); const pinned = !(m && m.pinned_at);
  if (view.kind === 'home') { await sendControl(acc, { kind: 'pin', target: id, pinned }); toast(pinned ? 'Pinned' : 'Unpinned'); return; }
  try { await acc.api('POST', `/api/messages/${id}/pin`, { pinned }); toast(pinned ? 'Pinned' : 'Unpinned'); } catch (e) { toast(e.message, true); }
}
function flash(el) { el.scrollIntoView({ block: 'center' }); el.classList.add('flash'); setTimeout(() => el.classList.remove('flash'), 2500); }
async function jumpTo(acc, id) {
  if (view.kind === 'home') { const el = $(`#msgs [data-mid="${CSS.escape(String(id))}"]`); if (el) flash(el); else toast('That message is further back than this conversation has loaded', true); return; }
  const list = acc.msgs.get(view.channelId) || [];
  if (!list.some((m) => m.id === +id)) {
    try { const v = await acc.api('GET', `/api/channels/${view.channelId}/messages?around=${+id}`); acc.msgs.set(view.channelId, v.messages); acc.more.set(view.channelId, !!v.more_before); acc.more.set('after:' + view.channelId, !!v.more_after); } catch (e) { toast(e.message, true); return; }
  }
  view.jump = String(id); renderMessages();
}
async function loadOlder(acc) {
  const id = view.channelId, list = acc.msgs.get(id); if (!list || !list.length) return;
  try { const v = await acc.api('GET', `/api/channels/${id}/messages?before=${list[0].id}`); acc.msgs.set(id, [...v.messages, ...list]); acc.more.set(id, !!v.more_before); } catch (e) { toast(e.message, true); return; }
  const box = $('#msgs'); if (box) box.dataset.keep = '1';
  renderMessages();
}

// Private conversations are sealed end to end, so reactions, edits, removals and pins travel as small
// sealed messages too ("quiet": they don't count as new), and each device applies them itself.
async function sendControl(acc, content) {
  const c = acc.conv(view.convId); if (!c) return;
  try {
    const recipients = [];
    for (const a of c.members) recipients.push({ addr: a, pub: await acc.pubOf(a) });
    const id = CX.newId();
    const envelope = await CX.seal(content, { msgId: id, sender: acc.addr, myPriv: acc.priv, recipients });
    acc.plain.set(id, content);
    await acc.api('POST', `/api/convs/${c.id}/messages`, { id, envelope, quiet: true });
  } catch (e) { toast(e.message, true); }
}
async function dmView(acc, convId, list) {
  const shown = [], byId = new Map();
  const nameOf = (a) => (a === acc.addr ? acc.state.user.display : a.endsWith('@' + acc.host) ? a.split('@')[0] : a);
  for (const m of list) {
    const p = await openDm(acc, m);
    if (p.kind) {
      const t = byId.get(p.target); if (!t) continue;
      if (p.kind === 'react' && typeof p.emoji === 'string' && p.emoji.length <= 16) {
        const s = t.rx.get(p.emoji) || new Set(); if (s.has(m.sender)) s.delete(m.sender); else s.add(m.sender); t.rx.set(p.emoji, s);
      } else if (p.kind === 'edit' && t.sender === m.sender) { t.body = String(p.text || '').slice(0, 4000); t.edited = m.created; }
      else if (p.kind === 'delete' && t.sender === m.sender) t.deleted = true;
      else if (p.kind === 'pin') t.pinned_at = p.pinned ? m.created : null;
      continue;
    }
    const v = { id: m.id, created: m.created, author: { id: m.sender, display: nameOf(m.sender) }, body: p.text || '', files: p.files || [], error: p.error, e2e: true, sender: m.sender, reply_to: p.reply_to, fwd: p.fwd && typeof p.fwd.from === 'string' ? p.fwd : null, rx: new Map() };
    byId.set(m.id, v); shown.push(v);
  }
  const out = shown.filter((v) => !v.deleted);
  for (const v of out) {
    v.reactions = [...v.rx].filter(([, s]) => s.size).map(([emoji, s]) => ({ emoji, users: [...s] }));
    if (v.reply_to) {
      const r = byId.get(v.reply_to);
      v.reply = !r ? { id: v.reply_to, author: '', body: 'an earlier message' } : r.deleted ? { id: v.reply_to, gone: true } : { id: r.id, author: r.author.display, body: r.body.slice(0, 200), files: r.files.length > 0 };
    }
  }
  acc.dmShown.set(convId, out);
  return out;
}

// ---------- search and pinned messages (the right-hand panel) ----------
const Search = { hits: [], q: '', done: false, here: false, token: null, f: { from: '', in: '', has: '', after: '', before: '', pinned: false } };
function highlight(text, q) {
  const words = (q || '').split(/\s+/).filter(Boolean).map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  if (!words.length) return esc(text);
  return text.split(new RegExp('(' + words.join('|') + ')', 'gi')).map((p, i) => (i % 2 ? `<mark>${esc(p)}</mark>` : esc(p))).join('');
}
// A message's text for a one-line preview: without code fences and spoiler bars.
function plainText(b) { return String(b).replace(/```[\w+#.-]*\n?/g, '').replace(/\|\|([^|]*)\|\|/g, '▒▒▒'); }
function hitHtml(m, kind, i, q) {
  const where = m.channel_name ? `#${esc(m.channel_name)} · ` : '';
  const text = m.body ? plainText(m.body).slice(0, 300) : (m.files || []).map((f) => '📎 ' + f.name).join('  ');
  return `<div class="hit" data-act="${kind === 'pin' ? 'jump' : 'search-hit'}" data-id="${esc(m.id)}" data-i="${i}">${avatar(m.author.display, 'sm', '', m.author.id)}<div class="grow" style="min-width:0"><div class="small"><b>${esc(m.author.display)}</b> <span class="faint">${where}${new Date(m.created).toLocaleString()}</span></div><div class="hit-body">${highlight(text, q)}</div></div></div>`;
}
async function renderPanel(right, acc) {
  const head = (t) => `<div class="main-head"><span class="title">${t}</span><span class="grow"></span><button class="icon" data-act="close-panel" title="Close">✕</button></div>`;
  if (view.panel === 'saved') { renderSaved(right, acc, head); return; }
  if (view.panel === 'search') {
    if (!$('#search-q') || right.dataset.panel !== 'search') {
      right.dataset.panel = 'search';
      const f = Search.f, sp = view.kind === 'space' ? acc.space(view.spaceId) : null;
      const people = sp ? sp.members : (acc.conv(view.convId)?.members || []).map((a) => ({ id: a, display: a.endsWith('@' + acc.host) ? a.split('@')[0] : a }));
      const opt = (v, l, cur) => `<option value="${esc(v)}" ${String(cur) === String(v) ? 'selected' : ''}>${esc(l)}</option>`;
      const HAS = [['', 'Anything'], ['file', '📎 A file'], ['image', '🖼 A picture'], ['video', '🎞 A video'], ['link', '🔗 A link'], ['code', '⌨ Code'], ['model', '🧊 A 3D model'], ...(sp ? [['poll', '📊 A poll'], ['event', '📅 An event']] : [])];
      right.innerHTML = `<div class="panel">${head('🔍 Search')}<div class="search-box"><input id="search-q" placeholder="${view.kind === 'home' ? 'Search this conversation' : 'Search this group'}" value="${esc(Search.q)}" title="You can also type from:name, in:room, has:image, before:2026-12-01, after:2026-11-01, is:pinned">
        <div class="filters"><label>From<select data-f="from">${opt('', 'Anyone', f.from)}${people.map((m) => opt(m.id, m.display, f.from)).join('')}</select></label>
        ${sp ? `<label>In<select data-f="in">${opt('', 'The whole group', f.in)}${sp.channels.filter((c) => c.kind === 'text' || c.kind === 'forum').map((c) => opt(c.id, '# ' + c.name, f.in)).join('')}</select></label>` : ''}
        <label>Has<select data-f="has">${HAS.map(([v, l]) => opt(v, l, f.has)).join('')}</select></label>
        <label>After<input type="date" data-f="after" value="${esc(f.after)}"></label><label>Before<input type="date" data-f="before" value="${esc(f.before)}"></label>
        <label class="check small"><input type="checkbox" data-f="pinned" ${f.pinned ? 'checked' : ''}> Pinned only</label>${filtersOn() ? '<button class="ghost small" data-act="search-clear">Clear filters</button>' : ''}</div></div><div class="messages search-hits" id="search-hits"></div></div>`;
      const inp = $('#search-q'); let t;
      inp.oninput = () => { clearTimeout(t); t = setTimeout(() => runSearch(acc, inp.value), 250); };
      inp.onkeydown = (e) => { if (e.key === 'Enter') { clearTimeout(t); runSearch(acc, inp.value); } if (e.key === 'Escape') { view.panel = null; renderMain(); } };
      right.querySelectorAll('[data-f]').forEach((el) => (el.onchange = () => { Search.f[el.dataset.f] = el.type === 'checkbox' ? el.checked : el.value; right.dataset.panel = ''; renderPanel(right, acc); runSearch(acc, inp.value); }));
      if (Search.q || filtersOn()) runSearch(acc, Search.q);
    }
    drawHits();
    return;
  }
  right.dataset.panel = 'pins';
  let pins;
  if (view.kind === 'home') {
    const conv = view.convId;
    pins = (await dmView(acc, conv, acc.dms.get(conv) || [])).filter((m) => m.pinned_at).sort((a, b) => b.pinned_at - a.pinned_at);
    if (view.panel !== 'pins' || view.convId !== conv) return;
  }
  else {
    pins = acc.pins.get(view.channelId);
    if (!pins) {
      right.innerHTML = `<div class="panel">${head('📌 Pinned')}<div class="messages"><div class="empty">Loading…</div></div></div>`;
      const ch = view.channelId;
      try { pins = (await acc.api('GET', `/api/channels/${ch}/pins`)).messages; } catch (e) { pins = []; toast(e.message, true); }
      acc.pins.set(ch, pins);
      if (view.panel !== 'pins' || view.channelId !== ch) return;
    }
  }
  right.innerHTML = `<div class="panel">${head('📌 Pinned')}<div class="messages" id="pins-list">${pins.length ? pins.map((m, i) => hitHtml(m, 'pin', i)).join('') : `<div class="empty"><p>Nothing is pinned here yet.</p><p class="small faint">${view.kind === 'home' ? 'Use 📌 on a message to pin it.' : 'Moderators can pin messages with 📌.'}</p></div>`}</div></div>`;
}
const filtersOn = () => Object.values(Search.f).some(Boolean);
// Typed filters (from:ann in:general has:image before:2026-12-01 after:… is:pinned) on top of the menus.
function searchFilters(acc, q) {
  const f = { ...Search.f }, sp = view.kind === 'space' ? acc.space(view.spaceId) : null;
  const words = [];
  for (const w of q.trim().split(/\s+/).filter(Boolean)) {
    const m = /^(from|in|has|before|after|is):(.+)$/i.exec(w);
    if (!m) { words.push(w); continue; }
    const k = m[1].toLowerCase(), v = m[2].replace(/^[@#]/, '').toLowerCase();
    if (k === 'from') { const p = sp ? sp.members.find((x) => x.name.toLowerCase() === v || x.display.toLowerCase() === v) : (acc.conv(view.convId)?.members || []).find((a) => a.toLowerCase() === v || a.split('@')[0].toLowerCase() === v); f.from = p ? (sp ? p.id : p) : '-'; }
    else if (k === 'in' && sp) { const c = sp.channels.find((x) => x.name.toLowerCase() === v); f.in = c ? c.id : '-'; }
    else if (k === 'has') f.has = v;
    else if (k === 'before' || k === 'after') f[k] = v;
    else if (k === 'is' && v === 'pinned') f.pinned = true;
  }
  const day = (d, end) => { const t = new Date(d + (end ? 'T00:00:00' : 'T00:00:00')).getTime(); return isNaN(t) ? null : t + (end ? 0 : 86400000); };
  return { words: words.map((w) => w.toLowerCase()), f, after: f.after ? day(f.after, false) : null, before: f.before ? day(f.before, true) : null };
}
const HAS_TEST = {
  file: (m) => (m.files || []).length > 0, image: (m) => (m.files || []).some((f) => /^image\//.test(f.type || '')), video: (m) => (m.files || []).some((f) => /^video\//.test(f.type || '')),
  link: (m) => /https?:\/\//.test(m.body || ''), code: (m) => /```|`[^`]+`/.test(m.body || ''), model: (m) => (m.files || []).some((f) => View3D.can(f.name)),
};
async function runSearch(acc, q) {
  Search.q = q;
  const { words, f, after, before } = searchFilters(acc, q);
  if (!words.length && !Object.values(f).some(Boolean)) { Search.hits = []; Search.done = false; drawHits(); return; }
  const token = (Search.token = {});
  let hits;
  if (view.kind === 'home') {
    // Only this device can read a private conversation, so it is searched here.
    hits = (acc.dmShown.get(view.convId) || []).filter((m) => {
      const hay = ((m.body || '') + ' ' + (m.files || []).map((x) => x.name).join(' ') + ' ' + m.author.display).toLowerCase();
      return words.every((w) => hay.includes(w)) && (!f.from || m.sender === f.from) && (!f.has || (HAS_TEST[f.has] || (() => false))(m)) && (!f.pinned || m.pinned_at) && (after == null || m.created >= after) && (before == null || m.created < before);
    }).reverse().slice(0, 100);
  } else if (f.from === '-' || f.in === '-') hits = [];
  else {
    try {
      const p = new URLSearchParams({ q: words.join(' ') });
      if (f.in) p.set('channel', f.in); else p.set('space', view.spaceId);
      if (f.from) p.set('from', f.from); if (f.has) p.set('has', f.has); if (f.pinned) p.set('pinned', 'true');
      if (after != null) p.set('after', after); if (before != null) p.set('before', before);
      hits = (await acc.api('GET', '/api/search?' + p)).messages;
    } catch (e) { toast(e.message, true); hits = []; }
  }
  if (Search.token !== token) return;
  Search.hits = hits; Search.done = true; drawHits();
}
function drawHits() {
  const box = $('#search-hits'); if (!box) return;
  box.innerHTML = !Search.q.trim() && !filtersOn() ? `<div class="empty"><p class="small faint">Find messages, file names and people. Pick filters above, or type them: <code>from:ann</code> <code>in:general</code> <code>has:image</code> <code>before:2026-12-01</code> <code>is:pinned</code>.${view.kind === 'home' ? ' Private conversations are searched on this device only.' : ''}</p></div>`
    : !Search.done ? '' : Search.hits.length ? `<div class="small faint" style="padding:6px 14px">${Search.hits.length}${Search.hits.length >= 50 && view.kind === 'space' ? '+' : ''} found</div>` + Search.hits.map((m, i) => hitHtml(m, 'search', i, Search.q)).join('') : '<div class="empty"><p>Nothing found.</p></div>';
}
async function openHit(acc, m) {
  if (view.kind === 'home') { jumpTo(acc, m.id); return; }
  if (m.thread_root) {
    if (view.channelId !== m.channel_id) go({ channelId: m.channel_id, tab: 'channels' });
    view.panel = null; view.thread = m.thread_root; renderMain(); return;
  }
  if (!(acc.msgs.get(m.channel_id) || []).some((x) => x.id === m.id)) {
    try { const v = await acc.api('GET', `/api/channels/${m.channel_id}/messages?around=${m.id}`); acc.msgs.set(m.channel_id, v.messages); acc.more.set(m.channel_id, !!v.more_before); acc.more.set('after:' + m.channel_id, !!v.more_after); } catch (e) { toast(e.message, true); return; }
  }
  view.jump = String(m.id);
  if (isPhone()) view.panel = null;
  if (view.channelId !== m.channel_id) go({ channelId: m.channel_id, tab: 'channels' }); else renderMessages();
}

// ---------- @mention suggestions ----------
const Mention = { open: false, items: [], i: 0, start: 0, ta: null };
function mentionInput(t) {
  const pos = t.selectionStart, m = /(^|\s)@([\w.@-]*)$/.exec(t.value.slice(0, pos));
  if (!m) return closeMention();
  const q = m[2].toLowerCase(), acc = curAcc();
  let people = [];
  if (view.kind === 'space') { const sp = acc.space(view.spaceId); people = (sp ? sp.members : []).filter((u) => u.id !== acc.state.user.id).map((u) => ({ name: u.name, display: u.display })); people.push({ name: 'everyone', display: 'Everyone in this group' }); }
  else { const c = acc.conv(view.convId); people = (c ? c.members : []).filter((a) => a !== acc.addr).map((a) => ({ name: a.endsWith('@' + acc.host) ? a.split('@')[0] : a, display: a })); }
  const items = people.filter((p) => p.name.toLowerCase().startsWith(q) || p.display.toLowerCase().includes(q)).slice(0, 8);
  if (!items.length) return closeMention();
  Object.assign(Mention, { open: true, items, i: 0, start: pos - m[2].length - 1, ta: t });
  drawMention();
}
function drawMention() {
  let el = $('#mention-pop');
  if (!el) {
    el = document.createElement('div'); el.id = 'mention-pop'; el.className = 'mention-pop'; document.body.appendChild(el);
    el.addEventListener('mousedown', (ev) => { const b = ev.target.closest('[data-i]'); if (b) { ev.preventDefault(); Mention.i = +b.dataset.i; pickMention(); } });
  }
  el.innerHTML = Mention.items.map((p, i) => `<div class="${i === Mention.i ? 'on' : ''}" data-i="${i}">${avatar(p.display, 'sm', '', p.id)}<b>@${esc(p.name)}</b> <span class="faint small">${esc(p.display)}</span></div>`).join('');
  const r = Mention.ta.getBoundingClientRect();
  el.style.left = r.left + 'px'; el.style.bottom = innerHeight - r.top + 6 + 'px'; el.style.width = Math.min(360, r.width) + 'px';
}
function closeMention() { Mention.open = false; const el = $('#mention-pop'); if (el) el.remove(); }
function pickMention() {
  const p = Mention.items[Mention.i], t = Mention.ta; if (!p || !t) return closeMention();
  const end = t.selectionStart;
  t.value = t.value.slice(0, Mention.start) + '@' + p.name + ' ' + t.value.slice(end);
  t.selectionStart = t.selectionEnd = Mention.start + p.name.length + 2;
  closeMention(); t.focus();
}
function mentionKey(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); Mention.i = (Mention.i + (e.key === 'ArrowDown' ? 1 : -1) + Mention.items.length) % Mention.items.length; drawMention(); return true; }
  if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pickMention(); return true; }
  if (e.key === 'Escape') { e.preventDefault(); closeMention(); return true; }
  return false;
}
document.addEventListener('focusout', (e) => { if (Mention.open && e.target === Mention.ta) setTimeout(closeMention, 150); });

// ---------- event cards ----------
const RSVP = { going: ['✅', 'Going'], maybe: ['🤔', 'Maybe'], no: ['❌', "Can't"] };
function myZone() { try { return Intl.DateTimeFormat().resolvedOptions().timeZone || ''; } catch (e) { return ''; } }
function untilText(ms) {
  const d = ms - Date.now(), a = Math.abs(d), m = Math.round(a / 60000), h = Math.round(a / 3600000), days = Math.round(a / 86400000);
  const t = m < 60 ? `${m} min` : h < 48 ? `${h} h` : `${days} days`;
  return d > 0 ? 'in ' + t : t + ' ago';
}
function eventCard(acc, m) {
  const e = m.event, me = acc.state.user.id, mine = (e.rsvps.find((r) => r.user_id === me) || {}).answer || '';
  const start = new Date(e.starts), end = new Date(e.starts + e.minutes * 60000), now = Date.now();
  const state = now > +end ? 'over' : now >= e.starts ? 'live' : 'soon';
  const going = e.rsvps.filter((r) => r.answer === 'going');
  const when = start.toLocaleString([], { weekday: 'long', month: 'long', day: 'numeric', hour: '2-digit', minute: '2-digit' });
  const zone = myZone();
  let theirs = '';
  if (e.tz && e.tz !== zone) { try { theirs = `${start.toLocaleString([], { timeZone: e.tz, weekday: 'short', hour: '2-digit', minute: '2-digit' })} for the organiser (${e.tz.replace(/_/g, ' ')})`; } catch (x) {} }
  const lists = Object.keys(RSVP).map((k) => { const who = e.rsvps.filter((r) => r.answer === k); return who.length ? `<div class="ev-who"><b>${RSVP[k][0]} ${RSVP[k][1]} (${who.length}${k === 'going' && e.max ? '/' + e.max : ''})</b> ${who.map((r) => esc(r.display)).join(', ')}</div>` : ''; }).join('');
  return `<div class="event ${state}" data-eid="${e.id}">
    <div class="ev-top"><span class="ev-cal"><b>${start.toLocaleString([], { month: 'short' })}</b>${start.getDate()}</span><div class="grow" style="min-width:0">
      <div class="ev-title">${esc(e.title)}</div>${e.game ? `<div class="small dim">🎮 ${esc(e.game)}</div>` : ''}
      <div class="ev-when">${state === 'live' ? '<span class="ev-live">● Happening now</span> · ' : ''}${esc(when)} <span class="faint">(${esc(untilText(e.starts))}${e.minutes ? ', ' + (e.minutes >= 60 ? (e.minutes / 60).toFixed(e.minutes % 60 ? 1 : 0) + ' h' : e.minutes + ' min') : ''})</span></div>
      <div class="small faint">Shown in your time${zone ? ' (' + esc(zone.replace(/_/g, ' ')) + ')' : ''}${theirs ? ' · ' + esc(theirs) : ''}</div></div></div>
    ${e.about ? `<div class="ev-about">${md(e.about)}</div>` : ''}
    ${lists}
    ${readyHtml(acc, e, mine, state)}
    <div class="ev-acts">${Object.keys(RSVP).map((k) => `<button class="${mine === k ? 'on' : ''}" data-act="rsvp" data-eid="${e.id}" data-a="${k}" ${state === 'over' ? 'disabled' : ''}>${RSVP[k][0]} ${RSVP[k][1]}${k === 'going' ? ` <span class="faint">${going.length}${e.max ? '/' + e.max : ''}</span>` : ''}</button>`).join('')}<span class="grow"></span>${state !== 'over' && !e.ready && (mine === 'going' || e.created_by === me) ? `<button class="ghost" data-act="ready-op" data-eid="${e.id}" data-op="start" title="Ask everyone going whether they're ready">🔔 Ready check</button>` : ''}<button class="ghost" data-act="ev-ics" data-mid="${m.id}" title="Add it to your calendar">📆 Calendar</button></div>
  </div>`;
}
// ---------- ready check ----------
const READY = { ready: ['✅', 'Ready'], wait: ['⏳', 'Need a minute'], no: ['❌', "Can't"] };
function readyHtml(acc, e, mine, state) {
  const me = acc.state.user.id, r = e.ready;
  const mayRun = state !== 'over' && (mine === 'going' || e.created_by === me);
  if (!r) return '';
  const asked = e.rsvps.filter((x) => x.answer === 'going' || x.answer === 'maybe');
  const ans = new Map(r.answers.map((a) => [a.user_id, a]));
  // everyone asked, plus anyone else who answered
  const people = [...asked.map((x) => ({ user_id: x.user_id, display: x.display })), ...r.answers.filter((a) => !asked.some((x) => x.user_id === a.user_id))];
  const ready = people.filter((p) => (ans.get(p.user_id) || {}).answer === 'ready').length;
  const myAns = (ans.get(me) || {}).answer || '';
  const asking = asked.some((x) => x.user_id === me) || ans.has(me);
  return `<div class="ev-ready"><div class="row"><b class="grow">🔔 Ready check <span class="faint small">by ${esc(r.by)} · ${ready}/${people.length} ready</span></b>${mayRun ? `<button class="ghost small" data-act="ready-op" data-eid="${e.id}" data-op="ping" title="Ask the ones not ready yet again">📣 Ask again</button><button class="ghost small" data-act="ready-op" data-eid="${e.id}" data-op="stop" title="End the ready check">✕</button>` : ''}</div>
    <div class="ev-ready-list">${people.map((p) => { const a = (ans.get(p.user_id) || {}).answer; return `<span class="rd ${a || 'none'}" title="${a ? READY[a][1] : 'No answer yet'}">${a ? READY[a][0] : '…'} ${esc(p.display)}</span>`; }).join('')}</div>
    ${asking ? `<div class="ev-acts">${Object.keys(READY).map((k) => `<button class="${myAns === k ? 'on' : ''}" data-act="ready-op" data-eid="${e.id}" data-op="answer" data-a="${k}">${READY[k][0]} ${READY[k][1]}</button>`).join('')}</div>` : ''}</div>`;
}
async function readyOp(acc, eid, op, answer) {
  try { await acc.api('POST', `/api/events/${eid}/ready`, { op, answer: answer || '' }); if (op === 'ping') toast('Asked the others again'); } catch (err) { toast(err.message, true); }
}
// someone started a ready check (or asked again) for an event this person said Going or Maybe to
function onReadyCheck(acc, ev) {
  notify(acc, `Ready for ${ev.title}?`, `${ev.by} is checking who's ready.`);
  sfx('mention', acc);
  // keep the card up to date even when its channel isn't open
  const m = ev.message; if (m && acc.msgs.has(m.channel_id)) { const list = acc.msgs.get(m.channel_id); const k = list.findIndex((x) => x.id === m.id); if (k >= 0) list[k] = m; }
  toast(`🔔 ${ev.by}: ready for ${ev.title}?`, false, [['✅ Ready', () => readyOp(acc, ev.event, 'answer', 'ready')], ['⏳ A minute', () => readyOp(acc, ev.event, 'answer', 'wait')], ["❌ Can't", () => readyOp(acc, ev.event, 'answer', 'no')]]);
}
async function rsvpClick(acc, eid, answer) {
  const m = (acc.msgs.get(view.channelId) || []).find((x) => x.event && x.event.id === eid);
  const cur = m && (m.event.rsvps.find((r) => r.user_id === acc.state.user.id) || {}).answer;
  try { await acc.api('POST', `/api/events/${eid}/rsvp`, { answer: cur === answer ? '' : answer }); } catch (e) { toast(e.message, true); }
}
function icsFor(m) {
  const e = m.event, d = (ms) => new Date(ms).toISOString().replace(/[-:]/g, '').replace(/\.\d+/, '');
  const t = (s) => String(s || '').replace(/\\/g, '\\\\').replace(/\n/g, '\\n').replace(/[,;]/g, (c) => '\\' + c);
  return ['BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//comms//events//EN', 'BEGIN:VEVENT', `UID:comms-${e.id}-${m.id}@${curAcc().host}`, `DTSTAMP:${d(Date.now())}`, `DTSTART:${d(e.starts)}`, `DTEND:${d(e.starts + Math.max(e.minutes, 15) * 60000)}`,
    `SUMMARY:${t(e.title)}`, `DESCRIPTION:${t([e.game && 'Game: ' + e.game, e.about].filter(Boolean).join('\n'))}`, 'BEGIN:VALARM', 'TRIGGER:-PT15M', 'ACTION:DISPLAY', `DESCRIPTION:${t(e.title)}`, 'END:VALARM', 'END:VEVENT', 'END:VCALENDAR'].join('\r\n');
}
function downloadIcs(m) {
  const a = document.createElement('a');
  a.href = URL.createObjectURL(new Blob([icsFor(m)], { type: 'text/calendar' }));
  a.download = (m.event.title.replace(/[^\w\- ]+/g, '').trim() || 'event') + '.ics';
  a.click(); setTimeout(() => URL.revokeObjectURL(a.href), 5000);
}
function newEventDialog(acc) {
  const d = new Date(Date.now() + 86400000); d.setHours(20, 0, 0, 0);
  const local = new Date(d - d.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
  const m = modal(`<h3>📅 New event</h3>
    <label>What</label><input id="ev-title" maxlength="120" placeholder="Raid night, board games, movie…">
    <label>Game (optional)</label><input id="ev-game" maxlength="80" placeholder="Which game">
    <div class="grid2"><div><label>When (your time)</label><input type="datetime-local" id="ev-when" value="${local}"></div>
    <div><label>How long</label><select id="ev-len">${[[30, '30 minutes'], [60, '1 hour'], [90, '1½ hours'], [120, '2 hours'], [180, '3 hours'], [240, '4 hours'], [480, 'All evening']].map(([v, l]) => `<option value="${v}" ${v === 120 ? 'selected' : ''}>${l}</option>`).join('')}</select></div></div>
    <label>Places (0 means no limit)</label><input type="number" id="ev-max" min="0" max="1000" value="0">
    <label>Details (optional)</label><textarea id="ev-about" rows="3" maxlength="2000" placeholder="Bring snacks. Meet in the Hangout talk room."></textarea>
    <p class="small dim">Everyone sees the time in their own time zone (yours is ${esc(myZone().replace(/_/g, ' ') || 'this device\'s')}).</p>
    <div class="err" id="ev-err"></div><div class="actions"><button data-x="c">Cancel</button><button class="primary" id="ev-go">Post event</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  $('#ev-go').onclick = async () => {
    const title = $('#ev-title').value.trim(), when = new Date($('#ev-when').value);
    if (!title) { $('#ev-err').textContent = 'Give the event a name.'; return; }
    if (isNaN(+when)) { $('#ev-err').textContent = 'Pick a date and time.'; return; }
    try {
      await acc.api('POST', `/api/channels/${view.channelId}/events`, { title, game: $('#ev-game').value, about: $('#ev-about').value, starts: +when, minutes: +$('#ev-len').value, max: +$('#ev-max').value || 0, tz: myZone() });
      closeModal();
    } catch (e) { $('#ev-err').textContent = e.message; }
  };
}
// A reminder 10 minutes before events you said you are going to (while comms is open).
const EvRemind = new Set(store.get('evReminded', []));
setInterval(() => {
  for (const acc of accounts) for (const list of acc.msgs?.values() || []) for (const m of list) {
    const e = m.event; if (!e || EvRemind.has(e.id) || !acc.state) continue;
    const left = e.starts - Date.now();
    if (left > 0 && left <= 10 * 60000 && e.rsvps.some((r) => r.user_id === acc.state.user.id && r.answer === 'going')) {
      EvRemind.add(e.id); store.set('evReminded', [...EvRemind].slice(-200));
      notify(acc, '📅 ' + e.title + ' starts ' + untilText(e.starts), e.game || 'Starting soon'); sfx('mention', acc);
    }
  }
}, 30000);
// Keeps the "in 2 h" texts and "Happening now" fresh.
setInterval(() => { if (document.querySelector('.event') && !document.querySelector('textarea.edit')) renderMessages(); }, 60000);

// ---------- watch together ----------
// One shared player per call: anyone can play, pause, seek or change speed and everyone follows.
// The host stamps each change with its clock so late joiners land at the same spot.
const Watch = { state: null, offset: 0, el: null, applying: 0, selfSeek: false, srcKey: '', own: null, need: false, blocked: false };
window.commsWatch = Watch;
const watchNow = () => Date.now() + Watch.offset;
const watchTarget = (st) => st.pos + (st.playing ? ((watchNow() - st.at) / 1000) * st.rate : 0);
function watchSend(state) { const c = Voice.call; if (c) c.acc.send({ t: 'watch', room: c.room, state }); }
function watchEl() {
  if (Watch.el) return Watch.el;
  const el = document.createElement('video');
  el.controls = true; el.playsInline = true; el.className = 'watch-video';
  // Only real changes are sent: when the player already matches the shared state (because we just
  // followed someone else), there is nothing to tell.
  const changed = () => {
    const st = Watch.state;
    if (!st || !el.isConnected || el.readyState < 1) return;
    const playing = !el.paused;
    if (playing === st.playing && el.playbackRate === st.rate && Math.abs(el.currentTime - Math.min(watchTarget(st), (el.duration || Infinity) - 0.05)) < 0.6) return;
    watchSend({ src: st.src, playing, pos: el.currentTime, rate: el.playbackRate });
  };
  el.addEventListener('play', changed);
  el.addEventListener('pause', () => { if (!el.ended) changed(); });
  el.addEventListener('ratechange', changed);
  el.addEventListener('seeked', () => { if (Watch.selfSeek) { Watch.selfSeek = false; return; } changed(); });
  // at the end, the call goes on to the next one in Up next (the host takes only the first ask)
  el.addEventListener('ended', () => { const st = Watch.state; if (st && (st.queue || []).length) queueSend({ op: 'next', n: st.n }); });
  Watch.el = el;
  return el;
}
async function watchUrl(src) {
  const c = Voice.call; if (!c) return null;
  const acc = c.acc;
  if (src.kind === 'url') return src.url;
  if (src.kind === 'own') return Watch.own && Watch.own.name === src.name ? Watch.own.url : null;
  if (src.kind === 'msg') {
    if (c.room.startsWith('conv:')) {
      const m = (acc.dmShown.get(c.room.slice(5)) || []).find((x) => String(x.id) === String(src.mid));
      const f = m && m.files[src.i]; if (!f) return null;
      return f.key ? decryptedBlob(f.url, f.key, f.iv, f.type) : f.url;
    }
    for (const list of acc.msgs.values()) { const m = list.find((x) => String(x.id) === String(src.mid)); if (m && m.files[src.i]) return m.files[src.i].url; }
    // a channel this person hasn't opened: the file is on the same host
    if (src.url && src.url.startsWith('/api/')) return src.url;
    try { const m = await acc.api('GET', '/api/messages/' + src.mid); return m.files?.[src.i]?.url || null; } catch (e) { return null; }
  }
  return null;
}
async function watchApply() {
  const st = Watch.state; if (!st) return;
  const el = watchEl();
  const key = JSON.stringify(st.src);
  if (Watch.srcKey !== key) {
    Watch.srcKey = key;
    const url = await watchUrl(st.src);
    if (Watch.srcKey !== key) return;
    Watch.need = !url;
    if (!url) { el.removeAttribute('src'); el.load(); renderWatch(); return; }
    Watch.applying = Date.now() + 800;
    el.src = url;
    await new Promise((r) => { if (el.readyState >= 1) r(); else { el.addEventListener('loadedmetadata', r, { once: true }); el.addEventListener('error', r, { once: true }); setTimeout(r, 8000); } });
    renderWatch();
  }
  watchSync();
}
function watchSync() {
  const st = Watch.state, el = Watch.el;
  if (!st || !el || !el.getAttribute('src') || el.readyState < 1) return;
  if (el.playbackRate !== st.rate) { Watch.applying = Date.now() + 400; el.playbackRate = st.rate; }
  const target = Math.min(watchTarget(st), (el.duration || Infinity) - 0.05);
  if (Math.abs(el.currentTime - target) > 0.7) { Watch.selfSeek = true; el.currentTime = Math.max(0, target); }
  if (st.playing && el.paused && !el.ended) { Watch.applying = Date.now() + 400; el.play().then(() => { if (Watch.blocked) { Watch.blocked = false; renderWatch(); } }).catch(() => { if (!Watch.blocked) { Watch.blocked = true; renderWatch(); } }); }
  if (!st.playing && !el.paused) { Watch.applying = Date.now() + 400; el.pause(); }
}
setInterval(watchSync, 2000);
function onWatch(acc, ev) {
  const c = Voice.call;
  if (!c || c.acc !== acc || c.room !== ev.room) return;
  Watch.offset = ev.now - Date.now();
  const was = Watch.state;
  Watch.state = ev.state;
  if (!ev.state) { watchTeardown(); if (was) toast('Watch together ended'); }
  else { if (!was && ev.state.by !== acc.state.user.display) toast(ev.state.by + ' started Watch together: ' + (ev.state.src.name || 'a video')); watchApply(); }
  if (!view.stage && ev.state && !was) { view.stage = true; }
  renderMain();
}
function watchTeardown() {
  Watch.state = null; Watch.srcKey = ''; Watch.need = false; Watch.blocked = false;
  if (Watch.el) { Watch.applying = Date.now() + 1000; Watch.el.pause(); Watch.el.removeAttribute('src'); Watch.el.load(); Watch.el.remove(); }
}
function renderWatch() {
  const host = $('.watch-host'); if (!host) return;
  const st = Watch.state; if (!st) { host.innerHTML = ''; return; }
  const el = watchEl();
  let bar = host.querySelector('.watch-bar');
  if (!bar) { host.innerHTML = '<div class="watch-frame"></div><div class="watch-bar"></div>'; bar = host.querySelector('.watch-bar'); }
  const frame = host.querySelector('.watch-frame');
  if (el.parentNode !== frame) frame.appendChild(el);
  frame.querySelector('.watch-over')?.remove();
  if (Watch.need) frame.insertAdjacentHTML('beforeend', `<div class="watch-over">${st.src.kind === 'own' ? `<p>Everyone plays their own copy of <b>${esc(st.src.name)}</b>.</p><button class="primary" data-act="watch-own">Pick your copy</button>` : '<p>This video can\'t be opened here.</p>'}</div>`);
  else if (Watch.blocked) frame.insertAdjacentHTML('beforeend', '<div class="watch-over"><button class="primary" data-act="watch-unblock">▶ Click to join the playback</button></div>');
  bar.innerHTML = `<span class="grow">🎬 <b>${esc(st.src.name || 'Video')}</b> <span class="faint small">started by ${esc(st.by)} · everyone's player follows play, pause, seek and speed</span></span><button data-act="watch-start" title="Watch something else">Change</button><button class="off" data-act="watch-stop">Stop for everyone</button>`;
  host.querySelector('.watch-queue')?.remove();
  host.insertAdjacentHTML('beforeend', queueHtml(st));
}
// ---------- Up next ----------
function queueSend(x) { const c = Voice.call; if (c) c.acc.send({ t: 'watch_queue', room: c.room, ...x }); }
function queueAdd(src) { queueSend({ op: 'add', src }); }
function queueHtml(st) {
  const q = st.queue || [];
  return `<div class="watch-queue"><div class="row wq-head"><b class="grow">Up next${q.length ? ' <span class="faint">(' + q.length + ')</span>' : ''}</b><button data-act="queue-add" title="Add something to play after this">＋ Add</button>${q.length ? '<button data-act="queue-skip" title="Play the next one now">⏭ Skip</button>' : ''}</div>
    ${q.length ? `<ol class="wq-list">${q.map((s, k) => `<li><span class="grow">${esc(s.name || 'Video')} <span class="faint small">added by ${esc(s.added_by || '?')}</span></span>${k ? `<button class="icon" data-act="queue-up" data-k="${k}" title="Play it sooner">↑</button>` : ''}<button class="icon" data-act="queue-del" data-k="${k}" title="Take it off">✕</button></li>`).join('')}</ol>` : '<div class="small faint">Nothing yet. ＋ Add picks a video or sound from the chat, a link, or a file everyone has; it plays when this one ends.</div>'}</div>`;
}
async function watchStartDialog(mode) {
  const queueing = mode === 'queue';
  const c = Voice.call; if (!c) return;
  const acc = c.acc;
  // videos posted where this call is
  const vids = [];
  const isVid = (f) => /^(video|audio)\//.test(f.type || '') || /\.(mp4|webm|mkv|mov|m4v|mp3|ogg|wav|m4a)$/i.test(f.name || '');
  const lists = c.room.startsWith('conv:') ? [acc.dmShown.get(c.room.slice(5)) || []] : [acc.msgs.get(+c.room.slice(3)) || [], ...(view.kind === 'space' && view.channelId ? [acc.msgs.get(view.channelId) || []] : [])];
  for (const list of lists) for (const m of list) (m.files || []).forEach((f, i) => { if (isVid(f) && !vids.some((v) => v.mid === m.id && v.i === i)) vids.push({ mid: m.id, i, name: f.name, who: m.author.display }); });
  vids.reverse();
  const m = modal(`<h3>${queueing ? '＋ Add to Up next' : '🎬 Watch together'}</h3><p class="small dim">${queueing ? 'It plays for everyone in the call after what\'s on now.' : 'Everyone in the call sees the same video at the same moment. Anyone can play, pause or skip and the others follow.'}</p>
    ${vids.length ? `<label>A video from the chat</label><div class="watch-list">${vids.slice(0, 12).map((v, k) => `<button data-v="${k}">🎞 ${esc(v.name)} <span class="faint small">from ${esc(v.who)}</span></button>`).join('')}</div>` : ''}
    <label>A link to a video file</label><div class="row"><input id="w-url" placeholder="https://example.com/movie.mp4" class="grow"><button id="w-url-go">Watch</button></div>
    <label>A file everyone already has</label><div class="row"><span class="small dim grow">Each person picks their own copy (nothing is uploaded), and the players stay in step.</span><button id="w-own">Pick a file</button></div>
    <input type="file" id="w-file" accept="video/*,audio/*,.mkv" hidden>
    <div class="actions"><button data-x="c">Cancel</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  const start = (src) => { if (queueing) { queueAdd(src); closeModal(); toast('Added to Up next: ' + src.name); return; } watchSend({ src, playing: false, pos: 0, rate: 1 }); closeModal(); view.stage = true; renderMain(); };
  m.querySelectorAll('[data-v]').forEach((b) => (b.onclick = () => { const v = vids[+b.dataset.v]; start({ kind: 'msg', mid: v.mid, i: v.i, name: v.name }); }));
  $('#w-url-go').onclick = () => { const u = $('#w-url').value.trim(); if (!/^https?:\/\//.test(u)) { toast('Use a link that starts with https://', true); return; } start({ kind: 'url', url: u, name: decodeURIComponent(u.split('/').pop().split('?')[0]) || 'Video' }); };
  $('#w-own').onclick = () => $('#w-file').click();
  $('#w-file').onchange = (e) => { const f = e.target.files[0]; if (!f) return; watchOwn(f); start({ kind: 'own', name: f.name }); };
}
function watchOwn(f) { if (Watch.own) URL.revokeObjectURL(Watch.own.url); Watch.own = { name: f.name, url: URL.createObjectURL(f) }; Watch.srcKey = ''; }
function watchPickOwn() {
  const i = document.createElement('input'); i.type = 'file'; i.accept = 'video/*,audio/*,.mkv';
  i.onchange = () => { const f = i.files[0]; if (!f) return; if (Watch.state && f.name !== Watch.state.src.name && !confirm(`The others are watching "${Watch.state.src.name}". Use "${f.name}" anyway?`)) return; watchOwn(Object.defineProperty(f, 'name', { value: Watch.state ? Watch.state.src.name : f.name })); watchApply(); };
  i.click();
}

// ---------- game servers ----------
const GAMES = {
  minecraft: ['Minecraft (Java)', { query: 'minecraft', port: 25565, query_port: 0, console: 'rcon', console_port: 25575 }],
  valheim: ['Valheim', { query: 'steam', port: 2456, query_port: 2457, console: 'none', console_port: 0 }],
  sdtd: ['7 Days to Die', { query: 'steam', port: 26900, query_port: 26900, console: 'telnet', console_port: 8081 }],
  ark: ['ARK: Survival Evolved', { query: 'steam', port: 7777, query_port: 27015, console: 'rcon', console_port: 27020 }],
  rust: ['Rust', { query: 'steam', port: 28015, query_port: 28017, console: 'none', console_port: 0 }],
  cs2: ['Counter-Strike 2', { query: 'steam', port: 27015, query_port: 27015, console: 'rcon', console_port: 27015 }],
  gmod: ["Garry's Mod", { query: 'steam', port: 27015, query_port: 27015, console: 'rcon', console_port: 27015 }],
  zomboid: ['Project Zomboid', { query: 'steam', port: 16261, query_port: 16261, console: 'rcon', console_port: 27015 }],
  palworld: ['Palworld', { query: 'steam', port: 8211, query_port: 27015, console: 'rcon', console_port: 25575 }],
  steam: ['Another Steam game', { query: 'steam', port: 27015, query_port: 0, console: 'none', console_port: 0 }],
};
const gameName = (g) => (GAMES[g] ? GAMES[g][0] : g || 'Game server');
const serverKind = (g) => (isOther(g) ? (g.game || 'Server') : gameName(g.game));
async function loadServers(acc, spaceId, quiet) {
  if (!acc.servers) acc.servers = new Map();
  if (acc.serversLoading === spaceId) return;
  acc.serversLoading = spaceId;
  try { const v = await acc.api('GET', `/api/spaces/${spaceId}/servers`); acc.servers.set(spaceId, { list: v.servers, at: Date.now() }); } catch (e) { if (!quiet) toast(e.message, true); if (!acc.servers.has(spaceId)) acc.servers.set(spaceId, { list: [], at: Date.now() }); }
  acc.serversLoading = null;
  if (acc === curAcc() && view.spaceId === spaceId && view.tab === 'servers') { renderSide(); renderMain(); }
}
setInterval(() => { const acc = curAcc(); if (acc && view.kind === 'space' && view.tab === 'servers' && !document.hidden && !$('.modal')) loadServers(acc, view.spaceId, true); }, 30000);
function renderServers(main, acc, sp) {
  $('#right').innerHTML = '';
  const admin = can(sp, 'manage_servers');
  const data = acc.servers?.get(sp.id);
  if (!data) { main.innerHTML = '<div class="empty">Checking the servers…</div>'; loadServers(acc, sp.id); return; }
  const head = `<div class="main-head"><span class="title">🎮 Servers</span><span class="topic">Checked ${fmtTime(data.at)} · every 30 seconds while open</span><button class="ghost" data-act="servers-refresh">↻ Refresh</button>${admin ? '<button class="primary" data-act="server-add">＋ Add server</button>' : ''}</div>`;
  if (!data.list.length) { main.innerHTML = head + `<div class="empty"><h2>No servers yet</h2><p>See who's playing on your game servers, the map and the version, right here, or whether any other server of yours (a website, a voice or file server) is up.${admin ? ' You can also run console commands on game servers.' : ''}</p>${admin ? '<button class="primary" data-act="server-add">Add a server</button>' : '<p class="dim">People who manage game servers in this group can add them.</p>'}</div>`; return; }
  main.innerHTML = head + `<div class="servers">${data.list.map((g) => {
    const st = g.status || {}, on = st.online, unchecked = st.online == null;
    const addr = g.address + (g.port ? ':' + g.port : '');
    const pct = on && st.max ? Math.min(100, Math.round((st.players / st.max) * 100)) : 0;
    return `<div class="gsrv ${on ? 'up' : 'down'}" data-gid="${g.id}"><div class="row"><span class="gdot ${unchecked ? 'idle' : ''}"></span><div class="grow" style="min-width:0"><div class="gname">${esc(g.name)}${st.password ? ' <span title="Needs a password">🔒</span>' : ''}</div><div class="small dim">${isOther(g) ? '🖥 ' : ''}${esc(serverKind(g))}${on && st.name && st.name !== g.name ? ' · ' + esc(st.name) : ''}</div></div>
      ${admin ? `<button class="icon" data-act="server-edit" data-gid="${g.id}" title="Edit">⚙</button>` : ''}</div>
      <div class="gaddr"><code>${esc(addr)}</code><button class="icon" data-act="server-copy" data-addr="${esc(addr)}" title="Copy the address">⧉</button></div>
      ${unchecked ? '<div class="small faint">Not checked</div>' : on && st.players == null ? `<div class="gplayers">Up${st.ping != null ? ` <span class="faint">· ${st.ping} ms</span>` : ''}</div>` : on ? `<div class="gplayers"><b>${st.players}</b> / ${st.max} playing${st.bots ? ` <span class="faint">(+${st.bots} bots)</span>` : ''}<div class="gbar"><i style="width:${pct}%"></i></div></div>
        <div class="small dim">${[st.map && '🗺 ' + esc(st.map), st.version && 'v' + esc(st.version), st.ping != null && st.ping + ' ms'].filter(Boolean).join(' · ')}</div>
        ${st.names && st.names.length ? `<div class="gnames">${st.names.slice(0, 24).map((n) => `<span>${esc(n)}</span>`).join('')}</div>` : ''}`
      : `<div class="gdown">Offline${st.error && st.error !== 'offline' ? ' <span class="faint">(' + esc(st.error) + ')</span>' : ''}</div>`}
      ${admin && g.console !== 'none' ? `<div class="row" style="margin-top:8px"><button data-act="server-console" data-gid="${g.id}">⌨ Console</button>${g.console_set ? '' : '<span class="small faint">no console password saved</span>'}</div>` : ''}
    </div>`;
  }).join('')}</div>`;
}
// A game from the list, or any name typed in; "other" servers are not games at all.
const gameKey = (typed) => { const t = typed.trim().toLowerCase(); const k = Object.keys(GAMES).find((k) => k === t || GAMES[k][0].toLowerCase() === t); return k || typed.trim(); };
const isOther = (g) => !!g && g.kind === 'other';
function serverDialog(acc, sp, g) {
  const v = g || { name: '', game: 'minecraft', address: '', ...GAMES.minecraft[1] };
  let other = isOther(v);
  const m = modal(`<h3>${g ? 'Edit server' : 'Add a server'}</h3>
    <div class="seg" id="gs-kind"><button data-k="game" class="${other ? '' : 'on'}">🎮 Game server</button><button data-k="other" class="${other ? 'on' : ''}">🖥 Other server</button></div>
    <div id="gs-game-box"><label>Game <span class="faint">(pick one or type any name)</span></label><input id="gs-game" list="gs-games" maxlength="60" value="${esc(other ? '' : gameName(v.game))}" placeholder="Minecraft, Terraria, Satisfactory…"><datalist id="gs-games">${Object.values(GAMES).map((x) => `<option value="${esc(x[0])}">`).join('')}</datalist></div>
    <div id="gs-what-box"><label>What it is <span class="faint">(optional)</span></label><input id="gs-what" maxlength="60" value="${esc(other ? v.game || '' : '')}" placeholder="Website, voice server, file server, Home Assistant…"></div>
    <label>Name</label><input id="gs-name" maxlength="80" value="${esc(v.name)}" placeholder="Our survival world">
    <div class="grid2"><div><label>Address</label><input id="gs-addr" value="${esc(v.address)}" placeholder="play.example.com or 203.0.113.5"></div><div><label>Port</label><input id="gs-port" type="number" value="${v.port || ''}"></div>
    <div class="gs-gameonly"><label>Status (query) port <span class="faint">0 = game port</span></label><input id="gs-qport" type="number" value="${v.query_port || 0}"></div>
    <div><label>Status check</label><select id="gs-query"></select></div></div>
    <details class="gs-gameonly" ${v.console && v.console !== 'none' ? 'open' : ''}><summary>Console for admins (optional)</summary>
      <div class="grid2"><div><label>Console</label><select id="gs-con"><option value="none">None</option><option value="rcon" ${v.console === 'rcon' ? 'selected' : ''}>RCON</option><option value="telnet" ${v.console === 'telnet' ? 'selected' : ''}>Telnet (7 Days to Die)</option></select></div><div><label>Console port</label><input id="gs-cport" type="number" value="${v.console_port || 0}"></div></div>
      <label>Console password ${g && g.console_set ? '(saved; leave empty to keep it)' : ''}</label><input id="gs-cpw" type="password" autocomplete="new-password">
      <p class="small dim">The password stays on the host and is never shown to anyone. Only people allowed to manage servers can use the console.</p></details>
    <div class="err" id="gs-err"></div><div class="actions">${g ? '<button class="ghost" id="gs-del" style="margin-right:auto;color:var(--danger)">Remove</button>' : ''}<button data-x="c">Cancel</button><button class="primary" id="gs-save">${g ? 'Save' : 'Add'}</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  const checks = () => other ? [['tcp', 'See whether the port is open'], ['none', "Don't check it"]] : [['steam', 'Steam server query'], ['minecraft', 'Minecraft server list'], ['tcp', 'Only whether the port is open']];
  const setKind = (o, keepQuery) => {
    other = o;
    m.querySelectorAll('#gs-kind button').forEach((b) => b.classList.toggle('on', (b.dataset.k === 'other') === o));
    $('#gs-game-box').hidden = o; $('#gs-what-box').hidden = !o;
    m.querySelectorAll('.gs-gameonly').forEach((e) => (e.hidden = o));
    const q = $('#gs-query'), want = keepQuery || (o ? 'tcp' : 'steam');
    q.innerHTML = checks().map(([k, l]) => `<option value="${k}" ${k === want ? 'selected' : ''}>${l}</option>`).join('');
    if (o) $('#gs-con').value = 'none';
  };
  setKind(other, v.query);
  m.querySelectorAll('#gs-kind button').forEach((b) => (b.onclick = () => setKind(b.dataset.k === 'other')));
  $('#gs-game').onchange = (e) => { const k = gameKey(e.target.value); if (!GAMES[k]) { if (!g && e.target.value.trim()) { $('#gs-con').value = 'none'; $('#gs-qport').value = 0; } return; } const p = GAMES[k][1]; $('#gs-port').value = p.port; $('#gs-qport').value = p.query_port; $('#gs-query').value = p.query; $('#gs-con').value = p.console; $('#gs-cport').value = p.console_port; };
  $('#gs-save').onclick = async () => {
    const game = other ? $('#gs-what').value.trim() : gameKey($('#gs-game').value);
    if (!other && !game) { $('#gs-err').textContent = 'Pick a game or type its name (or choose Other server).'; return; }
    const body = { kind: other ? 'other' : 'game', name: $('#gs-name').value, game, address: $('#gs-addr').value.trim(), port: +$('#gs-port').value, query_port: other ? 0 : +$('#gs-qport').value || 0, query: $('#gs-query').value, console: other ? 'none' : $('#gs-con').value, console_port: other ? 0 : +$('#gs-cport').value || 0, console_password: other ? '' : $('#gs-cpw').value };
    try { await acc.api(g ? 'PATCH' : 'POST', g ? `/api/servers/${g.id}` : `/api/spaces/${sp.id}/servers`, body); closeModal(); loadServers(acc, sp.id); } catch (e) { $('#gs-err').textContent = e.message; }
  };
  const del = $('#gs-del'); if (del) del.onclick = async () => { if (!confirm(`Remove ${g.name} from this group? (The server itself is not touched.)`)) return; try { await acc.api('DELETE', `/api/servers/${g.id}`); closeModal(); loadServers(acc, sp.id); } catch (e) { toast(e.message, true); } };
}
function serverConsole(acc, g) {
  const hist = store.get('consoleHistory', []);
  let hi = hist.length;
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">⌨ ${esc(g.name)}</h3><button class="icon" data-x="c">✕</button></div><p class="small dim">Commands go straight to the server's ${g.console === 'telnet' ? 'telnet console' : 'RCON console'}. ${g.game === 'minecraft' ? 'Try <code>list</code> or <code>say hello</code>.' : g.game === 'sdtd' ? 'Try <code>lp</code> (list players) or <code>say hello</code>.' : 'Try <code>status</code>.'}</p>
    <pre class="console-out" id="con-out"></pre><div class="row"><input id="con-in" class="grow mono" placeholder="Command" autocomplete="off"><button class="primary" id="con-go">Run</button></div>`, 'wide');
  m.querySelector('[data-x=c]').onclick = closeModal;
  const out = $('#con-out'), inp = $('#con-in');
  const add = (cls, text) => { const d = document.createElement('div'); d.className = cls; d.textContent = text; out.appendChild(d); out.scrollTop = out.scrollHeight; };
  const run = async () => {
    const cmd = inp.value.trim(); if (!cmd) return;
    inp.value = ''; hist.push(cmd); store.set('consoleHistory', hist.slice(-50)); hi = hist.length;
    add('cmd', '> ' + cmd);
    $('#con-go').disabled = true;
    try { const r = await acc.api('POST', `/api/servers/${g.id}/console`, { command: cmd }); add('res', r.output.trim() || '(no output)'); } catch (e) { add('err', e.message); }
    $('#con-go').disabled = false; inp.focus();
  };
  $('#con-go').onclick = run;
  inp.onkeydown = (e) => {
    if (e.key === 'Enter') run();
    else if (e.key === 'ArrowUp' && hi > 0) { e.preventDefault(); inp.value = hist[--hi]; }
    else if (e.key === 'ArrowDown') { e.preventDefault(); hi = Math.min(hist.length, hi + 1); inp.value = hist[hi] || ''; }
  };
  setTimeout(() => inp.focus(), 50);
}

// ---------- calls ----------
const Voice = { call: null };
async function joinCall(acc, room, label) {
  if (Voice.call) { if (Voice.call.room === room && Voice.call.acc === acc) { view.stage = true; renderMain(); return; } Voice.call.leave(); Voice.call = null; }
  if (!acc.conn) { toast('Not connected to ' + acc.host + ' yet', true); return; }
  const call = new Call(acc, room, label, () => { renderSpeaking(); overlaySync(); if (call._t) return; call._t = setTimeout(() => { call._t = null; renderSide(); renderStage(); }, 120); });
  Voice.call = call;
  call.onPeople = (joined) => sfx(joined ? 'join' : 'leave');
  // On Android the "In a call" service starts once the microphone is open: Android only allows it then.
  try { await call.start(); sfx('join'); } catch (e) { toast('Could not start the call: ' + e.message, true); }
  if (Android && Voice.call === call) Android.callStarted(label);
  syncPtt();
  view.stage = true;
  render();
}
function leaveCall() { if (typeof captionsStop === 'function') captionsStop(); watchTeardown(); if (Android) Android.callEnded(); if (Voice.call) { Voice.call.leave(); Voice.call = null; sfx('leave'); } syncPtt(); overlaySync(); view.stage = false; render(); }

// ---------- the game overlay (Windows and Mac app) ----------
// While you're in a call, a small window over your game shows who's in it and who's talking.
// The page sends it the call's state through the app; its buttons come back the same way.
const Overlay = { last: '', shown: false, es: null };
function overlayPrefs() { return { on: false, opacity: 85, only_talking: false, ...store.get('overlay', {}) }; }
function overlaySync() {
  if (!Local.app || !Local.info || !Local.info.overlay) return;
  const p = overlayPrefs(), c = Voice.call;
  const want = !!(p.on && c);
  if (want && !Overlay.es) { Overlay.es = new EventSource('/local/overlay/cmd'); Overlay.es.onmessage = (e) => overlayCmd(e.data); }
  if (!want && Overlay.es) { Overlay.es.close(); Overlay.es = null; }
  const users = c ? (c.users || c.acc.state.voice[c.room] || []) : [];
  const st = want ? { label: c.label, muted: !!c.muted, deafened: !!c.deafened, relay: !!c.relayed, opacity: p.opacity, only_talking: !!p.only_talking,
    people: users.map((u) => { const key = u.user_id + ':' + u.conn; return { key, name: u.display || u.name, me: key === c.myKey, talking: c.speaking.has(key), muted: key === c.myKey ? !!c.muted : !!u.muted, deafened: key === c.myKey ? !!c.deafened : !!u.deafened }; }) } : null;
  const s = JSON.stringify(st);
  if (s !== Overlay.last) { Overlay.last = s; fetch('/local/overlay/state', { method: 'POST', body: s }).catch(() => {}); }
  if (want !== Overlay.shown) { Overlay.shown = want; localPost('/local/overlay/show', { on: want }).catch(() => {}); }
}
function overlayCmd(cmd) {
  const c = Voice.call; if (!c) return;
  if (cmd === 'open') { fetch('/local/show', { method: 'POST' }).catch(() => {}); return; }
  if (cmd === 'leave') { leaveCall(); return; }
  if (cmd === 'mute') { c.setMute(!c.muted); sfx(c.muted ? 'mute' : 'unmute'); }
  if (cmd === 'deafen') { c.setDeafen(!c.deafened); sfx(c.deafened ? 'mute' : 'unmute'); }
  renderSide(); const b = $('.callbar'); if (b) b.outerHTML = callBar();
  overlaySync();
}

// ---------- push to talk ----------
// The key works while comms is the active window everywhere; in the Windows and Mac apps it also works
// while another window is in front (the app watches that one key for us).
const Ptt = { es: null };
function pttActive() { return !!(Voice.call && AudioPrefs.get().mode === 'ptt'); }
function setTalking(down) {
  if (!Voice.call) return;
  Voice.call.setPtt(down);
  const b = $('#ptt-btn'); if (b) { b.classList.toggle('on', down); b.firstChild.textContent = down ? '🎙 Talking ' : '🎙 Hold to talk '; }
}
function syncPtt() {
  setTimeout(pttHint, 0);
  if (Ptt.es) { Ptt.es.close(); Ptt.es = null; }
  if (!pttActive()) return;
  const k = AudioPrefs.get().ptt;
  if (Local.app && Local.info && Local.info.global_ptt && (k.vk || k.code)) {
    Ptt.es = new EventSource('/local/ptt?vk=' + (k.vk || 0) + '&code=' + encodeURIComponent(k.code || ''));
    Ptt.es.onmessage = (e) => { if (e.data === '1' && document.hasFocus() && typingWithKey()) return; setTalking(e.data === '1'); };
  }
}
const pttMatch = (code) => pttActive() && AudioPrefs.get().ptt.code === code && !typingWithKey();
// push to talk is on with a key that types a character
function pttTypes() { return pttActive() && [...(AudioPrefs.get().ptt.label || '')].length === 1; }
function pttHint() {
  const a = document.activeElement, old = $('.ptt-hint');
  const want = pttTypes() && typingWithKey() && a && a.matches && a.matches('textarea[data-draft]');
  if (!want) { if (old) old.remove(); return; }
  const box = a.closest('.composer') || a.parentElement;
  if (old && old.parentElement === box) return;
  if (old) old.remove();
  const k = esc(AudioPrefs.get().ptt.label);
  box.insertAdjacentHTML('afterbegin', `<div class="ptt-hint small">🎙 Push to talk: while you write here, <b>${k}</b> types into the message box. Press <b>Esc</b> or click outside the box to talk with ${k}, or pick a key that doesn't type in Settings → Voice &amp; audio.</div>`);
}
document.addEventListener('focusin', pttHint);
document.addEventListener('focusout', () => setTimeout(pttHint, 0));
// A key that types a character (a letter, say) still types it while a text box has the focus.
function typingWithKey() {
  const k = AudioPrefs.get().ptt, a = document.activeElement;
  return !!a && (a.tagName === 'TEXTAREA' || (a.tagName === 'INPUT' && /^(text|search|password|url|email|)$/.test(a.type))) && [...(k.label || '')].length === 1;
}
document.addEventListener('keydown', (e) => {
  if (Ptt.capture) return;
  if (pttMatch(e.code)) { e.preventDefault(); if (!e.repeat) setTalking(true); }
  else if (pttActive() && AudioPrefs.get().ptt.code === e.code) pttHint(); // it typed instead: say why
}, true);
document.addEventListener('keyup', (e) => { if (pttActive() && AudioPrefs.get().ptt.code === e.code && Voice.call.pttDown) { e.preventDefault(); setTalking(false); } }, true);
const mouseCode = (e) => (e.button === 3 ? 'Mouse4' : e.button === 4 ? 'Mouse5' : null);
document.addEventListener('mousedown', (e) => { const c = mouseCode(e); if (c && !Ptt.capture && pttMatch(c)) { e.preventDefault(); setTalking(true); } }, true);
document.addEventListener('mouseup', (e) => { const c = mouseCode(e); if (c && pttActive() && AudioPrefs.get().ptt.code === c) { e.preventDefault(); setTalking(false); } }, true);
window.addEventListener('blur', () => { if (pttActive() && !Ptt.es) setTalking(false); });
// The on-screen button (phones, or anyone who prefers it): held down = talking.
document.addEventListener('pointerdown', (e) => { if (e.target.closest('#ptt-btn')) { e.preventDefault(); Ptt.byButton = true; setTalking(true); } });
for (const ev of ['pointerup', 'pointercancel']) document.addEventListener(ev, () => { if (Ptt.byButton) { Ptt.byButton = false; setTalking(false); } });
// Waits for the next key or side mouse button and makes it the push-to-talk key.
function capturePttKey(done) {
  Ptt.capture = true;
  const finish = (k) => { Ptt.capture = false; document.removeEventListener('keydown', onKey, true); document.removeEventListener('mousedown', onMouse, true); done(k); };
  const onKey = (e) => {
    e.preventDefault(); e.stopPropagation();
    if (e.code === 'Escape') return finish(null);
    const label = e.code.startsWith('Key') ? e.code.slice(3) : e.code.startsWith('Digit') ? e.code.slice(5) : e.key === ' ' ? 'Space' : e.key.length === 1 ? e.key : e.code;
    finish({ code: e.code, label, vk: e.keyCode });
  };
  const onMouse = (e) => { const c = mouseCode(e); if (c) { e.preventDefault(); finish({ code: c, label: c === 'Mouse4' ? 'Mouse back button' : 'Mouse forward button', vk: c === 'Mouse4' ? 5 : 6 }); } };
  document.addEventListener('keydown', onKey, true); document.addEventListener('mousedown', onMouse, true);
}

// ---------- voice typing ----------
// Click the mic, talk, click again: your words go into the message box. In the desktop app,
// Whisper turns speech into text on this computer; on Android the phone's speech service does.
const Dict = { cid: null, state: '', rec: null };
function canDictate() { return !!((Local.app && Local.info && Local.info.dictation) || (Android && Android.canDictate && Android.canDictate())); }
const dictLang = () => (navigator.language || 'en').slice(0, 2).toLowerCase();
function setDict(cid, state) { Dict.cid = state ? cid : null; Dict.state = state; for (const b of $$('[data-act=dictate]')) { const mine = b.dataset.c === cid && state; b.classList.toggle('rec', mine && state === 'rec'); b.classList.toggle('busy', mine && state === 'busy'); b.textContent = mine && state === 'busy' ? '…' : '🎤'; b.title = mine && state === 'rec' ? 'Stop and type what I said' : 'Voice typing: click, talk, click again'; } }
function insertText(cid, text) {
  const t = $(`textarea[data-draft="${cid}"]`); if (!t || !text) return;
  const a = t.selectionStart ?? t.value.length, b = t.selectionEnd ?? t.value.length;
  const before = t.value.slice(0, a), after = t.value.slice(b);
  const add = (before && !/\s$/.test(before) ? ' ' : '') + text + (after && !/^\s/.test(after) ? ' ' : '');
  t.value = before + add + after;
  t.selectionStart = t.selectionEnd = (before + add).length;
  t.dispatchEvent(new Event('input', { bubbles: true })); t.focus();
}
async function toggleDictation(cid) {
  if (Dict.state === 'busy') return;
  if (Dict.state === 'rec') { if (Dict.stop) Dict.stop(); return; }
  if (Android) return androidDictate(cid);
  // desktop: make sure the speech model is here (asked once)
  let st = await (await fetch('/local/dictation')).json();
  if (!st.ready) { if (!(await modelDialog(st))) return; }
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, channelCount: 1 } }); }
  catch (e) { toast('Voice typing needs the microphone: ' + e.message, true); return; }
  const ctx = new AudioContext({ sampleRate: 16000 });
  const src = ctx.createMediaStreamSource(stream);
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const chunks = []; let total = 0;
  proc.onaudioprocess = (e) => { if (total < 16000 * 300) { const d = new Float32Array(e.inputBuffer.getChannelData(0)); chunks.push(d); total += d.length; } };
  const mute = ctx.createGain(); mute.gain.value = 0;
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  setDict(cid, 'rec');
  Dict.stop = async () => {
    Dict.stop = null;
    src.disconnect(); proc.disconnect(); stream.getTracks().forEach((t) => t.stop()); ctx.close();
    setDict(cid, 'busy');
    const all = new Float32Array(total); let o = 0; for (const c of chunks) { all.set(c, o); o += c.length; }
    try {
      const r = await (await fetch('/local/dictate?lang=' + dictLang(), { method: 'POST', body: all.buffer })).json();
      if (r.error) throw new Error(r.error);
      if (r.text) insertText(cid, r.text); else toast('No speech heard. Click the mic, talk, then click it again.');
    } catch (e) { toast('Voice typing: ' + e.message, true); }
    setDict(cid, '');
  };
}
function modelDialog(st) {
  return new Promise((resolve) => {
    const m = modal(`<h3>Voice typing</h3><p>comms turns your speech into text on this computer, so your voice never leaves it. That needs a speech model, about ${fmtSize(st.size)}, downloaded once.</p>
      <div class="progress" style="display:none"><div id="dm-bar" style="width:0"></div></div><div class="small dim" id="dm-txt"></div>
      <div class="actions"><button data-x="c">Not now</button><button class="primary" data-x="go">Download</button></div>`);
    m.querySelector('[data-x=c]').onclick = () => { closeModal(); resolve(false); };
    m.querySelector('[data-x=go]').onclick = async (e) => {
      e.target.disabled = true; m.querySelector('.progress').style.display = '';
      await fetch('/local/dictation/download', { method: 'POST' });
      const poll = async () => {
        const s = await (await fetch('/local/dictation')).json();
        if (!$('#dm-bar')) return resolve(false);
        if (s.ready) { closeModal(); toast('Voice typing is ready. Click the mic, talk, then click it again.'); return resolve(true); }
        if (s.error) { $('#dm-txt').textContent = s.error; e.target.disabled = false; return; }
        $('#dm-bar').style.width = (s.total ? (s.done / s.total) * 100 : 0) + '%';
        $('#dm-txt').textContent = `${fmtSize(s.done)} of ${fmtSize(s.total || s.size)}`;
        setTimeout(poll, 400);
      };
      poll();
    };
  });
}
// Android: the phone's speech service, with words appearing as you talk.
function androidDictate(cid) {
  const t = $(`textarea[data-draft="${cid}"]`); if (!t) return;
  const base = t.value, a = t.selectionStart ?? base.length;
  window.commsDictation = (ev) => {
    if (ev.error) { toast('Voice typing: ' + ev.error, true); setDict(cid, ''); return; }
    const tt = $(`textarea[data-draft="${cid}"]`);
    if (tt && ev.text != null) {
      const before = base.slice(0, a), after = base.slice(a);
      const add = (before && !/\s$/.test(before) && ev.text ? ' ' : '') + ev.text;
      tt.value = before + add + after; tt.selectionStart = tt.selectionEnd = (before + add).length;
      tt.dispatchEvent(new Event('input', { bubbles: true }));
    }
    if (ev.done) setDict(cid, '');
  };
  Dict.stop = () => { Dict.stop = null; Android.dictateStop(); setDict(cid, 'busy'); };
  setDict(cid, 'rec');
  Android.dictateStart(dictLang());
}

function renderSpeaking() {
  const c = Voice.call; if (!c) return;
  for (const el of $$('[data-speak]')) el.classList.toggle('speaking', c.speaking.has(el.dataset.speak));
  // Only the round avatars light up (the video tiles stay still: a flashing frame is hard on the eyes).
  const m = $('#mic-level'); if (m && c.micLevel != null) m.style.width = Math.max(0, Math.min(100, (c.micLevel + 80) * 1.6)) + '%';
}

const videoEls = new Map();
function videoFor(key, stream, muted) {
  let v = videoEls.get(key);
  if (!v) { v = document.createElement('video'); v.autoplay = true; v.playsInline = true; videoEls.set(key, v); }
  if (v.srcObject !== stream) v.srcObject = stream;
  v.muted = true; // sound is played through each person's own audio chain
  return v;
}

function callTopic() {
  return Voice.call && Voice.call.relayed
    ? '<span title="With this many people, the call goes through the host, which passes everyone\'s sound and video on. It is encrypted on the way, but the host can read it.">📡 Through the host\'s relay (encrypted on the way, not end to end)</span>'
    : 'Calls go straight between you (end-to-end encrypted)';
}
function renderStage() {
  const stage = $('.stage'); const c = Voice.call;
  if (!stage || !c) return;
  const tp = $('.call-topic'); if (tp && tp.dataset.relay !== String(c.relayed)) { tp.dataset.relay = String(c.relayed); tp.innerHTML = callTopic(); }
  const acc = c.acc;
  const users = c.users || acc.state.voice[c.room] || [];
  const tiles = [];
  for (const u of users) {
    const key = u.user_id + ':' + u.conn;
    const isMe = key === c.myKey;
    const p = c.peers.get(key);
    tiles.push({ key, label: u.display + (isMe ? ' (you)' : ''), avatar: u.display, me: isMe, user: u, state: p ? p.pc.connectionState : 'connected' });
    if (isMe && c.screen) tiles.push({ key: key + ':screen', label: 'Your stream', stream: c.screen, me: true });
    if (isMe && c.camera) tiles.push({ key: key + ':cam', label: 'Your camera', stream: c.camera, me: true });
    if (p) for (const [sid, v] of p.videos) tiles.push({ key: key + ':' + sid, label: u.display + (v.kind === 'screen' ? "'s stream" : ''), stream: v.stream, peerKey: key });
  }
  const podium = podiumOf(c);
  if (podium) for (const t of tiles) if (t.user) { t.listener = !t.user.speaker; t.hand = t.user.hand; }
  const sig = tiles.map((t) => t.key + (t.stream ? 'v' : '') + t.state + t.label + (t.listener ? 'L' : '') + (t.hand ? 'H' : '')).join('|') + (view.focus || '') + (podium ? 'P' + podium.mod : '');
  if (stage.dataset.sig === sig) { renderSpeaking(); return; }
  stage.dataset.sig = sig;
  const focus = tiles.find((t) => t.key === view.focus && t.stream);
  stage.className = 'stage';
  stage.innerHTML = '';
  const order = focus ? [focus, ...tiles.filter((t) => t !== focus)] : tiles;
  if (podium) { drawPodium(stage, c, podium, order); renderSpeaking(); const bar = $('.callbar'); if (bar) bar.outerHTML = callBar(); return; }
  for (const t of order) {
    const el = document.createElement('div');
    el.className = 'vtile'; el.dataset.key = t.key;
    if (focus === t) el.style.gridColumn = '1 / -1', el.style.minHeight = '55vh';
    if (t.stream) {
      el.appendChild(videoFor(t.key, t.stream));
      el.insertAdjacentHTML('beforeend', `<div class="corner">${t.label && (t.key.endsWith(':screen') || / stream$|'s stream$/.test(t.label)) && Replay.on() ? '<button data-act="replay" title="Save the last 30 seconds of this screen as a clip">⏺ Replay</button>' : ''}<button data-act="focus" data-key="${esc(t.key)}">${focus === t ? 'Unpin' : 'Pin'}</button><button data-act="fullscreen" data-key="${esc(t.key)}">⛶</button>${t.peerKey ? `<button data-act="user-menu" data-peer="${esc(t.peerKey)}">🔊</button>` : ''}</div>`);
    } else {
      el.innerHTML = `${avatar(t.avatar, 'lg', `data-speak="${esc(t.key)}"`, +String(t.key).split(':')[0] || null, Voice.call && Voice.call.acc)}${!t.me ? `<div class="corner"><button data-act="user-menu" data-peer="${esc(t.key)}" title="Volume and sound">🔊</button></div>` : ''}${t.state !== 'connected' && !t.me ? `<div class="small" style="position:absolute;top:10px;left:10px;color:var(--warm)">${esc(t.state)}</div>` : ''}`;
      if (t.user && (t.user.muted || t.user.deafened)) el.insertAdjacentHTML('beforeend', `<div style="position:absolute;right:10px;bottom:10px">${t.user.deafened ? '🔇' : '<span class="mic-off">🎙</span>'}</div>`);
    }
    el.insertAdjacentHTML('beforeend', `<div class="label">${esc(t.label)}</div>`);
    stage.appendChild(el);
  }
  renderSpeaking();
  const bar = $('.callbar'); if (bar) bar.outerHTML = callBar();
}

function callBar() {
  const c = Voice.call; if (!c) return '';
  const ptt = AudioPrefs.get().mode === 'ptt';
  const podium = podiumOf(c);
  if (podium && !podium.speaker) return `<div class="callbar"><span class="small dim">🎤 You're listening</span><button class="${podium.hand ? 'on' : ''}" data-act="stage-hand" title="Ask to speak">${podium.hand ? '✋ Lower hand' : '✋ Raise hand'}</button><button class="${c.deafened ? 'off' : ''}" data-act="deafen">${c.deafened ? '🔇 Undeafen' : '🎧 Deafen'}</button><button class="off" data-act="hangup">✆ Leave</button></div>`;
  const pad = soundPadButton(c);
  return `<div class="callbar">${ptt ? `<button class="ptt ${c.pttDown ? 'on' : ''}" id="ptt-btn" title="Hold to talk, or hold ${esc(AudioPrefs.get().ptt.label)}">${c.pttDown ? '🎙 Talking' : '🎙 Hold to talk'} <span class="faint">${esc(AudioPrefs.get().ptt.label)}</span></button>` : ''}<button class="${c.muted ? 'off' : ''}" data-act="mute" title="Microphone">${c.muted ? '<span class="mic-off">🎙</span> Unmute' : '🎙 Mute'}</button><button class="${c.deafened ? 'off' : ''}" data-act="deafen">${c.deafened ? '🔇 Undeafen' : '🎧 Deafen'}</button>
    <button class="${c.camera ? 'on' : ''}" data-act="camera">📷 Camera</button>${canShareScreen() ? `<button class="${c.screen ? 'on' : ''}" data-act="share">📺 ${c.screen ? 'Stop sharing' : 'Share screen'}</button>` : ''}<button class="${Watch.state ? 'on' : ''}" data-act="watch-start" title="Watch a video together, in step">🎬 Watch together</button>${pad}${togetherButton(c)}${podium ? '<button data-act="stage-down" title="Go back to listening">⬇ Step down</button>' : ''}<button class="off" data-act="hangup">✆ Leave</button></div>`;
}

// ---------- menus & modals ----------
function modal(html, cls = '') {
  const layer = $('#modal-layer');
  layer.innerHTML = `<div class="scrim"><div class="modal ${cls}">${html}</div></div>`;
  const scrim = layer.firstChild;
  scrim.addEventListener('mousedown', (e) => { if (e.target === scrim) closeModal(); });
  const first = $('input:not([disabled]),select,textarea', scrim); if (first) setTimeout(() => first.focus(), 30);
  return scrim.firstChild;
}
function closeModal() { const t = $('#modal-layer'); if (t._cleanup) { t._cleanup(); t._cleanup = null; } t.innerHTML = ''; }
function ask(title, fields, okLabel = 'OK', extra = '') {
  return new Promise((resolve) => {
    const m = modal(`<h3>${esc(title)}</h3>${extra}${fields.map((f) => f.type === 'select' ? `<label>${esc(f.label)}</label><select id="f-${f.id}">${f.options.map((o) => `<option value="${esc(o[0])}" ${o[0] === f.value ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>` : `<label>${esc(f.label)}</label><input id="f-${f.id}" value="${esc(f.value || '')}" placeholder="${esc(f.placeholder || '')}">`).join('')}<div class="err" id="ask-err"></div><div class="actions"><button data-x="cancel">Cancel</button><button class="primary" data-x="ok">${esc(okLabel)}</button></div>`);
    const done = (ok) => { const v = {}; for (const f of fields) v[f.id] = $('#f-' + f.id).value; closeModal(); resolve(ok ? v : null); };
    m.querySelector('[data-x=cancel]').onclick = () => done(false);
    m.querySelector('[data-x=ok]').onclick = () => done(true);
    m.addEventListener('keydown', (e) => { if (e.key === 'Enter' && e.target.tagName === 'INPUT') done(true); if (e.key === 'Escape') done(false); });
  });
}
function menu(x, y, items) {
  closeMenu();
  const m = document.createElement('div'); m.className = 'menu'; m.id = 'menu';
  for (const it of items) {
    if (it.sep) { if (m.lastChild && m.lastChild.tagName !== 'HR') m.appendChild(document.createElement('hr')); continue; }
    if (it.html) { const d = document.createElement('div'); d.innerHTML = it.html; m.appendChild(d); if (it.bind) it.bind(d); continue; }
    const b = document.createElement('button'); b.textContent = it.label; if (it.danger) b.style.color = 'var(--danger)';
    b.onclick = () => { closeMenu(); it.fn(); }; m.appendChild(b);
  }
  if (m.lastChild && m.lastChild.tagName === 'HR') m.lastChild.remove();
  document.body.appendChild(m);
  const r = m.getBoundingClientRect();
  m.style.left = Math.min(x, innerWidth - r.width - 8) + 'px'; m.style.top = Math.min(y, innerHeight - r.height - 8) + 'px';
  setTimeout(() => document.addEventListener('mousedown', outside), 0);
  function outside(e) { if (!m.contains(e.target)) { closeMenu(); document.removeEventListener('mousedown', outside); } }
}
function closeMenu() { const m = $('#menu'); if (m) m.remove(); }

// Volume (to 400%), stream volume, noise filter and output device for one person in the call.
async function userMenu(x, y, peerKey) { const items = await callUserItems(peerKey); if (items.length) menu(x, y, items); }
// The sliders and switches for one person in my call (empty when they aren't in it).
async function callUserItems(peerKey, title = true) {
  const c = Voice.call; if (!c) return [];
  const p = c.peers.get(peerKey); if (!p) return [];
  const k = c.userKey(p); const u = AudioPrefs.user(k);
  let outs = [];
  try { outs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audiooutput'); } catch (e) {}
  return [
    ...(title ? [{ html: `<div class="sl"><div style="font-weight:600">${esc(p.info.display || p.info.name || 'Someone')}</div></div>` }] : []),
    { html: `<div class="sl"><label>Voice volume <b id="vv">${Math.round(u.volume * 100)}%</b></label><input type="range" min="0" max="400" step="5" value="${Math.round(u.volume * 100)}" id="vol" style="width:100%"></div>`, bind: (d) => $('#vol', d).oninput = (e) => { AudioPrefs.setUser(k, { volume: e.target.value / 100 }); $('#vv', d).textContent = e.target.value + '%'; c.applyUser(p); } },
    { html: `<div class="sl"><label>Stream volume <b id="sv">${Math.round(u.streamVolume * 100)}%</b></label><input type="range" min="0" max="400" step="5" value="${Math.round(u.streamVolume * 100)}" id="svol" style="width:100%"></div>`, bind: (d) => $('#svol', d).oninput = (e) => { AudioPrefs.setUser(k, { streamVolume: e.target.value / 100 }); $('#sv', d).textContent = e.target.value + '%'; c.applyUser(p); } },
    { html: `<div class="sl"><label class="check"><input type="checkbox" id="nf" ${u.filter ? 'checked' : ''}> Filter noise from this person</label><label class="check"><input type="checkbox" id="um" ${u.muted ? 'checked' : ''}> Mute for me</label></div>`, bind: (d) => { $('#nf', d).onchange = (e) => { AudioPrefs.setUser(k, { filter: e.target.checked }); c.refilter(p); }; $('#um', d).onchange = (e) => { AudioPrefs.setUser(k, { muted: e.target.checked }); c.applyUser(p); }; } },
    { html: `<div class="sl"><label>Play this person on</label><select id="uo"><option value="">Same as everyone</option>${outs.map((o) => `<option value="${esc(o.deviceId)}" ${o.deviceId === u.output ? 'selected' : ''}>${esc(o.label || 'Output ' + o.deviceId.slice(0, 6))}</option>`).join('')}</select></div>`, bind: (d) => $('#uo', d).onchange = (e) => { AudioPrefs.setUser(k, { output: e.target.value }); c.applyUser(p); } },
  ];
}

async function shareDialog() {
  const c = Voice.call; if (!c) return;
  if (c.screen) { c.stopScreen(); render(); return; }
  const p = AudioPrefs.get();
  const m = modal(`<h3>Share your screen</h3><p class="dim small">Streams go straight to the people in the call, at full quality, for free.</p>
    <label>Quality</label><select id="sq">${Object.entries({ '720p30': '720p · 30 fps', '1080p30': '1080p · 30 fps', '1080p60': '1080p · 60 fps', '1440p60': '1440p · 60 fps', '4k30': '4K · 30 fps', '4k60': '4K · 60 fps' }).map(([k, v]) => `<option value="${k}" ${k === p.quality ? 'selected' : ''}>${v}</option>`).join('')}</select>
    <label>Tuned for</label><select id="sm"><option value="motion">Games and video (smooth motion)</option><option value="detail">Text and code (sharp detail)</option></select>
    <label class="check" style="margin-top:12px"><input type="checkbox" id="sa" ${p.shareAudio ? 'checked' : ''}> Include sound</label>
    <div class="actions"><button data-x="c">Cancel</button><button class="primary" data-x="go">Choose what to share</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=go]').onclick = async () => {
    const q = $('#sq').value, motion = $('#sm').value === 'motion', audio = $('#sa').checked;
    closeModal();
    try { await c.shareScreen(q, audio, motion); view.stage = true; render(); } catch (e) { if (e.name !== 'NotAllowedError') toast('Could not share: ' + e.message, true); }
  };
}

async function newSpaceDialog() {
  const accOpts = accounts.map((a, i) => [String(i), a.addr]);
  const fields = [];
  if (accounts.length > 1) fields.push({ id: 'acc', label: 'On host', type: 'select', options: accOpts, value: String(view.acc) });
  const m = modal(`<h3>Join a group, or make your own</h3><p class="dim small">A group is a home for your people: chat rooms to write in, talk rooms to talk out loud, and notes for the things that shouldn't get lost.</p>
    ${accounts.length > 1 ? `<label>As</label><select id="ns-acc">${accOpts.map((o) => `<option value="${o[0]}" ${+o[0] === view.acc ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>` : ''}
    <div class="choice-card"><div class="row"><span class="big">🔗</span><div class="grow"><b>Join a group</b><div class="small dim">Paste the invite link (or the code) a friend sent you.</div></div></div><div class="row"><input id="ns-code" placeholder="https://…/#join=… or a code"><button class="primary" id="ns-join">Join</button></div></div>
    <div class="choice-card"><div class="row"><span class="big">✨</span><div class="grow"><b>Make a new group</b><div class="small dim">For your friends, family, club or team. It starts with a chat room and a talk room.</div></div></div><div class="row"><input id="ns-name" placeholder="A name, like Game Night"><button class="primary" id="ns-create">Make it</button></div></div>
    <div class="err" id="ns-err"></div>
    <div class="actions"><button data-x="c">Close</button></div>`);
  const pick = () => accounts[+(($('#ns-acc') || {}).value || view.acc)];
  m.querySelector('[data-x=c]').onclick = closeModal;
  $('#ns-create').onclick = async () => {
    const a = pick(); const name = $('#ns-name').value.trim(); if (!name) return;
    try { const sp = await a.api('POST', '/api/spaces', { name }); a.state.spaces.push(sp); closeModal(); go({ acc: accounts.indexOf(a), kind: 'space', spaceId: sp.id, channelId: null, tab: 'channels' }); } catch (e) { $('#ns-err').textContent = e.message; }
  };
  $('#ns-join').onclick = async () => {
    let a = pick(); const text = $('#ns-code').value.trim(); if (!text) return;
    const v = parseInvite(text); if (!v) { $('#ns-err').textContent = 'That does not look like an invite link or code.'; return; }
    if (v.url) {
      const other = accountFor(v.url);
      if (other) a = other;
      else { closeModal(); pendingInvite = v; adding = true; authMode = 'invite'; authHost = v.url; render(); toast('That invite is for another server. Make an account there (or sign in), and you join the group right after.'); return; }
    }
    try { closeModal(); await joinWithCode(a, v.code); } catch (e) { newSpaceDialog(); setTimeout(() => { const er = $('#ns-err'); if (er) er.textContent = e.message; $('#ns-code').value = text; }, 40); }
  };
}

async function newConvDialog() {
  const accOpts = accounts.map((a, i) => [String(i), a.addr]);
  const m = modal(`<h3>New conversation</h3><p class="dim small">End-to-end encrypted. Add people by name (on ${esc(curAcc().host)}) or by full address, like <span class="mono">sam@other-host.com</span>.</p>
    ${accounts.length > 1 ? `<label>Send as</label><select id="nc-acc">${accOpts.map((o) => `<option value="${o[0]}" ${+o[0] === view.acc ? 'selected' : ''}>${esc(o[1])}</option>`).join('')}</select>` : ''}
    <label>People (separate with commas)</label><input id="nc-people" placeholder="sam, alex@friends.example.com"><label>Group name (optional)</label><input id="nc-title" placeholder="">
    <div class="err" id="nc-err"></div><div class="actions"><button data-x="c">Cancel</button><button class="primary" data-x="go">Start</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  const go2 = async () => {
    const a = accounts[+(($('#nc-acc') || {}).value || view.acc)];
    const people = $('#nc-people').value.split(/[,\s]+/).map((s) => s.trim()).filter(Boolean);
    if (!people.length) return;
    $('#nc-err').textContent = 'Checking…';
    try {
      for (const p of people) await a.pubOf(p.includes('@') ? p.toLowerCase() : p.toLowerCase() + '@' + a.host);
      const c = await a.api('POST', '/api/convs', { members: people, title: $('#nc-title').value });
      if (!a.conv(c.id)) a.state.convs.push(c);
      closeModal(); showMain(true); go({ acc: accounts.indexOf(a), kind: 'home', convId: c.id });
    } catch (e) { $('#nc-err').textContent = e.message; }
  };
  m.querySelector('[data-x=go]').onclick = go2;
  m.addEventListener('keydown', (e) => { if (e.key === 'Enter') go2(); });
}

async function safetyDialog() {
  const acc = curAcc(); const c = acc.conv(view.convId); if (!c) return;
  let rows = '';
  for (const a of c.members.filter((x) => x !== acc.addr)) {
    try {
      const pub = await acc.pubOf(a);
      rows += `<div style="margin:12px 0"><div style="font-weight:600">${esc(a)}</div>${acc.keyChanged(a) ? '<div class="warnbox">This person\'s key changed since you first talked.</div>' : ''}<div class="key">${esc(await CX.safetyNumber(acc.pub, pub))}</div></div>`;
    } catch (e) { rows += `<div>${esc(a)}: ${esc(e.message)}</div>`; }
  }
  const m = modal(`<h3>🔒 Safety numbers</h3><p class="dim small">Messages here are sealed on your device and opened only on theirs. To be sure nobody is in the middle, compare the number with each person (in person or on a call). If it matches on both sides, the conversation is private.</p>${rows}<div class="small faint">Your key: <span class="mono">${esc(await CX.fingerprint(acc.pub))}</span></div><div class="actions"><button data-x="c">Close</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
}

async function channelDialog(acc, sp, ch, parentId) {
  const parents = [['', '(top level)'], ...sp.channels.filter((c) => !ch || c.id !== ch.id).map((c) => [String(c.id), (c.kind === 'category' ? '▸ ' : c.kind === 'voice' ? '🔊 ' : '# ') + c.name])];
  const m = modal(`<h3>${ch ? 'Edit room' : 'New room'}</h3>
    ${ch ? '' : `<label>Type</label><select id="cd-kind"><option value="text"># Chat room (type messages)</option><option value="voice">🔊 Talk room (talk out loud, share screens)</option><option value="stage">🎙 Podium (a few speak, everyone else listens)</option><option value="forum">🗂 Forum (posts with titles and tags)</option><option value="category">▸ Heading (holds rooms under it)</option></select>`}
    <label>Name</label><input id="cd-name" value="${esc(ch ? ch.name : '')}"><label>Topic</label><input id="cd-topic" value="${esc(ch ? ch.topic : '')}">
    <div id="cd-tags-box" ${ch && ch.kind === 'forum' ? '' : 'hidden'}><label>Tags people can put on posts <span class="faint">(comma between them)</span></label><input id="cd-tags" value="${esc(ch ? (ch.tags || []).join(', ') : '')}" placeholder="Question, Help, Showcase, Bug"></div>
    <div class="grid2"><div id="cd-slow-box" ${ch && ch.kind !== 'text' && ch.kind !== 'forum' ? 'hidden' : ''}><label>Slow mode <span class="faint">(wait between messages)</span></label><select id="cd-slow">${[[0, 'Off'], [5, '5 seconds'], [10, '10 seconds'], [30, '30 seconds'], [60, '1 minute'], [300, '5 minutes'], [900, '15 minutes'], [3600, '1 hour']].map(([v, l]) => `<option value="${v}" ${(ch ? ch.slow || 0 : 0) === v ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div id="cd-lim-box" ${ch && ch.kind === 'voice' || ch && ch.kind === 'stage' ? '' : 'hidden'}><label>Most people <span class="faint">(0 = no limit)</span></label><input type="number" id="cd-lim" min="0" max="99" value="${ch ? ch.user_limit || 0 : 0}"></div></div>
    ${ch ? '' : `<label class="check"><input type="checkbox" id="cd-private"> Private: only admins see it until you allow roles or people in Permissions</label>`}
    <label>Inside (rooms can sit inside any room or heading)</label><select id="cd-parent">${parents.map((p) => `<option value="${p[0]}" ${String((ch ? ch.parent_id : parentId) || '') === p[0] ? 'selected' : ''}>${esc(p[1])}</option>`).join('')}</select>
    <div class="err" id="cd-err"></div><div class="actions">${ch ? '<button class="danger" data-x="del">Delete</button>' : ''}${ch && can(sp, 'manage_roles') ? '<button data-x="perm">🛡 Permissions</button>' : ''}<span class="grow"></span><button data-x="c">Cancel</button><button class="primary" data-x="ok">${ch ? 'Save' : 'Create'}</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  const kindSel = $('#cd-kind'); if (kindSel) kindSel.onchange = () => { const k = kindSel.value; $('#cd-tags-box').hidden = k !== 'forum'; $('#cd-slow-box').hidden = k !== 'text' && k !== 'forum'; $('#cd-lim-box').hidden = k !== 'voice' && k !== 'stage'; };
  const permB = m.querySelector('[data-x=perm]'); if (permB) permB.onclick = () => overridesDialog(acc, sp, ch);
  if (ch) m.querySelector('[data-x=del]').onclick = async () => { if (!confirm(`Delete "${ch.name}" and everything in it (messages and rooms inside)?`)) return; try { await acc.api('DELETE', '/api/channels/' + ch.id); closeModal(); } catch (e) { $('#cd-err').textContent = e.message; } };
  m.querySelector('[data-x=ok]').onclick = async () => {
    const parent = $('#cd-parent').value;
    const body = { name: $('#cd-name').value, topic: $('#cd-topic').value };
    if (!$('#cd-tags-box').hidden) body.tags = $('#cd-tags').value.split(',').map((t) => t.trim()).filter(Boolean);
    if (!$('#cd-slow-box').hidden) body.slow = +$('#cd-slow').value;
    if (!$('#cd-lim-box').hidden) body.user_limit = Math.max(0, Math.min(99, +$('#cd-lim').value || 0));
    try {
      if (ch) { if (parent) body.parent_id = +parent; else body.top_level = true; await acc.api('PATCH', '/api/channels/' + ch.id, body); }
      else {
        body.kind = $('#cd-kind').value; if (parent) body.parent_id = +parent;
        const made = await acc.api('POST', `/api/spaces/${sp.id}/channels`, body);
        if ($('#cd-private').checked && made && made.id) {
          await acc.api('PUT', `/api/channels/${made.id}/overrides`, { overrides: [{ target: 'member', deny: ['view'] }, { target: 'moderator', deny: ['view'] }] });
          closeModal(); toast('Private room made. Use 🛡 Permissions on it to let roles in.'); return;
        }
      }
      closeModal();
    } catch (e) { $('#cd-err').textContent = e.message; }
  };
}

function spaceMenu(x, y, acc = curAcc(), sp = acc && acc.space(view.spaceId)) {
  if (!sp) return;
  const admin = rank(sp.role) >= 2, mch = can(sp, 'manage_channels');
  const items = [];
  const sm = isMuted(acc, 'sp:' + sp.id);
  if (can(sp, 'invite')) items.push({ label: '✉ Invite people…', fn: () => invitePeopleDialog(acc, sp) });
  items.push({ label: sm ? '🔔 Alerts from this group back on' : '🔕 No alerts from this group', fn: () => setMute(acc, 'sp:' + sp.id, !sm) });
  items.push({ label: '✓ Mark all as read', fn: () => { for (const c of sp.channels) if (c.unread || c.mentions) markRead(acc, c.id); } });
  items.push({ label: '📖 Group notes (rules and guides)', fn: () => go({ tab: 'wiki', wikiEdit: false, stage: false }) });
  items.push({ label: '🎮 Game servers', fn: () => go({ tab: 'servers', wikiEdit: false, stage: false }) });
  if (sp.role !== 'owner') items.push({ label: '⎋ Leave this group', danger: true, fn: async () => { if (confirm(`Leave "${sp.name}"?`)) acc.api('POST', `/api/spaces/${sp.id}/leave`).catch((e) => toast(e.message, true)); } });
  const own = [];
  if (mch) own.push({ label: '＋ New room', fn: () => channelDialog(acc, sp, null, null) });
  if (can(sp, 'manage_roles')) own.push({ label: '🛡 Who can do what (roles)', fn: () => rolesDialog(acc, sp) });
  if (can(sp, 'manage_emojis')) own.push({ label: '😀 Emojis', fn: () => emojisDialog(acc, sp) });
  if (can(sp, 'ban')) own.push({ label: '⛔ Banned people', fn: () => bansDialog(acc, sp) });
  if (can(sp, 'manage_integrations')) own.push({ label: '🔌 Bots and connections (webhooks)', fn: () => integrationsDialog(acc, sp) });
  if (admin) own.push({ label: '✎ Rename this group', fn: async () => { const v = await ask('Rename this group', [{ id: 'n', label: 'Name', value: sp.name }], 'Save'); if (v) acc.api('PATCH', '/api/spaces/' + sp.id, { name: v.n }).catch((e) => toast(e.message, true)); } });
  if (sp.role === 'owner') own.push({ label: '🗑 Delete this group', danger: true, fn: async () => { if (confirm(`Delete "${sp.name}" for everyone? This cannot be undone.`)) acc.api('DELETE', '/api/spaces/' + sp.id).catch((e) => toast(e.message, true)); } });
  socialSpaceItems(acc, sp, items, own);
  if (own.length) items.push({ sep: true }, { html: '<div class="menu-head">Running the group</div>' }, ...own);
  menu(x, y, items);
}

function inviteDialog(acc, sp) {
  const m = modal(`<h3>Invite people to ${esc(sp.name)}</h3><p class="dim small">Send them this link. They open it (or paste it into comms under ＋ Join or make), choose a name, and they're in.</p><div class="key" id="inv">${esc(inviteLink(acc, sp.invite))}</div>
    <div class="actions"><button data-x="new" style="margin-right:auto">Make a new code</button><button data-x="copy">Copy</button><button class="primary" data-x="c">Done</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=copy]').onclick = () => copyText(inviteLink(acc, sp.invite), () => toast('Invite link copied'));
  m.querySelector('[data-x=new]').onclick = async () => { const v = await acc.api('POST', `/api/spaces/${sp.id}/invite`); sp.invite = v.invite; $('#inv').textContent = inviteLink(acc, v.invite); };
}

// Where someone is in this space's voice channels: { room, ch, entry } or null.
function voiceSpot(acc, sp, uid) {
  for (const c of sp.channels) {
    if (c.kind !== 'voice' && c.kind !== 'stage') continue;
    const entry = (acc.state.voice['ch:' + c.id] || []).find((u) => u.user_id === uid);
    if (entry) return { room: 'ch:' + c.id, ch: c, entry };
  }
  return null;
}
// May I mute, deafen or move this person? (moderators over people below them; the owner over everyone)
function mayModerate(sp, m, perm) { return can(sp, perm) && (rank(sp.role) >= 3 || rank(m.role) < rank(sp.role) || m.id === undefined); }
async function voiceAction(acc, sp, m, body, done) {
  try { await acc.api('POST', `/api/spaces/${sp.id}/members/${m.id}/voice`, body); if (done) toast(done); } catch (e) { toast(e.message, true); }
}
function moveMenu(x, y, acc, sp, m) {
  const spot = voiceSpot(acc, sp, m.id);
  const chans = sp.channels.filter((c) => (c.kind === 'voice' || c.kind === 'stage') && (!spot || c.id !== spot.ch.id));
  if (!chans.length) { toast('There is no other talk room to move them to', true); return; }
  menu(x, y, [{ html: `<div class="sl"><b>Move ${esc(m.display)} to</b></div>` }, ...chans.map((c) => ({ label: (c.kind === 'stage' ? '🎤 ' : '🔊 ') + c.name, fn: () => voiceAction(acc, sp, m, { move_to: c.id }, `Moved ${m.display} to ${c.name}`) }))]);
}

// Everything you can do with one person: right-click them in the member list, a voice channel or a message.
async function memberMenu(x, y, uid, peerKey) {
  const acc = curAcc(); const sp = acc.space(view.spaceId); const m = sp && sp.members.find((u) => u.id === uid);
  if (!m) { if (peerKey) userMenu(x, y, peerKey); return; }
  const me = acc.state.user.id, self = uid === me;
  const items = [{ html: `<div class="sl"><div style="font-weight:600">${esc(m.display)}</div><div class="small faint">${esc(m.name)}@${esc(acc.host)}</div></div>` }];
  // in my call: their volume, noise filter and "mute for me"
  const key = peerKey || (Voice.call && Voice.call.acc === acc ? [...Voice.call.peers.keys()].find((k) => k.startsWith(uid + ':')) : null);
  if (key && !self) { const vol = await callUserItems(key, false); if (vol.length) items.push({ sep: true }, ...vol); }
  items.push({ sep: true });
  if (!self) items.push({ label: '✉ Message privately', fn: async () => { try { const c = await acc.api('POST', '/api/convs', { members: [m.name] }); if (!acc.conv(c.id)) acc.state.convs.push(c); showMain(true); go({ kind: 'home', convId: c.id }); } catch (e) { toast(e.message, true); } } });
  items.push({ label: '@ Mention', fn: () => insertText('main', '@' + m.name + ' ') });
  socialMemberItems(acc, sp, m, items);
  // Profile goes first under the name (socialMemberItems puts it at the very top)
  if (/Profile/.test(items[0].label || '')) { const [pf] = items.splice(0, 1); items.splice(items.findIndex((i) => /Message privately|Mention/.test(i.label || '')), 0, pf); }
  if (can(sp, 'manage_roles') && (sp.roles || []).some((r) => !r.base)) items.push({ label: '🛡 Roles…', fn: () => memberRolesDialog(acc, sp, m) });
  // voice: mute, deafen, move, disconnect (for everyone in the call)
  const spot = voiceSpot(acc, sp, uid), voice = [];
  if (spot && !self && mayModerate(sp, m, 'mute_members')) {
    const e = spot.entry;
    voice.push({ label: e.mod_muted ? '🎙 Unmute for everyone' : '🔇 Mute for everyone', fn: () => voiceAction(acc, sp, m, { mute: !e.mod_muted }, e.mod_muted ? `${m.display} can talk again` : `${m.display} is muted for everyone`) });
    voice.push({ label: e.mod_deafened ? '🎧 Undeafen' : '🔕 Deafen (they hear nobody)', fn: () => voiceAction(acc, sp, m, { deafen: !e.mod_deafened }, e.mod_deafened ? `${m.display} can hear again` : `${m.display} is deafened`) });
  }
  if (spot && (self || mayModerate(sp, m, 'move_members')) && can(sp, 'move_members')) {
    voice.push({ label: '➜ Move to another talk room…', fn: () => moveMenu(x, y, acc, sp, m) });
    if (!self) voice.push({ label: '⏏ Disconnect from voice', fn: () => voiceAction(acc, sp, m, { disconnect: true }, `${m.display} left the call`) });
  }
  if (voice.length) items.push({ sep: true }, ...voice);
  const mine = rank(sp.role), theirs = rank(m.role), staff = [];
  if (!self && theirs < mine && mine >= 2) {
    for (const [r, label] of [['admin', 'Make admin'], ['moderator', 'Make moderator'], ['member', 'Make member']].filter(([r]) => rank(r) < mine && r !== m.role)) staff.push({ label, fn: () => acc.api('PATCH', `/api/spaces/${sp.id}/members/${uid}`, { role: r }).catch((e) => toast(e.message, true)) });
  }
  if (!self && (theirs < mine || mine < 2 && theirs === 0)) {
    if (can(sp, 'kick')) staff.push({ label: 'Remove from the group', danger: true, fn: () => { if (confirm(`Remove ${m.display}? They can come back with an invite code.`)) acc.api('DELETE', `/api/spaces/${sp.id}/members/${uid}`).catch((e) => toast(e.message, true)); } });
    if (can(sp, 'ban')) staff.push(BAN_ITEM(acc, sp, m));
  }
  // move the time-out next to the other moderator items
  const to = items.findIndex((i) => /Time-out/.test(i.label || ''));
  if (to >= 0) staff.unshift(items.splice(to, 1)[0]);
  if (staff.length) items.push({ sep: true }, ...staff);
  items.push({ sep: true },
    { label: '📋 Copy user ID', fn: () => copyText(m.name + '@' + acc.host, 'User ID copied: ' + m.name + '@' + acc.host + ' (paste it in Add friend)') },
    { label: '📋 Copy name', fn: () => copyText(m.display, 'Name copied') });
  menu(x, y, items);
}
function BAN_ITEM(acc, sp, m) {
  return { label: 'Ban from the group', danger: true, fn: async () => { const v = await ask(`Ban ${m.display}?`, [{ id: 'r', label: 'Reason (optional, only moderators see it)', value: '' }], 'Ban', `<p class="small dim">They leave ${esc(sp.name)} and can't come back with an invite code until someone unbans them.</p>`); if (v) acc.api('POST', `/api/spaces/${sp.id}/bans`, { user_id: m.id, reason: v.r }).then(() => toast(m.display + ' is banned')).catch((e) => toast(e.message, true)); } };
}
function copyText(text, done) {
  const ok = () => toast(done || 'Copied');
  if (navigator.clipboard && navigator.clipboard.writeText) navigator.clipboard.writeText(text).then(ok, () => fallback());
  else fallback();
  function fallback() { const t = document.createElement('textarea'); t.value = text; document.body.appendChild(t); t.select(); try { document.execCommand('copy'); ok(); } catch (e) { toast('Could not copy', true); } t.remove(); }
}

async function bansDialog(acc, sp) {
  let bans = [];
  try { bans = (await acc.api('GET', `/api/spaces/${sp.id}/bans`)).bans; } catch (e) { toast(e.message, true); return; }
  const m = modal(`<h3>Banned from ${esc(sp.name)}</h3>${bans.length ? bans.map((b) => `<div class="row" style="padding:6px 0;border-bottom:1px solid var(--line)"><div class="grow"><b>${esc(b.display)}</b> <span class="faint small">${esc(b.name)}</span><div class="small dim">${b.reason ? esc(b.reason) + ' · ' : ''}by ${esc(b.by || '?')} · ${new Date(b.created).toLocaleDateString()}</div></div><button data-unban="${b.user_id}">Unban</button></div>`).join('') : '<p class="dim">Nobody is banned.</p>'}<div class="actions"><button class="primary" data-x="c">Done</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelectorAll('[data-unban]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', `/api/spaces/${sp.id}/bans/${b.dataset.unban}`); b.closest('.row').remove(); toast('Unbanned'); } catch (e) { toast(e.message, true); } }));
}

// ---------- settings ----------
let micTest = null;
// ---------- Settings → Host usage (people named in the host's COMMS_ADMINS) ----------
async function hostUsage(sec, accIndex) {
  const admins = accounts.filter((a) => a.state?.host_admin);
  const acc = admins[accIndex || 0] || admins[0];
  if (!acc) { sec.innerHTML = '<p class="dim">None of your hosts lists you as one of the people who run it.</p>'; return; }
  sec.innerHTML = '<p class="dim">Reading the host’s usage…</p>';
  let u;
  try { u = await acc.api('GET', '/api/host/usage'); } catch (e) { sec.innerHTML = `<p class="bad">${esc(e.message)}</p>`; return; }
  const gb = (b) => (b / 1e9).toFixed(b < 1e10 ? 2 : 1) + ' GB';
  const usd = (v) => v == null || v === '' ? '' : '$' + Number(v).toFixed(2);
  const bar = (used, total, warn) => { const p = total ? Math.min(100, used / total * 100) : 0; return `<div class="meter usage-bar"><div style="width:${p.toFixed(1)}%;background:${p > (warn || 80) ? 'var(--danger)' : 'var(--accent)'}"></div></div>`; };
  const bw = u.bandwidth || {}, bill = u.billing || {}, srv = bill.server || {};
  const allowance = bw.allowance_gb || (srv.transfer_tb ? srv.transfer_tb * 1000 : null);
  const card = (title, body) => `<div class="usage-card"><h4>${title}</h4>${body}</div>`;
  const pick = admins.length > 1 ? `<select id="us-acc">${admins.map((a, i) => `<option value="${i}" ${a === acc ? 'selected' : ''}>${esc(a.host)}</option>`).join('')}</select>` : `<b>${esc(acc.host)}</b>`;
  let h = `<div class="row" style="margin-bottom:10px"><span class="grow">${pick} <span class="small dim">comms ${esc(u.version)}</span></span><button id="us-refresh">Refresh</button></div>`;
  // money first
  let money = '';
  if (bill.set && !bill.error) {
    money += `<div class="usage-big">${usd(bill.month_to_date_usage)}</div><div class="small dim">spent at ${esc(bill.provider)} so far this month${bill.generated_at ? ' (as of ' + esc(new Date(bill.generated_at).toLocaleString()) + ')' : ''}</div>`;
    money += `<div class="usage-rows"><span>Balance this month</span><b>${usd(bill.month_to_date_balance)}</b><span>Account balance</span><b>${usd(bill.account_balance)}</b>`;
    if (srv.plan) money += `<span>Server plan</span><b>${esc(srv.plan)} · ${usd(srv.price_monthly)} a month${srv.transfer_tb ? ' · ' + srv.transfer_tb + ' TB transfer' : ''}</b><span>Where</span><b>${esc(srv.region || '')}${srv.droplets > 1 ? ` · ${srv.droplets} servers on the account` : ''}</b>`;
    money += `</div>`;
  } else if (bill.set) money += `<p class="bad small">${esc(bill.error)}</p>`;
  else money += `<p class="small dim">To see what the hosting costs, add a read-only ${esc(bill.provider || 'DigitalOcean')} key on the server (COMMS_DO_TOKEN).</p>`;
  const extras = [];
  if (bw.over_usd > 0) extras.push(`Bandwidth over the allowance: about ${usd(bw.over_usd)}`);
  if (u.bucket && u.bucket.estimated_monthly_usd != null) extras.push(`Cloudflare R2 storage: about ${usd(u.bucket.estimated_monthly_usd)} a month${u.bucket.estimated_monthly_usd === 0 ? ' (inside the free 10 GB)' : ''}`);
  if (extras.length) money += `<div class="small" style="margin-top:8px">${extras.map(esc).join('<br>')}</div>`;
  h += card('💵 Spending', money);
  // bandwidth
  const days = bw.days || [], top = Math.max(1, ...days.map((d) => d.out + d.in));
  let b = `<div class="usage-rows"><span>Sent (what the allowance counts)</span><b>${gb(bw.sent || 0)}${allowance ? ' of ' + allowance.toLocaleString() + ' GB' : ''}</b><span>Received (free)</span><b>${gb(bw.received || 0)}</b></div>`;
  if (allowance) b += bar((bw.sent || 0) / 1e9, allowance) + `<div class="small dim">${((bw.sent || 0) / 1e9 / allowance * 100).toFixed(2)}% of this month’s allowance</div>`;
  if (days.length) b += `<div class="usage-chart" title="Each bar is a day: sent (dark) and received">${days.map((d) => `<div title="${esc(d.date)}: sent ${gb(d.out)}, received ${gb(d.in)}"><i style="height:${(d.out / top * 100).toFixed(1)}%"></i><s style="height:${(d.in / top * 100).toFixed(1)}%"></s></div>`).join('')}</div><div class="small dim">${esc(days[0].date)} to ${esc(days[days.length - 1].date)} (UTC)${bw.since && new Date(bw.since).toISOString().slice(0, 7) === bw.month ? ' · counted since ' + esc(new Date(bw.since).toLocaleString()) : ''}</div>`;
  else b += '<p class="small dim">Nothing counted yet (the host counts its traffic every minute on Linux).</p>';
  const past = (bw.months || []).filter((m) => m.month !== bw.month);
  if (past.length) b += `<div class="usage-rows small" style="margin-top:8px">${past.map((m) => `<span>${esc(m.month)}</span><b>sent ${gb(m.out)} · received ${gb(m.in)}</b>`).join('')}</div>`;
  h += card('📶 Bandwidth this month', b);
  // the server
  const d = u.disk, mem = u.memory, ld = u.load;
  let sv = '<div class="usage-rows">';
  if (d) sv += `<span>Disk</span><b>${fmtSize(d.total - d.free)} used of ${fmtSize(d.total)} (${fmtSize(d.free)} free)</b>`;
  if (mem && mem.total) sv += `<span>Memory</span><b>${fmtSize(mem.total - mem.available)} used of ${fmtSize(mem.total)}${mem.swap_total ? ` · swap ${fmtSize(mem.swap_total - mem.swap_free)} of ${fmtSize(mem.swap_total)}` : ''}</b>`;
  if (ld && ld.one != null) sv += `<span>Load</span><b>${ld.one.toFixed(2)} now, ${ld.fifteen.toFixed(2)} over 15 minutes (${ld.cpus} processor${ld.cpus > 1 ? 's' : ''})</b>`;
  if (u.uptime) { const s = u.uptime; sv += `<span>Running for</span><b>${s > 86400 ? Math.floor(s / 86400) + ' days ' : ''}${Math.floor(s % 86400 / 3600)} hours ${Math.floor(s % 3600 / 60)} minutes</b>`; }
  sv += '</div>';
  if (d) sv += bar(d.total - d.free, d.total, 85);
  if (sv !== '<div class="usage-rows"></div>') h += card('🖥️ Server', sv);
  // comms itself
  const c = u.comms || {}, lv = u.live || {};
  h += card('💬 comms', `<div class="usage-rows"><span>Accounts</span><b>${c.accounts}</b><span>Groups</span><b>${c.spaces}</b><span>Messages</span><b>${(c.messages || 0).toLocaleString()} in groups · ${(c.private_messages || 0).toLocaleString()} private</b><span>Files</span><b>${c.files} (${fmtSize(c.files_bytes || 0)})</b><span>Database</span><b>${fmtSize(c.database_bytes || 0)}</b><span>On now</span><b>${lv.online} ${lv.online === 1 ? 'person' : 'people'} · ${lv.calls} call${lv.calls === 1 ? '' : 's'} (${lv.in_calls} in calls${lv.relayed_calls ? ', ' + lv.relayed_calls + ' through the relay' : ''})</b></div>`);
  if (u.bucket) h += card(u.bucket.r2 ? '☁️ Files in Cloudflare R2' : '☁️ Files in the bucket', `<div class="usage-rows"><span>Bucket</span><b>${esc(u.bucket.bucket)}</b><span>Stored</span><b>${u.bucket.files} files, ${fmtSize(u.bucket.bytes)}</b>${u.bucket.r2 ? `<span>Free storage</span><b>10 GB (downloads are always free)</b>` : ''}</div>${u.bucket.r2 ? bar(u.bucket.bytes / 1e9, 10) : ''}`);
  sec.innerHTML = h;
  $('#us-refresh', sec).onclick = () => hostUsage(sec, admins.indexOf(acc));
  const sel = $('#us-acc', sec); if (sel) sel.onchange = () => hostUsage(sec, +sel.value);
}

async function settingsDialog(section = 'account') {
  if (micTest) { micTest.stop(); micTest = null; }
  const tabs = [['account', 'Account'], ['profile', 'Profile'], ['audio', 'Voice & audio'], ['stream', 'Streaming'], ['look', 'Appearance'], ['sounds', 'Sounds & alerts'], ...(Local.app ? [['host', 'Host a server'], ['update', 'Updates']] : Android ? [['update', 'Updates']] : []), ['chat', 'Chat'], ['bots', 'Bots'], ['privacy', 'Privacy'], ...(accounts.some((a) => a.state?.host_admin) ? [['usage', 'Host usage']] : []), ['changes', "What's new"], ['about', 'About']];
  const m = modal(`<div class="row"><h3 class="grow">Settings</h3><button class="icon" data-x="c">✕</button></div><div class="settings"><nav>${tabs.map((t) => `<button data-sec="${t[0]}" class="${t[0] === section ? 'on' : ''}">${t[1]}</button>`).join('')}</nav><div id="sec"></div></div>`, 'wide');
  m.querySelector('[data-x=c]').onclick = () => { if (micTest) { micTest.stop(); micTest = null; } closeModal(); };
  $('#modal-layer')._cleanup = () => { if (micTest) { micTest.stop(); micTest = null; } };
  m.querySelectorAll('[data-sec]').forEach((b) => (b.onclick = () => settingsDialog(b.dataset.sec)));
  const sec = $('#sec');
  if (section === 'account') {
    let h = '';
    for (const [i, a] of accounts.entries()) {
      h += `<div style="border:1px solid var(--line);border-radius:12px;padding:12px 14px;margin-bottom:12px"><div class="row">${avatar(a.state?.user?.display || a.name, '', '', a.state?.user?.id, a)}<div class="grow"><b>${esc(a.state?.user?.display || a.name)}</b><div class="small dim">${esc(a.addr)}</div></div><button data-acc-out="${i}">Sign out</button></div>
        <label>Display name</label><div class="row"><input id="dn-${i}" value="${esc(a.state?.user?.display || '')}"><button data-acc-dn="${i}">Save</button></div>
        <label>Your encryption key (people can compare it to be sure it is you)</label><div class="key">${esc(await CX.fingerprint(a.pub))}</div>
        <div class="row" style="margin-top:10px"><button data-acc-pw="${i}">Change password</button><button data-acc-two="${i}">${a.state?.two_step ? '🔐 Two-step sign-in: on' : '🔐 Turn on two-step sign-in'}</button></div></div>`;
    }
    h += `<button class="primary" data-x="add">Sign in to another server</button>`;
    sec.innerHTML = h;
    sec.querySelectorAll('[data-acc-out]').forEach((b) => (b.onclick = async () => { const a = accounts[+b.dataset.accOut]; if (!confirm('Sign out of ' + a.addr + '? You can sign in again with your password.')) return; try { await a.api('POST', '/api/logout'); } catch (e) {} removeAccount(a); closeModal(); }));
    sec.querySelectorAll('[data-acc-dn]').forEach((b) => (b.onclick = async () => { const i = +b.dataset.accDn; try { await accounts[i].api('PATCH', '/api/me', { display: $('#dn-' + i).value }); accounts[i].load(); toast('Saved'); } catch (e) { toast(e.message, true); } }));
    sec.querySelectorAll('[data-acc-pw]').forEach((b) => (b.onclick = () => changePassword(accounts[+b.dataset.accPw])));
    sec.querySelectorAll('[data-acc-two]').forEach((b) => (b.onclick = () => twoStepDialog(accounts[+b.dataset.accTwo])));
    $('[data-x=add]', sec).onclick = () => { closeModal(); adding = true; render(); };
  } else if (section === 'audio') {
    const p = AudioPrefs.get();
    let devs = [];
    try { devs = await navigator.mediaDevices.enumerateDevices(); } catch (e) {}
    const ins = devs.filter((d) => d.kind === 'audioinput'), outs = devs.filter((d) => d.kind === 'audiooutput');
    const opt = (list, cur) => `<option value="default">System default</option>` + list.filter((d) => d.deviceId !== 'default').map((d) => `<option value="${esc(d.deviceId)}" ${d.deviceId === cur ? 'selected' : ''}>${esc(d.label || 'Device ' + d.deviceId.slice(0, 6))}</option>`).join('');
    sec.innerHTML = `<label>Microphone</label><select id="a-in">${opt(ins, p.input)}</select>
      <label>Speakers / headphones</label><select id="a-out">${opt(outs, p.output)}</select>${Local.info && Local.info.os === 'macos' && !outs.length ? '<div class="small faint">On a Mac, choose them in the system settings under Sound.</div>' : ''}
      <label>Microphone volume <b id="a-gv">${Math.round(p.inputGain * 100)}%</b></label><input type="range" id="a-gain" min="0" max="300" step="5" value="${Math.round(p.inputGain * 100)}" style="width:100%">
      <label>Talking in calls</label><select id="a-mode"><option value="voice" ${p.mode !== 'ptt' ? 'selected' : ''}>Voice activity: the mic turns on when you speak</option><option value="ptt" ${p.mode === 'ptt' ? 'selected' : ''}>Push to talk: the mic is on only while you hold a key</option></select>
      <div class="row" id="a-pttrow" style="margin-top:8px;${p.mode === 'ptt' ? '' : 'display:none'}"><span>Push-to-talk key: <b id="a-pttkey">${esc(p.ptt.label)}</b></span><button id="a-pttset">Change key</button></div>
      <p class="small dim" id="a-pttnote" style="${p.mode === 'ptt' ? '' : 'display:none'}">${Local.app && Local.info && Local.info.global_ptt ? 'The key works even while another window is in front.' : Android ? 'Hold the “Hold to talk” button in a call.' : 'The key works while comms is the window in front; in a call you can also hold the “Hold to talk” button.'}</p>
      <label class="check" style="margin-top:14px"><input type="checkbox" id="a-ns" ${p.noiseSuppression ? 'checked' : ''}> Noise suppression (fans, keyboards, hum)</label>
      <label class="check"><input type="checkbox" id="a-ec" ${p.echoCancellation ? 'checked' : ''}> Echo cancellation</label>
      <label class="check"><input type="checkbox" id="a-agc" ${p.autoGain ? 'checked' : ''}> Automatic volume</label>
      <label class="check"><input type="checkbox" id="a-gate" ${p.gateOn ? 'checked' : ''}> Only send sound above this level (noise gate): <b id="a-thv">${p.gate} dB</b></label>
      <input type="range" id="a-thr" min="-90" max="-20" value="${p.gate}" style="width:100%">
      <div class="meter" style="margin-top:6px"><div id="a-lvl"></div><span class="thr" id="a-thrmark" style="left:${(p.gate + 90) / 70 * 100}%"></span></div>
      <div class="row" style="margin-top:12px"><button id="a-test">Test microphone</button><label class="check" style="margin:0"><input type="checkbox" id="a-hear"> Hear myself</label></div>
      <div class="small dim" id="a-testinfo" style="margin-top:6px"></div>
      <p class="small dim" style="margin-top:14px">Each person in a call has their own volume (up to 400%), noise filter and output device: open the 🔊 button on their tile, or right-click them in the room list.</p>`;
    // The browser shares one microphone between a call and the test, so they reopen in order:
    // the test lets go, the call reopens with the new settings, then the test starts again.
    const apply = async () => {
      const testing = !!micTest;
      if (testing) { micTest.stop(); micTest = null; }
      if (Voice.call) { await new Promise((r) => setTimeout(r, 150)); await Voice.call.openMic(); }
      if (testing) startTest();
    };
    $('#a-in').onchange = (e) => { AudioPrefs.set({ input: e.target.value }); apply(); };
    $('#a-out').onchange = (e) => { AudioPrefs.set({ output: e.target.value }); if (Voice.call) { if (Voice.call.ctx.setSinkId) Voice.call.ctx.setSinkId(e.target.value === 'default' ? '' : e.target.value).catch(() => {}); for (const pp of Voice.call.peers.values()) Voice.call.applyUser(pp); } };
    $('#a-gain').oninput = (e) => { AudioPrefs.set({ inputGain: e.target.value / 100 }); $('#a-gv').textContent = e.target.value + '%'; if (Voice.call && Voice.call.inGain) Voice.call.inGain.gain.value = e.target.value / 100; };
    for (const [id, key] of [['a-ns', 'noiseSuppression'], ['a-ec', 'echoCancellation'], ['a-agc', 'autoGain'], ['a-gate', 'gateOn']]) $('#' + id).onchange = (e) => { AudioPrefs.set({ [key]: e.target.checked }); if (key !== 'gateOn') apply(); };
    const pttUi = () => { const on = AudioPrefs.get().mode === 'ptt'; $('#a-pttrow').style.display = on ? '' : 'none'; $('#a-pttnote').style.display = on ? '' : 'none'; };
    $('#a-mode').onchange = (e) => { AudioPrefs.set({ mode: e.target.value }); pttUi(); if (Voice.call) Voice.call.setPtt(false); syncPtt(); const b = $('.callbar'); if (b) b.outerHTML = callBar(); };
    $('#a-pttset').onclick = (e) => {
      e.target.textContent = 'Press a key or mouse side button… (Esc cancels)';
      capturePttKey((k) => { if (k) { AudioPrefs.set({ ptt: k }); $('#a-pttkey').textContent = k.label; syncPtt(); const b = $('.callbar'); if (b) b.outerHTML = callBar(); } e.target.textContent = 'Change key'; });
    };
    $('#a-thr').oninput = (e) => { AudioPrefs.set({ gate: +e.target.value }); $('#a-thv').textContent = e.target.value + ' dB'; $('#a-thrmark').style.left = ((+e.target.value + 90) / 70 * 100) + '%'; };
    // The test restarts whenever a setting changes, so what you hear is what the setting does.
    const startTest = async () => {
      const old = micTest; micTest = new MicTest();
      if (old) { old.stop(); await new Promise((r) => setTimeout(r, 150)); }
      const hear = $('#a-hear').checked;
      try {
        await micTest.start((db) => { const el = $('#a-lvl'); if (el) el.style.width = Math.max(0, Math.min(100, (db + 90) / 70 * 100)) + '%'; }, hear);
        $('#a-test').textContent = 'Stop test';
        const st = micTest.settings || {}, onOff = (v) => (v === true ? 'on' : v === false ? 'off' : '?');
        $('#a-testinfo').textContent = `Testing: noise suppression ${onOff(st.noiseSuppression)}, echo cancellation ${onOff(st.echoCancellation)}${hear ? ' (always off while you hear yourself)' : ''}, automatic volume ${onOff(st.autoGainControl)}${st.sampleRate ? ` · ${st.sampleRate / 1000} kHz` : ''}.${hear ? ' Use headphones, or your speakers will feed back into the mic.' : ''}`;
      } catch (e) { toast('Microphone: ' + e.message, true); micTest = null; $('#a-test').textContent = 'Test microphone'; }
    };
    const stopTest = () => { if (micTest) micTest.stop(); micTest = null; $('#a-test').textContent = 'Test microphone'; $('#a-lvl').style.width = 0; $('#a-testinfo').textContent = ''; };
    const retest = () => { if (micTest) startTest(); };
    $('#a-test').onclick = () => (micTest ? stopTest() : startTest());
    $('#a-hear').onchange = retest;
    $('#a-out').addEventListener('change', retest);
    $('#a-gain').addEventListener('input', (e) => { if (micTest && micTest.gain) micTest.gain.gain.value = e.target.value / 100; });
    if (Local.app && Local.info && Local.info.overlay) {
      const o = overlayPrefs();
      const div = document.createElement('div');
      div.innerHTML = `<h4 style="margin:18px 0 4px">Game overlay</h4>
        <p class="small dim" style="margin:0 0 6px">A small window on top of your game while you're in a call: who's in it, who's talking, and buttons to mute and deafen. Drag it by its top bar to anywhere on the screen; it stays where you leave it. It shows over games in borderless or windowed mode (not exclusive full screen).</p>
        <label class="check"><input type="checkbox" id="ov-on" ${o.on ? 'checked' : ''}> Show the game overlay during calls</label>
        <label class="check"><input type="checkbox" id="ov-small" ${o.only_talking ? 'checked' : ''}> Only show who's talking (everything shows when the mouse is over it)</label>
        <label>How solid it looks: <span id="ov-op-v">${o.opacity}%</span></label><input type="range" id="ov-op" min="20" max="100" step="5" value="${o.opacity}">
        <div class="row" style="margin-top:8px"><button id="ov-reset">Put it back in the corner</button></div>`;
      sec.appendChild(div);
      const save = (p) => { store.set('overlay', { ...overlayPrefs(), ...p }); Overlay.last = ''; overlaySync(); };
      $('#ov-on').onchange = (e) => save({ on: e.target.checked });
      $('#ov-small').onchange = (e) => save({ only_talking: e.target.checked });
      $('#ov-op').oninput = (e) => { $('#ov-op-v').textContent = e.target.value + '%'; save({ opacity: +e.target.value }); };
      $('#ov-reset').onclick = () => { localPost('/local/overlay/show', { reset: true }).catch(() => {}); toast('The overlay is back in the top right corner'); };
    }
  } else if (section === 'stream') {
    const p = AudioPrefs.get();
    sec.innerHTML = `<p>Screen sharing is free at every quality. Streams go straight from you to each person watching, so the quality depends on your upload speed.</p>
      <label>Default quality</label><select id="s-q">${Object.entries(QUALITY).map(([k, v]) => `<option value="${k}" ${k === p.quality ? 'selected' : ''}>${v.h === 2160 ? '4K' : v.h + 'p'} · ${v.fps} fps (about ${(v.kbps / 1000).toFixed(0)} Mbit/s per viewer)</option>`).join('')}</select>
      <label class="check" style="margin-top:12px"><input type="checkbox" id="s-a" ${p.shareAudio ? 'checked' : ''}> Include sound by default</label>
      <p class="small dim">Voice is sent with Opus at up to 128 kbit/s, stream sound at up to 192 kbit/s.</p>
      <label class="check" style="margin-top:12px"><input type="checkbox" id="s-rp" ${Replay.on() ? 'checked' : ''}> Instant replay: keep the last 30 seconds of a shared screen</label>
      <p class="small dim">While a screen is shared in a call, this device keeps recording it, so ⏺ Replay can make a clip of what just happened. It stays on this device until you send it, and uses some processing power.</p>`;
    $('#s-rp').onchange = (e) => { store.set('replay', e.target.checked); if (!e.target.checked) Replay.stopAll(); };
    $('#s-q').onchange = (e) => AudioPrefs.set({ quality: e.target.value });
    $('#s-a').onchange = (e) => AudioPrefs.set({ shareAudio: e.target.checked });
  } else if (section === 'look') {
    Theme.editor(sec);
  } else if (section === 'profile') {
    profileSettings(sec);
  } else if (section === 'chat') {
    chatSettings(sec);
  } else if (section === 'bots') {
    botsSettings(sec);
  } else if (section === 'sounds') {
    const ck = (id, key, label, def = true) => `<label class="check"><input type="checkbox" id="${id}" data-key="${key}" ${store.get(key, def) ? 'checked' : ''}> ${label}</label>`;
    sec.innerHTML = `${ck('s-on', 'sounds', 'Play sounds')}
      <label>Sound volume</label><div class="row"><input type="range" id="s-vol" min="5" max="100" value="${store.get('soundVolume', 60)}" class="grow"><button id="s-try">▶ Try</button></div>
      ${ck('s-call', 'soundCalls', 'When people join or leave a call')}${ck('s-mute', 'soundMute', 'When you mute or unmute')}${ck('s-msg', 'soundMessages', 'For new messages (mentions always sound)')}
      <hr>${ck('s-all', 'notifyAll', 'Notify me about every message in every room, not only mentions and private chats', false)}
      <label>Show me as Away after</label><select id="s-away">${[[0, 'Never'], [5, '5 minutes'], [10, '10 minutes'], [15, '15 minutes'], [30, '30 minutes'], [60, '1 hour']].map(([v, l]) => `<option value="${v}" ${+store.get('awayMinutes', 10) === v ? 'selected' : ''}>${l} without using comms</option>`).join('')}</select>
      <p class="small dim">Do not disturb (click your name at the bottom left) silences notifications and message sounds. Muted rooms, groups and chats stay quiet, but mentions of you still show.</p>`;
    sec.querySelectorAll('input[type=checkbox][data-key]').forEach((c) => (c.onchange = () => store.set(c.dataset.key, c.checked)));
    $('#s-vol').oninput = (e) => store.set('soundVolume', +e.target.value);
    $('#s-vol').onchange = () => sfx('mention');
    $('#s-try').onclick = () => { const k = ['join', 'leave', 'mute', 'unmute', 'message', 'mention']; sfx(k[(Sfx.count || 0) % k.length]); };
    $('#s-away').onchange = (e) => store.set('awayMinutes', +e.target.value);
    phoneAlertsSettings(sec);
  } else if (section === 'host') {
    const i = (await localInfo()).hosting;
    sec.innerHTML = `<p>Run a comms host on this computer for your friends. People on your network can use it right away; for the internet, forward TCP port <b>${i.port}</b> (and UDP 3478 and 3479 for calls) on your router, or run the host on an always-on server instead (see the README).</p>
      <label class="check"><input type="checkbox" id="h-on" ${i.on ? 'checked' : ''}> Host a server on this computer</label>
      <label>Name</label><input id="h-name" value="${esc(i.name || '')}" placeholder="comms">
      <label>Port</label><input id="h-port" type="number" value="${i.port}">
      <label>Address people use (leave empty for this computer's network address ${esc(i.lan_ip || '')})</label><input id="h-addr" value="${esc(i.address || '')}" placeholder="chat.example.com">
      <details class="storage" ${i.storage.files_dir || i.storage.s3_bucket ? 'open' : ''}><summary>Where files are kept</summary>
        <p class="small dim">By default uploads stay in comms' own folder on this computer. You can keep them in another folder (a NAS share or a bigger drive), or in an S3-compatible bucket (Amazon S3, Cloudflare R2, Backblaze B2, MinIO on a NAS). With a bucket, people download files straight from it, so this computer's internet connection isn't used for them.</p>
        <label>Folder for files (optional)</label><input id="st-dir" value="${esc(i.storage.files_dir || '')}" placeholder="\\nas\comms or D:\comms-files">
        <label>Bucket address (optional)</label><input id="st-end" value="${esc(i.storage.s3_endpoint || '')}" placeholder="https://<account>.r2.cloudflarestorage.com">
        <div class="grid2"><div><label>Bucket name</label><input id="st-bucket" value="${esc(i.storage.s3_bucket || '')}"></div><div><label>Region</label><input id="st-region" value="${esc(i.storage.s3_region || '')}" placeholder="auto or us-east-1"></div>
        <div><label>Access key</label><input id="st-key" value="${esc(i.storage.s3_key || '')}" autocomplete="off"></div><div><label>Secret ${i.storage.s3_secret_set ? '(saved; leave empty to keep it)' : ''}</label><input id="st-secret" type="password" autocomplete="new-password"></div></div>
        <label>Public address of the files (optional, for a public bucket or a CDN)</label><input id="st-public" value="${esc(i.storage.s3_public_url || '')}" placeholder="https://files.example.com">
        <label class="check"><input type="checkbox" id="st-vh" ${i.storage.s3_virtual_host ? 'checked' : ''}> Use bucket-name.address links (virtual-hosted style)</label>
        <p class="small dim">For files in private conversations and 3D models the bucket must allow reading from other sites (a CORS rule allowing GET from any origin). Keys stay on this computer.</p>
        <div class="row"><button id="st-check">Test storage</button><span id="st-res" class="small"></span></div></details>
      <div class="row" style="margin-top:12px"><button class="primary" id="h-save">Apply</button></div>
      <div id="h-status" style="margin-top:12px">${i.running ? `Running at <b class="mono">${esc(i.url)}</b> <button id="h-join">Sign in to it</button>` : i.error ? `<span style="color:var(--danger)">${esc(i.error)}</span>` : 'Not running.'}</div>`;
    const storage = () => ({ files_dir: $('#st-dir').value, s3_endpoint: $('#st-end').value, s3_bucket: $('#st-bucket').value, s3_region: $('#st-region').value, s3_key: $('#st-key').value, s3_secret: $('#st-secret').value, s3_public_url: $('#st-public').value, s3_virtual_host: $('#st-vh').checked });
    $('#st-check').onclick = async () => { $('#st-res').textContent = 'Testing…'; const r = await localPost('/local/storage-check', storage()); $('#st-res').textContent = r.text; $('#st-res').style.color = r.ok ? 'var(--ok)' : 'var(--danger)'; };
    $('#h-save').onclick = async () => { await localPost('/local/hosting', { on: $('#h-on').checked, name: $('#h-name').value, port: +$('#h-port').value, address: $('#h-addr').value, storage: storage() }); settingsDialog('host'); };
    const j = $('#h-join'); if (j) j.onclick = () => { closeModal(); adding = true; authHost = i.url; render(); };
  } else if (section === 'update' && Android) {
    sec.innerHTML = `<p>comms ${esc(Android.version())} for Android</p><button id="u-check" class="primary">Check for updates</button><p class="small dim">Updates come from the comms releases page on GitHub, are checked against their checksum and installed by Android.</p>`;
    $('#u-check').onclick = () => Android.checkUpdates();
  } else if (section === 'usage') {
    hostUsage(sec);
  } else if (section === 'update') {
    sec.innerHTML = `<p>comms ${esc(Local.info.version)}</p><button id="u-check" class="primary">Check for updates</button><div id="u-res" style="margin-top:12px"></div>`;
    $('#u-check').onclick = async () => {
      $('#u-res').textContent = 'Checking…';
      const r = await (await fetch('/local/update')).json();
      if (r.error) { $('#u-res').textContent = r.error; return; }
      if (!r.newer) { $('#u-res').textContent = r.latest ? `You have the newest version (${r.current}).` : r.notes || 'No releases yet.'; return; }
      $('#u-res').innerHTML = `<b>Version ${esc(r.latest)} is available.</b><pre class="small" style="white-space:pre-wrap">${esc(r.notes)}</pre><button class="primary" id="u-go">Install and restart</button>`;
      $('#u-go').onclick = async () => { const x = await localPost('/local/update'); if (x.error) toast(x.error, true); else $('#u-res').textContent = 'Installing… comms will restart.'; };
    };
  } else if (section === 'privacy') {
    sec.innerHTML = `<h3>Who can find you</h3>${accounts.map((a, i) => `<label class="check"><input type="checkbox" data-listed="${i}" ${a.state && a.state.listed === false ? '' : 'checked'}> <span>Show me in <b>Friends → Online</b> to everyone on ${esc(a.host)} while I'm on, so people can ask to be friends or invite me to groups</span></label>`).join('')}
      <p class="small dim">Friends and people in your groups still see when you're on. To hide from everyone, set your status to Invisible.</p>
      <h3>No tracking. No ads. No data sales.</h3><ul>
      <li>comms has no analytics, no trackers and makes no requests to anyone but the hosts you sign in to (and GitHub, only when you check for updates).</li>
      <li>Private conversations (✉) are end-to-end encrypted on your device. The host stores sealed messages it cannot open, including files.</li>
      <li>Calls and screen shares go straight between the people in them, encrypted by WebRTC. The host only helps the call connect.</li>
      <li>Your password never leaves your device: the host receives a key derived from it, and your encryption key is stored on the host sealed with a second key it never sees.</li>
      <li>Messages in a group's rooms are readable by the server, like a forum, so it can show history to new members. Use a private conversation for anything personal.</li>
      <li>Anyone can run their own host and still talk to people on other hosts.</li></ul>`;
    sec.querySelectorAll('[data-listed]').forEach((cb) => (cb.onchange = async () => {
      const a = accounts[+cb.dataset.listed];
      try { await a.api('PATCH', '/api/me', { listed: cb.checked }); a.state.listed = cb.checked; toast(cb.checked ? `People on ${a.host} can find you in Online` : `You're hidden from Online on ${a.host}`); } catch (e) { cb.checked = !cb.checked; toast(e.message, true); }
    }));
  } else if (section === 'changes') {
    sec.innerHTML = '<div class="dim">Loading…</div>';
    Changes.load().then((list) => { sec.innerHTML = `<p>Everything each version of comms added or fixed, newest first.</p>${changesHtml(list, appVersion())}`; });
  } else if (section === 'about') {
    sec.innerHTML = `<h3><img src="icon.svg" style="width:26px;vertical-align:middle"> comms ${esc(Local.info ? Local.info.version : Android ? Android.version() : '')}</h3><p>Chat, voice and screen sharing among friends, on hosts anyone can run. Free, with no paid tiers.</p>
      <p><a href="https://devliquid.github.io/games/#apps" data-ext target="_blank" rel="noopener" class="about-site">link</a> <span class="dim">· More free apps, get them from our website</span></p>
      <div class="free-note"><b>comms is free software for everyone.</b> It may be shared for free, but never sold or bundled with anything that is sold. <b>If you paid for comms, you were cheated:</b> ask the seller for your money back, and get it free from the link above.
        <div class="row" style="gap:8px;margin-top:8px"><button class="small" data-act="show-text" data-f="license.txt" data-t="The comms license">📜 License</button><button class="small" data-act="show-text" data-f="notices.txt" data-t="Parts made by others">🧩 Parts made by others</button></div></div>
      <p><a href="https://github.com/devliquid/comms-releases/releases/latest/download/comms-manual.pdf" data-ext target="_blank" rel="noopener">📖 User manual (PDF)</a>: everything comms does, step by step, with pictures.</p>
      <p class="small dim">Hosts: ${accounts.map((a) => esc(a.host) + ' (' + esc(a.info.version || '?') + ')').join(', ')}</p>`;
  }
}

// a text file that comes with comms (its license, the parts made by others), shown in a box
async function showText(file, title) {
  const m = modal(`<h3>${esc(title)}</h3><pre class="text-file">Loading…</pre><div class="actions"><button class="primary" data-x="ok">Close</button></div>`);
  m.classList.add('wide');
  m.querySelector('[data-x=ok]').onclick = closeModal;
  try { const t = await (await fetch(file)).text(); const pre = m.querySelector('pre'); if (pre) pre.textContent = t; }
  catch (e) { const pre = m.querySelector('pre'); if (pre) pre.textContent = 'Could not open it: ' + e.message; }
}

async function changePassword(a) {
  const m = modal(`<h3>Change password for ${esc(a.addr)}</h3><label>Current password</label><input type="password" id="pw-old"><label>New password (at least 8 characters)</label><input type="password" id="pw-new"><label>New password again</label><input type="password" id="pw-new2"><div class="err" id="pw-err"></div><div class="actions"><button data-x="c">Cancel</button><button class="primary" data-x="ok">Change</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=ok]').onclick = async () => {
    const o = $('#pw-old').value, n = $('#pw-new').value;
    if (n.length < 8) { $('#pw-err').textContent = 'Use at least 8 characters.'; return; }
    if (n !== $('#pw-new2').value) { $('#pw-err').textContent = 'The new passwords do not match.'; return; }
    $('#pw-err').textContent = 'Working…';
    try {
      const ok = await CX.passwordKeys(o, a.name), nk = await CX.passwordKeys(n, a.name);
      await a.api('PATCH', '/api/me', { old_auth_key: ok.authKey, auth_key: nk.authKey, key_backup: await CX.sealBackup(nk.sealKey, a.priv) });
      closeModal(); toast('Password changed');
    } catch (e) { $('#pw-err').textContent = e.message; }
  };
}

function removeAccount(a) {
  if (Voice.call && Voice.call.acc === a) leaveCall();
  a.close();
  accounts = accounts.filter((x) => x !== a);
  saveAccounts();
  view.acc = 0; view.kind = 'home';
  adding = accounts.length === 0;
  render();
}

// ---------- sign in / create account ----------
// Same rule as the host: 2-32 characters, a-z, 0-9, dot, dash, underscore. Returns a message or ''.
function checkName(name) {
  const bad = [...new Set([...name].filter((c) => !/[a-z0-9._-]/.test(c)))];
  if (bad.length) {
    const shown = bad.map((c) => (c === ' ' ? 'spaces' : /\s/.test(c) ? 'tabs or line breaks' : '"' + c + '"')).join(', ');
    return `The Name box can't contain ${shown}. Use only letters a–z, digits, and . - _ (for example ann_85). Your display name can have anything.`;
  }
  if (name.length < 2) return 'The name needs at least 2 characters.';
  if (name.length > 32) return `The name can be at most 32 characters (yours has ${name.length}).`;
  return '';
}

// The first screen: someone with an invite, someone new, or someone with an account already.
let authMode = accounts.length || store.get('signin', {}).name ? 'in' : 'invite', authHost = null, authName = null;
// The sign-in box remembers the host and name you last used (as you type them), and the
// password too when "Remember password" is ticked. Passwords stay on this device only.
const loginKey = (host, name) => { try { return hostUrl(host.trim()) + '|' + name.trim().toLowerCase(); } catch (e) { return ''; } };
const savedPassword = (host, name) => (store.get('passwords', {})[loginKey(host, name)] || '');
function keepPassword(host, name, pw) {
  const all = store.get('passwords', {}), k = loginKey(host, name); if (!k) return;
  if (pw) all[k] = pw; else delete all[k];
  store.set('passwords', all);
}
let authShown = null; // what the sign-in form on screen was drawn for (see render)
const authKey = () => JSON.stringify([authMode, authHost, authName]);
function renderAuth(root) {
  authShown = authKey();
  // what was typed so far stays when the form is drawn again (switching between the three choices)
  const typed = {};
  for (const id of ['au-name', 'au-display', 'au-pw', 'au-pw2']) { const el = $('#' + id, root); if (el && el.value && (el.dataset.typed || el.value !== el.defaultValue)) typed[id] = el.value; }
  const last = store.get('signin', {});
  // the app (Windows, Mac, Linux, Android) offers the public comms host; in a browser it is the host serving the page
  const defHost = authHost || last.host || store.get('lastHost', '') || (Local.app || Android ? PUBLIC_HOST : location.host);
  const defName = authMode === 'in' ? (authName || last.name || '') : '';
  const defPw = authMode === 'in' && defName ? savedPassword(defHost, defName) : '';
  const isUp = authMode !== 'in';
  const invText = pendingInvite ? (pendingInvite.url ? pendingInvite.url + '/#join=' + pendingInvite.code : pendingInvite.code) : '';
  const choice = (mode, big, title, sub) => `<button class="choice ${authMode === mode ? 'on' : ''}" data-mode="${mode}"><span class="big">${big}</span><span><b>${title}</b><span>${sub}</span></span></button>`;
  root.innerHTML = `<div class="auth"><div class="card"><h1><img src="icon.svg" alt="">comms</h1><div class="dim">Chat, talk and share your screen with your people. Free, no ads, private by default.</div>
    ${!accounts.length && store.get('oldAccounts', []).length ? '<div class="warnbox small" id="au-moved">comms moved to a new server. Accounts from the old one don\'t work here: make a new account, or sign in if you already have one on the new server.</div>' : ''}
    <div class="choices">${choice('invite', '🔗', 'A friend sent me an invite', 'Paste it, and you land right in their group.')}${choice('up', '✨', "I'm new and starting something", 'Make an account, then a group for your people.')}${choice('in', '👤', 'I already have an account', 'Sign in.')}</div>
    ${authMode === 'invite' ? `<label>Invite link</label><input id="au-invite" value="${esc(invText)}" placeholder="https://…/#join=… (or just the code)" spellcheck="false"><div class="small faint" id="au-invinfo"></div>` : authMode === 'in' && pendingInvite ? '<div class="small ok-t" style="margin-top:10px">🔗 You join the group from your invite right after signing in.</div>' : ''}
    <label>${isUp ? 'Choose a sign-in name' : 'Your sign-in name'}</label><input id="au-name" value="${esc(defName)}" autocomplete="username" autocapitalize="none" spellcheck="false" placeholder="${isUp ? 'e.g. ann_85' : 'your-name'}">
    ${isUp ? '<div class="small faint">2–32 letters a–z, digits, and . - _ only (no spaces or @). The name others see can be anything.</div>' : ''}
    ${isUp ? '<label>Name others see</label><input id="au-display" placeholder="Anything, like Ann or Captain Ann">' : ''}
    <label>Password</label><input id="au-pw" type="password" value="${esc(defPw)}" autocomplete="${isUp ? 'new-password' : 'current-password'}">
    ${isUp ? '<label>Password again</label><input id="au-pw2" type="password" autocomplete="new-password"><div class="warnbox small">Your password also locks your private chats. If you forget it, nobody can open your old private chats, not even us.</div>' : ''}
    <label class="check" style="margin-top:10px"><input type="checkbox" id="au-remember" ${defPw || last.remember ? 'checked' : ''}> Remember password on this device</label>
    <details class="srv"><summary>Server: <b id="au-srv">${esc(String(defHost).replace(/^https?:\/\//, ''))}</b> <span class="faint">(change)</span></summary>
      <label>Server address</label><input id="au-host" value="${esc(defHost)}" placeholder="chat.example.com or 192.168.1.5:8740"><div class="small faint" id="au-hostinfo"></div>
      ${Local.app ? '<div class="small faint" style="margin-top:8px">No server yet? Turn on hosting in Settings after signing in to one, or <a href="#" id="au-self">run one on this computer</a>.</div>' : ''}</details>
    <div class="err" id="au-err"></div><div class="row" style="margin-top:10px"><button class="primary grow" id="au-go">${authMode === 'invite' ? 'Make my account and join' : isUp ? 'Make my account' : pendingInvite ? 'Sign in and join' : 'Sign in'}</button>${accounts.length ? '<button id="au-cancel">Cancel</button>' : ''}</div></div></div>`;
  root.querySelectorAll('[data-mode]').forEach((b) => (b.onclick = () => { authMode = b.dataset.mode; authHost = $('#au-host').value; renderAuth(root); }));
  for (const id in typed) { const el = $('#' + id); if (el) { el.value = typed[id]; el.dataset.typed = '1'; } }
  const hostInput = $('#au-host');
  // Host and name are kept as they are typed; a saved password fills in for the matching pair.
  let filled = defPw;
  const keepTyped = () => {
    const cur = store.get('signin', {});
    store.set('signin', Object.assign(cur, { host: hostInput.value.trim() }, authMode === 'in' ? { name: $('#au-name').value.trim() } : {}));
    const sv = $('#au-srv'); if (sv) sv.textContent = hostInput.value.trim().replace(/^https?:\/\//, '');
    const pwBox = $('#au-pw'), pw = authMode === 'in' ? savedPassword(hostInput.value, $('#au-name').value) : '';
    if (pw) { pwBox.value = pw; filled = pw; $('#au-remember').checked = true; }
    else if (filled && pwBox.value === filled) { pwBox.value = ''; filled = ''; }
  };
  hostInput.addEventListener('input', keepTyped);
  $('#au-name').addEventListener('input', keepTyped);
  $('#au-remember').onchange = (e) => {
    store.set('signin', Object.assign(store.get('signin', {}), { remember: e.target.checked }));
    if (!e.target.checked) keepPassword(hostInput.value, $('#au-name').value, ''); // unticking forgets it straight away
  };
  const probe = async () => {
    const h = hostInput.value.trim(); if (!h) return;
    // the sign-in box may be gone by the time the host answers (signed in already)
    const info = (t) => { const el = $('#au-hostinfo'); if (el) el.textContent = t; };
    try { const i = await (await fetch(hostUrl(h) + '/api/info')).json(); info(`✓ ${i.name} · comms ${i.version} · files up to ${fmtSize(i.max_upload || 524288000)}${i.registration ? '' : ' · not taking new accounts'}`); return i; }
    catch (e) { info('✗ No comms host answers there'); return null; }
  };
  hostInput.onchange = probe; if (hostInput.value) probe();
  const invBox = $('#au-invite');
  if (invBox) {
    const useInvite = () => {
      const v = parseInvite(invBox.value), info = $('#au-invinfo');
      if (!v) { pendingInvite = null; info.textContent = invBox.value.trim() ? "That doesn't look like an invite link. It looks like https://…/#join=…" : 'No invite? Pick "I\'m new" above.'; return; }
      pendingInvite = v;
      if (v.url) { hostInput.value = v.url; keepTyped(); probe(); info.textContent = '✓ An invite to a group on ' + v.url.replace(/^https?:\/\//, ''); }
      else info.textContent = '✓ An invite code. Check the server under Server is the right one.';
    };
    invBox.oninput = useInvite; useInvite();
  }
  const c = $('#au-cancel'); if (c) c.onclick = () => { adding = false; render(); };
  const self = $('#au-self'); if (self) self.onclick = async (e) => {
    e.preventDefault();
    const i = await localPost('/local/hosting', { on: true });
    if (i.hosting.running) { hostInput.value = i.hosting.url; authMode = 'up'; authHost = i.hosting.url; renderAuth(root); toast('Hosting on ' + i.hosting.url + '. Create your account on it.'); }
    else toast(i.hosting.error || 'Could not start hosting', true);
  };
  const go = async () => {
    const err = $('#au-err');
    // Invisible characters (from copying and pasting) are dropped; then the name is checked here,
    // so the message can say exactly what is wrong with it.
    const nameBox = $('#au-name');
    nameBox.value = nameBox.value.replace(/[\p{Cf}]/gu, '').trim();
    const host = hostInput.value.trim(), name = nameBox.value.toLowerCase(), pw = $('#au-pw').value;
    if (!host || !name || !pw) { err.textContent = !host ? 'Fill in the server address (under Server).' : 'Fill in your name and password.'; return; }
    const nameProblem = checkName(name);
    if (nameProblem) { err.textContent = nameProblem; nameBox.focus(); nameBox.select(); return; }
    if (isUp && pw.length < 8) { err.textContent = 'Use a password of at least 8 characters.'; return; }
    if (isUp && pw !== $('#au-pw2').value) { err.textContent = 'The passwords do not match.'; return; }
    err.textContent = 'Working…'; $('#au-go').disabled = true;
    try {
      const url = hostUrl(host);
      const info = await (await fetch(url + '/api/info')).json().catch(() => { throw new Error('No comms host answers at ' + url); });
      if (accounts.some((a) => a.host === info.host && a.name === name)) throw new Error('You are already signed in to that account.');
      const keys = await CX.passwordKeys(pw, name);
      let saved;
      if (isUp) {
        const id = await CX.newIdentity();
        const r = await fetch(url + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, display: $('#au-display').value, auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) }) });
        const v = await r.json(); if (!r.ok) throw new Error(v.error);
        saved = { url, host: info.host, token: v.token, name, addr: v.addr, priv: id.priv, pub: id.pub };
      } else {
        const codeBox = $('#au-code');
        const r = await fetch(url + '/api/login', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, auth_key: keys.authKey, code: codeBox ? codeBox.value : undefined }) });
        const v = await r.json(); if (!r.ok) throw new Error(v.error);
        if (v.two_step) {
          // the password was right; now the code from the authenticator app
          if (!codeBox) $('#au-err').insertAdjacentHTML('beforebegin', `<div id="au-code-box"><label>Code from your authenticator app</label><input id="au-code" inputmode="numeric" autocomplete="one-time-code" placeholder="123 456" maxlength="20"><div class="small faint">Lost your phone? Type one of your recovery codes instead.</div></div>`);
          err.textContent = codeBox ? 'Type the code.' : 'Two-step sign-in is on for this account.';
          $('#au-go').disabled = false; $('#au-code').focus();
          return;
        }
        const priv = await CX.openBackup(keys.sealKey, v.key_backup).catch(() => { throw new Error('Signed in, but your encryption key could not be unlocked.'); });
        const me = await (await fetch(url + '/api/me', { headers: { Authorization: 'Bearer ' + v.token } })).json();
        saved = { url, host: info.host, token: v.token, name, addr: v.addr, priv, pub: me.identity_pub };
      }
      store.set('lastHost', host);
      store.set('signin', { host, name, remember: $('#au-remember').checked });
      keepPassword(host, name, $('#au-remember').checked ? pw : '');
      authName = null;
      const old = accounts.findIndex((a) => a.signedOut && a.host === saved.host && a.name === saved.name);
      const acc = new Account(saved);
      if (old >= 0) { accounts[old].close(); accounts[old] = acc; } else accounts.push(acc);
      saveAccounts();
      adding = false; authHost = null;
      view.acc = accounts.indexOf(acc); view.kind = 'home';
      $('#root').innerHTML = '';
      await acc.start();
      render();
      if (pendingInvite) usePendingInvite();
    } catch (e) { err.textContent = e.message; $('#au-go').disabled = false; }
  };
  $('#au-go').onclick = go;
  root.querySelector('.card').addEventListener('keydown', (e) => { if (e.key === 'Enter') go(); });
}

// ---------- one click handler for everything ----------
document.addEventListener('click', async (e) => {
  const ext = e.target.closest('a[data-ext]');
  if (ext && Local.app) { e.preventDefault(); localPost('/local/open', { url: ext.href }); return; }
  const wl = e.target.closest('a[data-wiki]'); if (wl) { e.preventDefault(); go({ wikiSlug: wl.dataset.wiki, wikiEdit: false }); return; }
  const tapped = e.target.closest('.msg');
  if (tapped && isPhone() && !e.target.closest('[data-act], a, button, video, img')) { $$('.msg.tapped').forEach((m) => m !== tapped && m.classList.remove('tapped')); tapped.classList.toggle('tapped'); }
  const el = e.target.closest('[data-act]'); if (!el) return;
  const act = el.dataset.act, id = el.dataset.id;
  const acc = curAcc();
  switch (act) {
    case 'home': showMain(false); go({ kind: 'home', convId: null, friends: false, stage: false }); break;
    case 'who': showMain(true); go({ kind: 'home', convId: null, friends: false, stage: false }); break;
    case 'join-room': {
      const a = accounts[+el.dataset.acc]; const sp = a && a.space(+el.dataset.sp); const ch = sp && sp.channels.find((c) => c.id === +id); if (!ch) break;
      go({ acc: +el.dataset.acc, kind: 'space', spaceId: sp.id, tab: 'channels', channelId: (view.spaceId === sp.id && view.channelId) || (sp.channels.find((c) => c.kind === 'text') || {}).id || null, stage: false });
      showMain(true); joinCall(a, 'ch:' + ch.id, sp.name + ' / ' + ch.name); break;
    }
    case 'more-box': moreMenu(el); break;
    case 'invite-people': { const sp = acc.space(view.spaceId); if (sp) invitePeopleDialog(acc, sp); break; }
    case 'say-hi': { const t = $('textarea[data-draft="main"]'); if (t) { t.value = 'Hello everyone! 👋'; t.focus(); autoGrow(t); } break; }
    case 'space': {
      const a = +el.dataset.acc; const sp = accounts[a].space(+id);
      go({ acc: a, kind: 'space', spaceId: +id, channelId: (view.spaceId === +id && view.acc === a) ? view.channelId : null, tab: view.spaceId === +id ? view.tab : 'channels', stage: false });
      if (sp && !view.channelId) { const first = sp.channels.find((c) => c.kind === 'text'); if (first) go({ channelId: first.id }); }
      break;
    }
    case 'new-space': newSpaceDialog(); break;
    case 'add-account': adding = true; authMode = 'in'; render(); break;
    case 'settings': settingsDialog(); break;
    case 'whats-new': settingsDialog('changes'); break;
    case 'conv': showMain(true); go({ acc: +el.dataset.acc, kind: 'home', convId: id, stage: false }); break;
    case 'new-conv': newConvDialog(); break;
    case 'channel': showMain(true); go({ channelId: +id, stage: false }); break;
    case 'voice': {
      const sp = acc.space(view.spaceId); const ch = sp.channels.find((c) => c.id === +id);
      const here = new Set((acc.state.voice['ch:' + id] || []).map((u) => u.user_id));
      if (ch.user_limit && here.size >= ch.user_limit && !here.has(acc.state.user.id) && !can(sp, 'manage_channels', ch)) { toast(`${ch.name} is full (${ch.user_limit} of ${ch.user_limit} people).`, true); break; }
      showMain(true); joinCall(acc, 'ch:' + id, sp.name + ' / ' + ch.name); break;
    }
    case 'toggle': { e.stopPropagation(); const closed = store.get('closed', {}); const k = acc.host + ':' + id; closed[k] = !closed[k]; store.set('closed', closed); renderSide(); break; }
    case 'add-sub': e.stopPropagation(); channelDialog(acc, acc.space(view.spaceId), null, id ? +id : null); break;
    case 'edit-ch': { e.stopPropagation(); const sp = acc.space(view.spaceId); channelDialog(acc, sp, sp.channels.find((c) => c.id === +id)); break; }
    case 'tab': go({ tab: el.dataset.tab, wikiEdit: false, stage: false }); break;
    case 'space-menu': { const r = rectOf(el); spaceMenu(r.left, r.bottom + 4); break; }
    case 'help-toggle': e.preventDefault(); toggleHelp(el); break;
    case 'update-note': if (Android) Android.checkUpdates(); else { settingsDialog('update'); setTimeout(() => { const b = $('#u-check'); if (b) b.click(); }, 50); } break;
    case 'wiki-page': showMain(true); go({ wikiSlug: el.dataset.slug, wikiEdit: false }); break;
    case 'wiki-new': showMain(true); view.wikiSlug = null; go({ wikiEdit: true }); break;
    case 'wiki-edit': go({ wikiEdit: true }); break;
    case 'wiki-cancel': go({ wikiEdit: false }); break;
    case 'wiki-save': {
      const slug = ($('#wk-slug').value || $('#wk-title').value).toLowerCase().trim().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      try { await acc.api('PUT', `/api/spaces/${view.spaceId}/wiki/${slug}`, { title: $('#wk-title').value, body: $('#wk-body').value }); acc.wiki.delete(view.spaceId); view.wikiSlug = slug; view.wikiEdit = false; await loadWiki(acc, view.spaceId); } catch (err) { toast(err.message, true); }
      break;
    }
    case 'wiki-del': if (confirm('Delete this page?')) { await acc.api('DELETE', `/api/spaces/${view.spaceId}/wiki/${view.wikiSlug}`).catch((err) => toast(err.message, true)); view.wikiSlug = null; } break;
    case 'toggle-members': store.set('members', !store.get('members', !isPhone())); renderMain(); break;
    case 'm-back': if (view.thread) { view.thread = null; renderRight(); } else if (view.stage) { view.stage = false; renderMain(); afterNavigate(); } else showMain(false); break;
    case 'close-members': store.set('members', false); renderMain(); break;
    case 'member': { const r = rectOf(el); memberMenu(r.left - 230, r.top, +el.dataset.uid); break; }
    case 'thread': view.thread = +id; renderRight(); setTimeout(() => { const t = $('#right textarea'); if (t) t.focus(); }, 30); break;
    case 'close-thread': view.thread = null; renderRight(); break;
    case 'edit-msg': startEdit(id); break;
    case 'edit-save': e.preventDefault(); saveEdit(acc, id, $(`textarea.edit[data-id="${id}"]`)?.value); break;
    case 'edit-cancel': e.preventDefault(); view.editing = null; refreshMain(); break;
    case 'del-msg': if (confirm('Delete this message?')) { if (view.kind === 'home') sendControl(acc, { kind: 'delete', target: id }); else acc.api('DELETE', '/api/messages/' + id).catch((err) => toast(err.message, true)); } break;
    case 'react': toggleReaction(acc, id, el.dataset.emoji); break;
    case 'servers-refresh': loadServers(acc, view.spaceId); break;
    case 'server-add': serverDialog(acc, acc.space(view.spaceId)); break;
    case 'server-edit': { const g = acc.servers.get(view.spaceId).list.find((x) => x.id === +el.dataset.gid); if (g) serverDialog(acc, acc.space(view.spaceId), g); break; }
    case 'server-console': { const g = acc.servers.get(view.spaceId).list.find((x) => x.id === +el.dataset.gid); if (g) serverConsole(acc, g); break; }
    case 'server-copy': navigator.clipboard.writeText(el.dataset.addr).then(() => toast('Address copied'), () => toast(el.dataset.addr)); break;
    case 'server-jump': { showMain(true); const c = $(`.gsrv[data-gid="${el.dataset.gid}"]`); if (c) flash(c); break; }
    case 'watch-start': watchStartDialog(); break;
    case 'queue-add': watchStartDialog('queue'); break;
    case 'tg-menu': tgMenu(el); break;
    case 'show-text': showText(el.dataset.f, el.dataset.t); break;
    case 'tg-captions': captionsDialog(); break;
    case 'replay': { const k = el.closest('.vtile') && el.closest('.vtile').dataset.key; if (k && Replay.key !== k) { view.focus = k; Replay.tick(); } Replay.save(); break; }
    case 'queue-skip': if (Watch.state) queueSend({ op: 'next', n: Watch.state.n }); break;
    case 'queue-del': queueSend({ op: 'remove', k: +el.dataset.k }); break;
    case 'queue-up': queueSend({ op: 'move', k: +el.dataset.k, to: +el.dataset.k - 1 }); break;
    case 'watch-stop': watchSend(null); break;
    case 'watch-own': watchPickOwn(); break;
    case 'watch-unblock': Watch.blocked = false; watchSync(); renderWatch(); break;
    case 'new-event': newEventDialog(acc); break;
    case 'rsvp': rsvpClick(acc, +el.dataset.eid, el.dataset.a); break;
    case 'ready-op': readyOp(acc, +el.dataset.eid, el.dataset.op, el.dataset.a); break;
    case 'ev-ics': { const m = findMsg(acc, el.dataset.mid); if (m && m.event) downloadIcs(m); break; }
    case 'play-file': openPlayer(el.closest('.play-file')); break;
    case 'v3d-load': View3D.load(el.closest('.model3d')); break;
    case 'v3d-big': View3D.big(el.closest('.model3d')); break;
    case 'react-pick': { const r = rectOf(el); emojiPicker(r.left - 200, r.bottom + 4, (emo) => toggleReaction(acc, id, emo)); break; }
    case 'reply': startReply(acc, id); break;
    case 'cancel-reply': delete replying[el.dataset.c]; renderMain(); break;
    case 'jump': jumpTo(acc, id); break;
    case 'pin': togglePin(acc, id); break;
    case 'shelf': view.shelf = !view.shelf; renderMain(); break;
    case 'pins': view.panel = view.panel === 'pins' ? null : 'pins'; view.thread = null; renderMain(); break;
    case 'search': view.panel = view.panel === 'search' ? null : 'search'; view.thread = null; renderMain(); setTimeout(() => { const i = $('#search-q'); if (i) i.focus(); }, 30); break;
    case 'close-panel': view.panel = null; renderMain(); break;
    case 'search-hit': { const hit = Search.hits[+el.dataset.i]; if (hit) openHit(acc, hit); break; }
    case 'older': loadOlder(acc); break;
    case 'newest': acc.msgs.delete(view.channelId); acc.more.delete('after:' + view.channelId); afterNavigate(); break;
    case 'mute-ch': setMute(acc, 'ch:' + id, !isMuted(acc, 'ch:' + id)); break;
    case 'status-menu': { const r = rectOf(el); statusMenu(acc, r.left, r.top - 290); break; }
    case 'copy-msg': navigator.clipboard.writeText(el.dataset.text || ''); toast('Copied'); break;
    case 'send': if (Dict.state === 'rec' && Dict.stop) Dict.stop(); send(el.dataset.c); break;
    case 'dictate': toggleDictation(el.dataset.c); break;
    case 'attach': { const inp = document.createElement('input'); inp.type = 'file'; inp.multiple = true; inp.onchange = () => addFiles(el.dataset.c, inp.files); inp.click(); break; }
    case 'unattach': pending[el.dataset.c].splice(+el.dataset.i, 1); renderMain(); break;
    case 'view-text': viewText(el); break;
    case 'download': {
      if (Android) { androidSave(el); break; }
      try {
        let href = el.dataset.url;
        if (el.dataset.key) { el.textContent = 'Decrypting…'; href = await decryptedBlob(el.dataset.url, el.dataset.key, el.dataset.iv, el.dataset.type); el.textContent = 'Download'; }
        const a = document.createElement('a'); a.href = href; a.download = el.dataset.name; document.body.appendChild(a); a.click(); a.remove();
      } catch (err) { toast(err.message, true); el.textContent = 'Download'; }
      break;
    }
    case 'open-media': openPlayer(el); break;
    case 'safety': safetyDialog(); break;
    case 'call-conv': { const c = acc.conv(view.convId); const remote = c.members.filter((m) => !m.endsWith('@' + acc.host)); if (remote.length) toast('Calls reach people on ' + acc.host + ' only for now; ' + remote.join(', ') + ' will not hear the call.', true); joinCall(acc, 'conv:' + c.id, convTitle(acc, c)); break; }
    case 'conv-menu': { const r = rectOf(el); const cmu = isMuted(acc, 'conv:' + view.convId); menu(r.left - 180, r.bottom + 4, [{ label: '🔒 Safety numbers', fn: safetyDialog }, { label: cmu ? '🔔 Alerts from this chat back on' : '🔕 No alerts from this chat', fn: () => setMute(acc, 'conv:' + view.convId, !cmu) }, { label: 'Hide this chat', danger: true, fn: async () => { if (!confirm('Hide this conversation? It comes back if someone writes in it.')) return; await acc.api('DELETE', '/api/convs/' + view.convId); acc.state.convs = acc.state.convs.filter((c) => c.id !== view.convId); go({ convId: null }); } }]); break; }
    case 'stage-hand': { const c = Voice.call, pd = c && podiumOf(c); if (pd) c.acc.send({ t: 'stage_hand', room: c.room, up: !pd.hand }); break; }
    case 'stage-down': { const c = Voice.call; if (c) c.acc.send({ t: 'stage_speaker', room: c.room, user: c.acc.state.user.id, speaker: false }); break; }
    case 'stage-up': case 'stage-listen': { const c = Voice.call; if (c) c.acc.send({ t: 'stage_speaker', room: c.room, user: +el.dataset.uid, speaker: act === 'stage-up' }); break; }
    case 'sound-pad': soundPad(el); break;
    case 'mute': if (Voice.call) { Voice.call.setMute(!Voice.call.muted); sfx(Voice.call.muted ? 'mute' : 'unmute'); renderSide(); const b = $('.callbar'); if (b) b.outerHTML = callBar(); } break;
    case 'deafen': if (Voice.call) { Voice.call.setDeafen(!Voice.call.deafened); sfx(Voice.call.deafened ? 'mute' : 'unmute'); renderSide(); const b = $('.callbar'); if (b) b.outerHTML = callBar(); } break;
    case 'camera': if (Voice.call) { try { await Voice.call.toggleCamera(); } catch (err) { toast('Camera: ' + err.message, true); } renderStage(); const b = $('.callbar'); if (b) b.outerHTML = callBar(); } break;
    case 'share': shareDialog(); break;
    case 'hangup': leaveCall(); break;
    case 'show-stage': showMain(true); view.stage = true; renderMain(); break;
    case 'hide-stage': view.stage = false; renderMain(); afterNavigate(); break;
    case 'focus': view.focus = view.focus === el.dataset.key ? null : el.dataset.key; renderStage(); break;
    case 'fullscreen': { const v = videoEls.get(el.dataset.key); if (v) (v.requestFullscreen || v.webkitRequestFullscreen).call(v); break; }
    case 'user-menu': {
      e.stopPropagation();
      const peer = el.dataset.peer || (el.dataset.uid + ':' + el.dataset.conn);
      const inCall = Voice.call && Voice.call.peers.has(peer);
      if (view.spaceId && el.dataset.uid) memberMenu(e.clientX, e.clientY, +el.dataset.uid, inCall ? peer : null);
      else if (inCall) userMenu(e.clientX, e.clientY, peer);
      break;
    }
    case 'reauth': adding = true; authMode = 'in'; authHost = acc.url; authName = acc.name; render(); break;
    case 'remove-acc': removeAccount(acc); break;
  }
});
document.addEventListener('contextmenu', (e) => {
  const chEl = e.target.closest('.ch[data-act=channel], .ch[data-act=voice], .ch[data-act=conv]');
  if (chEl) {
    e.preventDefault();
    const acc = chEl.dataset.acc != null ? accounts[+chEl.dataset.acc] : curAcc();
    const target = (chEl.dataset.act === 'conv' ? 'conv:' : 'ch:') + chEl.dataset.id;
    const muted = isMuted(acc, target);
    const items = [{ label: muted ? '🔔 Unmute' : '🔕 Mute', fn: () => setMute(acc, target, !muted) }];
    if (chEl.dataset.act === 'channel') items.push({ label: '✓ Mark as read', fn: () => markRead(acc, +chEl.dataset.id) });
    menu(e.clientX, e.clientY, items);
    return;
  }
  // right-click a space on the left bar: the same menu as ▾ (Invite people…, Mute, …)
  const tile = e.target.closest('.rail .tile[data-act=space]');
  if (tile) { e.preventDefault(); const a = accounts[+tile.dataset.acc]; const sp = a && a.space(+tile.dataset.id); if (sp) spaceMenu(e.clientX, e.clientY, a, sp); return; }
  const who = e.target.closest('.vu[data-uid], .member[data-uid], [data-act=profile][data-uid]');
  if (who && view.spaceId) { e.preventDefault(); const k = who.dataset.conn ? who.dataset.uid + ':' + who.dataset.conn : null; memberMenu(e.clientX, e.clientY, +who.dataset.uid, k && Voice.call && Voice.call.peers.has(k) ? k : null); return; }
  const vu = e.target.closest('.vu[data-uid]');
  if (vu && Voice.call) { e.preventDefault(); const k = vu.dataset.uid + ':' + vu.dataset.conn; if (Voice.call.peers.has(k)) userMenu(e.clientX, e.clientY, k); }
});
document.addEventListener('keydown', (e) => {
  const t = e.target;
  if (t.matches && t.matches('textarea.edit')) {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); saveEdit(curAcc(), t.dataset.id, t.value); return; }
    if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); view.editing = null; refreshMain(); return; }
  }
  if (t.matches && t.matches('textarea[data-draft]')) {
    if (Mention.open && mentionKey(e, t)) return;
    if (Slash.open && slashKey(e, t)) return;
    if (e.key === 'ArrowUp' && !t.value && !e.shiftKey) { const last = lastOwnMessage(curAcc()); if (last) { e.preventDefault(); startEdit(String(last.id)); return; } }
    if (e.key === 'Escape' && replying[t.dataset.draft]) { delete replying[t.dataset.draft]; renderMain(); return; }
    if (e.key === 'Escape' && !$('#menu') && !$('#modal-layer').innerHTML) { t.blur(); return; }
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault(); send(t.dataset.draft); return; }
    if (view.kind === 'space' && Date.now() - lastTyping > 3000) { lastTyping = Date.now(); curAcc().send({ t: 'typing', channel: view.channelId }); }
  }
  if (e.key === 'Escape') { closeMenu(); if ($('#modal-layer').innerHTML) closeModal(); }
});
document.addEventListener('input', (e) => { if (e.target.matches('textarea[data-draft]')) { autoGrow(e.target); mentionInput(e.target); slashInput(e.target); } if (e.target.matches('textarea.edit')) autoGrow(e.target); });
function addFiles(cid, files) {
  if (!files || !files.length) return;
  pending[cid] = (pending[cid] || []).concat([...files]);
  renderMain();
  const t = $(`textarea[data-draft="${cid}"]`); if (t) t.focus();
}
document.addEventListener('paste', (e) => {
  const t = e.target.closest && e.target.closest('textarea[data-draft]');
  if (t && e.clipboardData.files.length) { e.preventDefault(); addFiles(t.dataset.draft, e.clipboardData.files); return; }
  // Pasted code goes into a code block by itself (Settings > Appearance can turn this off).
  const text = t && e.clipboardData.getData('text/plain');
  const lang = text && store.get('autoCode', true) && !/```/.test(t.value) ? Code.looksLikeCode(text) : '';
  if (lang) { e.preventDefault(); const at = t.selectionStart; const block = (at && t.value[at - 1] !== '\n' ? '\n' : '') + '```' + lang + '\n' + text.replace(/\n+$/, '') + '\n```\n'; t.setRangeText(block, at, t.selectionEnd, 'end'); autoGrow(t); toast('Put the pasted code in a ' + Code.LANGS[lang].name + ' code block', false, [['Undo', () => { t.value = t.value.replace(block, text); autoGrow(t); }]]); }
});
document.addEventListener('error', (e) => {
  const el = e.target;
  if (!(el instanceof HTMLMediaElement) || !el.dataset.card || !el.error) return;
  let f; try { f = JSON.parse(el.dataset.card); } catch (err) { return; }
  const ext = String(f.name || '').split('.').pop().toUpperCase();
  const holder = el.closest('.media-wrap, .audio-card') || el;
  holder.outerHTML = fileCard(f, !!el.dataset.e2e, `can't be played here${ext.length <= 4 ? ' (' + ext + ')' : ''}; download it to play`);
}, true);
// Files dropped anywhere on the window are sent at once, to the thread when dropped on its panel and
// otherwise to the open channel or chat. Before, a drop only added a small chip above the message box
// (and missed entirely outside the message area), so it looked like nothing happened.
function dropTarget(e) {
  const panel = e.target.closest && e.target.closest('.panel');
  if (panel && $('textarea[data-draft="thread"]')) return 'thread';
  return $('textarea[data-draft="main"]') ? 'main' : '';
}
function dropHint(cid) {
  let el = $('#drop-hint');
  if (!cid && cid !== '') { if (el) el.remove(); return; }
  if (!el) { el = document.createElement('div'); el.id = 'drop-hint'; document.body.appendChild(el); }
  const where = cid === 'thread' ? 'this thread' : view.kind === 'home' ? 'this chat' : '#' + ((curAcc() && curAcc().space(view.spaceId)?.channels.find((c) => c.id === view.channelId)?.name) || 'this room');
  el.innerHTML = cid ? `<div><div class="dh-big">⬆</div>Drop to send to <b>${esc(where)}</b></div>` : `<div><div class="dh-big">🚫</div>Open a chat room or a private chat to send files</div>`;
  el.classList.toggle('no', !cid);
  clearTimeout(dropHint.t); dropHint.t = setTimeout(() => dropHint(null), 400);
}
const hasFiles = (e) => e.dataTransfer && [...(e.dataTransfer.types || [])].includes('Files');
document.addEventListener('dragover', (e) => { if (!hasFiles(e)) return; e.preventDefault(); const cid = dropTarget(e); e.dataTransfer.dropEffect = cid ? 'copy' : 'none'; dropHint(cid); });
document.addEventListener('drop', (e) => {
  if (!hasFiles(e)) return;
  e.preventDefault(); dropHint(null);
  const cid = dropTarget(e);
  if (!cid) { toast('Open a chat room or a private chat to send files', true); return; }
  if (!e.dataTransfer.files.length) return;
  addFiles(cid, e.dataTransfer.files);
  const ta = $(`textarea[data-draft="${cid}"]`);
  if (ta && !ta.value.trim().startsWith('/')) send(cid);
});
document.addEventListener('visibilitychange', () => { if (!document.hidden) afterNavigate(); });
window.addEventListener('beforeunload', () => { if (Voice.call) Voice.call.leave(); });

// The Android app asks this first when the back key is pressed; true = handled here.
window.commsBack = () => {
  if ($('#menu')) { closeMenu(); return true; }
  if ($('#modal-layer').innerHTML) { closeModal(); return true; }
  if (isPhone() && document.body.classList.contains('m-main')) { const b = $('.m-back'); if (b) b.click(); else showMain(false); return true; }
  return false;
};

// ---------- start ----------
(async () => {
  Theme.apply();
  // more.js and social.js load after this file: wait until every script on the page has run
  if (document.readyState === 'loading') await new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
  await localInfo();
  if (!Local.app && !Android) document.title = 'comms · ' + location.host;
  const hj = /#join=([A-Za-z0-9_-]+)/.exec(location.hash);
  if (hj && !Local.app && !Android) {
    pendingInvite = { url: location.origin, code: hj[1] };
    history.replaceState(null, '', location.pathname + location.search);
    if (!accountFor(location.origin)) { adding = true; authMode = 'invite'; authHost = location.host; }
  }
  saveAccounts(); // the phone's alert service follows the same list (accounts set aside above leave it)
  render();
  whatsNewOnce().then(renderRail);
  await Promise.all(accounts.map((a) => a.start()));
  if (view.acc >= accounts.length) view.acc = 0;
  render(); afterNavigate();
  usePendingInvite();
  setTimeout(checkUpdateQuietly, 4000);
  setInterval(checkUpdateQuietly, 10 * 60 * 1000);
})();

// ---------- drag someone in a voice channel onto another voice channel (moderators) ----------
document.addEventListener('dragstart', (e) => {
  const vu = e.target.closest && e.target.closest('.vu[draggable=true]'); if (!vu) return;
  e.dataTransfer.setData('application/x-comms-person', vu.dataset.uid); e.dataTransfer.effectAllowed = 'move';
  document.body.classList.add('dragging-person');
});
document.addEventListener('dragend', () => { document.body.classList.remove('dragging-person'); document.querySelectorAll('.ch.drop-here').forEach((x) => x.classList.remove('drop-here')); });
document.addEventListener('dragover', (e) => {
  if (!e.dataTransfer.types.includes('application/x-comms-person')) return;
  const ch = e.target.closest('.ch[data-act=voice]');
  document.querySelectorAll('.ch.drop-here').forEach((x) => x !== ch && x.classList.remove('drop-here'));
  if (ch) { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; ch.classList.add('drop-here'); }
});
document.addEventListener('drop', (e) => {
  const uid = +e.dataTransfer.getData('application/x-comms-person'); if (!uid) return;
  const ch = e.target.closest('.ch[data-act=voice]'); if (!ch) return;
  e.preventDefault(); ch.classList.remove('drop-here');
  const acc = curAcc(); const sp = acc.space(view.spaceId); if (!sp) return;
  const m = sp.members.find((u) => u.id === uid) || { id: uid, display: 'them' };
  const to = sp.channels.find((c) => c.id === +ch.dataset.id); const spot = voiceSpot(acc, sp, uid);
  if (!to || (spot && spot.ch.id === to.id)) return;
  voiceAction(acc, sp, m, { move_to: to.id }, `Moved ${m.display} to ${to.name}`);
});

// ---------- a small "update available" note on the left bar ----------
// Checked a few seconds after comms opens and every 10 minutes while it's open; nothing pops up.
// (comms in a web browser always runs the host's own version, so it has nothing to update.)
function showUpdateNote(v) { if (!v || UpdateNote.latest === v) return; UpdateNote.latest = v; renderRail(); }
window.commsUpdate = (v) => showUpdateNote(v);
async function checkUpdateQuietly() {
  if (document.hidden && !Android) return;
  try {
    if (Android && Android.checkUpdatesQuietly) Android.checkUpdatesQuietly();
    else if (Local.app) { const r = await (await fetch('/local/update')).json(); if (r.newer) showUpdateNote(r.latest); }
  } catch (e) {}
}

// A browser can keep a page you left asleep, with its connection open: you would still look online.
// Hang up when leaving, and start fresh if the browser brings the page back.
addEventListener('pagehide', (e) => { if (e.persisted) for (const a of accounts) if (a.ws) { a.ws.onclose = null; a.ws.close(); } });
addEventListener('pageshow', (e) => { if (e.persisted) location.reload(); });
