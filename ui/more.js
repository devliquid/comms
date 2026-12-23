// more.js: what 0.1.6 added. Roles and channel permissions, forum channels, side threads, saved
// messages, slash commands, polls, the space's own emojis, webhooks and bots. It uses app.js's
// globals (curAcc, view, modal, toast, md, esc, …) and is loaded after it.
'use strict';

// ---------- the space's own emojis ----------
function emojiMap(acc, spaceId) {
  acc = acc || curAcc();
  if (!acc || !acc.state) return null;
  const sp = acc.space(spaceId != null ? spaceId : view.kind === 'space' ? view.spaceId : null);
  if (!sp || !(sp.emojis || []).length) return null;
  if (!sp._emo || sp._emo.src !== sp.emojis) sp._emo = { src: sp.emojis, map: new Map(sp.emojis.map((e) => [e.name, acc.url + e.url])) };
  return sp._emo.map;
}
function reactEmoji(e) {
  const m = /^:([a-z0-9_]{2,32}):$/.exec(e || ''), map = m && emojiMap();
  return m && map && map.has(m[1]) ? `<img class="cemoji" src="${esc(map.get(m[1]))}" alt="${esc(e)}">` : esc(e);
}

// ---------- roles: colours on names ----------
function topRole(sp, m) {
  if (!sp || !m || !(m.roles || []).length) return null;
  let top = null;
  for (const r of sp.roles || []) if (!r.base && m.roles.includes(r.id) && (!top || r.position > top.position)) top = r;
  return top;
}
function roleColor(sp, uid) {
  if (!sp) return '';
  const r = topRole(sp, sp.members.find((x) => x.id === uid));
  return r && /^#[0-9a-f]{6}$/i.test(r.color) ? `style="color:${r.color}"` : '';
}

// ---------- saved messages ----------
// Space messages are saved on the host; private ones only on this device (the host can't read them).
const Saved = { list: [] };
const localSaved = () => store.get('savedDm', {});
function savedSet(acc) {
  if (!acc.saved) {
    acc.saved = new Set(Object.keys(localSaved()).filter((k) => k.startsWith(acc.host + '|')).map((k) => k.slice(acc.host.length + 1)));
    if (acc.state) loadSaved(acc);
  }
  return acc.saved;
}
async function loadSaved(acc) {
  try { const v = await acc.api('GET', '/api/saved'); for (const id of v.ids) acc.saved.add(String(id)); acc.savedList = v.messages; } catch (e) { acc.savedList = []; }
  if (acc === curAcc()) refreshMain();
}
async function toggleSave(acc, id) {
  const set = savedSet(acc), on = !set.has(String(id));
  if (view.kind === 'home') {
    const all = localSaved(), k = acc.host + '|' + id;
    if (on) {
      const m = findMsg(acc, id); if (!m) return;
      all[k] = { conv: view.convId, id: m.id, body: m.body, author: m.author.display, created: m.created, at: Date.now(), files: (m.files || []).map((f) => ({ name: f.name })) };
      set.add(String(id));
    } else { delete all[k]; set.delete(String(id)); }
    store.set('savedDm', all);
    refreshMain();
  } else {
    try { await acc.api(on ? 'PUT' : 'DELETE', '/api/saved/' + id); } catch (e) { toast(e.message, true); return; }
  }
  toast(on ? 'Saved. Find it any time under 🔖.' : 'Removed from Saved');
}
async function renderSaved(right, acc, head) {
  right.dataset.panel = 'saved';
  if (!acc.savedList) {
    right.innerHTML = `<div class="panel">${head('🔖 Saved')}<div class="messages"><div class="empty">Loading…</div></div></div>`;
    savedSet(acc);
    if (!acc.savedList) await loadSaved(acc);
    if (view.panel !== 'saved') return;
  }
  const dms = Object.entries(localSaved()).filter(([k]) => k.startsWith(acc.host + '|')).map(([, v]) => ({ ...v, author: { display: v.author }, dm: true })).sort((a, b) => (b.at || 0) - (a.at || 0));
  Saved.list = [...acc.savedList, ...dms];
  const row = (m, i) => {
    const where = m.dm ? '🔒 ' + esc(convTitle(acc, acc.conv(m.conv)) || 'a private conversation') : esc(m.space_name || '') + ' · #' + esc(m.channel_name || '');
    const text = m.title ? m.title + ' — ' + plainText(m.body || '') : plainText(m.body || '') || (m.files || []).map((f) => '📎 ' + f.name).join('  ');
    return `<div class="hit" data-act="saved-hit" data-i="${i}">${avatar(m.author.display, 'sm', '', m.author.id)}<div class="grow" style="min-width:0"><div class="small"><b>${esc(m.author.display)}</b> <span class="faint">${where} · ${new Date(m.created).toLocaleDateString()}</span></div><div class="hit-body">${esc(text.slice(0, 300))}</div></div><button class="icon" data-act="unsave" data-i="${i}" title="Remove from Saved">✕</button></div>`;
  };
  right.innerHTML = `<div class="panel">${head('🔖 Saved')}<div class="messages">${Saved.list.length ? Saved.list.map(row).join('') + '<p class="small faint" style="padding:8px 14px">Saved messages from private conversations are kept on this device only.</p>' : '<div class="empty"><p>Nothing saved yet.</p><p class="small faint">Use 🔖 on any message to keep it here, in groups and in private chats.</p></div>'}</div></div>`;
}
async function openSaved(acc, m) {
  if (!m) return;
  showMain(true);
  if (m.dm) {
    go({ kind: 'home', convId: m.conv });
    for (let i = 0; i < 30 && !(acc.dmShown.get(m.conv) || []).some((x) => String(x.id) === String(m.id)); i++) await new Promise((r) => setTimeout(r, 100));
    jumpTo(acc, m.id);
    return;
  }
  if (view.kind !== 'space' || view.spaceId !== m.space_id) Object.assign(view, { kind: 'space', spaceId: m.space_id, tab: 'channels', channelId: null });
  if (view.tab !== 'channels') view.tab = 'channels';
  openHit(acc, m);
}

