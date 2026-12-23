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
  const m = modal(`<div class="profile"><div class="pf-banner" ${bannerStyle(acc, p.banner)}></div><div class="pf-top">${avatar(nick || p.display, 'xl', '', uid)}<button class="icon pf-x" data-x="c">✕</button></div>
    <h2 class="pf-name">${esc(nick || p.display)}${p.bot ? ' <span class="botag">BOT</span>' : ''}</h2>
    <div class="dim small">${nick ? esc(p.display) + ' · ' : ''}<span class="mono">${esc(p.addr)}</span></div>
    ${p.status_text ? `<div class="pf-status">${esc(p.status_text)}</div>` : ''}
    ${quiet ? `<div class="pf-quiet">⏸ In a time-out until ${new Date(quiet).toLocaleString()}</div>` : ''}
    ${p.about ? `<h4>About</h4><div class="pf-about">${md(p.about)}</div>` : me ? '<p class="small faint">Add a few lines about yourself under Settings → Profile.</p>' : ''}
    <h4>On comms since</h4><div class="small">${new Date(p.created).toLocaleDateString()}${p.here ? ` · in ${esc(sp ? sp.name : 'this group')} since ${new Date(p.here.joined).toLocaleDateString()}` : ''}</div>
    ${!me && p.mutual.length ? `<h4>Groups you share</h4><div class="small">${p.mutual.map((s) => esc(s.name)).join(' · ')}</div>` : ''}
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
    sec.innerHTML = `<div class="pf-preview"><div class="pf-banner" ${bannerStyle(acc, b)}></div>${avatar(st.user.display, 'xl', '', st.user.id)}<b>${esc(st.user.display)}</b></div>
      <label>Profile picture</label><div class="row wrap" style="gap:8px"><button id="pf-face">🖼 Choose a picture…</button>${st.pic ? '<button class="ghost" id="pf-face-x">Use my initials</button>' : ''}</div>
      <p class="small faint">It shows in the round icon everywhere: messages, member lists, calls and your profile. comms cuts it square and makes it round; a moving GIF (up to 2 MB) keeps moving.</p>
      <label>Banner</label><div class="row wrap" style="gap:6px">${colors.map((c) => `<button class="swatch ${c === b ? 'on' : ''}" data-ban="${c}" title="${c || 'None'}" style="${c ? 'background:' + c : ''}">${c ? '' : '∅'}</button>`).join('')}<input type="color" id="pf-col" value="${b.startsWith('#') ? b : '#5865f2'}" title="Any colour"><button id="pf-pic">Picture…</button></div>
      <p class="small faint">A wide picture works best (about 3 : 1), up to 4 MB.</p>
      <label>About me <span class="faint">(people see it on your profile card; **bold**, links and emoji work)</span></label><textarea id="pf-about" rows="4" maxlength="400">${esc(st.about || '')}</textarea>
      <div class="row"><span class="small faint grow" id="pf-n">${(st.about || '').length} / 400</span><button class="primary" id="pf-save">Save</button></div>
      <p class="small dim">You can have a different name in each group: right-click yourself in the people list of a group and choose <b>Nickname</b>.</p>`;
    const save = async (body) => { try { await acc.api('PATCH', '/api/me', body); Object.assign(st, body); draw(); toast('Saved'); } catch (e) { toast(e.message, true); } };
    sec.querySelectorAll('[data-ban]').forEach((x) => (x.onclick = () => save({ banner: x.dataset.ban })));
    $('#pf-col').onchange = (e) => save({ banner: e.target.value });
    $('#pf-pic').onclick = () => {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp,image/gif';
      inp.onchange = async () => { const f = inp.files[0]; if (!f) return; if (f.size > 4 * 1024 * 1024) { toast('That picture is ' + fmtSize(f.size) + '; a banner can be up to 4 MB.', true); return; } try { const up = await upload(acc, f, f.name); await save({ banner: up.path }); } catch (e) { toast(e.message, true); } };
      inp.click();
    };
    $('#pf-face').onclick = () => {
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/jpeg,image/webp,image/gif';
      inp.onchange = async () => {
        const f = inp.files[0]; if (!f) return;
        try {
          const pic = await squarePicture(f);
          const up = await upload(acc, pic, pic.name);
          await acc.api('PATCH', '/api/me', { pic: up.path });
          st.pic = up.path; setPic(acc, st.user.id, up.path); draw(); toast('Profile picture saved');
        } catch (e) { toast(e.message, true); }
      };
      inp.click();
    };
    if ($('#pf-face-x')) $('#pf-face-x').onclick = async () => { try { await acc.api('PATCH', '/api/me', { pic: '' }); st.pic = ''; setPic(acc, st.user.id, ''); draw(); toast('Back to your initials'); } catch (e) { toast(e.message, true); } };
    $('#pf-about').oninput = (e) => ($('#pf-n').textContent = e.target.value.length + ' / 400');
    $('#pf-save').onclick = () => save({ about: $('#pf-about').value });
  };
  draw();
}

// A profile picture, cut to a square in the middle and made at most 512 pixels (a moving GIF stays as it is).
async function squarePicture(file) {
  if (file.type === 'image/gif') {
    if (file.size > 2 * 1024 * 1024) throw new Error('That GIF is ' + fmtSize(file.size) + '; a moving profile picture can be up to 2 MB.');
    return file;
  }
  if (file.size > 20 * 1024 * 1024) throw new Error('That picture is too big (' + fmtSize(file.size) + ').');
  let img;
  try { img = await createImageBitmap(file); } catch (e) { throw new Error('That file isn\'t a picture comms can read.'); }
  const side = Math.min(img.width, img.height), size = Math.min(512, side);
  const cv = document.createElement('canvas'); cv.width = cv.height = size;
  const g = cv.getContext('2d'); g.imageSmoothingQuality = 'high';
  g.drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, size, size);
  let blob = await new Promise((r) => cv.toBlob(r, 'image/webp', 0.88));
  if (!blob || blob.type !== 'image/webp') blob = await new Promise((r) => cv.toBlob(r, 'image/jpeg', 0.9));
  return new File([blob], 'profile.' + (blob.type === 'image/webp' ? 'webp' : 'jpg'), { type: blob.type });
}

async function nickDialog(acc, sp, m) {
  const me = m.id === acc.state.user.id;
  const v = await ask(me ? `Your nickname in ${sp.name}` : `Nickname for ${m.account_display || m.display}`, [{ id: 'n', label: 'Nickname (empty to use the normal name)', value: m.nick || '' }], 'Save', `<p class="small dim">${me ? 'Only this group sees it. Your name everywhere else stays ' + esc(m.account_display || m.display) + '.' : 'Only this group sees it.'}</p>`);
  if (v) acc.api('PUT', `/api/spaces/${sp.id}/members/${m.id}/nick`, { nick: v.n }).catch((e) => toast(e.message, true));
}

// ---------- friends ----------
function friendsOf(acc) { return (acc.state && acc.state.friends) || []; }
function friendRequests(acc) { return friendsOf(acc).filter((f) => f.state === 'in').length; }
function renderFriends(main, acc) {
  const all = friendsOf(acc);
  const tab = view.friendsTab || 'all';
  const online = (f) => acc.online.has(f.id);
  const list = tab === 'online' ? all.filter((f) => f.state === 'yes' && online(f)) : tab === 'requests' ? all.filter((f) => f.state !== 'yes') : tab === 'blocked' ? [] : all.filter((f) => f.state === 'yes');
  const row = (f) => `<div class="friend" data-act="profile" data-uid="${f.id}"><div style="position:relative">${avatar(f.display, '', '', f.id)}${f.state === 'yes' ? `<span class="sdot ${statusClass(f.status, online(f))}"></span>` : ''}</div><div class="grow" style="min-width:0"><b>${esc(f.display)}</b> <span class="faint small">${esc(f.name)}</span><div class="small dim">${f.state === 'in' ? 'Wants to be your friend' : f.state === 'out' ? 'Request sent' : esc(f.status_text || (online(f) ? STATUS[f.status || ''] : 'Offline'))}</div></div>
    ${f.state === 'in' ? `<button class="primary" data-act="friend-accept" data-name="${esc(f.name)}">Accept</button><button data-act="friend-remove" data-uid="${f.id}">Not now</button>` : f.state === 'out' ? `<button data-act="friend-remove" data-uid="${f.id}">Cancel</button>` : `<button class="icon" data-act="friend-msg" data-name="${esc(f.name)}" title="Message">✉</button><button class="icon" data-act="friend-remove" data-uid="${f.id}" data-confirm="1" title="Remove friend">✕</button>`}</div>`;
  const blocks = (acc.state.blocks || []);
  const reqs = friendRequests(acc) + (acc.state.space_invites || []).length;
  // Online: also everyone else on this host who is on now, so you can ask them to be friends
  let others = '';
  if (tab === 'online') {
    if (!acc.onlinePeople || Date.now() - (acc.onlineAt || 0) > 15000) loadOnline(acc);
    const mine = new Set(all.filter((f) => f.state === 'yes').map((f) => f.id));
    const ppl = (acc.onlinePeople || []).filter((p) => !mine.has(p.id));
    const btn = (p) => p.friend === 'out' ? '<button disabled>Request sent</button>' : p.friend === 'in' ? `<button class="primary" data-act="friend-accept" data-name="${esc(p.name)}">Accept</button>` : `<button class="primary" data-act="friend-accept" data-name="${esc(p.name)}">Add friend</button>`;
    others = `<h4 class="online-head">On ${esc(acc.host)} right now${acc.onlinePeople ? ` · ${ppl.length}` : ''}</h4>` + (!acc.onlinePeople ? '<p class="dim">Looking…</p>' : ppl.length ? ppl.map((p) => `<div class="friend online-person" data-act="profile" data-uid="${p.id}"><div style="position:relative">${avatar(p.display, '', '', p.id)}<span class="sdot ${statusClass(p.status, true)}"></span></div><div class="grow" style="min-width:0"><b>${esc(p.display)}</b> <span class="faint small">${esc(p.name)}</span><div class="small dim">${esc(p.status_text || STATUS[p.status || ''] || 'Online')}</div></div>${btn(p)}</div>`).join('') : '<p class="dim">Nobody else is on right now.</p>') + `<p class="small faint">People can hide themselves from this list in Settings → Privacy.</p>`;
  }
  const invites = tab === 'requests' ? (acc.state.space_invites || []).map((iv) => `<div class="friend"><div class="tile-mini">${esc(initials(iv.name))}</div><div class="grow" style="min-width:0"><b>${esc(iv.name)}</b><div class="small dim">${esc(iv.from.display)} invited you to this group</div></div><button class="primary" data-act="space-invite-join" data-id="${iv.space_id}">Join</button><button data-act="space-invite-no" data-id="${iv.space_id}">No thanks</button></div>`).join('') : '';
  main.innerHTML = `<div class="main-head"><span class="title">👥 Friends</span><div class="subtabs inline">${[['online', 'Online'], ['all', 'All'], ['requests', 'Requests' + (reqs ? ` <span class="badge sm">${reqs}</span>` : '')], ['blocked', 'Blocked']].map(([k, l]) => `<button class="${tab === k ? 'on' : ''}" data-act="friends-tab" data-tab="${k}">${l}</button>`).join('')}</div></div>
    <div class="friends-page"><div class="row" style="gap:8px"><input id="fr-name" class="grow" placeholder="Add a friend by their name on ${esc(acc.host)}"><button class="primary" data-act="friend-new">Send request</button></div>
    ${tab === 'blocked' ? (blocks.length ? blocks.map((b) => `<div class="friend"><span class="grow mono">${esc(b.addr)}</span><button data-act="unblock" data-addr="${esc(b.addr)}">Unblock</button></div>`).join('') : '<p class="dim">You haven\'t blocked anyone.</p>')
      : (tab === 'online' ? '<h4 class="online-head">Friends</h4>' : '') + invites + (list.length ? list.map(row).join('') : invites ? '' : `<p class="dim">${tab === 'online' ? 'None of your friends are on right now.' : tab === 'requests' ? 'No friend requests or invitations.' : 'No friends yet. Add people by their name, from Online, or from their profile card (click a name in any group).'}</p>`) + others}</div>`;
  $('#right').innerHTML = '';
  const inp = $('#fr-name'); if (inp) inp.onkeydown = (e) => { if (e.key === 'Enter') addFriend(acc, inp.value); };
}
async function addFriend(acc, name) {
  name = (name || '').trim(); if (!name) return;
  try {
    const r = await acc.api('POST', '/api/friends', { name }); toast(r.state === 'yes' ? 'You are friends now' : 'Friend request sent'); const i = $('#fr-name'); if (i) i.value = '';
    const p = (acc.onlinePeople || []).find((x) => x.name === name.toLowerCase().replace(/^@/, '')); if (p) { p.friend = r.state; if (view.friends) renderMain(); }
  } catch (e) { toast(e.message, true); }
}
// everyone on this host who is on right now (Friends → Online, and Invite people)
async function loadOnline(acc) {
  if (acc.onlineLoading) return acc.onlineLoading;
  acc.onlineAt = Date.now();
  acc.onlineLoading = acc.api('GET', '/api/people/online').then((v) => { acc.onlinePeople = v.people; }).catch((e) => { acc.onlinePeople = []; acc.onlineError = e.message; }).finally(() => { acc.onlineLoading = null; });
  await acc.onlineLoading;
  if (acc === curAcc() && view.kind === 'home' && view.friends && view.friendsTab === 'online') renderMain();
}
setInterval(() => { const acc = curAcc(); if (acc && view.kind === 'home' && view.friends && view.friendsTab === 'online' && document.visibilityState === 'visible') loadOnline(acc); }, 15000);
async function reloadSpaceInvites(acc) {
  try { acc.state.space_invites = (await acc.api('GET', '/api/space-invites')).invites; } catch (e) { return; }
  // a pop-up for an invitation that was answered somewhere else goes away
  document.querySelectorAll('#toasts .toast[data-key^="space:"]').forEach((t) => { const k = t.dataset.key.slice(6); if (!acc.state.space_invites.some((iv) => String(iv.space_id) === k || iv.name === k)) t.remove(); });
  renderRail(); if (acc === curAcc() && view.kind === 'home' && view.friends) renderMain();
}
async function joinInvite(acc, id) {
  try { const sp = await acc.api('POST', `/api/space-invites/${id}/accept`); if (!acc.space(sp.id)) acc.state.spaces.push(sp); acc.state.space_invites = (acc.state.space_invites || []).filter((x) => x.space_id !== id); closeModal(); go({ acc: accounts.indexOf(acc), kind: 'space', spaceId: sp.id, channelId: null, tab: 'channels' }); } catch (e) { toast(e.message, true); }
}
async function declineInvite(acc, id) {
  try { await acc.api('DELETE', '/api/space-invites/' + id); acc.state.space_invites = (acc.state.space_invites || []).filter((x) => x.space_id !== id); closeModal(); renderRail(); if (view.friends) renderMain(); } catch (e) { toast(e.message, true); }
}
function spaceInviteCard(acc, id) {
  const iv = (acc.state.space_invites || []).find((x) => x.space_id === id); if (!iv) return;
  const m = modal(`<h3>Join ${esc(iv.name)}?</h3><p><b>${esc(iv.from.display)}</b> <span class="faint">${esc(iv.from.name)}</span> invited you to this group on ${esc(acc.host)}. Once you join, it stays on your left bar.</p>
    <div class="actions"><button data-x="no" style="margin-right:auto">No thanks</button><button data-x="later">Later</button><button class="primary" data-x="join">Join</button></div>`);
  m.querySelector('[data-x=join]').onclick = () => joinInvite(acc, id);
  m.querySelector('[data-x=no]').onclick = () => declineInvite(acc, id);
  m.querySelector('[data-x=later]').onclick = closeModal;
}
// Invite people (right-click a space): your friends first, then everyone on now, then the code
async function invitePeopleDialog(acc, sp) {
  const members = new Set((sp.members || []).map((u) => u.id));
  const done = {};
  const draw = () => {
    const friends = friendsOf(acc).filter((f) => f.state === 'yes' && !members.has(f.id));
    const fids = new Set(friends.map((f) => f.id));
    const others = (acc.onlinePeople || []).filter((p) => !members.has(p.id) && !fids.has(p.id));
    const on = (id) => acc.online.has(id);
    const row = (p, friend) => `<div class="friend"><div style="position:relative">${avatar(p.display, '', '', p.id)}<span class="sdot ${statusClass(p.status, friend ? on(p.id) : true)}"></span></div><div class="grow" style="min-width:0"><b>${esc(p.display)}</b> <span class="faint small">${esc(p.name)}</span><div class="small dim">${friend ? (on(p.id) ? 'Friend · online' : 'Friend') : 'Online now'}</div></div>${done[p.id] ? `<button disabled>${esc(done[p.id])}</button>` : `<button class="primary" data-add="${p.id}" title="${friend ? 'Adds them straight in: the group shows up on their left bar' : 'The group shows up on their left bar as an invitation they can join'}">${friend ? 'Add' : 'Invite'}</button>`}</div>`;
    return `<h4 class="online-head">Your friends</h4>${friends.length ? friends.map((f) => row(f, true)).join('') : '<p class="dim small">No friends to add. Make friends in 👥 Friends.</p>'}
      <h4 class="online-head">Online on ${esc(acc.host)}</h4>${!acc.onlinePeople ? '<p class="dim small">Looking…</p>' : others.length ? others.map((p) => row(p, false)).join('') : '<p class="dim small">Nobody else is on right now.</p>'}`;
  };
  const m = modal(`<h3>Invite people to ${esc(sp.name)}</h3><div class="invite-people">${draw()}</div>
    <div class="actions"><button data-x="codes" style="margin-right:auto" title="For people who aren't on comms yet, or are on another server">🔗 Invite links…</button><button class="primary" data-x="c">Done</button></div>`);
  const box = m.querySelector('.invite-people');
  const wire = () => box.querySelectorAll('[data-add]').forEach((b) => (b.onclick = async () => {
    const id = +b.dataset.add; b.disabled = true;
    try { const r = await acc.api('POST', `/api/spaces/${sp.id}/add-person`, { user_id: id }); done[id] = r.added ? 'Added ✓' : 'Invited ✓'; toast(r.added ? `${r.display} is in ${sp.name} now` : `${r.display} is invited: ${sp.name} is on their left bar`); } catch (e) { toast(e.message, true); b.disabled = false; }
    box.innerHTML = draw(); wire();
  }));
  wire();
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=codes]').onclick = () => { closeModal(); invitesDialog(acc, sp); };
  await loadOnline(acc);
  if (box.isConnected) { box.innerHTML = draw(); wire(); }
}
async function reloadFriends(acc) {
  try { acc.state.friends = (await acc.api('GET', '/api/friends')).friends; } catch (e) { return; }
  document.querySelectorAll('#toasts .toast[data-key^="friend:"]').forEach((t) => { const f = acc.state.friends.find((x) => 'friend:' + x.id === t.dataset.key); if (!f || f.state !== 'in') t.remove(); });
  if (acc === curAcc()) { renderSide(); if (view.kind === 'home' && view.friends) renderMain(); }
  renderRail();
}

// ---------- time-outs ----------
function myQuiet(acc, sp) { const me = sp && sp.members.find((x) => x.id === acc.state.user.id); return me && me.quiet_until && me.quiet_until > Date.now() ? me.quiet_until : 0; }
function quietNote(acc, sp) { const q = myQuiet(acc, sp); return q ? `<div class="quiet-note">⏸ You're in a time-out in this group until ${new Date(q).toLocaleString()}. You can read, but not write, react or talk.</div>` : ''; }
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
function socialSpaceItems(acc, sp, items, own = items) {
  const at = items.findIndex((i) => /Invite people/.test(i.label));
  // Invite people… (friends and people online) comes first; the links to share sit right after it
  if (can(sp, 'invite')) items.splice(at >= 0 ? at + 1 : 0, 0, { label: '🔗 Invite links', fn: () => invitesDialog(acc, sp) });
  const mod = [];
  if (can(sp, 'handle_reports')) mod.push({ label: `🚩 Reports${sp.open_reports ? ' (' + sp.open_reports + ')' : ''}`, fn: () => reportsDialog(acc, sp) });
  if (can(sp, 'view_audit')) mod.push({ label: '📜 Activity log', fn: () => auditDialog(acc, sp) });
  if (can(sp, 'manage_filters')) mod.push({ label: '🧹 Automatic filters', fn: () => filtersDialog(acc, sp) });
  if (can(sp, 'manage_emojis') && typeof stickersDialog === 'function') mod.push({ label: '🖼 Stickers', fn: () => stickersDialog(acc, sp) }, { label: '🔉 Sound pad', fn: () => soundsDialog(acc, sp) });
  const after = own.findIndex((i) => /Emojis/.test(i.label));
  own.splice(after >= 0 ? after + 1 : Math.max(0, own.length - 1), 0, ...mod);
}

// ---------- invite links (each holds a code) ----------
async function invitesDialog(acc, sp) {
  let data;
  const load = async () => { data = await acc.api('GET', `/api/spaces/${sp.id}/invites`); };
  try { await load(); } catch (e) { toast(e.message, true); return; }
  const left = (i) => i.spent ? '<span class="err-t">used up or expired</span>' : [i.max_uses ? `${i.uses} / ${i.max_uses} used` : `${i.uses} used`, i.expires ? 'until ' + new Date(i.expires).toLocaleString() : 'never expires'].join(' · ');
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">✉ Invite people to ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="dim small">Send them a link. They open it (or paste it into comms under ＋ Join or make), choose a name, and they're in.</p>
    <label>The group's main link <span class="faint">(never runs out)</span></label><div class="row"><div class="key grow" style="margin:0;overflow-wrap:anywhere">${esc(inviteLink(acc, data.main))}</div><button data-copy="${esc(inviteLink(acc, data.main))}">Copy</button>${can(sp, 'manage_servers') || rank(sp.role) >= 2 ? '<button data-x="reset" title="Make a new main link; the old one stops working">New</button>' : ''}</div>
    <h4>Links that run out</h4>
    <div class="inv-list">${data.invites.map((i) => `<div class="inv ${i.spent ? 'spent' : ''}"><code title="${esc(inviteLink(acc, i.code))}">${esc(i.code)}</code><div class="grow small">${i.note ? '<b>' + esc(i.note) + '</b> · ' : ''}${left(i)}<div class="faint">by ${esc(i.by || '?')}</div></div>${i.spent ? '' : `<button data-copy="${esc(inviteLink(acc, i.code))}">Copy link</button>`}<button class="icon" data-del="${esc(i.code)}" title="Remove">🗑</button></div>`).join('') || '<p class="faint small">None yet.</p>'}</div>
    <div class="grid3"><div><label>Works for</label><select id="iv-h">${[[1, '1 hour'], [6, '6 hours'], [24, '1 day'], [168, '7 days'], [720, '30 days'], [0, 'Ever']].map(([v, l]) => `<option value="${v}" ${v === 24 ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>People who can join with it</label><select id="iv-n">${[[1, '1'], [5, '5'], [10, '10'], [25, '25'], [100, '100'], [0, 'Any number']].map(([v, l]) => `<option value="${v}" ${v === 0 ? 'selected' : ''}>${l}</option>`).join('')}</select></div>
      <div><label>Note <span class="faint">(optional)</span></label><input id="iv-note" maxlength="60" placeholder="for the gaming club"></div></div>
    <div class="actions"><button class="primary" data-x="new">Make a link</button></div>`;
  const m = modal(draw(), 'wide');
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    m.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => { navigator.clipboard.writeText(b.dataset.copy); toast('Invite link copied'); }));
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', '/api/invites/' + b.dataset.del); await load(); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } }));
    const rs = m.querySelector('[data-x=reset]');
    if (rs) rs.onclick = async () => { if (!confirm('Make a new main link? The old one stops working.')) return; try { const v = await acc.api('POST', `/api/spaces/${sp.id}/invite`); sp.invite = v.invite; await load(); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } };
    m.querySelector('[data-x=new]').onclick = async () => {
      try { const v = await acc.api('POST', `/api/spaces/${sp.id}/invites`, { hours: +$('#iv-h').value, max_uses: +$('#iv-n').value, note: $('#iv-note').value }); navigator.clipboard.writeText(inviteLink(acc, v.code)).catch(() => {}); await load(); m.innerHTML = draw(); wire(); toast('Made a new link and copied it'); } catch (e) { toast(e.message, true); }
    };
  };
  wire();
}

