// comms: things the people in a call do together: a whiteboard, looking at a 3D model, party games,
// instant replay of a shared screen, and live captions. Everything goes through the host's "together"
// messages, which reach only the people in the call; what a latecomer needs is kept by the host.

const Together = {
  room: '', acc: null,
  act: null,         // what the call is doing on its big area: { kind: 'board' | 'model' | 'game', ... }
  hidden: false,     // this person closed it just for themselves
  kept: {},          // app -> { state, list: [data] } as the host keeps it
  handlers: {},      // app -> fn(data, ev)
  draws: {},         // things that redraw when their app changes
};
window.commsTogether = Together;

function tgSend(app, data, opts = {}) {
  const c = Voice.call; if (!c) return;
  c.acc.send({ t: 'together', room: c.room, app, data, ...(opts.keep ? { keep: opts.keep } : {}), ...(opts.to ? { to: opts.to } : {}) });
  // what this person sends counts for them too (the host sends it only to the others)
  tgApply(app, data, opts.keep || '', { from: c.acc.state.user.id, by: c.acc.state.user.display, mine: true });
}
function tgKept(app) { return Together.kept[app] || (Together.kept[app] = { state: null, list: [] }); }
function tgApply(app, data, keep, ev) {
  const k = tgKept(app);
  if (keep === 'set') k.state = data;
  else if (keep === 'add') k.list.push(data);
  else if (keep === 'remove') k.list = k.list.filter((x) => !(x && data && x.id === data.id));
  else if (keep === 'clear') { k.list = []; k.state = null; }
  const h = Together.handlers[app];
  if (h) try { h(data, { ...ev, keep }); } catch (e) { console.error('together', app, e); }
}
// a new call (or none): forget what the last one did
function tgCheckRoom() {
  const c = Voice.call, room = c ? c.room : '';
  if (room === Together.room) return;
  Together.room = room; Together.acc = c ? c.acc : null;
  Together.act = null; Together.hidden = false; Together.kept = {};
  for (const f of Object.values(Together.draws)) if (f.reset) f.reset();
}
function onTogether(acc, ev) {
  const c = Voice.call; if (!c || c.acc !== acc || c.room !== ev.room) return;
  tgCheckRoom();
  if (ev.t === 'together_sync') {
    for (const [app, k] of Object.entries(ev.apps || {})) Together.kept[app] = { state: k.state, list: (k.list || []).map((x) => x.data) };
    const a = tgKept('act').state;
    Together.act = a && a.kind ? a : null;
    for (const [app, k] of Object.entries(Together.kept)) { const h = Together.handlers[app]; if (h && h.sync) h.sync(k); }
    tgRefresh();
    return;
  }
  tgApply(ev.app, ev.data, ev.keep, ev);
}
// What the call's big area shows (for everyone); null closes it.
function tgSetActivity(act) { tgSend('act', act ? { ...act, by: Voice.call.acc.state.user.display } : null, { keep: 'set' }); }
Together.handlers.act = (data, ev) => {
  const was = Together.act;
  Together.act = data && data.kind ? data : null;
  Together.hidden = false;
  if (Together.act && !ev.mine && (!was || was.kind !== Together.act.kind)) toast(`${ev.by} opened ${ACT_NAMES[Together.act.kind] || 'something'} in the call`);
  if (Together.act && !view.stage) view.stage = true;
  renderMain();
};
const ACT_NAMES = { board: 'the whiteboard', model: 'a 3D model', game: 'a game' };
function tgRefresh() { if (view.stage && Voice.call) renderMain(); }

// The call's big area: drawn above the video tiles, like Watch together.
function tgHostHtml() { tgCheckRoom(); return Together.act && !Together.hidden ? `<div class="together-host tg-${Together.act.kind}"></div>` : ''; }
function tgRender() {
  const host = $('.together-host'); if (!host || !Together.act) return;
  const kind = Together.act.kind;
  const f = Together.draws[kind];
  if (f) f.render(host, Together.act);
}
function togetherButton(c) {
  return `<button class="${Together.act ? 'on' : ''}" data-act="tg-menu" title="Do something together: whiteboard, party games, live captions, instant replay">✨ Together</button>`;
}
function tgMenu(el) {
  const r = rectOf(el), c = Voice.call; if (!c) return;
  const items = [
    { label: '🖍 Whiteboard', fn: () => tgSetActivity({ kind: 'board' }) },
    { label: '🎲 Party games…', fn: () => typeof gamesDialog === 'function' && gamesDialog() },
    { label: Captions.on ? '💬 Hide live captions' : '💬 Live captions…', fn: () => captionsDialog() },
  ];
  if (typeof Replay !== 'undefined' && Replay.canSave()) items.push({ label: '⏺ Save the last 30 seconds', fn: () => Replay.save() });
  if (Together.act) items.push({ label: Together.hidden ? '↩ Show ' + (ACT_NAMES[Together.act.kind] || 'it') + ' again' : '🙈 Hide it just for me', fn: () => { Together.hidden = !Together.hidden; renderMain(); } }, { label: '✕ Close it for everyone', danger: true, fn: () => tgSetActivity(null) });
  menu(r.left, r.top - 8 - items.length * 38, items);
}