// ---------- side threads, shown inline under a message ----------
const Inline = new Set();
function threadChip(acc, m) {
  const open = Inline.has(m.id);
  let h = `<div class="thread-chip"><span data-act="thread" data-id="${m.id}">💬 ${m.replies} ${m.replies === 1 ? 'reply' : 'replies'} <span class="faint">· ${fmtTime(m.last_reply)}</span></span><button class="linkish" data-act="thread-inline" data-id="${m.id}" title="${open ? 'Fold the replies away' : 'Show the replies under the message'}">${open ? '▾ Hide' : '▸ Show here'}</button></div>`;
  if (open) {
    const list = (acc.threads.get(m.id) || null);
    const replies = list ? list.filter((r) => r.id !== m.id) : null;
    h += `<div class="inline-thread">${!replies ? '<div class="small faint">Loading…</div>' : replies.slice(-6).map((r) => `<div class="iline">${avatar(r.as_name || r.author.display, 'sm', '', r.as_name ? null : r.author.id)}<div class="grow" style="min-width:0"><b>${esc(r.as_name || r.author.display)}</b> <span class="faint small">${fmtTime(r.created)}</span><div class="ibody">${r.poll ? '📊 ' + esc(r.poll.question) : md(r.body)}</div></div></div>`).join('')}
      ${replies && replies.length > 6 ? `<div class="small"><a href="#" data-act="thread" data-id="${m.id}">See all ${replies.length} replies</a></div>` : ''}<div class="small"><a href="#" data-act="thread" data-id="${m.id}">↩ Reply in the thread</a></div></div>`;
  }
  return h;
}
async function toggleInline(acc, id) {
  if (Inline.has(id)) { Inline.delete(id); refreshMain(); return; }
  Inline.add(id); refreshMain();
  if (!acc.threads.has(id)) {
    try { const v = await acc.api('GET', `/api/channels/${view.channelId}/messages?thread=${id}`); acc.threads.set(id, v.messages); } catch (e) { toast(e.message, true); Inline.delete(id); }
    refreshMain();
  }
}

// ---------- polls ----------
function pollCard(acc, m) {
  const p = m.poll, me = acc.state.user.id;
  const total = new Set(p.votes.flat()).size;
  const mine = p.votes.map((v) => v.includes(me));
  const results = mine.some(Boolean) || p.closed;
  const sp = acc.space(view.spaceId), ch = sp && curChannel(acc, sp);
  const closer = !p.closed && (p.created_by === me || can(sp, 'manage_messages', ch));
  const rows = p.options.map((o, i) => {
    const n = p.votes[i].length, pct = total ? Math.round((n / total) * 100) : 0;
    return `<button class="poll-opt ${mine[i] ? 'mine' : ''}" data-act="poll-vote" data-pid="${p.id}" data-mid="${m.id}" data-i="${i}" ${p.closed ? 'disabled' : ''} title="${results && n ? esc(reactNames(acc, p.votes[i], false)) : ''}"><span class="poll-bar" style="width:${results ? pct : 0}%"></span><span class="poll-mark">${p.multi ? (mine[i] ? '☑' : '☐') : mine[i] ? '◉' : '○'}</span><span class="grow">${esc(o)}</span>${results ? `<b>${pct}%</b><span class="faint small">${n}</span>` : ''}</button>`;
  }).join('');
  const state = p.closed ? 'Closed' : p.closes ? 'Closes ' + untilText(p.closes) : 'Open';
  return `<div class="poll"><div class="poll-q">📊 ${esc(p.question)}</div>${rows}<div class="poll-foot small faint">${total} ${total === 1 ? 'vote' : 'votes'} · ${state}${p.multi ? ' · pick as many as you like' : ''}${!results ? ' · vote to see the results' : ''}${closer ? ` · <a href="#" data-act="poll-close" data-pid="${p.id}">close the poll</a>` : ''}</div></div>`;
}
async function pollVote(acc, pid, mid, i) {
  const m = findMsg(acc, mid) || (acc.threads.get(view.thread) || []).find((x) => x.id === mid);
  const p = m && m.poll; if (!p || p.closed) return;
  const me = acc.state.user.id;
  let picks = p.votes.map((v, k) => (v.includes(me) ? k : -1)).filter((k) => k >= 0);
  if (p.multi) picks = picks.includes(i) ? picks.filter((k) => k !== i) : [...picks, i];
  else picks = picks.includes(i) ? [] : [i];
  try { await acc.api('POST', `/api/polls/${pid}/vote`, { options: picks }); } catch (e) { toast(e.message, true); }
}
async function pollDialog(acc, cid, preset = '') {
  if (view.kind !== 'space') { toast('Polls are for rooms in a group.', true); return; }
  const parts = preset.split('|').map((x) => x.trim()).filter(Boolean);
  const opts = parts.length > 1 ? parts.slice(1) : ['', ''];
  const m = modal(`<h3>📊 New poll</h3><label>Question</label><input id="pl-q" maxlength="200" value="${esc(parts[0] || '')}" placeholder="What should we play on Friday?">
    <label>Answers</label><div id="pl-opts"></div><button class="ghost small" id="pl-add">＋ Add an answer</button>
    <label class="check"><input type="checkbox" id="pl-multi"> People can pick more than one</label>
    <label>Closes</label><select id="pl-h"><option value="0">When someone closes it</option><option value="1">In an hour</option><option value="24">In a day</option><option value="72">In 3 days</option><option value="168">In a week</option></select>
    <div class="err" id="pl-err"></div><div class="actions"><button data-x="c">Cancel</button><button class="primary" id="pl-go">Start the poll</button></div>`);
  const draw = (vals) => { $('#pl-opts').innerHTML = vals.map((v, i) => `<div class="row"><input class="grow pl-o" maxlength="80" value="${esc(v)}" placeholder="Answer ${i + 1}">${vals.length > 2 ? `<button class="icon" data-rm="${i}" title="Remove">✕</button>` : ''}</div>`).join(''); };
  const vals = () => [...m.querySelectorAll('.pl-o')].map((x) => x.value);
  draw(opts);
  m.querySelector('[data-x=c]').onclick = closeModal;
  $('#pl-add').onclick = () => { const v = vals(); if (v.length < 10) { v.push(''); draw(v); m.querySelectorAll('.pl-o')[v.length - 1].focus(); } };
  $('#pl-opts').onclick = (e) => { const b = e.target.closest('[data-rm]'); if (b) { const v = vals(); v.splice(+b.dataset.rm, 1); draw(v); } };
  $('#pl-go').onclick = async () => {
    try {
      await acc.api('POST', `/api/channels/${view.channelId}/polls`, { question: $('#pl-q').value, options: vals().map((x) => x.trim()).filter(Boolean), multi: $('#pl-multi').checked, hours: +$('#pl-h').value, thread_root: cid === 'thread' ? view.thread : null });
      closeModal();
    } catch (e) { $('#pl-err').textContent = e.message; }
  };
  setTimeout(() => $(parts[0] ? '.pl-o' : '#pl-q').focus(), 30);
}