// ---------- activity log ----------
const AUDIT = {
  kick: ['👢', 'removed {t}'], ban: ['⛔', 'banned {t}'], unban: ['↩', 'unbanned {t}'], role: ['🛡', 'made {t} {d}'], timeout: ['⏸', 'gave {t} a time-out'], untimeout: ['▶', 'ended the time-out of {t}'],
  nick: ['✎', 'changed the nickname of {t}'], delete_message: ['🗑', 'deleted a message by {t}'], filter: ['🧹', 'filters stopped a message by {t}'], filters: ['🧹', 'changed the automatic filters'],
  channel_create: ['＋', 'made the room'], channel_edit: ['⚙', 'edited'], channel_delete: ['🗑', 'deleted the room'], slow_mode: ['🐢', 'set slow mode'], space_rename: ['✎', 'renamed the group'],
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
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">📜 Activity log of ${esc(sp.name)}</h3><select id="au-f" style="width:auto;max-width:220px;flex:none;margin:0"><option value="">Everything</option>${Object.keys(AUDIT).map((k) => `<option value="${k}" ${k === filter ? 'selected' : ''}>${AUDIT[k][1].replace(/ ?\{[td]\}/g, '').replace(/^./, (c) => c.toUpperCase())}</option>`).join('')}</select><button class="icon" data-x="c">✕</button></div>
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
  const v = await ask('Report this message to the moderators', [{ id: 'r', label: 'What\'s wrong with it? (optional)', value: '' }], 'Report', '<p class="small dim">The moderators of this group see the message, who wrote it, and your note. The writer isn\'t told who reported it.</p>');
  if (!v) return;
  try { await acc.api('POST', `/api/messages/${id}/report`, { reason: v.r }); toast('Thanks. The moderators will have a look.'); } catch (e) { toast(e.message, true); }
}
async function reportsDialog(acc, sp, closed = false) {
  let list;
  try { list = (await acc.api('GET', `/api/spaces/${sp.id}/reports${closed ? '?closed=true' : ''}`)).reports; } catch (e) { toast(e.message, true); return; }
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">🚩 ${closed ? 'Handled reports' : 'Reports'} in ${esc(sp.name)}</h3><button data-x="sw">${closed ? 'Open reports' : 'Handled ones'}</button><button class="icon" data-x="c">✕</button></div>
    <div class="report-list">${list.map((r, i) => `<div class="report"><div class="small dim"><b>${esc(r.by || '?')}</b> reported a message in #${esc(r.channel || '?')} · ${new Date(r.created).toLocaleString()}</div>
      ${r.reason ? `<div class="r-reason">“${esc(r.reason)}”</div>` : ''}
      <div class="r-msg">${avatar(r.message.author ? r.message.author.display : '?', 'sm', '', r.message.author && r.message.author.id)}<div class="grow"><b>${esc(r.message.author ? r.message.author.display : '?')}</b> <span class="faint small">${r.message.created ? new Date(r.message.created).toLocaleString() : ''}</span><div>${md(r.message.body || '')}${(r.message.files || []).map((f) => '<div class="small">📎 ' + esc(f.name) + '</div>').join('')}</div>${r.still_there ? '' : '<div class="small faint">(the message has been deleted since)</div>'}</div></div>
      ${r.closed ? `<div class="small dim">✓ ${esc(r.outcome || 'handled')} · ${esc(r.closed_by || '')} · ${new Date(r.closed).toLocaleString()}</div>` : `<div class="row wrap" style="gap:6px">
        ${r.still_there ? `<button data-go="${i}">Show it</button><button data-del="${i}" class="danger">Delete it</button>` : ''}
        ${r.author_id && can(sp, 'timeout') ? `<button data-to="${i}">Time-out…</button>` : ''}${r.author_id && can(sp, 'ban') ? `<button data-ban="${i}" class="danger">Ban…</button>` : ''}
        <span class="grow"></span><button data-ok="${i}" class="primary">Done</button><button data-dis="${i}">Nothing wrong</button></div>`}</div>`).join('') || `<p class="dim">${closed ? 'No handled reports yet.' : 'No open reports. 🎉'}</p>`}</div>`, 'wide');
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=sw]').onclick = () => { closeModal(); reportsDialog(acc, sp, !closed); };
  const close = async (r, outcome) => { try { await acc.api('POST', '/api/reports/' + r.id, { outcome }); closeModal(); reportsDialog(acc, sp, closed); } catch (e) { toast(e.message, true); } };
  m.querySelectorAll('[data-go]').forEach((b) => (b.onclick = () => { const r = list[+b.dataset.go]; closeModal(); view.channelId = r.channel_id; go({ kind: 'space', spaceId: sp.id, channelId: r.channel_id, tab: 'channels' }); setTimeout(() => jumpTo && jumpTo(acc, r.message_id), 400); }));
  m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { const r = list[+b.dataset.del]; if (!confirm('Delete the reported message?')) return; try { await acc.api('DELETE', '/api/messages/' + r.message_id); await close(r, 'deleted the message'); } catch (e) { toast(e.message, true); } }));
  m.querySelectorAll('[data-to]').forEach((b) => (b.onclick = () => { const r = list[+b.dataset.to]; const mb = sp.members.find((x) => x.id === r.author_id); if (mb) { closeModal(); timeoutDialog(acc, sp, mb); acc.api('POST', '/api/reports/' + r.id, { outcome: 'time-out' }).catch(() => {}); } else toast('They have left the group', true); }));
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
      if (ev.request) {
        const r = ev.request, openRequests = () => { showMain(true); view.friendsTab = 'requests'; go({ acc: accounts.indexOf(acc), kind: 'home', friends: true, convId: null }); };
        // Accept or decline right here; the request also waits on the Friends page as before
        toast(`${r.display} wants to be your friend`, false, [
          ['Accept', () => addFriend(acc, r.name)],
          ['Decline', () => acc.api('DELETE', '/api/friends/' + r.id).then(() => toast('Friend request declined')).catch((err) => toast(err.message, true)), 'plain'],
        ], { open: openRequests, key: 'friend:' + r.id, ms: 60000 });
        if (typeof notify === 'function') notify(acc, 'Friend request', r.display + ' wants to be your friend');
      }
      if (ev.accepted) toast(`${ev.accepted.display} is your friend now`);
      return true;
    case 'space_invites':
      reloadSpaceInvites(acc);
      if (ev.from) {
        // hosts before 0.1.20 don't send the space's id: find it in the invites list
        const id = () => ev.space_id || (acc.state.space_invites || []).find((iv) => iv.name === ev.space)?.space_id;
        const act = (fn) => () => { const sid = id(); if (sid) fn(acc, sid); else toast('That invitation is no longer there', true); };
        toast(`${ev.from} invited you to ${ev.space}: it's on your left bar`, false, [['Join', act(joinInvite)], ['Decline', act(declineInvite), 'plain']],
          { open: act((a, sid) => { showMain(true); spaceInviteCard(a, sid); }), key: 'space:' + (ev.space_id || ev.space), ms: 60000 });
        if (typeof notify === 'function') notify(acc, 'Group invitation', `${ev.from} invited you to ${ev.space}`);
      }
      return true;
    case 'blocks':
      acc.api('GET', '/api/blocks').then((v) => { acc.state.blocks = v.blocks; if (acc === curAcc()) { renderMain(); } }).catch(() => {});
      return true;
    case 'report': return true; // the space_changed that follows brings the new count
    case 'voice_kicked':
      if (Voice.call && Voice.call.acc === acc && ev.rooms.includes(Voice.call.room)) { leaveCall(); toast(ev.why === 'disconnect' ? `${ev.by || 'A moderator'} took you out of the call` : 'You were given a time-out, so you left the call', true); }
      return true;
    // a moderator moved me to another voice channel: my app goes there
    case 'voice_move':
      if (Voice.call && Voice.call.acc === acc && Voice.call.room !== ev.room) { joinCall(acc, ev.room, ev.label); toast(`${ev.by || 'A moderator'} moved you to ${ev.label}`); }
      return true;
    case 'voice_held':
      toast(ev.deafened ? `${ev.by} deafened you: you hear nobody until they undo it` : ev.muted ? `${ev.by} muted you for everyone` : `${ev.by} let you talk again`, ev.muted || ev.deafened);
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
    case 'space-invite': { const a = el.dataset.acc != null ? accounts[+el.dataset.acc] : acc; spaceInviteCard(a, +el.dataset.id); break; }
    case 'space-invite-join': joinInvite(acc, +el.dataset.id); break;
    case 'space-invite-no': declineInvite(acc, +el.dataset.id); break;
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
      <p class="small dim">Mentions, replies to you, private messages, calls and friend requests, even when comms isn't open. Android shows a small "Ready for messages" note while this is on; you can hide it in the phone's notification settings for comms ("Waiting for messages"). Do not disturb and muted rooms are respected.</p>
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

