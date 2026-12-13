// social.js: what 0.1.9 added for people and moderators. Profiles (about me, banner), nicknames,
// friends, blocking, time-outs, slow mode, the activity log, automatic filters, invite codes and
// reported messages. It uses app.js's globals and is loaded after more.js.
'use strict';

// ---------- blocking ----------
const Shown = new Set(); // blocked people's messages you chose to show, this session only
function blockSet(acc) {
  const list = acc.state && acc.state.blocks || [];
  if (!acc._blk || acc._blk.src !== list) acc._blk = { src: list, set: new Set(list.map((b) => b.addr)) };
  return acc._blk.set;
}
function msgAddr(acc, m) { return m.sender || (m.author && m.author.name ? (m.author.name.includes('@') ? m.author.name : m.author.name + '@' + acc.host) : ''); }
function isBlocked(acc, m) { const a = msgAddr(acc, m); return !!a && blockSet(acc).has(a.toLowerCase()) && !Shown.has(String(m.id)); }
function blockedLine(m) { return `<div class="msg blocked-msg" data-mid="${esc(m.id)}"><span class="faint small">🚫 A message from someone you blocked</span> <button class="link small" data-act="blocked-show" data-id="${esc(m.id)}">Show</button></div>`; }
async function setBlocked(acc, addr, on, label) {
  if (on && !confirm(`Block ${label}?\n\nTheir messages are hidden, they can't message you privately, call you or ask to be friends, and you stop being friends. They aren't told.`)) return;
  try { await acc.api(on ? 'PUT' : 'DELETE', '/api/blocks/' + encodeURIComponent(addr)); toast(on ? label + ' is blocked' : label + ' is unblocked'); } catch (e) { toast(e.message, true); }
}