// ---------- slash commands ----------
const SLASH = [
  ['shrug', '¯\\_(ツ)_/¯ after your message', '[message]'],
  ['tableflip', '(╯°□°)╯︵ ┻━┻', '[message]'],
  ['unflip', '┬─┬ノ( º _ ºノ)', '[message]'],
  ['me', 'Says it as something you do: *waves*', 'action'],
  ['spoiler', 'Hides the message until someone clicks it', 'message'],
  ['roll', 'Rolls dice: /roll, /roll 2d6, /roll 3d8+2', '[dice] [note]'],
  ['poll', 'Starts a poll: /poll Question | Answer | Answer', '[question | answers]', true],
  ['code', 'Sends a code block: /code python print("hi")', '[language] code'],
  ['help', 'Shows these commands', ''],
];
const Slash = { open: false, items: [], i: 0, ta: null };
function slashInput(t) {
  const m = /^\/(\w*)$/.exec(t.value.slice(0, t.selectionStart));
  if (!m || t.selectionStart !== t.value.length) return closeSlash();
  const q = m[1].toLowerCase();
  const items = SLASH.filter((c) => c[0].startsWith(q) && (view.kind === 'space' || !c[3]));
  if (!items.length) return closeSlash();
  Object.assign(Slash, { open: true, items, i: 0, ta: t });
  drawSlash();
}
function drawSlash() {
  let el = $('#slash-pop');
  if (!el) {
    el = document.createElement('div'); el.id = 'slash-pop'; el.className = 'mention-pop slash-pop'; document.body.appendChild(el);
    el.addEventListener('mousedown', (ev) => { const b = ev.target.closest('[data-i]'); if (b) { ev.preventDefault(); Slash.i = +b.dataset.i; pickSlash(); } });
  }
  el.innerHTML = Slash.items.map((c, i) => `<div class="${i === Slash.i ? 'on' : ''}" data-i="${i}"><b>/${c[0]}</b> <span class="faint small">${esc(c[2])}</span><div class="small dim">${esc(c[1])}</div></div>`).join('');
  const r = Slash.ta.getBoundingClientRect();
  el.style.left = r.left + 'px'; el.style.bottom = innerHeight - r.top + 6 + 'px'; el.style.width = Math.min(420, r.width) + 'px';
}
function closeSlash() { Slash.open = false; const el = $('#slash-pop'); if (el) el.remove(); }
function pickSlash() {
  const c = Slash.items[Slash.i], t = Slash.ta; if (!c || !t) return closeSlash();
  t.value = '/' + c[0] + (c[2] ? ' ' : '');
  closeSlash(); t.focus(); t.selectionStart = t.selectionEnd = t.value.length;
}
function slashKey(e) {
  if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); Slash.i = (Slash.i + (e.key === 'ArrowDown' ? 1 : -1) + Slash.items.length) % Slash.items.length; drawSlash(); return true; }
  if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && Slash.ta && Slash.ta.value !== '/' + Slash.items[Slash.i][0])) { e.preventDefault(); pickSlash(); return true; }
  if (e.key === 'Escape') { e.preventDefault(); closeSlash(); return true; }
  closeSlash();
  return false;
}
document.addEventListener('focusout', (e) => { if (Slash.open && e.target === Slash.ta) setTimeout(closeSlash, 150); });

// The same dice as the host rolls in spaces, for private conversations.
function localRoll(rest) {
  const [d = '', ...note] = rest.trim().split(/\s+/);
  const m = /^(\d*)d(\d+)([+-]\d+)?$/i.exec(d || '1d20');
  const n = m ? +(m[1] || 1) : 0, s = m ? +m[2] : 0, k = m && m[3] ? +m[3] : 0;
  if (!m || n < 1 || n > 50 || s < 2 || s > 1000 || Math.abs(k) > 1000) return `🎲 couldn't roll "${d.slice(0, 20)}": write it like 1d20, 2d6 or 3d8+2`;
  const rolls = Array.from({ length: n }, () => 1 + Math.floor((crypto.getRandomValues(new Uint32Array(1))[0] / 2 ** 32) * s));
  const total = rolls.reduce((a, b) => a + b, 0) + k;
  const parts = rolls.map(String); if (k) parts.push(k > 0 ? String(k) : `(${k})`);
  const sum = parts.length > 1 ? `${parts.join(' + ')} = **${total}**` : `**${total}**`;
  return `🎲 rolled ${n}d${s}${k > 0 ? '+' + k : k < 0 ? k : ''}: ${sum}${note.length ? ' — ' + note.join(' ').slice(0, 200) : ''}`;
}
// What a /command becomes: the text to send, or null when there is nothing to send.
async function slashCommand(acc, cid, text) {
  const m = /^\/(\w+)(?:[ \t]+([\s\S]*))?$/.exec(text);
  if (!m) return text;
  const rest = (m[2] || '').trim();
  switch (m[1].toLowerCase()) {
    case 'shrug': return (rest + ' ¯\\_(ツ)_/¯').trim();
    case 'tableflip': return (rest + ' (╯°□°)╯︵ ┻━┻').trim();
    case 'unflip': return (rest + ' ┬─┬ノ( º _ ºノ)').trim();
    case 'me': return rest ? `*${rest.replace(/\*/g, '')}*` : null;
    case 'spoiler': return rest ? `||${rest.replace(/\|\|/g, '|')}||` : null;
    case 'roll': return view.kind === 'space' ? text : localRoll(rest);
    case 'poll': {
      if (view.kind !== 'space') { toast('Polls are for rooms in a group.', true); return null; }
      const parts = rest.split('|').map((x) => x.trim()).filter(Boolean);
      if (parts.length >= 3) {
        try { await acc.api('POST', `/api/channels/${view.channelId}/polls`, { question: parts[0], options: parts.slice(1), thread_root: cid === 'thread' ? view.thread : null }); } catch (e) { toast(e.message, true); }
      } else pollDialog(acc, cid, rest);
      return null;
    }
    case 'code': {
      const c = /^(\S+)\s+([\s\S]+)$/.exec(rest);
      if (c && Code.langOf(c[1])) return '```' + c[1] + '\n' + c[2] + '\n```';
      return rest ? '```\n' + rest + '\n```' : null;
    }
    case 'help': {
      const w = modal(`<h3>Slash commands</h3><p class="small dim">Type them at the start of a message. Anything else that starts with / is sent as it is.</p><table class="slash-help">${SLASH.filter((c) => view.kind === 'space' || !c[3]).map((c) => `<tr><td><b>/${c[0]}</b> <span class="faint">${esc(c[2])}</span></td><td>${esc(c[1])}</td></tr>`).join('')}</table>
        <p class="small dim">Also: <code>||hidden text||</code> for a spoiler, <code>\`\`\`js</code> … <code>\`\`\`</code> for code, and <code>:name:</code> for one of the group's own emojis.</p><div class="actions"><button class="primary" data-x="c">Done</button></div>`);
      w.querySelector('[data-x=c]').onclick = closeModal;
      return null;
    }
    default: return text;
  }
}