// ---------- voice messages ----------
// Hold the 🎙 button to record and let go to send; a short tap starts a recording you stop or
// cancel with buttons. Sent as an Opus sound file with its length and a small waveform.
const VoiceRec = { cid: null, rec: null, stream: null, chunks: [], peaks: [], t0: 0, timer: null, held: false, an: null, ctx: null };
function voiceMeta(f) { return f._voice ? { voice: true, dur: f._voice.dur, peaks: f._voice.peaks } : {}; }
function canRecord() { return !!(window.MediaRecorder && navigator.mediaDevices && navigator.mediaDevices.getUserMedia); }
function voiceButton(cid) {
  if (!canRecord()) return '';
  return `<button class="icon vrec ${VoiceRec.cid === cid ? 'on' : ''}" data-vrec="${cid}" title="Voice message: hold to record, let go to send (or tap to start)">🎙️</button>`;
}
function fmtDur(s) { s = Math.max(0, Math.round(s)); return Math.floor(s / 60) + ':' + String(s % 60).padStart(2, '0'); }
async function voiceStart(cid) {
  if (VoiceRec.rec) return;
  let stream;
  try { stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } }); }
  catch (e) { toast('comms needs the microphone for voice messages', true); return false; }
  const type = ['audio/webm;codecs=opus', 'audio/ogg;codecs=opus', 'audio/mp4'].find((t) => MediaRecorder.isTypeSupported(t)) || '';
  const rec = new MediaRecorder(stream, type ? { mimeType: type, audioBitsPerSecond: 48000 } : {});
  Object.assign(VoiceRec, { cid, rec, stream, chunks: [], peaks: [], t0: Date.now() });
  rec.ondataavailable = (e) => { if (e.data.size) VoiceRec.chunks.push(e.data); };
  rec.start(250);
  // a level meter for the waveform
  try {
    VoiceRec.ctx = new AudioContext();
    const an = VoiceRec.ctx.createAnalyser(); an.fftSize = 1024;
    VoiceRec.ctx.createMediaStreamSource(stream).connect(an);
    VoiceRec.an = an;
  } catch (e) {}
  const buf = new Float32Array(1024);
  VoiceRec.timer = setInterval(() => {
    if (VoiceRec.an) { VoiceRec.an.getFloatTimeDomainData(buf); let s = 0; for (const x of buf) s += x * x; VoiceRec.peaks.push(Math.sqrt(s / buf.length)); }
    const secs = (Date.now() - VoiceRec.t0) / 1000;
    const bar = document.querySelector(`.vrec-bar[data-c="${cid}"]`);
    if (bar) { bar.querySelector('.vt').textContent = fmtDur(secs); const lv = VoiceRec.peaks[VoiceRec.peaks.length - 1] || 0; bar.querySelector('.vlevel').style.transform = `scaleX(${Math.min(1, lv * 6)})`; }
    if (secs >= 300) voiceStop(true); // five minutes at most
  }, 100);
  const comp = document.querySelector(`.composer[data-composer="${cid}"]`);
  if (comp) {
    comp.insertAdjacentHTML('afterbegin', `<div class="vrec-bar" data-c="${cid}"><span class="vdot"></span><span class="vt">0:00</span><div class="vmeter"><div class="vlevel"></div></div><span class="small faint vhint">${VoiceRec.held ? 'Let go to send' : ''}</span><button class="icon" data-vstop="cancel" title="Throw it away">🗑</button><button class="primary" data-vstop="send">Send</button></div>`);
    comp.querySelector('.vrec')?.classList.add('on');
  }
  return true;
}
async function voiceStop(sendIt) {
  const R = VoiceRec; if (!R.rec) return;
  const cid = R.cid, dur = (Date.now() - R.t0) / 1000;
  clearInterval(R.timer);
  const done = new Promise((r) => (R.rec.onstop = r));
  try { R.rec.stop(); } catch (e) {}
  await done;
  R.stream.getTracks().forEach((t) => t.stop());
  try { R.ctx && R.ctx.close(); } catch (e) {}
  const blob = new Blob(R.chunks, { type: (R.rec.mimeType || 'audio/webm').split(';')[0] });
  const peaks = R.peaks.slice();
  Object.assign(VoiceRec, { cid: null, rec: null, stream: null, chunks: [], peaks: [], an: null, ctx: null, held: false });
  document.querySelectorAll('.vrec-bar').forEach((b) => b.remove());
  document.querySelectorAll('.vrec.on').forEach((b) => b.classList.remove('on'));
  if (!sendIt) return;
  if (dur < 0.7 || blob.size < 500) { toast('Too short: hold the button while you talk'); return; }
  // 48 bars, the loudest at full height
  const bars = [], n = 48, max = Math.max(...peaks, 0.01);
  for (let i = 0; i < n; i++) { const a = Math.floor((i * peaks.length) / n), b = Math.max(a + 1, Math.floor(((i + 1) * peaks.length) / n)); bars.push(Math.round((Math.max(...peaks.slice(a, b), 0) / max) * 100) / 100); }
  const ext = blob.type.includes('mp4') ? 'm4a' : blob.type.includes('ogg') ? 'ogg' : 'webm';
  const stamp = new Date().toISOString().slice(0, 16).replace('T', ' ').replace(':', '.');
  const f = new File([blob], `Voice message ${stamp}.${ext}`, { type: blob.type });
  f._voice = { dur: Math.round(dur * 10) / 10, peaks: bars };
  pending[cid] = [...(pending[cid] || []), f];
  const ta = $(`textarea[data-draft="${cid}"]`);
  const keep = ta ? ta.value : '';
  if (ta) ta.value = '';
  await send(cid);
  const ta2 = $(`textarea[data-draft="${cid}"]`); if (ta2 && keep) { ta2.value = keep; autoGrow(ta2); }
}
document.addEventListener('pointerdown', async (e) => {
  const b = e.target.closest('[data-vrec]'); if (!b) return;
  e.preventDefault();
  if (VoiceRec.rec) { voiceStop(true); return; } // a second tap sends
  const down = Date.now();
  VoiceRec.held = true;
  const up = () => {
    document.removeEventListener('pointerup', up);
    if (!VoiceRec.rec) { VoiceRec.held = false; return; }
    if (Date.now() - down >= 450) voiceStop(true); // held: let go to send
    else { VoiceRec.held = false; const h = document.querySelector('.vhint'); if (h) h.textContent = 'Recording… tap Send when you\'re done'; }
  };
  document.addEventListener('pointerup', up);
  if (!(await voiceStart(b.dataset.vrec))) document.removeEventListener('pointerup', up);
});
document.addEventListener('click', (e) => { const b = e.target.closest('[data-vstop]'); if (b) voiceStop(b.dataset.vstop === 'send'); });