// ---------- the whiteboard ----------
// Strokes are kept by the host in pieces with the same id, so others see them while they're drawn,
// latecomers get the whole board, and ↶ takes one's own last stroke off.
const BOARD_COLORS = ['#f5f5f5', '#ff5252', '#ffb300', '#4caf50', '#40c4ff', '#b388ff', '#111111'];
const Board = { color: BOARD_COLORS[1], width: 4, n: 0, mine: [], canvas: null, app: 'board' };
Together.draws.board = {
  reset() { Board.mine = []; },
  render(host) {
    if (!host.querySelector('.board-wrap')) {
      host.innerHTML = `<div class="board-tools row"><span class="small dim">🖍 Whiteboard <span class="faint">opened by ${esc(Together.act.by || '?')}</span></span><span class="grow"></span>
        ${BOARD_COLORS.map((c) => `<button class="swatch" data-bc="${c}" style="background:${c}" title="Colour"></button>`).join('')}
        ${[2, 4, 10].map((w) => `<button class="icon bw" data-bw="${w}" title="Pen size"><span style="width:${w + 2}px;height:${w + 2}px"></span></button>`).join('')}
        <button data-bx="undo" title="Take your last line off">↶ Undo</button><button data-bx="clear" title="Clear the board for everyone">🗑 Clear</button><button data-bx="save" title="Put a picture of the board in the message box">📤 To chat</button></div>
        <div class="board-wrap"><canvas class="board" width="1600" height="900"></canvas></div>`;
      const cv = host.querySelector('canvas.board'); Board.canvas = cv;
      boardWire(cv, Board.app);
      host.querySelectorAll('[data-bc]').forEach((b) => (b.onclick = () => { Board.color = b.dataset.bc; boardTools(host); }));
      host.querySelectorAll('[data-bw]').forEach((b) => (b.onclick = () => { Board.width = +b.dataset.bw; boardTools(host); }));
      host.querySelector('[data-bx=undo]').onclick = () => { const id = Board.mine.pop(); if (id) tgSend(Board.app, { id }, { keep: 'remove' }); };
      host.querySelector('[data-bx=clear]').onclick = () => { if (confirm('Clear the whiteboard for everyone?')) tgSend(Board.app, { clear: 1 }, { keep: 'clear' }); };
      host.querySelector('[data-bx=save]').onclick = () => boardToChat(cv);
    }
    boardTools(host);
    boardDraw(host.querySelector('canvas.board'), Board.app);
  },
};
function boardTools(host) {
  host.querySelectorAll('[data-bc]').forEach((b) => b.classList.toggle('on', b.dataset.bc === Board.color));
  host.querySelectorAll('[data-bw]').forEach((b) => b.classList.toggle('on', +b.dataset.bw === Board.width));
}
Together.handlers.board = (data, ev) => { const cv = $('.together-host canvas.board'); if (!cv) return; if (ev.keep === 'add' && !ev.mine) boardStroke(cv.getContext('2d'), data); else if (ev.keep !== 'add') boardDraw(cv, 'board'); };
Together.handlers.board.sync = () => { const cv = $('.together-host canvas.board'); if (cv) boardDraw(cv, 'board'); };
function boardStroke(g, s) {
  if (!s || !s.p || s.p.length < 2) return;
  const W = g.canvas.width, H = g.canvas.height;
  g.strokeStyle = s.c; g.lineWidth = s.w * (W / 1600); g.lineCap = 'round'; g.lineJoin = 'round';
  g.beginPath(); g.moveTo(s.p[0] * W, s.p[1] * H);
  if (s.p.length === 2) g.lineTo(s.p[0] * W + 0.1, s.p[1] * H);
  for (let i = 2; i < s.p.length; i += 2) g.lineTo(s.p[i] * W, s.p[i + 1] * H);
  g.stroke();
}
function boardDraw(cv, app) {
  if (!cv) return;
  const g = cv.getContext('2d');
  g.fillStyle = '#1b1f27'; g.fillRect(0, 0, cv.width, cv.height);
  for (const s of tgKept(app).list) boardStroke(g, s);
}
// drawing with mouse, pen or finger; sent in short pieces (each starts where the last ended)
function boardWire(cv, app, may = () => true) {
  let cur = null, last = null, timer = 0;
  const at = (e) => { const r = cv.getBoundingClientRect(); return [+((e.clientX - r.left) / r.width).toFixed(4), +((e.clientY - r.top) / r.height).toFixed(4)]; };
  const flush = () => { if (!cur || cur.p.length < 2) return; const piece = { id: cur.id, c: cur.c, w: cur.w, p: cur.p }; tgSend(app, piece, { keep: 'add' }); const n = cur.p.length; cur.p = cur.p.slice(n - 2); };
  cv.addEventListener('pointerdown', (e) => {
    if (!may()) return;
    try { cv.setPointerCapture(e.pointerId); } catch (err) {}
    const id = (Voice.call ? Voice.call.acc.state.user.id : 0) + '-' + Date.now().toString(36) + '-' + (++Board.n);
    cur = { id, c: Board.color, w: Board.width, p: at(e) }; last = cur.p.slice();
    if (app === Board.app) Board.mine.push(id);
    timer = setInterval(flush, 90);
  });
  cv.addEventListener('pointermove', (e) => {
    if (!cur) return;
    const p = at(e), g = cv.getContext('2d');
    boardStroke(g, { c: cur.c, w: cur.w, p: [...last, ...p] }); last = p;
    cur.p.push(...p);
  });
  const end = () => { if (!cur) return; clearInterval(timer); flush(); cur = null; };
  cv.addEventListener('pointerup', end); cv.addEventListener('pointercancel', end);
}
function boardToChat(cv) {
  cv.toBlob((b) => {
    const file = new File([b], 'whiteboard.png', { type: 'image/png' });
    const room = Voice.call.room;
    view.stage = false;
    if (room.startsWith('conv:')) go({ kind: 'home', convId: room.slice(5) });
    pending.main = [...(pending.main || []), file];
    renderMain();
    toast('The whiteboard is in the message box: press Enter to send it');
  }, 'image/png');
}