// ---------- forum channels ----------
const Forum = { tag: '', sort: 'active' };
function forumKey(ch) { return ch.id + '|' + Forum.tag + '|' + Forum.sort; }
function forumTouched(acc, channelId) {
  if (!acc.forum) return;
  for (const k of [...acc.forum.keys()]) if (k.startsWith(channelId + '|')) acc.forum.delete(k);
  if (acc === curAcc() && view.kind === 'space' && view.channelId === channelId && (view.tab || 'channels') === 'channels') {
    const sp = acc.space(view.spaceId), ch = sp && curChannel(acc, sp);
    if (ch && ch.kind === 'forum') renderMain();
  }
}
async function loadForum(acc, ch) {
  const key = forumKey(ch);
  if (!acc.forum) acc.forum = new Map();
  if (acc.forumLoading === key) return;
  acc.forumLoading = key;
  try { const p = new URLSearchParams({ sort: Forum.sort }); if (Forum.tag) p.set('tag', Forum.tag); const v = await acc.api('GET', `/api/channels/${ch.id}/posts?${p}`); acc.forum.set(key, v); } catch (e) { toast(e.message, true); acc.forum.set(key, { posts: [] }); }
  acc.forumLoading = null;
  if (view.channelId === ch.id) renderMain();
}
function renderForum(main, acc, sp, ch) {
  const keep = { t: $('#fp-title')?.value, b: $('#fp-body')?.value, tags: [...$$('.fp-tag.on')].map((x) => x.dataset.tag) };
  if (Forum.ch !== ch.id) { Forum.ch = ch.id; Forum.tag = ''; }
  const data = acc.forum && acc.forum.get(forumKey(ch));
  const tags = ch.tags || [];
  const writer = can(sp, 'send', ch);
  let h = `<div class="main-head"><span class="title">🗂 ${esc(ch.name)}</span><span class="topic">${esc(ch.topic || '')}</span><button class="hbtn ${view.panel === 'search' ? 'on' : ''}" data-act="search" title="Find in ${esc(sp.name)}">🔍 Find</button>${moreBox([
    `<button class="icon ${view.panel === 'saved' ? 'on' : ''}" data-act="saved" title="Saved messages">🔖</button>`,
    `<button class="icon ${chMuted(acc, sp, ch) ? 'on' : ''}" data-act="mute-ch" data-id="${ch.id}" title="${isMuted(acc, 'ch:' + ch.id) ? 'Turn alerts for this forum back on' : 'No alerts from this forum'}">${chMuted(acc, sp, ch) ? '🔔' : '🔕'}</button>`])}${writer ? `<button class="primary" data-act="forum-new">${view.newPost ? 'Cancel' : '＋ New post'}</button>` : ''}</div>`;
  h += `<div class="forum"><div class="forum-bar"><div class="tags">${['', ...tags].map((t) => `<button class="tag ${Forum.tag === t ? 'on' : ''}" data-act="forum-tag" data-tag="${esc(t)}">${t ? esc(t) : 'All posts'}</button>`).join('')}</div><span class="grow"></span><select id="forum-sort" title="Order"><option value="active">Newest activity</option><option value="new" ${Forum.sort === 'new' ? 'selected' : ''}>Newest posts</option></select></div>`;
  if (view.newPost && writer) {
    h += `<div class="post-new"><input id="fp-title" maxlength="120" placeholder="Title" value="${esc(keep.t || '')}">${tags.length ? `<div class="tags"><span class="small dim">Tags:</span>${tags.map((t) => `<button class="tag fp-tag ${(keep.tags || []).includes(t) ? 'on' : ''}" data-tag="${esc(t)}" type="button">${esc(t)}</button>`).join('')}</div>` : ''}<textarea id="fp-body" rows="5" placeholder="What's it about? Markdown, code blocks and ||spoilers|| work here.">${esc(keep.b || '')}</textarea><div class="row"><span class="grow small faint">Replies go in the post's own thread.</span><button class="primary" data-act="forum-post">Post</button></div></div>`;
  }
  if (!data) { h += '<div class="empty">Loading…</div></div>'; main.innerHTML = h; wireForum(acc, ch); loadForum(acc, ch); renderRight(); return; }
  h += data.posts.length ? `<div class="posts">${data.posts.map((p) => {
    const snip = (p.body || '').replace(/```[\s\S]*?```/g, '[code]').replace(/\|\|[^|]*\|\|/g, '▒▒▒').replace(/\s+/g, ' ').slice(0, 180);
    return `<div class="post-card ${view.thread === p.id ? 'on' : ''}" data-act="thread" data-id="${p.id}">${avatar(p.as_name || p.author.display, 'sm', '', p.as_name ? null : p.author.id)}<div class="grow" style="min-width:0"><div class="post-title">${esc(p.title || '(no title)')}</div>${(p.tags || []).length ? `<div class="tags">${p.tags.map((t) => `<span class="tag">${esc(t)}</span>`).join('')}</div>` : ''}<div class="post-snip">${esc(snip)}</div><div class="small faint">${esc(p.as_name || p.author.display)} · ${fmtTime(p.created)}</div></div><div class="post-count" title="Replies">💬 ${p.replies || 0}${p.last_reply ? `<div class="small faint">${fmtTime(p.last_reply)}</div>` : ''}</div></div>`;
  }).join('')}</div>` : `<div class="empty"><h2>No posts${Forum.tag ? ' tagged ' + esc(Forum.tag) : ''} yet</h2><p class="dim">A forum keeps each topic in a post of its own, with a title, tags and its own replies.</p></div>`;
  main.innerHTML = h + '</div>';
  wireForum(acc, ch);
  renderRight();
}
function wireForum(acc, ch) {
  const sel = $('#forum-sort'); if (sel) sel.onchange = () => { Forum.sort = sel.value; renderMain(); };
  $$('.fp-tag').forEach((b) => (b.onclick = () => b.classList.toggle('on')));
}
async function submitPost(acc) {
  const title = $('#fp-title').value.trim(), body = $('#fp-body').value.trim();
  if (!title) { toast('Give the post a title.', true); return; }
  try {
    const m = await acc.api('POST', `/api/channels/${view.channelId}/messages`, { body, title, tags: [...$$('.fp-tag.on')].map((x) => x.dataset.tag), files: [] });
    view.newPost = false; $('#fp-title').value = ''; $('#fp-body').value = '';
    forumTouched(acc, view.channelId);
    view.thread = m.id; renderRight();
  } catch (e) { toast(e.message, true); }
}