// ---------- profiles ----------
function bannerStyle(acc, b) {
  if (/^#[0-9a-f]{6}$/i.test(b || '')) return `style="background:${b}"`;
  if (/^\/files\/[A-Za-z0-9._~%\/-]+$/.test(b || '')) return `style="background-image:url('${acc.url + b}')"`;
  return '';
}
async function profileCard(acc, uid, spaceId) {
  let p;
  try { p = await acc.api('GET', `/api/users/${uid}/profile${spaceId ? '?space=' + spaceId : ''}`); } catch (e) { toast(e.message, true); return; }
  const me = uid === acc.state.user.id;
  const sp = spaceId && acc.space(spaceId);
  const nick = p.here && p.here.nick;
  const quiet = p.here && p.here.quiet_until;
  const fr = { yes: ['✓ Friends', 'friend-remove', 'Remove friend'], out: ['Request sent', 'friend-remove', 'Cancel request'], in: ['Wants to be friends', 'friend-add', 'Accept'] }[p.friend];
  const m = modal(`<div class="profile"><div class="pf-banner" ${bannerStyle(acc, p.banner)}></div><div class="pf-top">${avatar(nick || p.display, 'xl')}<button class="icon pf-x" data-x="c">✕</button></div>
    <h2 class="pf-name">${esc(nick || p.display)}${p.bot ? ' <span class="botag">BOT</span>' : ''}</h2>
    <div class="dim small">${nick ? esc(p.display) + ' · ' : ''}<span class="mono">${esc(p.addr)}</span></div>
    ${p.status_text ? `<div class="pf-status">${esc(p.status_text)}</div>` : ''}
    ${quiet ? `<div class="pf-quiet">⏸ In a time-out until ${new Date(quiet).toLocaleString()}</div>` : ''}
    ${p.about ? `<h4>About</h4><div class="pf-about">${md(p.about)}</div>` : me ? '<p class="small faint">Add a few lines about yourself under Settings → Profile.</p>' : ''}
    <h4>On comms since</h4><div class="small">${new Date(p.created).toLocaleDateString()}${p.here ? ` · in ${esc(sp ? sp.name : 'this space')} since ${new Date(p.here.joined).toLocaleDateString()}` : ''}</div>
    ${!me && p.mutual.length ? `<h4>Spaces you share</h4><div class="small">${p.mutual.map((s) => esc(s.name)).join(' · ')}</div>` : ''}
    ${me ? '<div class="actions"><button data-x="edit">Edit profile</button></div>' : p.bot ? '' : `<div class="actions pf-acts">
      <button data-x="msg">✉ Message</button>
      ${fr ? `<button data-x="fr" data-v="${fr[1]}" title="${fr[2]}">${fr[0]}${p.friend === 'in' ? ' · Accept' : ''}</button>${p.friend === 'in' ? '<button data-x="fr-no">Not now</button>' : ''}` : '<button data-x="fr" data-v="friend-add">＋ Add friend</button>'}
      <button data-x="blk" class="${p.blocked ? '' : 'danger'}">${p.blocked ? 'Unblock' : '🚫 Block'}</button></div>`}</div>`, 'profile-modal');
  m.querySelector('[data-x=c]').onclick = closeModal;
  const q = (x) => m.querySelector(`[data-x=${x}]`);
  if (q('edit')) q('edit').onclick = () => { closeModal(); settingsDialog('profile'); };
  if (q('msg')) q('msg').onclick = () => { closeModal(); messageTo(acc, p.name); };
  if (q('fr')) q('fr').onclick = async () => {
    try {
      if (q('fr').dataset.v === 'friend-add') { const r = await acc.api('POST', '/api/friends', { name: p.name }); toast(r.state === 'yes' ? `You and ${p.display} are friends` : 'Friend request sent'); }
      else if (confirm(p.friend === 'yes' ? `Remove ${p.display} from your friends?` : 'Cancel the friend request?')) await acc.api('DELETE', '/api/friends/' + uid);
      else return;
      closeModal(); profileCard(acc, uid, spaceId);
    } catch (e) { toast(e.message, true); }
  };
  if (q('fr-no')) q('fr-no').onclick = async () => { try { await acc.api('DELETE', '/api/friends/' + uid); closeModal(); } catch (e) { toast(e.message, true); } };
  if (q('blk')) q('blk').onclick = async () => { closeModal(); await setBlocked(acc, p.addr, !p.blocked, p.display); };
}
async function messageTo(acc, name) {
  try { const c = await acc.api('POST', '/api/convs', { members: [name] }); if (!acc.conv(c.id)) acc.state.convs.push(c); showMain(true); view.friends = false; go({ kind: 'home', convId: c.id }); } catch (e) { toast(e.message, true); }
}

function profileSettings(sec) {
  const acc = curAcc(), st = acc.state;
  const colors = ['', '#5865f2', '#3ba55d', '#faa61a', '#ed4245', '#eb459e', '#2d9cdb', '#9b59b6', '#1abc9c', '#34495e'];
  const draw = () => {
    const b = st.banner || '';
    sec.innerHTML = `<div class="pf-preview"><div class="pf-banner" ${bannerStyle(acc, b)}></div>${avatar(st.user.display, 'xl')}<b>${esc(st.user.display)}</b></div>
      <label>Banner</label><div class="row wrap" style="gap:6px">${colors.map((c) => `<button class="swatch ${c === b ? 'on' : ''}" data-ban="${c}" title="${c || 'None'}" style="${c ? 'background:' + c : ''}">${c ? '' : '∅'}</button>`).join('')}<input type="color" id="pf-col" value="${b.startsWith('#') ? b : '#5865f2'}" title="Any colour"><button id="pf-pic">Picture…</button></div>
      <p class="small faint">A wide picture works best (about 3 : 1), up to 4 MB.</p>
      <label>About me <span class="faint">(people see it on your profile card; **bold**, links and emoji work)</span></label><textarea id="pf-about" rows="4" maxlength="400">${esc(st.about || '')}</textarea>
      <div class="row"><span class="small faint grow" id="pf-n">${(st.about || '').length} / 400</span><button class="primary" id="pf-save">Save</button></div>
      <p class="small dim">You can have a different name in each space: right-click yourself in the member list of a space and choose <b>Nickname</b>.</p>`;
    const save = async (body) => { try { await acc.api('PATCH', '/api/me', body); Object.assign(st, body); draw(); toast('Saved'); } catch (e) { toast(e.message, true); } };
    sec.querySelectorAll('[data-ban]').forEach((x) => (x.onclick = () => save({ banner: x.dataset.ban })));
    $('#pf-col').onchange = (e) => save({ banner: e.target.value });
    $('#pf-pic').onclick = () => {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp,image/gif';
      inp.onchange = async () => { const f = inp.files[0]; if (!f) return; if (f.size > 4 * 1024 * 1024) { toast('That picture is ' + fmtSize(f.size) + '; a banner can be up to 4 MB.', true); return; } try { const up = await upload(acc, f, f.name); await save({ banner: up.path }); } catch (e) { toast(e.message, true); } };
      inp.click();
    };
    $('#pf-about').oninput = (e) => ($('#pf-n').textContent = e.target.value.length + ' / 400');
    $('#pf-save').onclick = () => save({ about: $('#pf-about').value });
  };
  draw();
}

async function nickDialog(acc, sp, m) {
  const me = m.id === acc.state.user.id;
  const v = await ask(me ? `Your nickname in ${sp.name}` : `Nickname for ${m.account_display || m.display}`, [{ id: 'n', label: 'Nickname (empty to use the normal name)', value: m.nick || '' }], 'Save', `<p class="small dim">${me ? 'Only this space sees it. Your name everywhere else stays ' + esc(m.account_display || m.display) + '.' : 'Only this space sees it.'}</p>`);
  if (v) acc.api('PUT', `/api/spaces/${sp.id}/members/${m.id}/nick`, { nick: v.n }).catch((e) => toast(e.message, true));
}

// ---------- friends ----------
function friendsOf(acc) { return (acc.state && acc.state.friends) || []; }
function friendRequests(acc) { return friendsOf(acc).filter((f) => f.state === 'in').length; }
function renderFriends(main, acc) {
  const all = friendsOf(acc);
  const tab = view.friendsTab || 'all';
  const online = (f) => (acc.state.online || []).includes(f.id);
  const list = tab === 'online' ? all.filter((f) => f.state === 'yes' && online(f)) : tab === 'requests' ? all.filter((f) => f.state !== 'yes') : tab === 'blocked' ? [] : all.filter((f) => f.state === 'yes');
  const row = (f) => `<div class="friend" data-act="profile" data-uid="${f.id}"><div style="position:relative">${avatar(f.display)}${f.state === 'yes' ? `<span class="sdot ${statusClass(f.status, online(f))}"></span>` : ''}</div><div class="grow" style="min-width:0"><b>${esc(f.display)}</b> <span class="faint small">${esc(f.name)}</span><div class="small dim">${f.state === 'in' ? 'Wants to be your friend' : f.state === 'out' ? 'Request sent' : esc(f.status_text || (online(f) ? STATUS[f.status || ''] : 'Offline'))}</div></div>
    ${f.state === 'in' ? `<button class="primary" data-act="friend-accept" data-name="${esc(f.name)}">Accept</button><button data-act="friend-remove" data-uid="${f.id}">Not now</button>` : f.state === 'out' ? `<button data-act="friend-remove" data-uid="${f.id}">Cancel</button>` : `<button class="icon" data-act="friend-msg" data-name="${esc(f.name)}" title="Message">✉</button><button class="icon" data-act="friend-remove" data-uid="${f.id}" data-confirm="1" title="Remove friend">✕</button>`}</div>`;
  const blocks = (acc.state.blocks || []);
  const reqs = friendRequests(acc);
  main.innerHTML = `<div class="main-head"><span class="title">👥 Friends</span><div class="subtabs inline">${[['online', 'Online'], ['all', 'All'], ['requests', 'Requests' + (reqs ? ` <span class="badge sm">${reqs}</span>` : '')], ['blocked', 'Blocked']].map(([k, l]) => `<button class="${tab === k ? 'on' : ''}" data-act="friends-tab" data-tab="${k}">${l}</button>`).join('')}</div></div>
    <div class="friends-page"><div class="row" style="gap:8px"><input id="fr-name" class="grow" placeholder="Add a friend by their name on ${esc(acc.host)}"><button class="primary" data-act="friend-new">Send request</button></div>
    ${tab === 'blocked' ? (blocks.length ? blocks.map((b) => `<div class="friend"><span class="grow mono">${esc(b.addr)}</span><button data-act="unblock" data-addr="${esc(b.addr)}">Unblock</button></div>`).join('') : '<p class="dim">You haven\'t blocked anyone.</p>')
      : list.length ? list.map(row).join('') : `<p class="dim">${tab === 'online' ? 'None of your friends are on right now.' : tab === 'requests' ? 'No friend requests.' : 'No friends yet. Add people by their name, or from their profile card (click a name in any space).'}</p>`}</div>`;
  $('#right').innerHTML = '';
  const inp = $('#fr-name'); if (inp) inp.onkeydown = (e) => { if (e.key === 'Enter') addFriend(acc, inp.value); };
}
async function addFriend(acc, name) {
  name = (name || '').trim(); if (!name) return;
  try { const r = await acc.api('POST', '/api/friends', { name }); toast(r.state === 'yes' ? 'You are friends now' : 'Friend request sent'); const i = $('#fr-name'); if (i) i.value = ''; } catch (e) { toast(e.message, true); }
}
async function reloadFriends(acc) {
  try { acc.state.friends = (await acc.api('GET', '/api/friends')).friends; } catch (e) { return; }
  if (acc === curAcc()) { renderSide(); if (view.kind === 'home' && view.friends) renderMain(); }
  renderRail();
}

// ---------- time-outs ----------
function myQuiet(acc, sp) { const me = sp && sp.members.find((x) => x.id === acc.state.user.id); return me && me.quiet_until && me.quiet_until > Date.now() ? me.quiet_until : 0; }
function quietNote(acc, sp) { const q = myQuiet(acc, sp); return q ? `<div class="quiet-note">⏸ You're in a time-out in this space until ${new Date(q).toLocaleString()}. You can read, but not write, react or talk.</div>` : ''; }
function slowNote(ch) { return ch && ch.slow ? `<span class="slow-tag" title="Slow mode: each person can write once every ${fmtWait(ch.slow)}">🐢 ${fmtWait(ch.slow)}</span>` : ''; }
function fmtWait(s) { return s >= 3600 ? s / 3600 + ' h' : s >= 60 ? s / 60 + ' min' : s + ' s'; }
async function timeoutDialog(acc, sp, m) {
  const opts = [[1, '1 minute'], [5, '5 minutes'], [10, '10 minutes'], [60, '1 hour'], [1440, '1 day'], [10080, '1 week']];
  const d = modal(`<h3>Time-out for ${esc(m.display)}</h3><p class="small dim">For a while they can read ${esc(sp.name)} but can't write, react, attach files or join calls. They're taken out of any call here.</p>
    <div class="row wrap" style="gap:6px">${opts.map(([v, l]) => `<button data-min="${v}">${l}</button>`).join('')}</div>
    <label>Reason (optional, goes in the activity log)</label><input id="to-r" maxlength="200">
    <div class="actions">${m.quiet_until ? '<button data-min="0" style="margin-right:auto">End the time-out</button>' : ''}<button data-x="c">Cancel</button></div>`);
  d.querySelector('[data-x=c]').onclick = closeModal;
  d.querySelectorAll('[data-min]').forEach((b) => (b.onclick = async () => {
    try { await acc.api('POST', `/api/spaces/${sp.id}/members/${m.id}/timeout`, { minutes: +b.dataset.min, reason: $('#to-r').value }); closeModal(); toast(+b.dataset.min ? `${m.display} is in a time-out for ${b.textContent}` : 'Time-out ended'); } catch (e) { toast(e.message, true); }
  }));
}

// ---------- member menu and space menu additions ----------
function socialMemberItems(acc, sp, m, items) {
  const me = acc.state.user.id, mine = rank(sp.role), theirs = rank(m.role);
  items.unshift({ label: '👤 Profile', fn: () => profileCard(acc, m.id, sp.id) });
  if (m.id === me || (can(sp, 'manage_nicks') && theirs < mine)) items.push({ label: '✎ Nickname…', fn: () => nickDialog(acc, sp, m) });
  if (m.id !== me && !m.bot) {
    const f = friendsOf(acc).find((x) => x.id === m.id);
    if (!f) items.push({ label: '＋ Add friend', fn: () => addFriend(acc, m.name) });
    else if (f.state === 'in') items.push({ label: '✓ Accept friend request', fn: () => addFriend(acc, m.name) });
    const addr = (m.name + '@' + acc.host).toLowerCase(), blocked = blockSet(acc).has(addr);
    items.push({ label: blocked ? 'Unblock' : '🚫 Block', fn: () => setBlocked(acc, addr, !blocked, m.display) });
  }
  if (m.id !== me && can(sp, 'timeout') && theirs < mine && theirs < 2) items.push({ label: m.quiet_until ? '⏸ Time-out (on)…' : '⏸ Time-out…', fn: () => timeoutDialog(acc, sp, m) });
}
function socialSpaceItems(acc, sp, items) {
  const at = items.findIndex((i) => /Invite people/.test(i.label));
  if (can(sp, 'invite')) { const it = { label: '✉ Invite people', fn: () => invitesDialog(acc, sp) }; if (at >= 0) items[at] = it; else items.splice(2, 0, it); }
  const mod = [];
  if (can(sp, 'handle_reports')) mod.push({ label: `🚩 Reports${sp.open_reports ? ' (' + sp.open_reports + ')' : ''}`, fn: () => reportsDialog(acc, sp) });
  if (can(sp, 'view_audit')) mod.push({ label: '📜 Activity log', fn: () => auditDialog(acc, sp) });
  if (can(sp, 'manage_filters')) mod.push({ label: '🧹 Automatic filters', fn: () => filtersDialog(acc, sp) });
  if (can(sp, 'manage_emojis') && typeof stickersDialog === 'function') mod.push({ label: '🖼 Stickers', fn: () => stickersDialog(acc, sp) }, { label: '🔉 Sound pad', fn: () => soundsDialog(acc, sp) });
  const after = items.findIndex((i) => /Emojis/.test(i.label));
  items.splice(after >= 0 ? after + 1 : items.length - 1, 0, ...mod);
}

// ---------- invite codes ----------
async function invitesDialog(acc, sp) {
  let data;
  const load = async () => { data = await acc.api('GET', `/api/spaces/${sp.id}/invites`); };
  try { await load(); } catch (e) { toast(e.message, true); return; }
  const left = (i) => i.spent ? '<span class="err-t">used up or expired</span>' : [i.max_uses ? `${i.uses} / ${i.max_uses} used` : `${i.uses} used`, i.expires ? 'until ' + new Date(i.expires).toLocaleString() : 'never expires'].join(' · ');
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">✉ Invite people to ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="dim small">They sign in to <b>${esc(acc.host)}</b> (or make an account there), press ＋ and paste a code.</p>
    <label>The space's main code <span class="faint">(never runs out)</span></label><div class="row"><div class="key grow" style="margin:0">${esc(data.main)}</div><button data-copy="${esc(data.main)}">Copy</button>${can(sp, 'manage_servers') || rank(sp.role) >= 2 ? '<button data-x="reset" title="Make a new main code; the old one stops working">New</button>' : ''}</div>
    <h4>Codes that run out</h4>
    <div class="inv-list">${data.invites.map((i) => `<div class="inv ${i.spent ? 'spent' : ''}"><code>${esc(i.code)}</code><div class="grow small">${i.note ? '<b>' + esc(i.note) + '</b> · ' : ''}${left(i)}<div class="faint">by ${esc(i.by || '?')}</div></div>${i.spent ? '' : `<button data-copy="${esc(i.code)}">Copy</button>`}<button class="icon" data-del="${esc(i.code)}" title="Remove">🗑</button></div>`).join('') || '<p class="faint small">None yet.</p>'}</div>
    <div class="grid3"><div><label>Works for</label><select id="iv-h">${[[1, '1 hour'], [6, '6 hours'], [24, '1 day'], [168, '7 days'], [720, '30 days'], [0, 'Ever']].map(([v, l]) => `<option value="${v}" ${v === 24 ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>People who can join with it</label><select id="iv-n">${[[1, '1'], [5, '5'], [10, '10'], [25, '25'], [100, '100'], [0, 'Any number']].map(([v, l]) => `<option value="${v}" ${v === 0 ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>Note <span class="faint">(optional)</span></label><input id="iv-note" maxlength="60" placeholder="for the gaming club"></div></div>
    <div class="actions"><button class="primary" data-x="new">Make a code</button></div>`;
  const m = modal(draw(), 'wide');
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    m.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy); toast('Invite code copied'); }));
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', '/api/invites/' + b.dataset.del); await load(); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } }));
    const rs = m.querySelector('[data-x=reset]');
    if (rs) rs.onclick = async () => { if (!confirm('Make a new main code? The old one stops working.')) return; try { const v = await acc.api('POST', `/api/spaces/${sp.id}/invite`); sp.invite = v.invite; await load(); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } };
    m.querySelector('[data-x=new]').onclick = async () => {
      try { const v = await acc.api('POST', `/api/spaces/${sp.id}/invites`, { hours: +$('#iv-h').value, max_uses: +$('#iv-n').value, note: $('#iv-note').value }); navigator.clipboard.writeText(v.code).catch(() => {}); await load(); m.innerHTML = draw(); wire(); toast('Made ' + v.code + ' and copied it'); } catch (e) { toast(e.message, true); }
    };
  };
  wire();
}

// ---------- activity log ----------
const AUDIT = {
  kick: ['👢', 'removed {t}'], ban: ['⛔', 'banned {t}'], unban: ['↩', 'unbanned {t}'], role: ['🛡', 'made {t} {d}'], timeout: ['⏸', 'gave {t} a time-out'], untimeout: ['▶', 'ended the time-out of {t}'],
  nick: ['✎', 'changed the nickname of {t}'], delete_message: ['🗑', 'deleted a message by {t}'], filter: ['🧹', 'filters stopped a message by {t}'], filters: ['🧹', 'changed the automatic filters'],
  channel_create: ['＋', 'made the channel'], channel_edit: ['⚙', 'edited'], channel_delete: ['🗑', 'deleted the channel'], slow_mode: ['🐢', 'set slow mode'], space_rename: ['✎', 'renamed the space'],
  invite_create: ['✉', 'made an invite code'], invite_delete: ['✉', 'removed an invite code'], invite_reset: ['✉', 'made a new main invite code'], join: ['👋', 'joined'], report_closed: ['🚩', 'closed a report about {t}'],
  sticker_add: ['🖼', 'added a sticker'], sticker_delete: ['🖼', 'removed a sticker'], sound_add: ['🔉', 'added a sound'], sound_delete: ['🔉', 'removed a sound'], stage_speaker: ['🎤', 'brought {t} up to speak'], stage_listener: ['🎧', 'moved {t} back to listening'],
};
async function auditDialog(acc, sp) {
  let entries = [], filter = '', done = false;
  const more = async () => { const v = await acc.api('GET', `/api/spaces/${sp.id}/audit?action=${filter}${entries.length ? '&before=' + entries[entries.length - 1].id : ''}`); entries.push(...v.entries); done = v.entries.length < 100; };
  const line = (e) => {
    const [ico, text] = AUDIT[e.action] || ['•', e.action];
    const t = esc(e.target || '?'), d = esc(e.detail || '');
    const what = text.replace('{t}', `<b>${t}</b>`).replace('{d}', d);
    const extra = text.includes('{d}') ? '' : e.detail ? ` <span class="dim">${d}</span>` : '';
    return `<div class="audit"><span class="a-ico">${ico}</span><div class="grow"><b>${esc(e.by || '?')}</b> ${what}${extra}<div class="faint small">${new Date(e.created).toLocaleString()}</div></div></div>`;
  };
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">📜 Activity log of ${esc(sp.name)}</h3><select id="au-f"><option value="">Everything</option>${Object.keys(AUDIT).map((k) => `<option value="${k}" ${k === filter ? 'selected' : ''}>${AUDIT[k][1].replace(/ ?\{[td]\}/g, '').replace(/^./, (c) => c.toUpperCase())}</option>`).join('')}</select><button class="icon" data-x="c">✕</button></div>
    <div class="audit-list">${entries.map(line).join('') || '<p class="dim">Nothing here yet.</p>'}</div>${done ? '' : '<div class="actions"><button data-x="more">Older</button></div>'}`;
  try { await more(); } catch (e) { toast(e.message, true); return; }
  const m = modal(draw(), 'wide');
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    $('#au-f').onchange = async (e) => { filter = e.target.value; entries = []; await more(); m.innerHTML = draw(); wire(); };
    const mo = m.querySelector('[data-x=more]'); if (mo) mo.onclick = async () => { await more(); m.innerHTML = draw(); wire(); };
  };
  wire();
}

// ---------- automatic filters ----------
async function filtersDialog(acc, sp) {
  let f;
  try { f = await acc.api('GET', `/api/spaces/${sp.id}/filters`); } catch (e) { toast(e.message, true); return; }
  const roles = (sp.roles || []).filter((r) => !r.base);
  const ck = (id, on, label, note) => `<label class="check"><input type="checkbox" id="${id}" ${on ? 'checked' : ''}> ${label}${note ? ` <span class="faint small">${note}</span>` : ''}</label>`;
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">🧹 Automatic filters for ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="small dim">Messages that break a rule are not sent, and the writer is told why. Moderators, admins and bots are never filtered. Every stopped message goes in the activity log.</p>
    <label>Words and phrases that aren't allowed <span class="faint">(one per line; <code>bad*</code> also catches "badly", <code>*bad</code> catches "notbad")</span></label><textarea id="fl-w" rows="5">${esc(f.words.join('\n'))}</textarea>
    ${ck('fl-l', f.links, 'No links', '(web addresses)')}${ck('fl-i', f.invites, 'No invites to other chat apps')}${ck('fl-c', f.caps, 'No shouting', '(messages that are mostly capital letters)')}${ck('fl-s', f.flood, 'No flooding', '(more than 5 messages in 10 seconds, or the same message again and again)')}
    <label>Most people one message may @mention <span class="faint">(0 = no limit)</span></label><input type="number" id="fl-m" min="0" max="50" value="${f.mentions}" style="width:90px">
    <label>When a message is stopped</label><select id="fl-a"><option value="block" ${f.action !== 'timeout' ? 'selected' : ''}>Just don't send it</option><option value="timeout" ${f.action === 'timeout' ? 'selected' : ''}>Don't send it, and give a 10-minute time-out</option></select>
    ${roles.length ? `<label>Roles the filters leave alone</label><div class="row wrap" style="gap:10px">${roles.map((r) => `<label class="check"><input type="checkbox" data-ex="${r.id}" ${f.exempt.includes(r.id) ? 'checked' : ''}> ${esc(r.name)}</label>`).join('')}</div>` : ''}
    <div class="actions"><button data-x="c2">Cancel</button><button class="primary" data-x="ok">Save</button></div>`, 'wide');
  m.querySelector('[data-x=c]').onclick = closeModal; m.querySelector('[data-x=c2]').onclick = closeModal;
  m.querySelector('[data-x=ok]').onclick = async () => {
    const body = { words: $('#fl-w').value.split('\n').map((x) => x.trim()).filter(Boolean), links: $('#fl-l').checked, invites: $('#fl-i').checked, caps: $('#fl-c').checked, flood: $('#fl-s').checked, mentions: +$('#fl-m').value || 0, action: $('#fl-a').value, exempt: [...m.querySelectorAll('[data-ex]:checked')].map((x) => +x.dataset.ex) };
    try { await acc.api('PUT', `/api/spaces/${sp.id}/filters`, body); closeModal(); toast('Filters saved'); } catch (e) { toast(e.message, true); }
  };
}

// ---------- reports ----------
async function reportMsg(acc, id) {
  const v = await ask('Report this message to the moderators', [{ id: 'r', label: 'What\'s wrong with it? (optional)', value: '' }], 'Report', '<p class="small dim">The moderators of this space see the message, who wrote it, and your note. The writer isn\'t told who reported it.</p>');
  if (!v) return;
  try { await acc.api('POST', `/api/messages/${id}/report`, { reason: v.r }); toast('Thanks. The moderators will have a look.'); } catch (e) { toast(e.message, true); }
}
async function reportsDialog(acc, sp, closed = false) {
  let list;
  try { list = (await acc.api('GET', `/api/spaces/${sp.id}/reports${closed ? '?closed=true' : ''}`)).reports; } catch (e) { toast(e.message, true); return; }
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">🚩 ${closed ? 'Handled reports' : 'Reports'} in ${esc(sp.name)}</h3><button data-x="sw">${closed ? 'Open reports' : 'Handled ones'}</button><button class="icon" data-x="c">✕</button></div>
    <div class="report-list">${list.map((r, i) => `<div class="report"><div class="small dim"><b>${esc(r.by || '?')}</b> reported a message in #${esc(r.channel || '?')} · ${new Date(r.created).toLocaleString()}</div>
      ${r.reason ? `<div class="r-reason">“${esc(r.reason)}”</div>` : ''}
      <div class="r-msg">${avatar(r.message.author ? r.message.author.display : '?', 'sm')}<div class="grow"><b>${esc(r.message.author ? r.message.author.display : '?')}</b> <span class="faint small">${r.message.created ? new Date(r.message.created).toLocaleString() : ''}</span><div>${md(r.message.body || '')}${(r.message.files || []).map((f) => '<div class="small">📎 ' + esc(f.name) + '</div>').join('')}</div>${r.still_there ? '' : '<div class="small faint">(the message has been deleted since)</div>'}</div></div>
      ${r.closed ? `<div class="small dim">✓ ${esc(r.outcome || 'handled')} · ${esc(r.closed_by || '')} · ${new Date(r.closed).toLocaleString()}</div>` : `<div class="row wrap" style="gap:6px">
        ${r.still_there ? `<button data-go="${i}">Show it</button><button data-del="${i}" class="danger">Delete it</button>` : ''}
        ${r.author_id && can(sp, 'timeout') ? `<button data-to="${i}">Time-out…</button>` : ''}${r.author_id && can(sp, 'ban') ? `<button data-ban="${i}" class="danger">Ban…</button>` : ''}
        <span class="grow"></span><button data-ok="${i}" class="primary">Done</button><button data-dis="${i}">Nothing wrong</button></div>`}</div>`).join('') || `<p class="dim">${closed ? 'No handled reports yet.' : 'No open reports. 🎉'}</p>`}</div>`, 'wide');
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=sw]').onclick = () => { closeModal(); reportsDialog(acc, sp, !closed); };
  const close = async (r, outcome) => { try { await acc.api('POST', '/api/reports/' + r.id, { outcome }); closeModal(); reportsDialog(acc, sp, closed); } catch (e) { toast(e.message, true); } };
  m.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { const r = list[+b.dataset.go]; closeModal(); view.channelId = r.channel_id; go({ kind: 'space', spaceId: sp.id, channelId: r.channel_id, tab: 'channels' }); setTimeout(() => jumpTo && jumpTo(acc, r.message_id), 400); }));
  m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { const r = list[+b.dataset.del]; if (!confirm('Delete the reported message?')) return; try { await acc.api('DELETE', '/api/messages/' + r.message_id); await close(r, 'deleted the message'); } catch (e) { toast(e.message, true); } }));
  m.querySelectorAll('[data-to]').forEach((b) => (b.onclick = () => { const r = list[+b.dataset.to]; const mb = sp.members.find((x) => x.id === r.author_id); if (mb) { closeModal(); timeoutDialog(acc, sp, mb); acc.api('POST', '/api/reports/' + r.id, { outcome: 'time-out' }).catch(() => {}); } else toast('They have left the space', true); }));
  m.querySelectorAll('[data-ban]').forEach((b) => (b.onclick = async () => { const r = list[+b.dataset.ban]; const name = r.message.author ? r.message.author.display : 'them'; if (!confirm(`Ban ${name} from ${sp.name}?`)) return; try { await acc.api('POST', `/api/spaces/${sp.id}/bans`, { user_id: r.author_id, reason: 'reported: ' + (r.reason || '').slice(0, 150) }); await close(r, 'banned'); } catch (e) { toast(e.message, true); } }));
  m.querySelectorAll('[data-ok]').forEach((b) => (b.onclick = () => close(list[+b.dataset.ok], 'handled')));
  m.querySelectorAll('[data-dis]').forEach((b) => (b.onclick = () => close(list[+b.dataset.dis], 'nothing wrong')));
}