// ---------- 3D together ----------
// Everyone sees the same model. Whoever turns it leads: the others follow their view, unless they
// choose to look around on their own. 📍 shows a pointer to the others; 📌 pins a note to a view.
const Look = { viewer: null, key: '', follow: true, leader: '', sendT: 0, pointer: false, stop: null };
async function lookFile(src) {
  // the same file the chat has: a channel's is on the host, a conversation's is decrypted here
  const c = Voice.call, acc = c.acc;
  if (c.room.startsWith('conv:')) {
    const m = (acc.dmShown.get(c.room.slice(5)) || []).find((x) => String(x.id) === String(src.mid));
    return m && m.files[src.i];
  }
  for (const list of acc.msgs.values()) { const m = list.find((x) => String(x.id) === String(src.mid)); if (m && m.files[src.i]) return m.files[src.i]; }
  try { const m = await acc.api('GET', '/api/messages/' + src.mid); return m.files && m.files[src.i]; } catch (e) { return null; }
}
function lookTogether(it) { tgSetActivity({ kind: 'model', src: { mid: it.mid, i: it.i, name: it.f.name } }); }
Together.draws.model = {
  reset() { if (Look.stop) Look.stop(); Object.assign(Look, { viewer: null, key: '', follow: true, leader: '', stop: null }); },
  async render(host, act) {
    const key = JSON.stringify(act.src);
    if (Look.key === key && host.querySelector('.look-view canvas')) { lookNotes(host); return; }
    if (Look.stop) Look.stop();
    Look.key = key; Look.viewer = null;
    host.innerHTML = `<div class="board-tools row"><span class="small dim">🧊 <b>${esc(act.src.name || 'Model')}</b> <span class="faint">opened by ${esc(act.by || '?')} · whoever turns it leads</span></span><span class="grow"></span>
      <label class="check small"><input type="checkbox" class="lk-follow" ${Look.follow ? 'checked' : ''}> Follow the leader</label><button class="lk-ptr" title="Show the others where you mean">📍 Pointer</button><button class="lk-note" title="Pin a note to this view">📌 Note</button></div>
      <div class="look-view"><div class="v3d-msg">Opening…</div><div class="look-ptrs"></div></div><div class="look-notes"></div>`;
    host.querySelector('.lk-follow').onchange = (e) => { Look.follow = e.target.checked; const st = tgKept('look').state; if (Look.follow && st && Look.viewer) Look.viewer.setCam(st.cam); };
    host.querySelector('.lk-ptr').onclick = (e) => { Look.pointer = !Look.pointer; e.target.classList.toggle('on', Look.pointer); };
    host.querySelector('.lk-note').onclick = () => {
      if (!Look.viewer) return;
      const text = prompt('A note for this view (everyone sees it):'); if (!text || !text.trim()) return;
      tgSend('look_note', { id: Date.now().toString(36) + Math.random().toString(36).slice(2, 6), text: text.trim().slice(0, 200), cam: Look.viewer.getCam(), by: Voice.call.acc.state.user.display }, { keep: 'add' });
    };
    const view3 = host.querySelector('.look-view');
    const f = await lookFile(act.src);
    if (Look.key !== key || !view3.isConnected) return;
    if (!f) { view3.querySelector('.v3d-msg').textContent = 'This model can\'t be opened here.'; return; }
    try {
      const body = document.createElement('div'); body.className = 'look-3d'; view3.prepend(body);
      Look.stop = await View3D.show(body, f, null, () => Look.key === key && body.isConnected, {
        onCam(cam) {
          // this person moved it: they lead now. At most every 70 ms, and the last view always.
          const send = () => { Look.sendT = Date.now(); Look.camT = 0; if (Voice.call) tgSend('look', { cam: Look.viewer ? Look.viewer.getCam() : cam, by: Voice.call.acc.state.user.display }, { keep: 'set' }); };
          if (Date.now() - Look.sendT >= 70) send();
          else if (!Look.camT) Look.camT = setTimeout(send, 70 - (Date.now() - Look.sendT));
        },
      });
      view3.querySelector('.v3d-msg')?.remove();
      Look.viewer = body._viewer;
      const st = tgKept('look').state; if (st && st.cam) Look.viewer.setCam(st.cam);
      // the pointer: where this person points, as a share of the view
      body.addEventListener('pointermove', (e) => {
        if (!Look.pointer) return;
        const now = Date.now(); if (now - (Look.ptrT || 0) < 60) return; Look.ptrT = now;
        const r = body.getBoundingClientRect();
        tgSend('look_ptr', { x: +((e.clientX - r.left) / r.width).toFixed(3), y: +((e.clientY - r.top) / r.height).toFixed(3), by: Voice.call.acc.state.user.display });
      });
    } catch (err) { const m = view3.querySelector('.v3d-msg'); if (m) m.textContent = err.message || 'Could not show this model'; }
    lookNotes(host);
  },
};
Together.handlers.look = (data, ev) => {
  if (ev.mine) return;
  Look.leader = data.by;
  if (Look.follow && Look.viewer) Look.viewer.setCam(data.cam);
  const t = $('.together-host .look-lead'); if (t) t.textContent = data.by + ' leads';
};
Together.handlers.look_ptr = (data, ev) => {
  if (ev.mine) return;
  const box = $('.together-host .look-ptrs'); if (!box) return;
  let dot = box.querySelector(`[data-u="${ev.from}"]`);
  if (!dot) { dot = document.createElement('div'); dot.className = 'look-ptr'; dot.dataset.u = ev.from; dot.innerHTML = `<span></span><b>${esc(data.by)}</b>`; box.appendChild(dot); }
  dot.style.left = data.x * 100 + '%'; dot.style.top = data.y * 100 + '%';
  clearTimeout(dot._t); dot._t = setTimeout(() => dot.remove(), 2500);
};
Together.handlers.look_note = () => { const host = $('.together-host'); if (host) lookNotes(host); };
function lookNotes(host) {
  const box = host.querySelector('.look-notes'); if (!box) return;
  const notes = tgKept('look_note').list;
  box.innerHTML = notes.map((n) => `<span class="look-note" data-id="${esc(n.id)}" title="Click to see this view">📌 ${esc(n.text)} <span class="faint small">${esc(n.by)}</span><button class="icon" data-ln="${esc(n.id)}" title="Take it off">✕</button></span>`).join('');
  box.querySelectorAll('.look-note').forEach((el) => (el.onclick = (e) => {
    const n = notes.find((x) => x.id === el.dataset.id); if (!n) return;
    if (e.target.closest('[data-ln]')) { tgSend('look_note', { id: n.id }, { keep: 'remove' }); return; }
    if (Look.viewer) { Look.viewer.setCam(n.cam); tgSend('look', { cam: n.cam, by: Voice.call.acc.state.user.display }, { keep: 'set' }); }
  }));
}