// ---------- roles and permissions ----------
const Perms = { list: null };
async function permCatalog(acc) { if (!Perms.list) Perms.list = (await acc.api('GET', '/api/perms')).perms; return Perms.list; }
async function freshSpace(acc, sp) { const v = await acc.api('GET', '/api/spaces/' + sp.id); const i = acc.state.spaces.findIndex((x) => x.id === v.id); if (i >= 0) acc.state.spaces[i] = v; return v; }
async function rolesDialog(acc, sp) {
  let cat; try { cat = await permCatalog(acc); } catch (e) { toast(e.message, true); return; }
  const draw = () => {
    const base = (b) => sp.roles.find((r) => r.base === b) || { perms: [] };
    const custom = sp.roles.filter((r) => !r.base).sort((a, b) => b.position - a.position);
    const cols = [{ ...base('member'), label: 'Everyone' }, { ...base('moderator'), label: 'Moderator' }, ...custom.map((r) => ({ ...r, label: r.name }))];
    const admin = rank(sp.role) >= 2;
    const head = cols.map((c, i) => `<th><div class="rcol" ${c.color ? `style="color:${esc(c.color)}"` : ''}>${esc(c.label)}</div>${c.base ? (admin ? '' : '<div class="small faint">admins change it</div>') : `<div class="racts"><button class="icon" data-rename="${c.id}" title="Name and colour">✎</button>${i > 2 ? `<button class="icon" data-up="${c.id}" title="Higher">▲</button>` : ''}${i < cols.length - 1 ? `<button class="icon" data-down="${c.id}" title="Lower">▼</button>` : ''}<button class="icon" data-del="${c.id}" title="Delete the role">🗑</button></div>`}</th>`).join('');
    const rows = cat.map((p) => `<tr><td>${esc(p.label)}${p.channel ? '' : ' <span class="faint small" title="Set for the whole group; room permissions can\'t change it">(group)</span>'}</td>${cols.map((c) => `<td><input type="checkbox" data-role="${c.id}" data-perm="${p.key}" ${c.perms.includes(p.key) ? 'checked' : ''} ${(!c.base || admin) && can(sp, p.key) ? '' : 'disabled'}></td>`).join('')}<td class="faint">✓</td></tr>`).join('');
    return `<div class="row"><h3 class="grow" style="margin:0">🛡 Who can do what · ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
      <p class="small dim">Everyone has the Everyone column. Moderators get theirs on top, and people with a role get that role's too. Higher roles are listed first: you can only change roles below your own and only hand out permissions you have. Admins and the owner can always do everything. To change one room, open it with ⚙ and press 🛡 Permissions.</p>
      <div class="matrix-wrap"><table class="matrix"><thead><tr><th></th>${head}<th><div class="rcol">Admin</div></th></tr></thead><tbody>${rows}</tbody></table></div>
      <div class="actions"><button data-x="new">＋ New role</button><span class="grow"></span><button class="primary" data-x="c">Done</button></div>`;
  };
  const m = modal(draw(), 'wide');
  const redraw = async () => { sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); };
  const nameColor = async (r) => {
    const v = await ask(r ? 'Edit role' : 'New role', [{ id: 'n', label: 'Name', value: r ? r.name : '', placeholder: 'Builders' }, { id: 'c', label: 'Colour of names (like #e67e22; empty for none)', value: r ? r.color : '', placeholder: '#e67e22' }], r ? 'Save' : 'Create');
    if (!v) rolesDialog(acc, sp); // asking closed the table; cancelling brings it back
    return v;
  };
  const wire = () => {
    m.querySelectorAll('[data-x=c]').forEach((b) => (b.onclick = closeModal));
    m.querySelector('[data-x=new]').onclick = async () => { const v = await nameColor(null); if (!v) return; try { await acc.api('POST', `/api/spaces/${sp.id}/roles`, { name: v.n, color: v.c, perms: [] }); } catch (e) { toast(e.message, true); } await freshSpace(acc, sp).catch(() => {}); rolesDialog(acc, acc.space(sp.id)); };
    m.querySelectorAll('input[data-role]').forEach((cb) => (cb.onchange = async () => {
      const r = sp.roles.find((x) => x.id === +cb.dataset.role); if (!r) return;
      const perms = cb.checked ? [...new Set([...r.perms, cb.dataset.perm])] : r.perms.filter((p) => p !== cb.dataset.perm);
      try { await acc.api('PATCH', '/api/roles/' + r.id, { perms }); r.perms = perms; } catch (e) { toast(e.message, true); cb.checked = !cb.checked; }
    }));
    m.querySelectorAll('[data-rename]').forEach((b) => (b.onclick = async () => { const r = sp.roles.find((x) => x.id === +b.dataset.rename); const v = await nameColor(r); if (!v) return; try { await acc.api('PATCH', '/api/roles/' + r.id, { name: v.n, color: v.c }); } catch (e) { toast(e.message, true); } await freshSpace(acc, sp).catch(() => {}); rolesDialog(acc, acc.space(sp.id)); }));
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { const r = sp.roles.find((x) => x.id === +b.dataset.del); if (!confirm(`Delete the role "${r.name}"? People who have it keep everything else.`)) return; try { await acc.api('DELETE', '/api/roles/' + r.id); } catch (e) { toast(e.message, true); } redraw(); }));
    const move = async (id, dir) => {
      const list = sp.roles.filter((r) => !r.base).sort((a, b) => b.position - a.position);
      const i = list.findIndex((r) => r.id === id), j = i + dir; if (j < 0 || j >= list.length) return;
      const a = list[i], b = list[j];
      try { await acc.api('PATCH', '/api/roles/' + a.id, { position: b.position === a.position ? a.position - dir : b.position }); await acc.api('PATCH', '/api/roles/' + b.id, { position: a.position }); } catch (e) { toast(e.message, true); }
      redraw();
    };
    m.querySelectorAll('[data-up]').forEach((b) => (b.onclick = () => move(+b.dataset.up, -1)));
    m.querySelectorAll('[data-down]').forEach((b) => (b.onclick = () => move(+b.dataset.down, 1)));
  };
  wire();
}
function memberRolesDialog(acc, sp, mb) {
  const custom = (sp.roles || []).filter((r) => !r.base).sort((a, b) => b.position - a.position);
  const m = modal(`<h3>🛡 Roles of ${esc(mb.display)}</h3><p class="small dim">${mb.role === 'member' ? '' : `Also a${mb.role === 'admin' ? 'n' : ''} ${esc(mb.role)} of this group. `}You can give roles that are below your own.</p>
    ${custom.map((r) => `<label class="check"><input type="checkbox" value="${r.id}" ${(mb.roles || []).includes(r.id) ? 'checked' : ''}> <span ${r.color ? `style="color:${esc(r.color)}"` : ''}>${esc(r.name)}</span></label>`).join('')}
    <div class="err" id="mr-err"></div><div class="actions"><button data-x="c">Cancel</button><button class="primary" data-x="ok">Save</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=ok]').onclick = async () => {
    try { await acc.api('PUT', `/api/spaces/${sp.id}/members/${mb.id}/roles`, { roles: [...m.querySelectorAll('input:checked')].map((x) => +x.value) }); closeModal(); } catch (e) { $('#mr-err').textContent = e.message; }
  };
}
async function overridesDialog(acc, sp, ch) {
  let cat, cur;
  try { cat = (await permCatalog(acc)).filter((p) => p.channel); cur = (await acc.api('GET', `/api/channels/${ch.id}/overrides`)).overrides; } catch (e) { toast(e.message, true); return; }
  const state = new Map(); // "target|perm" -> 'allow' | 'deny'
  for (const o of cur) { for (const p of o.allow) state.set(o.target + '|' + p, 'allow'); for (const p of o.deny) state.set(o.target + '|' + p, 'deny'); }
  const cols = [['member', 'Everyone', ''], ['moderator', 'Moderator', ''], ...(sp.roles || []).filter((r) => !r.base).sort((a, b) => b.position - a.position).map((r) => ['role:' + r.id, r.name, r.color])];
  const mark = { allow: '✓', deny: '✕', '': '/' };
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">🛡 Permissions in ${ch.kind === 'category' ? '' : '#'}${esc(ch.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="small dim">Click a box to go through <b>/</b> (as everywhere else), <b class="ok">✓</b> (allowed here) and <b class="bad">✕</b> (not allowed here). A ✓ on a role wins over a ✕ on Everyone. Rooms inside this one follow these settings unless they have their own. Admins always have every permission.</p>
    <div class="matrix-wrap"><table class="matrix ov"><thead><tr><th></th>${cols.map((c) => `<th><div class="rcol" ${c[2] ? `style="color:${esc(c[2])}"` : ''}>${esc(c[1])}</div></th>`).join('')}</tr></thead><tbody>
    ${cat.map((p) => `<tr><td>${esc(p.label)}</td>${cols.map((c) => { const v = state.get(c[0] + '|' + p.key) || ''; return `<td><button class="tri ${v}" data-t="${esc(c[0])}" data-p="${p.key}">${mark[v]}</button></td>`; }).join('')}</tr>`).join('')}</tbody></table></div>
    <div class="actions"><button data-x="priv" title="Nobody but admins sees it until you allow roles">🔒 Make private</button><button data-x="clear">Clear all</button><span class="grow"></span><button data-x="c">Cancel</button><button class="primary" data-x="ok">Save</button></div>`, 'wide');
  const paint = () => m.querySelectorAll('.tri').forEach((b) => { const v = state.get(b.dataset.t + '|' + b.dataset.p) || ''; b.className = 'tri ' + v; b.textContent = mark[v]; });
  m.querySelectorAll('[data-x=c]').forEach((b) => (b.onclick = closeModal));
  m.querySelectorAll('.tri').forEach((b) => (b.onclick = () => { const k = b.dataset.t + '|' + b.dataset.p, v = state.get(k) || ''; const next = v === '' ? 'allow' : v === 'allow' ? 'deny' : ''; if (next) state.set(k, next); else state.delete(k); paint(); }));
  m.querySelector('[data-x=clear]').onclick = () => { state.clear(); paint(); };
  m.querySelector('[data-x=priv]').onclick = () => { state.set('member|view', 'deny'); state.set('moderator|view', 'deny'); paint(); toast('Now press ✓ under View for the roles that may see it, then Save.'); };
  m.querySelector('[data-x=ok]').onclick = async () => {
    const out = cols.map(([t]) => ({ target: t, allow: cat.filter((p) => state.get(t + '|' + p.key) === 'allow').map((p) => p.key), deny: cat.filter((p) => state.get(t + '|' + p.key) === 'deny').map((p) => p.key) })).filter((o) => o.allow.length || o.deny.length);
    try { await acc.api('PUT', `/api/channels/${ch.id}/overrides`, { overrides: out }); closeModal(); toast('Saved the permissions of ' + ch.name); } catch (e) { toast(e.message, true); }
  };
}