function voiceCard(f, src, enc, back, type) {
  const peaks = Array.isArray(f.peaks) && f.peaks.length ? f.peaks.slice(0, 64) : Array(32).fill(0.4);
  const bars = peaks.map((p) => `<i style="height:${Math.max(12, Math.min(100, Math.round(+p * 100) || 0))}%"></i>`).join('');
  return `<div class="voice-card"><button class="vplay" data-vplay title="Play">▶</button><div class="vwave" data-vseek>${bars}</div><span class="vdur small">${fmtDur(+f.dur || 0)}</span><button class="vspeed small" data-vspeed title="Speed">1×</button>
    <audio preload="metadata" ${src} ${enc} ${back} data-url="${esc(f.url)}" data-type="${esc(type)}" data-dur="${+f.dur || 0}"></audio></div>`;
}
function voiceUi(card) {
  const a = card.querySelector('audio'), dur = a.duration && isFinite(a.duration) ? a.duration : +a.dataset.dur || 0;
  const frac = dur ? a.currentTime / dur : 0, bars = card.querySelectorAll('.vwave i');
  bars.forEach((b, i) => b.classList.toggle('on', i / bars.length < frac));
  card.querySelector('.vplay').textContent = a.paused ? '▶' : '❚❚';
  card.querySelector('.vdur').textContent = fmtDur(a.paused && !a.currentTime ? dur : dur - a.currentTime);
}
document.addEventListener('click', (e) => {
  const card = e.target.closest('.voice-card'); if (!card) return;
  const a = card.querySelector('audio');
  if (!a.dataset.wired) {
    a.dataset.wired = 1;
    for (const ev of ['timeupdate', 'play', 'pause', 'ended']) a.addEventListener(ev, () => voiceUi(card));
    a.addEventListener('ended', () => { a.currentTime = 0; voiceUi(card); });
  }
  if (e.target.closest('[data-vplay]')) {
    if (a.paused) { document.querySelectorAll('.voice-card audio').forEach((x) => x !== a && x.pause()); a.play().catch((err) => toast('Could not play it: ' + err.message, true)); } else a.pause();
  } else if (e.target.closest('[data-vseek]')) {
    const r = e.target.closest('[data-vseek]').getBoundingClientRect(), dur = a.duration && isFinite(a.duration) ? a.duration : +a.dataset.dur;
    if (dur) { a.currentTime = ((e.clientX - r.left) / r.width) * dur; if (a.paused) a.play().catch(() => {}); }
  } else if (e.target.closest('[data-vspeed]')) {
    const next = { 1: 1.5, 1.5: 2, 2: 1 }[a.playbackRate] || 1;
    a.playbackRate = next; e.target.closest('[data-vspeed]').textContent = next + '×';
  }
});