// ---------- instant replay ----------
// While someone's screen is shared in the call, this device keeps recording it in the background:
// a new recording starts every 15 seconds and each is kept for 45, so one of them always holds at
// least the last 30 seconds. ⏺ Replay makes that one a clip and puts it in the message box. Nothing
// leaves this device unless the clip is sent.
const Replay = {
  stream: null, key: '', label: '', recs: [], timer: 0,
  stagger: 15000, life: 45000, want: 30000, // shorter in the tests
  on() { return store.get('replay', !isPhone()); },
  // the share to keep: the pinned one if it's a screen, else the first screen share in the call
  pick() {
    const c = Voice.call; if (!c || !this.on()) return null;
    const shares = [];
    if (c.screen) shares.push({ key: (c.myKey || 'me') + ':screen', stream: c.screen, label: 'your screen' });
    for (const [key, p] of c.peers) for (const [sid, v] of p.videos) if (v.kind === 'screen' && v.stream) shares.push({ key: key + ':' + sid, stream: v.stream, label: ((p.info && p.info.display) || 'someone') + "'s screen" });
    return shares.find((s) => s.key === view.focus) || shares[0] || null;
  },
  tick() {
    const s = Replay.pick();
    if (!s || !s.stream.getVideoTracks().some((t) => t.readyState === 'live')) { Replay.stopAll(); return; }
    if (s.key !== Replay.key) { Replay.stopAll(); Replay.key = s.key; Replay.stream = s.stream; Replay.label = s.label; }
    const now = Date.now();
    for (const r of Replay.recs.filter((r) => now - r.started > Replay.life)) Replay.drop(r);
    const newest = Replay.recs[Replay.recs.length - 1];
    if (!newest || now - newest.started >= Replay.stagger) Replay.start();
  },
  start() {
    if (typeof MediaRecorder === 'undefined') return;
    const type = ['video/webm;codecs=vp9,opus', 'video/webm;codecs=vp8,opus', 'video/webm', 'video/mp4'].find((t) => MediaRecorder.isTypeSupported(t));
    let rec;
    try { rec = new MediaRecorder(new MediaStream(Replay.stream.getTracks().filter((t) => t.readyState === 'live')), { mimeType: type, videoBitsPerSecond: 2500000 }); } catch (e) { return; }
    const r = { rec, chunks: [], started: Date.now(), type: type || 'video/webm' };
    rec.ondataavailable = (e) => { if (e.data && e.data.size) r.chunks.push(e.data); };
    rec.start(1000);
    Replay.recs.push(r);
  },
  drop(r) { try { if (r.rec.state !== 'inactive') r.rec.stop(); } catch (e) {} Replay.recs = Replay.recs.filter((x) => x !== r); },
  stopAll() { for (const r of [...Replay.recs]) Replay.drop(r); Replay.key = ''; Replay.stream = null; },
  canSave() { return Replay.recs.length > 0; },
  async save() {
    if (!Replay.recs.length) { toast('Nothing to save yet: replay keeps a shared screen while it\'s shown', true); return; }
    const now = Date.now();
    // the oldest one that has the wanted length, or else the oldest there is
    const r = Replay.recs.filter((x) => now - x.started >= Replay.want).pop() || Replay.recs[0];
    Replay.recs = Replay.recs.filter((x) => x !== r);
    const done = new Promise((ok) => { r.rec.onstop = ok; });
    try { r.rec.stop(); } catch (e) {}
    await done;
    Replay.start(); // keep going
    const secs = Math.round((now - r.started) / 1000);
    const kind = r.type.split(';')[0], ext = kind === 'video/mp4' ? 'mp4' : 'webm'; // WebKit (Mac) records mp4
    const blob = new Blob(r.chunks, { type: kind });
    const stamp = new Date().toTimeString().slice(0, 5).replace(':', '.');
    const file = new File([blob], `replay ${Replay.label.replace(/[^\w' -]/g, '')} ${stamp}.${ext}`, { type: kind });
    window.lastReplay = { size: blob.size, secs };
    const room = Voice.call ? Voice.call.room : '';
    view.stage = false;
    if (room.startsWith('conv:')) go({ kind: 'home', convId: room.slice(5) });
    pending.main = [...(pending.main || []), file];
    renderMain();
    toast(`⏺ The last ${secs} seconds of ${Replay.label} are in the message box: press Enter to send them`);
  },
};
window.commsReplay = Replay;
setInterval(() => Replay.tick(), 1000);