// ---------- the space's own emojis ----------
function emojisDialog(acc, sp) {
  const draw = () => `<div class="row"><h3 class="grow" style="margin:0">😀 Emojis of ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <p class="small dim">Everyone here can use them in messages as <code>:name:</code> and as reactions. Small square pictures work best (PNG, GIF, WebP or JPEG, up to 512 KB).</p>
    <div class="emoji-list">${(sp.emojis || []).map((e) => `<div class="emoji-row"><img class="cemoji big" src="${esc(acc.url + e.url)}" alt=""><code class="grow">:${esc(e.name)}:</code><button class="icon" data-del="${e.id}" title="Delete">🗑</button></div>`).join('') || '<p class="faint">None yet.</p>'}</div>
    <div class="row" style="gap:8px;margin-top:10px"><input id="em-name" placeholder="name (letters, digits, _)" maxlength="32" class="grow"><button id="em-pick">Choose a picture…</button></div><div class="err" id="em-err"></div>`;
  const m = modal(draw());
  const wire = () => {
    m.querySelector('[data-x=c]').onclick = closeModal;
    m.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', '/api/emojis/' + b.dataset.del); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); } catch (e) { toast(e.message, true); } }));
    $('#em-pick').onclick = () => {
      const name = $('#em-name').value.trim().toLowerCase().replace(/^:|:$/g, '');
      if (!/^[a-z0-9_]{2,32}$/.test(name)) { $('#em-err').textContent = 'First give it a name: 2 to 32 letters, digits or _.'; return; }
      const inp = document.createElement('input'); inp.type = 'file'; inp.accept = 'image/png,image/gif,image/webp,image/jpeg';
      inp.onchange = async () => {
        const f = inp.files[0]; if (!f) return;
        if (f.size > 512 * 1024) { $('#em-err').textContent = 'That picture is ' + fmtSize(f.size) + '; an emoji can be up to 512 KB.'; return; }
        try { const up = await upload(acc, f, f.name); await acc.api('POST', `/api/spaces/${sp.id}/emojis`, { name, file: up.id }); sp = await freshSpace(acc, sp); m.innerHTML = draw(); wire(); toast(`Added :${name}:`); } catch (e) { $('#em-err').textContent = e.message; }
      };
      inp.click();
    };
  };
  wire();
}

