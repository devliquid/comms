// comms: the big player (with ◀ ▶ through everything in the chat), the floating mini player, and
// the Shelf (every file of a channel or conversation in one place).

// ---------- the big player ----------
// What can be opened: a file line with ▶ (.play-file), a picture in the chat (img.media) or a tile on
// the Shelf. Each carries the file (data-card), what kind it is, and which message it came from.
const MEDIA_SEL = '.play-file[data-card], img.media[data-card], .shelf-tile[data-card]';
const MEDIA_ICON = { video: '🎬', audio: '🎵', '3d': '🧊', image: '🖼️' };
const Player = { items: [], at: 0, media: null, stop: null, box: null, keys: null };
window.commsPlayer = Player;

function mediaItem(el) {
  let f; try { f = JSON.parse(el.dataset.card); } catch (err) { return null; }
  const kind = el.dataset.kind || (/^image\//.test(f.type || '') ? 'image' : '');
  if (!kind) return null;
  return { f, kind, e2e: !!el.dataset.e2e, mid: el.dataset.mid || '', i: +el.dataset.i || 0, by: el.dataset.by || '', when: +el.dataset.when || 0 };
}
// Everything that can be opened around `el`: the Shelf it's on, or the chat (or thread) it's in.
function mediaAround(el) {
  const scope = el.closest('.shelf-grid') || el.closest('.panel') || el.closest('#msgs') || document;
  const els = [...scope.querySelectorAll(MEDIA_SEL)];
  if (!els.includes(el)) els.unshift(el);
  const items = [], at = { v: 0 };
  for (const e of els) { const it = mediaItem(e); if (!it) continue; if (e === el) at.v = items.length; items.push(it); }
  return { items, at: at.v };
}
function openPlayer(el) {
  if (!el) return;
  const { items, at } = mediaAround(el);
  if (items.length) openItems(items, at);
}
// May this file go to Watch together in the call we're in? A private conversation's file only in
// that conversation's own call, so it never reaches people outside it.
function mayWatchTogether(it) {
  const c = Voice.call;
  if (!c || !it.mid || (it.kind !== 'video' && it.kind !== 'audio')) return false;
  return !it.e2e || (view.kind === 'home' && c.room === 'conv:' + view.convId);
}
async function mediaSrc(it) { return it.e2e ? decryptedBlob(it.f.url, it.f.key, it.f.iv, it.f.type) : it.f.url; }

function openItems(items, at, reuse) {
  if (!reuse) miniClose();
  Player.items = items; Player.at = at;
  const m = modal(`<div class="row player-head"><span class="fi pl-ico"></span><div class="grow" style="min-width:0"><b class="pf-name pl-name"></b><div class="faint small pl-info"></div></div>
    <span class="faint small pl-count"></span><button class="icon" data-x="prev" title="Previous (←)">◀</button><button class="icon" data-x="next" title="Next (→)">▶</button>
    <span class="pl-extra row" style="gap:6px"></span><button class="icon" data-x="c" title="Close (Esc)">✕</button></div>
    <div class="small faint pl-hint"></div><div class="player-body"></div>`, 'wide player-modal');
  Player.box = m;
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelector('[data-x=prev]').onclick = () => playerGo(-1);
  m.querySelector('[data-x=next]').onclick = () => playerGo(1);
  Player.keys = (e) => {
    if (!Player.box || !Player.box.isConnected) { document.removeEventListener('keydown', Player.keys); return; }
    if (e.target.closest && e.target.closest('input, textarea, select, video, audio')) return;
    if (e.key === 'ArrowLeft') { e.preventDefault(); playerGo(-1); }
    if (e.key === 'ArrowRight') { e.preventDefault(); playerGo(1); }
  };
  document.addEventListener('keydown', Player.keys);
  $('#modal-layer')._cleanup = () => { playerStop(); document.removeEventListener('keydown', Player.keys); Player.box = null; };
  playerShow(at, reuse);
}
function playerGo(d) {
  const k = Player.at + d;
  if (k < 0 || k >= Player.items.length) return;
  playerShow(k);
}
function playerStop() {
  if (Player.media) { Player.media.pause(); Player.media.removeAttribute('src'); Player.media.load(); Player.media = null; }
  if (Player.stop) { Player.stop(); Player.stop = null; }
}
async function playerShow(k, reuse) {
  playerStop();
  Player.at = k;
  const it = Player.items[k], f = it.f, m = Player.box;
  if (!m) return;
  const turn = (Player.turn = (Player.turn || 0) + 1);
  const live = () => Player.box === m && Player.turn === turn && m.isConnected;
  m.querySelector('.pl-ico').textContent = MEDIA_ICON[it.kind];
  m.querySelector('.pl-name').textContent = f.name;
  m.querySelector('.pl-info').textContent = [fmtSize(f.size), it.by, it.when ? new Date(it.when).toLocaleString() : ''].filter(Boolean).join(' · ');
  m.querySelector('.pl-count').textContent = Player.items.length > 1 ? `${k + 1} / ${Player.items.length}` : '';
  m.querySelector('[data-x=prev]').disabled = k === 0;
  m.querySelector('[data-x=next]').disabled = k === Player.items.length - 1;
  for (const b of m.querySelectorAll('[data-x=prev],[data-x=next]')) b.hidden = Player.items.length < 2;
  m.querySelector('.pl-hint').textContent = it.kind === '3d' ? 'Drag to turn · right-drag to move · scroll to zoom · double-click to reset' : it.kind === 'image' ? 'Scroll or double-click to zoom · drag to move around' : '';
  const enc = it.e2e ? `data-key="${esc(f.key)}" data-iv="${esc(f.iv)}"` : '';
  const extra = m.querySelector('.pl-extra');
  extra.innerHTML = `${mayWatchTogether(it) ? '<button data-x="w" title="Everyone in the call sees it at the same moment">🎬 Watch together</button>' : ''}${mayWatchTogether(it) && Watch.state && typeof queueAdd === 'function' ? '<button data-x="q" title="Play it after what\'s on now">＋ Up next</button>' : ''}${it.kind === 'video' || it.kind === 'audio' ? '<button class="icon" data-x="mini" title="Mini player: keep it going while you chat">⧉</button>' : ''}<button data-act="download" data-url="${esc(f.url)}" data-name="${esc(f.name)}" data-type="${esc(f.type || '')}" ${enc}>Download</button>`;
  const w = extra.querySelector('[data-x=w]');
  if (w) w.onclick = () => {
    watchSend({ src: { kind: 'msg', mid: it.mid, i: it.i, name: f.name, url: it.e2e ? '' : f.url }, playing: true, pos: Player.media ? Player.media.currentTime : 0, rate: 1 });
    closeModal(); view.stage = true; renderMain();
  };
  const q = extra.querySelector('[data-x=q]');
  if (q) q.onclick = () => { queueAdd({ kind: 'msg', mid: it.mid, i: it.i, name: f.name, url: it.e2e ? '' : f.url }); q.disabled = true; q.textContent = '✓ Up next'; };
  const mini = extra.querySelector('[data-x=mini]');
  if (mini) mini.onclick = () => miniOpen();
  const body = m.querySelector('.player-body');
  body.className = 'player-body player-' + it.kind;
  body.innerHTML = '<div class="v3d-msg">Opening…</div>';
  const cant = (why) => { if (live()) body.innerHTML = `<div class="v3d-msg">${esc(why)}</div>`; };
  if (it.kind === '3d') {
    try { const stop = await View3D.show(body, f, null, () => live()); if (live()) Player.stop = stop; else stop(); } catch (err) {
      cant(err.message || 'Could not show this model');
      if (err.pictures && live()) body.insertAdjacentHTML('afterbegin', `<div class="v3d-plates">${err.pictures.map((u, n) => `<img src="${u}" alt="Plate ${n + 1}" title="Plate ${n + 1}">`).join('')}</div>`);
    }
    if (live() && body._viewer) { const s = body._viewer.size, r = (v) => String(+v.toFixed(v >= 100 ? 0 : v >= 10 ? 1 : 2)); m.querySelector('.pl-info').textContent = `${fmtSize(f.size)} · ${body._viewer.triangles.toLocaleString()} triangles · ${r(s[0])} × ${r(s[1])} × ${r(s[2])}`; }
    return;
  }
  if (reuse) { body.innerHTML = it.kind === 'audio' ? '<div class="player-art">🎵</div>' : ''; body.appendChild(reuse); Player.media = reuse; reuse.className = 'player-media'; return; }
  let src;
  try { src = await mediaSrc(it); } catch (err) { cant('Could not open this file.'); return; }
  if (!live()) return;
  if (it.kind === 'image') { body.innerHTML = ''; zoomable(body, src, f.name); return; }
  const media = document.createElement(it.kind === 'video' ? 'video' : 'audio');
  media.controls = true; media.autoplay = true; media.playsInline = true; media.className = 'player-media';
  media.dataset.name = f.name;
  media.onerror = () => { if (Player.media !== media) return; const ext = String(f.name || '').split('.').pop().toUpperCase(); Player.media = null; cant(`This file can't be played here${ext.length <= 4 ? ' (' + ext + ')' : ''}. Download it to play it.`); };
  media.src = src;
  body.innerHTML = it.kind === 'audio' ? '<div class="player-art">🎵</div>' : '';
  body.appendChild(media);
  Player.media = media;
  media.play().catch(() => {});
}

// A picture that can be zoomed (wheel, pinch, double-click) and moved around; a swipe goes to the
// next or previous one when it isn't zoomed.
function zoomable(body, src, name) {
  const img = document.createElement('img');
  img.className = 'player-img'; img.src = src; img.alt = name; img.draggable = false;
  body.appendChild(img);
  let z = 1, x = 0, y = 0;
  const put = () => { img.style.transform = `translate(${x}px, ${y}px) scale(${z})`; img.style.cursor = z > 1 ? 'grab' : 'zoom-in'; body.classList.toggle('zoomed', z > 1); };
  const zoomAt = (nz, cx, cy) => {
    nz = Math.min(8, Math.max(1, nz));
    const r = body.getBoundingClientRect(), px = cx - r.left - r.width / 2, py = cy - r.top - r.height / 2;
    x = px - (px - x) * (nz / z); y = py - (py - y) * (nz / z); z = nz;
    if (z === 1) { x = 0; y = 0; }
    put();
  };
  body.addEventListener('wheel', (e) => { e.preventDefault(); zoomAt(z * Math.exp(-e.deltaY * 0.0015), e.clientX, e.clientY); }, { passive: false });
  body.addEventListener('dblclick', (e) => zoomAt(z > 1 ? 1 : 2.5, e.clientX, e.clientY));
  const ptrs = new Map(); let start = null, pinch = 0;
  body.addEventListener('pointerdown', (e) => { body.setPointerCapture(e.pointerId); ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY }); start = { x: e.clientX, y: e.clientY, ox: x, oy: y, t: Date.now() }; if (ptrs.size === 2) { const [a, b] = [...ptrs.values()]; pinch = Math.hypot(a.x - b.x, a.y - b.y); } });
  body.addEventListener('pointermove', (e) => {
    if (!ptrs.has(e.pointerId)) return;
    ptrs.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (ptrs.size === 2) { const [a, b] = [...ptrs.values()], d = Math.hypot(a.x - b.x, a.y - b.y); if (pinch) zoomAt(z * d / pinch, (a.x + b.x) / 2, (a.y + b.y) / 2); pinch = d; return; }
    if (z > 1 && start) { x = start.ox + e.clientX - start.x; y = start.oy + e.clientY - start.y; put(); }
  });
  const up = (e) => {
    ptrs.delete(e.pointerId); if (ptrs.size < 2) pinch = 0;
    if (start && z === 1 && ptrs.size === 0) { const dx = e.clientX - start.x; if (Math.abs(dx) > 60 && Math.abs(e.clientY - start.y) < 80 && Date.now() - start.t < 800) playerGo(dx < 0 ? 1 : -1); }
    if (ptrs.size === 0) start = null;
  };
  body.addEventListener('pointerup', up); body.addEventListener('pointercancel', up);
  put();
}