// ---------- live captions and call notes ----------
// Each person chooses for themselves whether their own voice is written out. Their app turns it
// into text on their own computer (the same speech model as voice typing) and sends only the
// text. Everyone sees who is being written out. Showing the captions is each person's own choice.
const Captions = {
  on: false,        // this person shows the captions
  mine: null,       // this person's voice is being written out: { stop }
  pauseMs: 800, maxMs: 9000, // a piece ends at a pause, or after 9 s of talking
  transcribe: null, // tests put their own here
};
window.commsCaptions = Captions;
const capLines = () => tgKept('cap').list.filter((l) => l && l.text);
const capWho = () => {
  const inCall = new Set(((Voice.call && Voice.call.users) || []).map((u) => u.user_id));
  return tgKept('capwho').list.filter((w) => w && inCall.has(w.uid));
};
function canCaption() { return !!(Captions.transcribe || (Local.app && Local.info && Local.info.dictation)); }
function captionsDialog() {
  const c = Voice.call; if (!c) return;
  const who = capWho(), me = c.acc.state.user;
  const m = modal(`<h3>💬 Live captions</h3>
    <p class="small dim">Captions write out what people say. Each person decides whether their own voice is written out; it's turned into text on their own computer and only the text is sent to the people in this call.</p>
    <label class="check"><input type="checkbox" id="cap-show" ${Captions.on ? 'checked' : ''}> Show captions on my screen</label>
    <label class="check" style="margin-top:8px"><input type="checkbox" id="cap-mine" ${Captions.mine ? 'checked' : ''} ${canCaption() ? '' : 'disabled'}> Write out my voice for everyone</label>
    ${canCaption() ? '' : '<p class="small dim">Writing out your own voice needs the comms app on a computer. You can still read the captions of others.</p>'}
    <p class="small">${who.length ? 'Written out now: ' + who.map((w) => esc(w.name)).join(', ') : 'Nobody\'s voice is being written out.'}</p>
    <div class="actions"><button data-x="notes" ${capLines().length ? '' : 'disabled'} title="Put what was written out into the message box as a text file">📝 Call notes to chat</button><span class="grow"></span><button class="primary" data-x="ok">Done</button></div>`);
  m.querySelector('#cap-show').onchange = (e) => { Captions.on = e.target.checked; renderMain(); };
  m.querySelector('#cap-mine').onchange = async (e) => { if (e.target.checked) { if (!(await captionsStart())) e.target.checked = false; } else captionsStop(); };
  m.querySelector('[data-x=ok]').onclick = closeModal;
  m.querySelector('[data-x=notes]').onclick = () => { closeModal(); callNotes(); };
}
async function captionsStart() {
  const c = Voice.call; if (!c || Captions.mine) return !!Captions.mine;
  if (!Captions.transcribe) {
    let st = await (await fetch('/local/dictation')).json();
    if (!st.ready && !(await modelDialog(st))) return false;
  }
  if (!c.micOut) { toast('Your microphone isn\'t on in this call', true); return false; }
  const me = c.acc.state.user;
  const ctx = new AudioContext({ sampleRate: 16000 });
  const src = ctx.createMediaStreamSource(new MediaStream([c.micOut]));
  const proc = ctx.createScriptProcessor(4096, 1, 1);
  const mute = ctx.createGain(); mute.gain.value = 0;
  let chunks = [], total = 0, quietSince = 0, startedAt = 0, busy = Promise.resolve();
  const flush = () => {
    if (total < 16000 * 0.6) { chunks = []; total = 0; return; }
    const all = new Float32Array(total); let o = 0; for (const ch of chunks) { all.set(ch, o); o += ch.length; }
    chunks = []; total = 0;
    const at = startedAt;
    // one at a time, in order
    busy = busy.then(async () => {
      try {
        const text = Captions.transcribe ? await Captions.transcribe(all) : await (async () => { const r = await (await fetch('/local/dictate?lang=' + dictLang(), { method: 'POST', body: all.buffer })).json(); if (r.error) throw new Error(r.error); return r.text; })();
        const t = String(text || '').replace(/\s+/g, ' ').trim();
        if (t && Voice.call === c && Captions.mine) tgSend('cap', { id: me.id + '-' + at, uid: me.id, name: me.display, text: t.slice(0, 1000), at }, { keep: 'add' });
      } catch (e) { toast('Captions: ' + e.message, true); }
    });
  };
  proc.onaudioprocess = (e) => {
    const talking = c.speaking.has(c.myKey) && c.micOut.enabled;
    const now = Date.now();
    if (talking) { quietSince = 0; if (!total) startedAt = now; }
    else if (total && !quietSince) quietSince = now;
    if (talking || (total && now - quietSince < Captions.pauseMs)) { const d = new Float32Array(e.inputBuffer.getChannelData(0)); chunks.push(d); total += d.length; }
    if (total && ((quietSince && now - quietSince >= Captions.pauseMs) || now - startedAt >= Captions.maxMs)) { quietSince = 0; flush(); }
  };
  src.connect(proc); proc.connect(mute); mute.connect(ctx.destination);
  Captions.mine = { stop() { try { src.disconnect(); proc.disconnect(); ctx.close(); } catch (e) {} } };
  tgSend('capwho', { id: 'u' + me.id, uid: me.id, name: me.display }, { keep: 'add' });
  if (!Captions.on) Captions.on = true;
  renderMain();
  return true;
}
function captionsStop() {
  if (!Captions.mine) return;
  Captions.mine.stop(); Captions.mine = null;
  if (Voice.call) tgSend('capwho', { id: 'u' + Voice.call.acc.state.user.id }, { keep: 'remove' });
  renderMain();
}
Together.handlers.capwho = (data, ev) => {
  if (ev.mine) return;
  if (ev.keep === 'add') toast(`💬 ${data.name}'s voice is now written out as captions for this call`);
  capDraw();
};
Together.handlers.cap = () => capDraw();
Together.handlers.capnote = (data, ev) => { if (!ev.mine) toast(`📝 ${data.name} saved notes of this call`); };
function captionsHtml() {
  const who = capWho();
  if (!Captions.on && !who.length) return '';
  return `<div class="captions ${Captions.on ? '' : 'off'}" data-act="tg-captions" title="Captions">${captionsInner()}</div>`;
}
function captionsInner() {
  const who = capWho();
  const lines = Captions.on ? capLines().slice(-3) : [];
  return `<div class="cap-who small">💬 ${who.length ? 'Written out: ' + who.map((w) => esc(w.name)).join(', ') : 'Nobody is written out'}</div>${lines.map((l) => `<div class="cap-line"><b>${esc(l.name)}</b> ${esc(l.text)}</div>`).join('')}`;
}
function capDraw() {
  const el = $('.captions');
  const want = Captions.on || capWho().length;
  if (!!el !== !!want) { renderMain(); return; }
  if (el) el.innerHTML = captionsInner();
}
function callNotes() {
  const c = Voice.call; if (!c) return;
  const lines = capLines().slice().sort((a, b) => a.at - b.at);
  if (!lines.length) { toast('Nothing has been written out in this call yet', true); return; }
  const place = ($('.call-topic') && $('.call-topic').textContent) || '';
  const day = new Date(lines[0].at);
  const head = `Notes of a call${place ? '' : ''} · ${day.toLocaleDateString()} ${day.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}\nOnly the people who chose to be written out are in these notes.\n\n`;
  const body = lines.map((l) => `[${new Date(l.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })}] ${l.name}: ${l.text}`).join('\n');
  const stamp = day.toISOString().slice(0, 10);
  const file = new File([head + body + '\n'], `call notes ${stamp}.txt`, { type: 'text/plain' });
  window.lastNotes = head + body;
  tgSend('capnote', { name: c.acc.state.user.display });
  const room = c.room;
  view.stage = false;
  if (room.startsWith('conv:')) go({ kind: 'home', convId: room.slice(5) });
  pending.main = [...(pending.main || []), file];
  renderMain();
  toast('📝 The call notes are in the message box: press Enter to send them. Everyone in the call was told.');
}