// ---------- webhooks and bots ----------
async function integrationsDialog(acc, sp) {
  let data;
  try { data = await acc.api('GET', `/api/spaces/${sp.id}/integrations`); } catch (e) { toast(e.message, true); return; }
  const chans = sp.channels.filter((c) => c.kind === 'text' || c.kind === 'forum');
  const url = (h) => acc.url + h.path;
  const m = modal(`<div class="row"><h3 class="grow" style="margin:0">🔌 Bots and connections · ${esc(sp.name)}</h3><button class="icon" data-x="c">✕</button></div>
    <h4>Webhooks</h4><p class="small dim">A webhook is a secret address other programs post to: GitHub, a 3D printer (OctoPrint, Klipper), Home Assistant, a status page, your own scripts. Anyone with the address can post in its room, so keep it private.</p>
    ${data.webhooks.map((h) => `<div class="intg"><div class="row"><b class="grow">${esc(h.name)}</b><select data-move="${h.id}">${chans.map((c) => `<option value="${c.id}" ${c.id === h.channel_id ? 'selected' : ''}># ${esc(c.name)}</option>`).join('')}</select><button class="icon" data-ren="${h.id}" title="Rename">✎</button><button class="icon" data-delhook="${h.id}" title="Delete">🗑</button></div>
      <div class="row small"><code class="grow hookurl">${esc(url(h))}</code><button class="small" data-copy="${esc(url(h))}">Copy</button><button class="small" data-copy="${esc(url(h) + '/github')}" title="Payload URL for GitHub (content type application/json)">Copy for GitHub</button></div></div>`).join('') || '<p class="faint small">No webhooks yet.</p>'}
    <div class="row intg-new" style="gap:8px"><input id="wh-name" placeholder="Name, like Printer or GitHub" maxlength="40" class="grow"><select id="wh-ch">${chans.map((c) => `<option value="${c.id}" ${c.id === view.channelId ? 'selected' : ''}># ${esc(c.name)}</option>`).join('')}</select><button class="primary" data-x="newhook">＋ Webhook</button></div>
    <details class="small"><summary>How to post to a webhook</summary><pre class="howto">curl -X POST -H "Content-Type: application/json" \\
  -d '{"content": "Print finished: benchy.gcode (42 min)"}' \\
  ${esc(data.webhooks[0] ? url(data.webhooks[0]) : acc.url + '/hooks/ID/KEY')}</pre><p>It takes JSON with <code>content</code> (or <code>text</code>), an optional <code>username</code> to post as, and Discord-style <code>embeds</code> (title, description, url, fields), or plain text. Markdown works. For GitHub, use "Copy for GitHub" as the payload URL with content type <code>application/json</code>: pushes, pull requests, issues, releases and workflow runs show up as short summaries.</p></details>
    <h4>Bots</h4><p class="small dim">Bots are programs with an account of their own, made in Settings → Bots by anyone on ${esc(acc.host)}. What they may do here is set by roles, like for people.</p>
    ${data.bots.map((b) => `<div class="intg row"><span class="botag">BOT</span><b>${esc(b.display)}</b><span class="faint small grow">@${esc(b.name)}${b.owner ? ' · made by ' + esc(b.owner) : ''}</span><button class="small danger" data-kick="${b.id}">Remove</button></div>`).join('') || '<p class="faint small">No bots in this group.</p>'}
    <div class="row" style="gap:8px"><input id="bt-name" placeholder="The bot's name, like trivia-bot" class="grow"><button class="primary" data-x="addbot">＋ Add bot</button></div>
    <div class="err" id="ig-err"></div>`, 'wide');
  const again = () => integrationsDialog(acc, sp);
  const err = (e) => { $('#ig-err').textContent = e.message; };
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelectorAll('[data-copy]').forEach((b) => (b.onclick = () => navigator.clipboard.writeText(b.dataset.copy).then(() => toast('Copied. Keep it secret.'), () => toast(b.dataset.copy))));
  m.querySelector('[data-x=newhook]').onclick = async () => { try { await acc.api('POST', `/api/channels/${$('#wh-ch').value}/webhooks`, { name: $('#wh-name').value }); again(); } catch (e) { err(e); } };
  m.querySelectorAll('[data-move]').forEach((s) => (s.onchange = async () => { try { await acc.api('PATCH', '/api/webhooks/' + s.dataset.move, { channel_id: +s.value }); toast('Moved'); } catch (e) { err(e); } }));
  m.querySelectorAll('[data-ren]').forEach((b) => (b.onclick = async () => { const h = data.webhooks.find((x) => x.id === +b.dataset.ren); const v = await ask('Rename webhook', [{ id: 'n', label: 'Name', value: h.name }], 'Save'); if (v) { try { await acc.api('PATCH', '/api/webhooks/' + h.id, { name: v.n }); } catch (e) { toast(e.message, true); } } again(); }));
  m.querySelectorAll('[data-delhook]').forEach((b) => (b.onclick = async () => { if (!confirm('Delete this webhook? Programs using its address can no longer post.')) return; try { await acc.api('DELETE', '/api/webhooks/' + b.dataset.delhook); again(); } catch (e) { err(e); } }));
  m.querySelector('[data-x=addbot]').onclick = async () => { try { await acc.api('POST', `/api/spaces/${sp.id}/bots`, { name: $('#bt-name').value }); again(); } catch (e) { err(e); } };
  m.querySelectorAll('[data-kick]').forEach((b) => (b.onclick = async () => { try { await acc.api('DELETE', `/api/spaces/${sp.id}/members/${b.dataset.kick}`); again(); } catch (e) { err(e); } }));
}
async function botsSettings(sec) {
  const acc = curAcc();
  if (!acc || !acc.state) { sec.innerHTML = '<p class="dim">Sign in first.</p>'; return; }
  let bots = [];
  try { bots = (await acc.api('GET', '/api/bots')).bots; } catch (e) { sec.innerHTML = `<p class="err">${esc(e.message)}</p>`; return; }
  const start = (token, name) => `<div class="warnbox">This is <b>${esc(name)}</b>'s key. It is shown only now: copy it somewhere safe. Anyone with it can act as the bot.</div><div class="key" id="bot-key">${esc(token)}</div><button id="bot-copy">Copy the key</button>
    <p class="small dim">A bot in a few lines of JavaScript (Node 22 or newer, nothing to install). Get the kit from <a href="${esc(acc.url)}/sdk/comms-bot.mjs" data-ext target="_blank" rel="noopener">${esc(acc.url)}/sdk/comms-bot.mjs</a> and save it next to bot.mjs:</p>
    <pre class="howto">import { Bot } from './comms-bot.mjs';
const bot = new Bot({ host: '${esc(acc.host)}', token: process.env.COMMS_BOT_TOKEN });
bot.command('ping', (msg) => msg.reply('pong'));
bot.command('roll', (msg) => msg.reply('/roll ' + (msg.text.split(' ')[1] || '1d20')));
await bot.start();</pre>`;
  sec.innerHTML = `<p class="dim small">Bots are programs that chat: quiz games, dice, welcome messages, word filters, reminders. Each bot has its own account on <b>${esc(acc.host)}</b> and a key your program signs in with. Then someone who manages integrations in a group adds it there (the group's ▾ More → Bots and connections). Bots can post, react, edit and delete their messages, make polls, and kick or ban if a role allows it. They can't join voice calls, so music bots aren't possible.</p>
    <div id="bot-list">${bots.map((b) => `<div class="intg"><div class="row"><span class="botag">BOT</span><b>${esc(b.display)}</b><span class="faint small grow">@${esc(b.name)} · ${b.spaces.length ? 'in ' + b.spaces.map((s) => esc(s.name)).join(', ') : 'not in any group yet'}</span><button class="small" data-ren="${b.id}">Rename</button><button class="small" data-key="${b.id}">New key</button><button class="small danger" data-del="${b.id}">Delete</button></div></div>`).join('') || '<p class="faint">You have no bots yet.</p>'}</div>
    <div class="row" style="gap:8px;margin-top:8px"><input id="bot-name" placeholder="name (like trivia-bot)" maxlength="32" class="grow"><input id="bot-disp" placeholder="shown name (like Trivia)" maxlength="40" class="grow"><button class="primary" id="bot-new">＋ New bot</button></div><div class="err" id="bot-err"></div><div id="bot-out"></div>
    <p class="small faint">The bot kit, the full guide and two example bots are on every host: <a href="${esc(acc.url)}/sdk/bot-api.md" target="_blank" rel="noopener">the guide</a>, <a href="${esc(acc.url)}/sdk/comms-bot.mjs" target="_blank" rel="noopener">comms-bot.mjs</a>, <a href="${esc(acc.url)}/sdk/dice-and-trivia.mjs" target="_blank" rel="noopener">dice-and-trivia.mjs</a> and <a href="${esc(acc.url)}/sdk/word-filter.mjs" target="_blank" rel="noopener">word-filter.mjs</a>.</p>`;
  const show = (token, name) => { $('#bot-out').innerHTML = start(token, name); $('#bot-copy').onclick = () => navigator.clipboard.writeText(token).then(() => toast('Key copied')); };
  $('#bot-new').onclick = async () => { try { const b = await acc.api('POST', '/api/bots', { name: $('#bot-name').value, display: $('#bot-disp').value }); await botsSettings(sec); show(b.token, b.display); } catch (e) { $('#bot-err').textContent = e.message; } };
  sec.querySelectorAll('[data-key]').forEach((b) => (b.onclick = async () => { if (!confirm('Make a new key? The old one stops working at once.')) return; try { const v = await acc.api('POST', `/api/bots/${b.dataset.key}/token`); show(v.token, bots.find((x) => x.id === +b.dataset.key).display); } catch (e) { toast(e.message, true); } }));
  sec.querySelectorAll('[data-ren]').forEach((b) => (b.onclick = async () => { const bot = bots.find((x) => x.id === +b.dataset.ren); const v = await ask('Rename bot', [{ id: 'n', label: 'Shown name', value: bot.display }], 'Save'); if (v) { try { await acc.api('PATCH', '/api/bots/' + bot.id, { display: v.n }); } catch (e) { toast(e.message, true); } settingsDialog('bots'); } else settingsDialog('bots'); }));
  sec.querySelectorAll('[data-del]').forEach((b) => (b.onclick = async () => { if (!confirm('Delete this bot? It leaves every group and its key stops working. Its old messages stay.')) return; try { await acc.api('DELETE', '/api/bots/' + b.dataset.del); botsSettings(sec); } catch (e) { toast(e.message, true); } }));
}
function chatSettings(sec) {
  const ck = (id, key, label, def) => `<label class="check"><input type="checkbox" id="${id}" data-key="${key}" ${store.get(key, def) ? 'checked' : ''}> ${label}</label>`;
  sec.innerHTML = `${ck('c-code', 'autoCode', 'Put pasted code in a code block by itself', true)}${ck('c-spoil', 'spoilersOpen', 'Show spoilers without clicking', false)}${ck('c-lines', 'codeLines', 'Line numbers in code blocks', true)}
    ${ck('c-lp', 'linkPreviews', 'Show previews of links (title and picture, fetched by the host)', true)}${ck('c-lpp', 'linkPreviewsPrivate', 'Also in private conversations (the host then sees which links you open there)', false)}
    <p class="small dim">Type <b>/</b> at the start of a message for commands like /poll, /roll, /spoiler and /shrug, or /help for the list.</p>`;
  sec.querySelectorAll('input[data-key]').forEach((c) => (c.onchange = () => { store.set(c.dataset.key, c.checked); chatLook(); }));
}
function chatLook() {
  document.body.classList.toggle('spoilers-open', !!store.get('spoilersOpen', false));
  document.body.classList.toggle('no-code-lines', !store.get('codeLines', true));
}
chatLook();

// ---------- clicks ----------
document.addEventListener('click', async (e) => {
  const el = e.target.closest('[data-act]'); if (!el) return;
  const acc = curAcc(), id = el.dataset.id;
  switch (el.dataset.act) {
    case 'spoiler': el.classList.add('shown'); break;
    case 'copy-code': navigator.clipboard.writeText(Code.textOf(el.closest('.codeblock'))).then(() => toast('Code copied'), () => toast('Could not copy', true)); break;
    case 'run-code': Code.run(el.closest('.codeblock')); break;
    case 'saved': view.panel = view.panel === 'saved' ? null : 'saved'; view.thread = null; if (view.panel) acc.savedList = null; renderMain(); break;
    case 'save-msg': toggleSave(acc, id); break;
    case 'saved-hit': openSaved(acc, Saved.list[+el.dataset.i]); break;
    case 'unsave': {
      const m = Saved.list[+el.dataset.i]; if (!m) break;
      if (m.dm) { const all = localSaved(); delete all[acc.host + '|' + m.id]; store.set('savedDm', all); savedSet(acc).delete(String(m.id)); }
      else { try { await acc.api('DELETE', '/api/saved/' + m.id); } catch (err) { toast(err.message, true); break; } }
      acc.savedList = (acc.savedList || []).filter((x) => x !== m); renderRight();
      break;
    }
    case 'poll-vote': pollVote(acc, +el.dataset.pid, +el.dataset.mid, +el.dataset.i); break;
    case 'poll-close': e.preventDefault(); if (confirm('Close this poll? Nobody can vote after that.')) acc.api('POST', `/api/polls/${el.dataset.pid}/close`).catch((err) => toast(err.message, true)); break;
    case 'new-poll': pollDialog(acc, el.dataset.c, ''); break;
    case 'thread-inline': toggleInline(acc, +id); break;
    case 'forum-tag': Forum.tag = el.dataset.tag; renderMain(); break;
    case 'forum-new': view.newPost = !view.newPost; renderMain(); setTimeout(() => { const t = $('#fp-title'); if (t) t.focus(); }, 30); break;
    case 'forum-post': submitPost(acc); break;
    case 'search-clear': Search.f = { from: '', in: '', has: '', after: '', before: '', pinned: false }; $('#right').dataset.panel = ''; renderRight(); runSearch(acc, Search.q); break;
  }
});