// ---------- events from the host ----------
function socialEvent(acc, ev) {
  switch (ev.t) {
    case 'hello': setTimeout(() => { syncAlerts(); takeAlertOpen(); }, 0); return false; // app.js handles it too
    case 'friends':
      reloadFriends(acc);
      if (ev.request) { toast(`${ev.request.display} wants to be your friend`); if (typeof notify === 'function') notify(acc, 'Friend request', ev.request.display + ' wants to be your friend'); }
      if (ev.accepted) toast(`${ev.accepted.display} is your friend now`);
      return true;
    case 'blocks':
      acc.api('GET', '/api/blocks').then((v) => { acc.state.blocks = v.blocks; if (acc === curAcc()) { renderMain(); } }).catch(() => {});
      return true;
    case 'report': return true; // the space_changed that follows brings the new count
    case 'voice_kicked':
      if (Voice.call && Voice.call.acc === acc && ev.rooms.includes(Voice.call.room)) { leaveCall(); toast('You were given a time-out, so you left the call', true); }
      return true;
  }
  return false;
}

// ---------- clicks ----------
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const acc = curAcc();
  switch (el.dataset.act) {
    case 'profile': e.stopPropagation(); profileCard(acc, +el.dataset.uid, view.kind === 'space' ? view.spaceId : null); break;
    case 'blocked-show': Shown.add(el.dataset.id); refreshMain(); break;
    case 'unblock': setBlocked(acc, el.dataset.addr, false, el.dataset.addr); break;
    case 'friends': view.friends = true; view.convId = null; if (view.kind !== 'home') go({ kind: 'home' }); else { renderSide(); renderMain(); } showMain(true); break;
    case 'friends-tab': view.friendsTab = el.dataset.tab; renderMain(); break;
    case 'friend-new': addFriend(acc, ($('#fr-name') || {}).value); break;
    case 'friend-accept': addFriend(acc, el.dataset.name); break;
    case 'friend-msg': messageTo(acc, el.dataset.name); break;
    case 'friend-remove': if (el.dataset.confirm && !confirm('Remove this friend?')) break; acc.api('DELETE', '/api/friends/' + el.dataset.uid).catch((err) => toast(err.message, true)); break;
    case 'report-msg': reportMsg(acc, el.dataset.id); break;
  }
});