// ---------- stickers ----------
function stickerImg(f) {
  const acc = curAcc();
  const url = /^\/files\//.test(f.url || '') ? acc.url + f.url : f.url;
  return `<img class="sticker" src="${esc(url)}" alt="${esc(f.name)}" title="${esc(f.name)}" loading="lazy">`;
}
function stickerButton(cid) {
  if (view.kind !== 'space') return '';
  const sp = curAcc().space(view.spaceId);
  return sp && (sp.stickers || []).length ? `<button class="icon" data-act="sticker-pick" data-c="${cid}" title="Send a sticker">🖼️</button>` : '';
}
function stickerPicker(el) {
  const acc = curAcc(), sp = acc.space(view.spaceId); if (!sp) return;
  const r = rectOf(el);
  menu(r.left, r.top - 300, [{ html: `<div class="sticker-grid">${sp.stickers.map((s) => `<button data-st="${s.id}" title="${esc(s.name)}"><img src="${esc(acc.url + s.url)}" alt="${esc(s.name)}"></button>`).join('')}</div>`,
    bind: (d) => d.querySelectorAll('[data-st]').forEach((b) => (b.onclick = async () => {
      closeMenu();
      try { await acc.api('POST', `/api/channels/${view.channelId}/messages`, { sticker: +b.dataset.st, thread_root: el.dataset.c === 'thread' ? view.thread : null }); } catch (e) { toast(e.message, true); }
    })) }]);
}
function stickersDialog(acc, sp) {
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">🖼️ Stickers of ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="small dim">Everyone here can send them with 🖼️ next to the message box. Square pictures look best (PNG, GIF, WebP or JPEG, up to 1 MB; moving GIFs move).</p>
    <div class="sticker-grid big">${(sp.stickers || []).map((s) => `<div class="st-item"><img src="${esc(acc.url + s.url)}" alt=""><div class="small">${esc(s.name)}</div><button class="icon" data-del="${s.id}" title="Delete">🗑</button></div>`).join('') || '<p class="faint">None yet.</p>'}</div>
    <div class="row" style="gap:8px;margin-top:10px"><input id="st-name" placeholder="Name (shown when you point at it)" maxlength="30" class="grow"><button id="st-pick">Choose a picture…</button></div><div class="err" id="st-err"></div>`;
  const m = modal(draw(), 'wide');
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', '/api/stickers/' + b.dataset.del); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } }));
    $('#st-pick').onclick = () => {
      const name = $('#st-name').value.trim();
      if (!name) { $('#st-err').textContent = 'First give it a name.'; return; }
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/gif,image/webp,image/jpeg';
      inp.onchange = async () => {
        const f = inp.files[0]; if (!f) return;
        if (f.size > 1024 * 1024) { $('#st-err').textContent = 'That picture is ' + fmtSize(f.size) + '; a sticker can be up to 1 MB.'; return; }
        try { const up = await upload(acc, f, f.name); await acc.api('POST', `/api/spaces/${sp.id}/stickers`, { name, file: up.id }); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); toast('Added ' + name); } catch (e) { $('#st-err').textContent = e.message; }
      };
      inp.click();
    };
  };
  wire();
}

// ---------- forwarding ----------
function fwdLine(f) {
  return `<div class="fwd"><span class="fwd-mark">↪ Forwarded</span> from <b>${esc(f.from)}</b>${f.where ? ` · ${esc(f.where)}` : ''}${f.created ? ` · <span class="faint">${new Date(f.created).toLocaleString()}</span>` : ''}</div>`;
}
async function forwardDialog(acc, id) {
  const m = findMsg(acc, id); if (!m) return;
  const fromDm = view.kind === 'home';
  let where = '';
  if (fromDm) where = 'a private conversation';
  else { const sp = acc.space(view.spaceId), ch = sp && sp.channels.find((c) => c.id === view.channelId); where = (ch ? '#' + ch.name : '') + (sp ? ' · ' + sp.name : ''); }
  const fwd = { from: m.as_name || (m.author && m.author.display) || '?', where, created: m.created };
  const targets = [];
  for (const sp of acc.state.spaces) for (const c of sp.channels) if (c.kind === 'text' && can(sp, 'send', c)) targets.push({ kind: 'ch', id: c.id, label: '# ' + c.name, sub: sp.name, sp });
  for (const c of acc.state.convs) targets.push({ kind: 'conv', id: c.id, label: '🔒 ' + convTitle(acc, c), sub: 'private conversation' });
  const preview = (m.body || '').slice(0, 200) || (m.files || []).map((f) => (f.voice ? '🎙 voice message' : '📎 ' + f.name)).join(', ');
  const d = modal(`<div class="row"><h3 class="grow" style="margin:0">↪ Forward</h3><button class="icon" data-x="c">✕</button></div>
    <div class="fwd-preview">${fwdLine(fwd)}<div class="small">${esc(preview)}</div></div>
    <input id="fw-q" placeholder="Find a room or chat" autocomplete="off">
    <div class="fw-list" id="fw-list"></div>
    ${fromDm ? '<p class="small dim">From a private chat into a room, the message (and its files) can be read by everyone in that room and by the server.</p>' : ''}`);
  d.querySelector('[data-x=c]').onclick = closeModal;
  const draw = () => {
    const q = $('#fw-q').value.trim().toLowerCase();
    $('#fw-list').innerHTML = targets.filter((t) => !q || (t.label + ' ' + t.sub).toLowerCase().includes(q)).slice(0, 60).map((t, i) => `<button class="fw-t" data-i="${targets.indexOf(t)}"><span class="grow">${esc(t.label)}</span><span class="faint small">${esc(t.sub)}</span></button>`).join('') || '<p class="faint small">Nothing matches.</p>';
    $('#fw-list').querySelectorAll('[data-i]').forEach((b) => (b.onclick = async () => {
      const t = targets[+b.dataset.i];
      b.disabled = true; b.querySelector('.grow').textContent = 'Forwarding…';
      try { await forwardTo(acc, m, fromDm, t, fwd); closeModal(); toast('Forwarded to ' + t.label); }
      catch (e) { toast('Not forwarded: ' + e.message, true); b.disabled = false; draw(); }
    }));
  };
  $('#fw-q').oninput = draw; draw(); $('#fw-q').focus();
}
// A file as it can be read here: plain files are fetched, encrypted ones opened.
async function fileBlob(f, e2e) {
  const url = e2e ? await decryptedBlob(f.url, f.key, f.iv, f.type) : (/^\//.test(f.url) ? curAcc().url + f.url : f.url);
  const r = await fetch(url); if (!r.ok) throw new Error('could not fetch ' + f.name);
  return r.blob();
}
async function forwardTo(acc, m, fromDm, t, fwd) {
  const files = m.files || [];
  if (t.kind === 'ch') {
    let out = files;
    if (fromDm) { // encrypted files are opened and sent again, plain
      out = [];
      for (const f of files) { const b = await fileBlob(f, true); const r = await upload(acc, b, f.name); out.push({ url: r.url, name: r.name, size: r.size, type: f.type || fileType(f), ...(f.voice ? { voice: true, dur: f.dur, peaks: f.peaks } : {}) }); }
    } else out = files.map((f) => { const { url, name, size, type, voice, dur, peaks, sticker } = f; return { url, name, size, type, voice, dur, peaks, sticker }; });
    await acc.api('POST', `/api/channels/${t.id}/messages`, { body: m.body || '', files: out, fwd });
    return;
  }
  // into a private conversation: sealed for its members
  const c = acc.conv(t.id);
  const sealed = [];
  for (const f of files) {
    if (fromDm && f.key) { sealed.push(f); continue; } // already encrypted: the key travels inside the sealed message
    const b = await fileBlob(f, false);
    const e = await CX.encryptFile(await b.arrayBuffer());
    const r = await upload(acc, new Blob([e.data]), f.name + '.enc');
    sealed.push({ url: r.url, name: f.name, size: f.size, type: f.type || fileType(f), key: e.key, iv: e.iv, ...(f.voice ? { voice: true, dur: f.dur, peaks: f.peaks } : {}) });
  }
  const recipients = [];
  for (const a of c.members) recipients.push({ addr: a, pub: await acc.pubOf(a) });
  const msgId = CX.newId();
  const content = { text: m.body || '', files: sealed, fwd };
  const envelope = await CX.seal(content, { msgId, sender: acc.addr, myPriv: acc.priv, recipients });
  acc.plain.set(msgId, content);
  await acc.api('POST', `/api/convs/${c.id}/messages`, { id: msgId, envelope });
}
document.addEventListener('click', (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  if (el.dataset.act === 'forward-msg') forwardDialog(curAcc(), el.dataset.id);
  else if (el.dataset.act === 'sticker-pick') stickerPicker(el);
});

// ---------- the Podium (a call where speakers talk and everyone else listens) ----------
function podiumOf(c) {
  if (!c || !c.podium) return null;
  const sp = c.acc.state.spaces.find((s) => s.channels.some((x) => 'ch:' + x.id === c.room));
  const ch = sp && sp.channels.find((x) => 'ch:' + x.id === c.room);
  const me = (c.users || []).find((u) => u.user_id + ':' + u.conn === c.myKey) || {};
  return { sp, ch, speaker: !!me.speaker, hand: !!me.hand, mod: !!(sp && can(sp, 'stage', ch)) };
}
function drawPodium(stage, c, pd, tiles) {
  const speakers = tiles.filter((t) => !t.listener), listeners = tiles.filter((t) => t.listener);
  const hands = listeners.filter((t) => t.hand);
  const vids = speakers.filter((t) => t.stream);
  const face = (t, big) => `<div class="pd-person ${big ? 'big' : ''}" data-key="${esc(t.key)}">${avatar(t.avatar, big ? 'lg' : '', `data-speak="${esc(t.key)}"`, +String(t.key).split(':')[0] || null, Voice.call && Voice.call.acc)}<div class="small pd-name">${esc(t.label)}${t.hand ? ' ✋' : ''}${t.user && t.user.muted && !t.listener ? ' 🎙̸' : ''}</div>
    ${pd.mod && t.user && !t.me ? `<div class="pd-acts">${t.listener ? `<button class="small" data-act="stage-up" data-uid="${t.user.user_id}" title="Bring up to speak">⬆ Speak</button>` : `<button class="small" data-act="stage-listen" data-uid="${t.user.user_id}" title="Back to listening">⬇</button>`}</div>` : ''}
    ${!t.me && !t.listener ? `<button class="icon pd-vol" data-act="user-menu" data-peer="${esc(t.key)}" title="Volume">🔊</button>` : ''}</div>`;
  stage.className = 'stage podium';
  stage.innerHTML = `<div class="pd-wrap">
    <div class="pd-head"><span class="pd-title">🎤 ${esc(pd.ch ? pd.ch.name : 'Podium')}</span><span class="faint small">${speakers.length} speaking · ${listeners.length} listening</span></div>
    ${vids.length ? '<div class="pd-videos"></div>' : ''}
    <div class="pd-speakers">${speakers.map((t) => face(t, true)).join('') || '<p class="faint">Nobody is speaking yet.</p>'}</div>
    ${pd.mod && hands.length ? `<div class="pd-sec">✋ Asking to speak</div><div class="pd-list">${hands.map((t) => face(t)).join('')}</div>` : ''}
    <div class="pd-sec">Listening</div><div class="pd-list">${listeners.filter((t) => !(pd.mod && t.hand)).map((t) => face(t)).join('') || '<span class="faint small">Nobody else yet.</span>'}</div>
  </div>`;
  const box = stage.querySelector('.pd-videos');
  if (box) for (const t of vids) { const el = document.createElement('div'); el.className = 'vtile'; el.appendChild(videoFor(t.key, t.stream)); el.insertAdjacentHTML('beforeend', `<div class="label">${esc(t.label)}</div>`); box.appendChild(el); }
}

// ---------- the sound pad ----------
function padSounds(c) {
  if (!c || !/^ch:/.test(c.room)) return null;
  const sp = c.acc.state.spaces.find((s) => s.channels.some((x) => 'ch:' + x.id === c.room));
  const ch = sp && sp.channels.find((x) => 'ch:' + x.id === c.room);
  if (!sp || !(sp.sounds || []).length || !can(sp, 'soundboard', ch)) return null;
  return sp;
}
function soundPadButton(c) { return padSounds(c) ? '<button data-act="sound-pad" title="Play a sound for everyone in the call">🔉 Sounds</button>' : ''; }
function soundPad(el) {
  const c = Voice.call, sp = padSounds(c); if (!sp) return;
  const r = rectOf(el), hear = store.get('padHear', true), vol = store.get('padVolume', 0.7);
  menu(r.left, r.top - 320, [{ html: `<div class="pad-grid">${sp.sounds.map((s) => `<button data-snd="${s.id}" title="${esc(s.name)}"><span class="pad-e">${esc(s.emoji || '🔉')}</span><span class="small">${esc(s.name)}</span></button>`).join('')}</div>
    <div class="row pad-opts small"><label class="row" style="gap:6px"><input type="checkbox" id="pad-hear" ${hear ? 'checked' : ''}> Hear sounds</label><input type="range" id="pad-vol" min="0" max="1" step="0.05" value="${vol}" title="How loud sounds play for you" class="grow"></div>`,
    bind: (d) => {
      d.querySelectorAll('[data-snd]').forEach((b) => (b.onclick = () => { c.acc.send({ t: 'sound', room: c.room, id: +b.dataset.snd }); b.classList.add('on'); setTimeout(() => b.classList.remove('on'), 400); }));
      d.querySelector('#pad-hear').onchange = (e) => store.set('padHear', e.target.checked);
      d.querySelector('#pad-vol').oninput = (e) => store.set('padVolume', +e.target.value);
    } }]);
}
const PadPlaying = new Set();
function playPadSound(acc, ev) {
  const c = Voice.call;
  if (!c || c.acc !== acc || c.room !== ev.room || c.deafened || !store.get('padHear', true)) return;
  if (!/^\/files\//.test(ev.url || '')) return;
  if (PadPlaying.size >= 3) return; // no more than three at once
  const a = new Audio(acc.url + ev.url);
  a.volume = Math.max(0, Math.min(1, (+ev.volume || 1) * store.get('padVolume', 0.7)));
  const o = AudioPrefs.get().output; if (o && o !== 'default' && a.setSinkId) a.setSinkId(o).catch(() => {});
  PadPlaying.add(a);
  const done = () => PadPlaying.delete(a);
  a.onended = a.onerror = done; setTimeout(() => { a.pause(); done(); }, 15000); // 15 seconds at most
  a.play().catch(done);
  window.lastPadSound = ev; // for the tests
  toast(`${ev.emoji || '🔉'} ${ev.by}: ${ev.name}`);
}
function soundsDialog(acc, sp) {
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">🔉 Sound pad of ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="small dim">People in a call here can play these for everyone in it (🔉 Sounds in the call bar). Keep them short: up to 1 MB (MP3, OGG, WAV, WebM or M4A), and they stop after 15 seconds.</p>
    <div class="pad-grid big">${(sp.sounds || []).map((s) => `<div class="st-item"><button class="pad-e" data-try="${esc(s.url)}" data-v="${s.volume}" title="Listen">${esc(s.emoji || '🔉')}</button><div class="small">${esc(s.name)}</div><button class="icon" data-del="${s.id}" title="Delete">🗑</button></div>`).join('') || '<p class="faint">None yet.</p>'}</div>
    <div class="row" style="gap:8px;margin-top:10px"><input id="sn-emoji" placeholder="🔔" maxlength="4" style="width:56px"><input id="sn-name" placeholder="Name" maxlength="30" class="grow">
      <select id="sn-vol" title="How loud"><option value="1">Loud</option><option value="0.6" selected>Normal</option><option value="0.3">Quiet</option></select><button id="sn-pick">Choose a sound…</button></div><div class="err" id="sn-err"></div>`;
  const m = modal(draw(), 'wide');
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    m.querySelectorAll('[data-try]').forEach((b) => (b.onclick = () => { const a = new Audio(acc.url + b.dataset.try); a.volume = +b.dataset.v || 1; a.play().catch(() => {}); setTimeout(() => a.pause(), 15000); }));
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', '/api/sounds/' + b.dataset.del); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } }));
    $('#sn-pick').onclick = () => {
      const name = $('#sn-name').value.trim();
      if (!name) { $('#sn-err').textContent = 'First give it a name.'; return; }
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'audio/*,.mp3,.ogg,.wav,.webm,.m4a';
      inp.onchange = async () => {
        const f = inp.files[0]; if (!f) return;
        if (f.size > 1024 * 1024) { $('#sn-err').textContent = 'That sound is ' + fmtSize(f.size) + '; a sound can be up to 1 MB.'; return; }
        try { const up = await upload(acc, f, f.name); await acc.api('POST', `/api/spaces/${sp.id}/sounds`, { name, emoji: $('#sn-emoji').value.trim(), file: up.id, volume: +$('#sn-vol').value }); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); toast('Added ' + name); } catch (e) { $('#sn-err').textContent = e.message; }
      };
      inp.click();
    };
  };
  wire();
}