// ---------- the mini player ----------
// The playing video or sound moves into a small window in a corner and keeps going while you chat,
// change channels or open other things. ⤢ makes it big again.
const Mini = { el: null, media: null, items: null, at: 0 };
window.commsMini = Mini;
function miniOpen() {
  const media = Player.media; if (!media) return;
  const items = Player.items, at = Player.at, it = items[at];
  Player.media = null; // so closing the big player doesn't stop it
  closeModal();
  miniClose();
  const box = document.createElement('div');
  box.id = 'mini-player'; box.className = 'mini-' + it.kind;
  box.innerHTML = `<div class="mini-bar"><span class="mini-ico">${MEDIA_ICON[it.kind]}</span><span class="mini-name grow"></span><button class="icon" data-m="big" title="Make it big again">⤢</button><button class="icon" data-m="x" title="Close">✕</button></div>`;
  box.querySelector('.mini-name').textContent = it.f.name;
  media.className = 'mini-media'; media.controls = true;
  box.appendChild(media);
  document.body.appendChild(box);
  if (media.paused) media.play().catch(() => {});
  Object.assign(Mini, { el: box, media, items, at });
  const pos = store.get('miniPos', null);
  if (pos) { box.style.left = Math.min(pos.x, innerWidth - 120) + 'px'; box.style.top = Math.min(pos.y, innerHeight - 80) + 'px'; box.style.right = 'auto'; box.style.bottom = 'auto'; }
  box.querySelector('[data-m=x]').onclick = miniClose;
  box.querySelector('[data-m=big]').onclick = () => { const m = Mini.media, its = Mini.items, k = Mini.at; Mini.media = null; miniClose(); openItems(its, k, m); };
  // drag it by its bar
  const bar = box.querySelector('.mini-bar');
  bar.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    const r = box.getBoundingClientRect(), dx = e.clientX - r.left, dy = e.clientY - r.top;
    bar.setPointerCapture(e.pointerId);
    const move = (ev) => { const nx = Math.max(0, Math.min(innerWidth - r.width, ev.clientX - dx)), ny = Math.max(0, Math.min(innerHeight - r.height, ev.clientY - dy)); Object.assign(box.style, { left: nx + 'px', top: ny + 'px', right: 'auto', bottom: 'auto' }); };
    const stop = () => { bar.removeEventListener('pointermove', move); bar.removeEventListener('pointerup', stop); const b = box.getBoundingClientRect(); store.set('miniPos', { x: Math.round(b.left), y: Math.round(b.top) }); };
    bar.addEventListener('pointermove', move); bar.addEventListener('pointerup', stop);
  });
  if (typeof Android !== 'undefined' && Android && Android.pipReady) Android.pipReady(it.kind === 'video');
}
function miniClose() {
  if (Mini.media) { Mini.media.pause(); Mini.media.removeAttribute('src'); Mini.media.load(); }
  if (Mini.el) Mini.el.remove();
  Object.assign(Mini, { el: null, media: null, items: null, at: 0 });
  if (typeof Android !== 'undefined' && Android && Android.pipReady) Android.pipReady(false);
}
// Android tells the page when the app shrinks to a small window over other apps (picture in
// picture): the mini player's video then fills it.
window.commsPip = (on) => document.body.classList.toggle('pip', !!on);