// ---------- two-step sign-in ----------
async function twoStepDialog(acc) {
  const back = () => { closeModal(); settingsDialog('account'); };
  const showCodes = (codes) => {
    const m = modal(`<h3>🔐 Your recovery codes</h3><p class="small">If you lose your phone, each of these signs you in once in place of a code. <b>Keep them somewhere safe</b> (a password manager, or printed). They won't be shown again.</p>
      <div class="key recovery">${codes.map((c) => `<span>${esc(c)}</span>`).join('')}</div>
      <div class="actions"><button data-x="copy">Copy</button><button data-x="save">Save as a file</button><button class="primary" data-x="ok">I've kept them</button></div>`);
    m.querySelector('[data-x=copy]').onclick = () => { navigator.clipboard.writeText(codes.join('\n')); toast('Copied'); };
    m.querySelector('[data-x=save]').onclick = () => { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([`comms recovery codes for ${acc.addr}\n\n${codes.join('\n')}\n`], { type: 'text/plain' })); a.download = 'comms-recovery-codes.txt'; a.click(); };
    m.querySelector('[data-x=ok]').onclick = back;
  };
  let me;
  try { me = await acc.api('GET', '/api/me'); } catch (e) { toast(e.message, true); return; }
  if (me.two_step) {
    const m = modal(`<h3>🔐 Two-step sign-in is on</h3><p class="small dim">Signing in on a new device asks for a code from your authenticator app after the password. You have <b>${me.recovery_left}</b> unused recovery code${me.recovery_left === 1 ? '' : 's'}.</p>
      <label>A code from your app (or a recovery code)</label><input id="ts-code" inputmode="numeric" autocomplete="one-time-code" maxlength="20"><div class="err" id="ts-err"></div>
      <div class="actions"><button data-x="c" style="margin-right:auto">Back</button><button data-x="new">New recovery codes</button><button class="danger" data-x="off">Turn off</button></div>`);
    m.querySelector('[data-x=c]').onclick = back;
    m.querySelector('[data-x=new]').onclick = async () => { try { const v = await acc.api('POST', '/api/me/two-step/recovery', { code: $('#ts-code').value }); showCodes(v.recovery); } catch (e) { $('#ts-err').textContent = e.message; } };
    m.querySelector('[data-x=off]').onclick = async () => { try { await acc.api('POST', '/api/me/two-step/off', { code: $('#ts-code').value }); acc.state.two_step = false; toast('Two-step sign-in is off'); back(); } catch (e) { $('#ts-err').textContent = e.message; } };
    return;
  }
  let v;
  try { v = await acc.api('POST', '/api/me/two-step'); } catch (e) { toast(e.message, true); return; }
  const m = modal(`<h3>🔐 Turn on two-step sign-in</h3><p class="small">After your password, signing in on a new device will also ask for a 6-digit code from an authenticator app on your phone (any of them works: Aegis, 2FAS, Google or Microsoft Authenticator, a password manager…).</p>
    <ol class="small"><li>In the app, add an account and scan this code:</li></ol>
    <div class="qr">${qrSvg(v.qr)}</div>
    <p class="small dim" style="text-align:center">Can't scan? Type this key in: <span class="mono">${esc(v.secret)}</span>${Android ? '' : `<br><a href="${esc(v.uri)}">Open in an authenticator app on this device</a>`}</p>
    <ol class="small" start="2"><li>Type the 6-digit code the app shows:</li></ol>
    <input id="ts-code" inputmode="numeric" autocomplete="one-time-code" placeholder="123 456" maxlength="7" style="font-size:20px;letter-spacing:.2em;text-align:center"><div class="err" id="ts-err"></div>
    <div class="actions"><button data-x="c">Cancel</button><button class="primary" data-x="ok">Turn on</button></div>`);
  m.querySelector('[data-x=c]').onclick = back;
  const ok = async () => { try { const r = await acc.api('POST', '/api/me/two-step/confirm', { code: $('#ts-code').value }); acc.state.two_step = true; showCodes(r.recovery); } catch (e) { $('#ts-err').textContent = e.message; } };
  m.querySelector('[data-x=ok]').onclick = ok;
  $('#ts-code').onkeydown = (e) => { if (e.key === 'Enter') ok(); };
  $('#ts-code').focus();
}

// Draws a QR code from rows of '0' and '1'.
function qrSvg(rows) {
  if (!Array.isArray(rows) || !rows.length) return '';
  const n = rows.length, q = 4;
  let d = '';
  rows.forEach((r, y) => { for (let x = 0; x < r.length; x++) if (r[x] === '1') d += `M${x + q} ${y + q}h1v1h-1z`; });
  return `<svg viewBox="0 0 ${n + 2 * q} ${n + 2 * q}" shape-rendering="crispEdges"><rect width="100%" height="100%" fill="#fff"/><path d="${d}" fill="#000"/></svg>`;
}

// ---------- link previews ----------
// The host fetches the page; the app never contacts the linked site (pictures come through the host).
// In private conversations previews are off unless turned on, because the host would see the link.
function linkSlots(m, opts) {
  if (!m.body || !store.get('linkPreviews', true) || (opts.e2e && !store.get('linkPreviewsPrivate', false))) return '';
  const text = m.body.replace(/```[\s\S]*?```|`[^`\n]*`|<https?:\/\/[^>\s]+>/g, ' '); // links in code or <angle brackets> get no preview
  const urls = [];
  for (const x of text.matchAll(/(^|[\s(])(https?:\/\/[^\s<]+[^\s<.,;:!?)\]'"])/g)) { if (!urls.includes(x[2])) urls.push(x[2]); if (urls.length === 2) break; }
  return urls.map((u) => `<div class="lp" data-lp="${esc(u)}"></div>`).join('');
}
function lpCard(acc, d) {
  if (!d || d.none) return '';
  const img = d.image ? `<img class="${d.only_image ? 'lp-only' : d.big ? 'lp-big' : 'lp-thumb'}" src="${esc(acc.url + d.image)}" alt="" loading="lazy" onerror="this.remove()">` : '';
  if (d.only_image) return `<a class="lp-card only" href="${esc(d.url)}" data-ext target="_blank" rel="noopener noreferrer">${img}</a>`;
  const color = /^#[0-9a-f]{6}$/i.test(d.color || '') ? `style="border-left-color:${d.color}"` : '';
  return `<div class="lp-card ${d.big ? 'big' : ''}" ${color}><div class="lp-text"><div class="lp-site">${esc(d.site || '')}</div>${d.title ? `<a class="lp-title" href="${esc(d.url)}" data-ext target="_blank" rel="noopener noreferrer">${esc(d.title)}</a>` : ''}${d.description ? `<div class="lp-desc">${esc(d.description)}</div>` : ''}</div>${img}</div>`;
}
function hydratePreviews(box, acc) {
  acc.previews = acc.previews || new Map();
  for (const el of box.querySelectorAll('.lp[data-lp]')) {
    const url = el.dataset.lp;
    let got = acc.previews.get(url);
    if (got && !got.then) { el.innerHTML = lpCard(acc, got); continue; }
    if (!got) {
      got = acc.api('GET', '/api/preview?url=' + encodeURIComponent(url)).catch(() => ({ none: true }));
      acc.previews.set(url, got);
      got.then((d) => acc.previews.set(url, d));
    }
    got.then((d) => {
      if (!el.isConnected) return;
      const near = box.scrollHeight - box.scrollTop - box.clientHeight < 80;
      el.innerHTML = lpCard(acc, d);
      if (near) box.scrollTop = box.scrollHeight;
    });
  }
}

// ---------- alerts while comms is closed (Android) ----------
// The phone's AlertService waits at each host for mentions, replies, private messages, calls and
// friend requests, and shows them while comms is closed. Here: the setting, and the accounts it uses.
function phoneAlertsOn() { return store.get('phoneAlerts', true); }
function syncAlerts() {
  if (!Android || !Android.alertsSet) return;
  const list = accounts.filter((a) => a.token && !a.signedOut).map((a) => ({ url: a.url, token: a.token, name: a.name }));
  try { Android.alertsSet(phoneAlertsOn() && list.length > 0, JSON.stringify(list)); } catch (e) {}
}
if (typeof saveAccounts === 'function') {
  const keepAccounts = saveAccounts;
  saveAccounts = function (...a) { const r = keepAccounts.apply(this, a); syncAlerts(); return r; };
}
function phoneAlertsSettings(sec) {
  if (!Android || !Android.alertsSet) return;
  const draw = () => {
    const box = sec.querySelector('#pa-box') || sec.appendChild(Object.assign(document.createElement('div'), { id: 'pa-box' }));
    const free = Android.batteryFree && Android.batteryFree();
    box.innerHTML = `<hr><label class="check"><input type="checkbox" id="pa-on" ${phoneAlertsOn() ? 'checked' : ''}> Alerts while comms is closed</label>
      <p class="small dim">Mentions, replies to you, private messages, calls and friend requests, even when comms isn't open. Android shows a small "Ready for messages" note while this is on; you can hide it in the phone's notification settings for comms ("Waiting for messages"). Do not disturb and muted channels are respected.</p>
      ${phoneAlertsOn() ? (free ? '<p class="small ok-t">✓ comms may use the network while the phone sleeps, so alerts arrive on time.</p>' : `<p class="small warn-t">The phone may hold alerts back while it sleeps to save battery.</p><button id="pa-bat">Let alerts arrive on time</button>`) : ''}`;
    $('#pa-on').onchange = (e) => { store.set('phoneAlerts', e.target.checked); syncAlerts(); draw(); };
    const b = $('#pa-bat'); if (b) b.onclick = () => { Android.askBattery(); setTimeout(draw, 4000); };
  };
  draw();
}
// A tapped alert: open what it is about. Returns false while comms is still starting.
window.commsOpen = (tag, url) => {
  const i = accounts.findIndex((a) => a.url === url);
  const acc = accounts[i >= 0 ? i : 0];
  if (!acc || !acc.state) return false;
  const ai = accounts.indexOf(acc);
  const [kind, id] = String(tag).split(/:(.*)/s);
  showMain(true);
  if (kind === 'ch') {
    const sp = acc.state.spaces.find((s) => s.channels.some((c) => c.id === +id));
    if (sp) go({ acc: ai, kind: 'space', spaceId: sp.id, channelId: +id, tab: 'channels' });
  } else if (kind === 'conv' || kind === 'call') {
    go({ acc: ai, kind: 'home', convId: id, stage: false });
  } else if (kind === 'friends') {
    view.acc = ai; view.friends = true; go({ kind: 'home', convId: null, friends: true });
  }
  return true;
};
function takeAlertOpen() {
  if (!Android || !Android.takeOpen) return;
  const raw = Android.takeOpen(); if (!raw) return;
  let o; try { o = JSON.parse(raw); } catch (e) { return; }
  let tries = 0;
  const attempt = () => { if (!window.commsOpen(o.tag, o.account) && ++tries < 20) setTimeout(attempt, 500); };
  setTimeout(attempt, 200);
}
