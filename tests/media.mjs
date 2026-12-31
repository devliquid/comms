// The big player (browsing, pictures, zoom), the mini player, the Shelf, the Watch together queue,
// the ready check, the whiteboard, 3D together, instant replay, party games and live captions.
// Usage: node tests/media.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18791, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));

const cx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, console };
vm.createContext(cx);
vm.runInContext(fs.readFileSync(new URL('../ui/crypto.js', import.meta.url), 'utf8') + '\nthis.CX = CX;', cx);
const CX = cx.CX;
async function api(u, method, p, body) {
  const r = await fetch(HOST + p, { method, headers: { ...(u.token ? { Authorization: 'Bearer ' + u.token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(v.error || r.status); e.status = r.status; throw e; }
  return v;
}
async function apiUser(name) {
  const keys = await CX.passwordKeys('pass ' + name, name);
  const id = await CX.newIdentity();
  const v = await api({}, 'POST', '/api/register', { name, display: name[0].toUpperCase() + name.slice(1), auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) });
  const u = { name, token: v.token, id: v.user.id, events: [] };
  u.ws = new WebSocket(HOST.replace('http', 'ws') + '/api/ws?token=' + v.token);
  u.ws.onmessage = (e) => u.events.push(JSON.parse(e.data));
  await new Promise((r) => (u.ws.onopen = r));
  return u;
}
const status = async (f) => { try { await f(); return 200; } catch (e) { return e.status; } };

async function openBrowser(name, port) {
  const p = spawn(browser, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(scratch, 'profile-' + name)}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  procs.push(p);
  let target;
  for (let i = 0; i < 100 && !target; i++) { try { target = (await (await fetch(`http://127.0.0.1:${port}/json/list`)).json()).find((t) => t.type === 'page' && !t.url.startsWith('chrome')); } catch (e) {} if (!target) await sleep(150); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map(); const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  return {
    name, errors, cmd,
    async eval(expr) {
      const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.result?.exceptionDetails) throw new Error(name + ': ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    },
    async until(expr, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await this.eval(expr); if (v) return v; } catch (e) {} await sleep(120); } return null; },
    async shot(file) { const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(scratch, file), Buffer.from(r.result.data, 'base64')); },
    async go(url) { await cmd('Page.navigate', { url }); await sleep(600); },
  };
}
const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); }`;
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click();`;
const key = (sel, k) => `document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }));`;
async function signUp(p, name, pw) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('[data-mode=up]')`);
  await p.eval(click('[data-mode=up]'));
  await p.eval(`${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}
const post = (p, text, extra = '') => p.eval(`${set('textarea[data-draft=main]', text)} ${extra} await send('main'); return true;`);


// ---- test files ----
function stlBinary(w, d, h) {
  const v = [[0,0,0],[1,0,0],[1,1,0],[0,1,0],[0,0,1],[1,0,1],[1,1,1],[0,1,1]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  const b = Buffer.alloc(84 + f.length * 50); b.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((k, j) => { const p = v[k]; [p[0] * w, p[1] * d, p[2] * h].forEach((x, a) => b.writeFloatLE(x, 84 + i * 50 + 12 + j * 12 + a * 4)); }));
  return b;
}
function wav(seconds) { const rate = 8000, n = rate * seconds, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 6000), 44 + i * 2); return b; }
const files = { 'bracket.stl': stlBinary(40, 20, 10), 'song one.wav': wav(20), 'song two.wav': wav(6) };
const asFile = (name) => `new File([Uint8Array.from(atob(${JSON.stringify(files[name].toString('base64'))}), c => c.charCodeAt(0))], ${JSON.stringify(name)})`;
// a picture drawn in the page
const pngFile = (name, color) => `await new Promise(r => { const c = document.createElement('canvas'); c.width = 320; c.height = 200; const g = c.getContext('2d'); g.fillStyle = ${JSON.stringify(color)}; g.fillRect(0, 0, 320, 200); g.fillStyle = '#fff'; g.font = '40px sans-serif'; g.fillText(${JSON.stringify(name)}, 20, 110); c.toBlob(b => r(new File([b], ${JSON.stringify(name)}, { type: 'image/png' })), 'image/png'); })`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9341), B = await openBrowser('bob', 9342);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; return 1`);
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Movie Club')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const ch = sp.channels.find((c) => c.kind === 'text').id;
  const voiceCh = sp.channels.find((c) => c.kind === 'voice').id;
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await B.until(`return accounts[0].state.spaces.length === 1`);
  for (const p of [A, B]) await p.eval(`closeModal(); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  // a picture, a sound, a model, another picture, another sound
  await A.eval(`pending.main = [${pngFile('red.png', '#c0392b')}]; await send('main'); return 1`);
  await A.eval(`pending.main = [${asFile('song one.wav')}]; await send('main'); return 1`);
  await A.eval(`pending.main = [${asFile('bracket.stl')}]; await send('main'); return 1`);
  await A.eval(`pending.main = [${pngFile('blue.png', '#2471a3')}]; await send('main'); return 1`);
  await A.eval(`pending.main = [${asFile('song two.wav')}]; await send('main'); return 1`);
  await B.until(`return document.querySelectorAll('#msgs img.media, #msgs .play-file').length === 5`, 15000);

  // every file the page loads must be served by both the host and the desktop app
  {
    const html = fs.readFileSync(new URL('../ui/index.html', import.meta.url), 'utf8');
    const files = [...html.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]).filter((f) => !/^https?:/.test(f));
    for (const src of ['server.rs', 'app.rs']) {
      const rs = fs.readFileSync(new URL('../src/' + src, import.meta.url), 'utf8');
      const missing = [...files, 'license.txt', 'notices.txt'].filter((f) => !rs.includes(`.route("/${f}"`));
      ok(missing.length === 0, `src/${src} serves every script of the page` + (missing.length ? ': missing ' + missing.join(', ') : ''));
    }
  }
  console.log('the big player');
  await B.until(`return [...document.querySelectorAll('#msgs img.media')].every(i => i.complete && i.naturalWidth > 0)`, 10000);
  await B.eval(`document.querySelector('#msgs img.media').click(); return 1`);
  ok(await B.until(`const i = document.querySelector('.player-modal .player-image img'); return i && i.naturalWidth > 0`), 'clicking a picture opens it in the big player');
  ok(await B.eval(`return document.querySelector('.player-modal .pl-count').textContent === '1 / 5' && document.querySelector('.player-modal .pl-info').textContent.includes('Ann')`), 'it says 1 / 5 and who sent it');
  await B.eval(`const b = document.querySelector('.player-modal .player-body'); const r = b.getBoundingClientRect(); b.dispatchEvent(new WheelEvent('wheel', { deltaY: -600, clientX: r.left + r.width / 2, clientY: r.top + r.height / 2, bubbles: true, cancelable: true })); return 1`);
  ok(await B.eval(`return /scale\\((1\\.[5-9]|[2-8])/.test(document.querySelector('.player-image img').style.transform)`), 'scrolling zooms in (' + await B.eval(`return document.querySelector('.player-image img').style.transform`) + ')');
  await B.eval(`const b = document.querySelector('.player-modal .player-body'); b.dispatchEvent(new MouseEvent('dblclick', { clientX: 300, clientY: 300, bubbles: true })); return 1`);
  ok(await B.eval(`return document.querySelector('.player-image img').style.transform.includes('scale(1)')`), 'double-click zooms back out');
  await B.shot('player-picture.png');
  await B.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return 1`);
  ok(await B.until(`const a = document.querySelector('.player-modal audio'); return a && !a.paused && a.currentTime > 0.2 && document.querySelector('.player-modal .pl-count').textContent === '2 / 5'`, 10000), '→ goes to the next one: the sound plays');
  await B.eval(`document.querySelector('.player-modal [data-x=next]').click(); return 1`);
  ok(await B.until(`const b = document.querySelector('.player-modal .player-body'); return b._viewer && b._viewer.frames > 0 && b._viewer.triangles === 12`, 15000), '▶ goes on to the 3D model');
  ok(await B.eval(`return !document.querySelector('.player-modal audio')`), 'and the sound stopped');
  await B.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); document.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true })); return 1`);
  ok(await B.until(`return document.querySelector('.player-modal .pl-count').textContent === '5 / 5' && !!document.querySelector('.player-modal audio') && document.querySelector('.player-modal [data-x=next]').disabled`, 10000), 'to the last one, where ▶ stops');
  await B.eval(`closeModal(); return 1`);

  console.log('the mini player');
  await B.eval(`[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes('song one')).querySelector('[data-act=play-file]').click(); return 1`);
  await B.until(`const a = document.querySelector('.player-modal audio'); return a && a.currentTime > 0.3`, 10000);
  await B.eval(`window._song = document.querySelector('.player-modal audio'); document.querySelector('.player-modal [data-x=mini]').click(); return 1`);
  ok(await B.until(`return !document.querySelector('.player-modal') && document.querySelector('#mini-player audio') === window._song && !window._song.paused`), '⧉ moves it to the mini player and it keeps playing');
  const t0 = await B.eval(`return window._song.currentTime`);
  await B.eval(`go({ kind: 'home' }); return 1`); await sleep(1200);
  ok(await B.eval(`return !!document.querySelector('#mini-player') && !window._song.paused && window._song.currentTime > ${t0}`), 'it goes on while Bob goes somewhere else');
  await B.shot('mini-player.png');
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`); await sleep(500);
  await B.eval(`document.querySelector('#mini-player [data-m=big]').click(); return 1`);
  ok(await B.until(`return document.querySelector('.player-modal audio') === window._song && !window._song.paused && !document.querySelector('#mini-player')`), '⤢ makes it big again, without starting over');
  await B.eval(`closeModal(); return 1`);
  ok(await B.eval(`return window._song.paused`), 'closing the player stops it');
  await B.eval(`[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes('song two')).querySelector('[data-act=play-file]').click(); return 1`);
  await B.until(`return !!document.querySelector('.player-modal audio')`);
  await B.eval(`document.querySelector('.player-modal [data-x=mini]').click(); return 1`);
  await B.until(`return !!document.querySelector('#mini-player')`);
  await B.eval(`document.querySelector('#mini-player [data-m=x]').click(); return 1`);
  ok(await B.eval(`return !document.querySelector('#mini-player')`), '✕ closes the mini player');

  console.log('the Shelf');
  await A.eval(`pending.main = [new File(['just notes'], 'notes.txt', { type: 'text/plain' })]; await send('main'); return 1`);
  await B.until(`return document.querySelectorAll('#msgs .file').length >= 6`, 10000);
  await B.eval(click('[data-act=shelf]'));
  ok(await B.until(`return document.querySelectorAll('.shelf-tile').length === 6 && !document.querySelector('#msgs')`, 10000), '🗂 shows the Shelf with all six files instead of the chat');
  ok(await B.eval(`const t = [...document.querySelectorAll('.shelf-tile')]; return t[0].textContent.includes('notes.txt') && t[t.length - 1].textContent.includes('red.png')`), 'newest first');
  ok(await B.until(`return [...document.querySelectorAll('.shelf-tile.st-image img')].every(i => i.naturalWidth > 0)`), 'pictures show as thumbnails');
  await B.eval(`document.querySelector('[data-sf=audio]').click(); return 1`);
  ok(await B.eval(`return document.querySelectorAll('.shelf-tile').length === 2 && [...document.querySelectorAll('.shelf-tile')].every(t => t.dataset.kind === 'audio')`), 'Sounds shows only the two sounds');
  await B.eval(`document.querySelector('[data-sf=all]').click(); const i = document.querySelector('.shelf-find'); i.value = 'blue'; i.dispatchEvent(new Event('input')); return 1`);
  ok(await B.eval(`return document.querySelectorAll('.shelf-tile').length === 1 && document.querySelector('.shelf-find') === document.activeElement`), 'finding by name narrows it down, and typing goes on');
  await B.eval(`const i = document.querySelector('.shelf-find'); i.value = ''; i.dispatchEvent(new Event('input')); return 1`);
  await B.shot('shelf.png');
  await B.eval(`[...document.querySelectorAll('.shelf-tile')].find(t => t.textContent.includes('bracket.stl')).click(); return 1`);
  ok(await B.until(`const b = document.querySelector('.player-modal .player-body'); return b && b._viewer && b._viewer.frames > 0`, 15000), 'a tile opens in the big player');
  ok(await B.eval(`return document.querySelector('.player-modal .pl-count').textContent === '3 / 5'`), '◀ ▶ go through the Shelf (the text file is left out)');
  await B.eval(`closeModal(); return 1`);
  await A.eval(`pending.main = [${pngFile('green.png', '#1e8449')}]; await send('main'); return 1`);
  ok(await B.until(`return document.querySelectorAll('.shelf-tile').length === 7 && document.querySelector('.shelf-tile').textContent.includes('green.png')`, 10000), 'something new shows up on an open Shelf');
  await B.eval(`[...document.querySelectorAll('.shelf-tile')].find(t => t.textContent.includes('song two')).querySelector('[data-sg]').click(); return 1`);
  ok(await B.until(`return !document.querySelector('.shelf') && !!document.querySelector('#msgs .flash')`, 10000), '↗ goes to the message in the chat');
  // paging: more files than one page
  const filesNow = await A.eval(`const r = await accounts[0].api('GET', '/api/channels/${ch}/messages?files=true&limit=3'); return { n: r.messages.length, more: r.more_before, first: r.messages[0].files[0].name }`);
  ok(filesNow.n === 3 && filesNow.more && filesNow.first === 'green.png', 'the host gives the files page by page, newest first');
  console.log('the Shelf of a private conversation');
  const conv = await A.eval(`const c = await accounts[0].api('POST', '/api/convs', { members: ['bob'] }); if (!accounts[0].conv(c.id)) accounts[0].state.convs.push(c); go({ kind: 'home', convId: c.id }); return c.id`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await A.eval(`pending.main = [${pngFile('secret.png', '#7d3c98')}]; await send('main'); return 1`);
  await B.until(`return !!accounts[0].conv('${conv}')`);
  await B.eval(`go({ kind: 'home', convId: '${conv}' }); return 1`);
  await B.until(`return !!document.querySelector('#msgs img.media')`, 10000);
  await B.eval(click('[data-act=shelf]'));
  ok(await B.until(`const t = document.querySelector('.shelf-tile.st-image img'); return t && t.naturalWidth > 0 && document.querySelectorAll('.shelf-tile').length === 1`, 10000), 'the encrypted picture is decrypted for its thumbnail');
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  ok(await B.until(`return !!document.querySelector('#msgs') && !document.querySelector('.shelf')`), 'going to another place shows its chat again');

  console.log('Up next');
  const playLine = (name) => `[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes(${JSON.stringify(name)}))`;
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.until(`return !!(${playLine('song two')})`, 10000);
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 2`, 15000);
  await A.eval(`view.stage = false; renderMain(); return 1`);
  await A.until(`return !!(${playLine('song two')})`);
  await A.eval(`${playLine('song two')}.querySelector('[data-act=play-file]').click(); return 1`);
  await A.until(`return !!document.querySelector('.player-modal [data-x=w]')`);
  await A.eval(`document.querySelector('.player-modal [data-x=w]').click(); return 1`);
  ok(await B.until(`return commsWatch.state?.src.name === 'song two.wav' && commsWatch.el?.readyState >= 1`, 10000), 'Ann starts Watch together with song two');
  ok(await A.until(`return !!document.querySelector('.watch-queue') && document.querySelector('.watch-queue').textContent.includes('Nothing yet')`), 'the shared player shows an empty Up next');
  // Bob adds song one from the player, Ann adds the red picture? only sounds and videos: Ann adds song one through ＋ Add
  await B.eval(`view.stage = false; renderMain(); return 1`);
  await B.until(`return !!(${playLine('song one')})`);
  await B.eval(`${playLine('song one')}.querySelector('[data-act=play-file]').click(); return 1`);
  ok(await B.until(`return !!document.querySelector('.player-modal [data-x=q]')`), 'while something plays, the big player offers ＋ Up next');
  await B.eval(`document.querySelector('.player-modal [data-x=q]').click(); closeModal(); return 1`);
  ok(await A.until(`return commsWatch.state.queue?.length === 1 && commsWatch.state.queue[0].name === 'song one.wav' && commsWatch.state.queue[0].added_by === 'Bob'`), 'Bob\'s song is in Up next for Ann too');
  await A.eval(`view.stage = true; renderMain(); return 1`);
  await A.eval(click('[data-act=queue-add]'));
  await A.until(`return [...document.querySelectorAll('.watch-list button')].some(b => b.textContent.includes('song two'))`);
  await A.eval(`[...document.querySelectorAll('.watch-list button')].find(b => b.textContent.includes('song two')).click(); return 1`);
  ok(await B.until(`return commsWatch.state.queue?.length === 2`), '＋ Add puts another one in the list');
  await A.until(`return document.querySelectorAll('.wq-list li').length === 2`);
  await A.eval(`document.querySelector('.wq-list [data-act=queue-up]').click(); return 1`);
  ok(await B.until(`return commsWatch.state.queue[0].name === 'song two.wav' && commsWatch.state.queue[1].name === 'song one.wav'`), '↑ moves it up');
  await A.shot('up-next.png');
  // song two is 6 s long: when it ends, the next one starts for both
  await A.eval(`commsWatch.el.currentTime = 5.5; commsWatch.el.play(); return 1`);
  ok(await B.until(`return commsWatch.state.src.name === 'song two.wav' && commsWatch.state.queue.length === 1 && commsWatch.state.n === 2`, 15000), 'at the end, the call goes on to the next one by itself (just once)');
  ok(await A.until(`return commsWatch.el.readyState >= 1 && !commsWatch.el.paused`, 10000), 'and it plays');
  await sleep(800);
  ok(await A.eval(`return commsWatch.state.n === 2`), 'both players reaching the end move it on only once');
  await B.eval(`view.stage = true; renderMain(); return 1`);
  await B.until(`return !!document.querySelector('[data-act=queue-skip]')`);
  await B.eval(click('[data-act=queue-skip]'));
  ok(await A.until(`return commsWatch.state.src.name === 'song one.wav' && commsWatch.state.queue.length === 0`), '⏭ Skip plays the next one now');
  await A.eval(click('[data-act=watch-stop]'));
  await B.until(`return !commsWatch.state`);
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  console.log('ready check');
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  const evm = await A.eval(`return (await accounts[0].api('POST', '/api/channels/${ch}/events', { title: 'Movie night', game: '', about: '', starts: Date.now() + 3600000, minutes: 120, max: 0, tz: 'UTC' })).id`);
  await B.until(`return !!document.querySelector('.event')`, 10000);
  const eid = await B.eval(`return +document.querySelector('.event').dataset.eid`);
  await B.eval(`document.querySelector('[data-act=rsvp][data-a=going]').click(); return 1`);
  await A.until(`return document.querySelector('.event .ev-who')?.textContent.includes('Bob')`);
  ok(await A.until(`return document.querySelector('.event [data-op=start]')`, 8000), 'the one who planned it sees 🔔 Ready check');
  await A.eval(`document.querySelector('.event [data-op=start]').click(); return 1`);
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('ready for Movie night'))`), 'Bob is asked whether he\'s ready');
  ok(await A.until(`const r = document.querySelector('.event .ev-ready'); return r && r.textContent.includes('1/2 ready')`), 'the card shows 1 of 2 ready (Ann, who asked)');
  await B.eval(`[...document.querySelectorAll('.toast button')].find(b => b.textContent.includes('A minute')).click(); return 1`);
  ok(await A.until(`return [...document.querySelectorAll('.event .rd.wait')].some(r => r.textContent.includes('Bob'))`), 'Bob needs a minute, and Ann sees it');
  await sleep(100);
  ok(await A.eval(`try { await accounts[0].api('POST', '/api/events/${eid}/ready', { op: 'ping' }); return false; } catch (e) { return /wait/.test(e.message); }`), 'asking again right away is refused');
  await B.eval(`document.querySelector('.event [data-op=answer][data-a=ready]').click(); return 1`);
  ok(await A.until(`return document.querySelector('.event .ev-ready').textContent.includes('2/2 ready')`), 'Bob is ready: 2/2');
  await A.shot('ready-check.png');
  ok(await A.eval(`try { await accounts[0].api('POST', '/api/events/${eid}/ready', { op: 'answer', answer: 'maybe' }); return false; } catch (e) { return true; }`), 'other answers are refused');
  await A.eval(`document.querySelector('.event [data-op=stop]').click(); return 1`);
  ok(await B.until(`return !document.querySelector('.event .ev-ready') && !!document.querySelector('.event [data-op=start]')`), '✕ ends it for everyone');

  console.log('the whiteboard');
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 2`, 15000);
  for (const p of [A, B]) await p.eval(`view.stage = true; renderMain(); return 1`);
  await A.eval(click('[data-act=tg-menu]'));
  ok(await A.until(`return [...document.querySelectorAll('#menu button')].map(b => b.textContent).join('|').includes('Whiteboard')`), '✨ Together opens a menu with the whiteboard, games and captions');
  await A.eval(`[...document.querySelectorAll('#menu button')].find(b => b.textContent.includes('Whiteboard')).click(); return 1`);
  ok(await B.until(`return !!document.querySelector('.together-host canvas.board')`), 'Bob sees the whiteboard open');
  await A.until(`return !!document.querySelector('.together-host canvas.board')`);
  // Ann draws a red line across the middle
  const drawLine = (p, y) => p.eval(`const c = document.querySelector('canvas.board'); const r = c.getBoundingClientRect(); const ev = (t, x) => c.dispatchEvent(new PointerEvent(t, { clientX: r.left + r.width * x, clientY: r.top + r.height * ${y}, pointerId: 7, bubbles: true })); ev('pointerdown', 0.2); for (let x = 0.22; x <= 0.8; x += 0.02) ev('pointermove', x); ev('pointerup', 0.8); return 1`);
  await drawLine(A, 0.5);
  ok(await B.until(`const c = document.querySelector('canvas.board'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.5), 1, 1).data; return d[0] > 200 && d[1] < 120`, 6000), 'Ann draws a red line and Bob sees it');
  await B.eval(`document.querySelector('[data-bc="#40c4ff"]').click(); return 1`);
  await drawLine(B, 0.3);
  ok(await A.until(`const c = document.querySelector('canvas.board'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.3), 1, 1).data; return d[2] > 200 && d[0] < 120`, 6000), 'Bob draws in blue and Ann sees it');
  await A.shot('whiteboard.png');
  await A.eval(`document.querySelector('[data-bx=undo]').click(); return 1`);
  ok(await B.until(`const c = document.querySelector('canvas.board'); const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.5), 1, 1).data; return d[0] < 100`, 6000), '↶ Undo takes Ann\'s line off for Bob too, and leaves Bob\'s');
  ok(await B.eval(`return commsTogether.kept.board.list.length > 0 && commsTogether.kept.board.list.every(s => s.c === '#40c4ff')`), 'only Bob\'s line is left');
  // Bob leaves and comes back: he gets the board as it is
  await B.eval(`leaveCall(); return 1`);
  await sleep(500);
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  ok(await B.until(`const c = document.querySelector('.together-host canvas.board'); if (!c) return false; const d = c.getContext('2d').getImageData(Math.round(c.width * 0.5), Math.round(c.height * 0.3), 1, 1).data; return d[2] > 200`, 10000), 'coming back to the call, Bob gets the board as it was');
  await A.eval(`document.querySelector('[data-bx=save]').click(); return 1`);
  ok(await A.until(`return (pending.main || []).some(f => f.name === 'whiteboard.png' && f.size > 1000) && !view.stage`), '📤 To chat puts a picture of the board in the message box');
  await A.eval(`pending.main = []; view.stage = true; renderMain(); return 1`);
  await A.until(`return !!document.querySelector('[data-bx=clear]')`);
  await A.eval(`document.querySelector('[data-bx=clear]').click(); return 1`);
  ok(await B.until(`return commsTogether.kept.board.list.length === 0`), '🗑 Clear empties it for everyone');

  console.log('3D together');
  await A.eval(`view.stage = false; renderMain(); return 1`);
  await A.until(`return !!document.querySelector('#msgs .play-file[data-kind="3d"]')`, 10000);
  await A.eval(`document.querySelector('#msgs .play-file[data-kind="3d"] [data-act=play-file]').click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.player-modal [data-x=look]')`, 10000), 'in a call, the big player offers 🧊 Look together for a model');
  await A.eval(`document.querySelector('.player-modal [data-x=look]').click(); return 1`);
  ok(await B.until(`const v = document.querySelector('.together-host .look-3d'); return v && v._viewer && v._viewer.frames > 0`, 15000), 'Bob sees the model in the call');
  await A.until(`const v = document.querySelector('.together-host .look-3d'); return v && v._viewer && v._viewer.frames > 0`, 15000);
  await A.eval(`const c = document.querySelector('.together-host .look-3d canvas'); const r = c.getBoundingClientRect(); const ev = (t, x) => c.dispatchEvent(new PointerEvent(t, { clientX: r.left + x, clientY: r.top + 100, pointerId: 3, bubbles: true })); ev('pointerdown', 100); for (let x = 110; x <= 300; x += 10) ev('pointermove', x); ev('pointerup', 300); return 1`);
  const camA = await A.eval(`return document.querySelector('.together-host .look-3d')._viewer.getCam()`);
  ok(await B.until(`const c = document.querySelector('.together-host .look-3d')._viewer.getCam(); return Math.abs(c.yaw - (${camA.yaw})) < 0.15`, 6000), 'Ann turns it and Bob\'s view follows');
  await B.eval(`document.querySelector('.lk-follow').click(); return 1`);
  await A.eval(`const v = document.querySelector('.together-host .look-3d')._viewer; v.setCam({ yaw: 2, pitch: 0.2, dist: 3, pan: [0, 0] }); tgSend('look', { cam: v.getCam(), by: 'Ann' }, { keep: 'set' }); return 1`);
  await sleep(600);
  ok(await B.eval(`return Math.abs(document.querySelector('.together-host .look-3d')._viewer.getCam().yaw - 2) > 0.3`), 'with Follow the leader off, Bob looks on his own');
  await B.eval(`document.querySelector('.lk-follow').click(); return 1`);
  ok(await B.until(`return Math.abs(document.querySelector('.together-host .look-3d')._viewer.getCam().yaw - 2) < 0.05`), 'turning it back on jumps to Ann\'s view');
  await A.eval(`document.querySelector('.lk-ptr').click(); const c = document.querySelector('.together-host .look-3d'); const r = c.getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * 0.25, clientY: r.top + r.height * 0.75, pointerId: 9, bubbles: true })); return 1`);
  ok(await B.until(`const d = document.querySelector('.look-ptr'); return d && d.textContent.includes('Ann') && Math.abs(parseFloat(d.style.left) - 25) < 2`), '📍 Bob sees Ann\'s pointer where she points');
  await A.eval(`window.prompt = () => 'This wall is too thin'; document.querySelector('.lk-note').click(); return 1`);
  ok(await B.until(`return [...document.querySelectorAll('.look-note')].some(n => n.textContent.includes('too thin'))`), '📌 Ann pins a note and Bob sees it');
  await A.shot('look-together.png');
  await A.eval(`const v = document.querySelector('.together-host .look-3d')._viewer; v.setCam({ yaw: -1, pitch: 0.5, dist: 4, pan: [0, 0] }); tgSend('look', { cam: v.getCam(), by: 'Ann' }, { keep: 'set' }); return 1`);
  await B.until(`return Math.abs(document.querySelector('.together-host .look-3d')._viewer.getCam().yaw + 1) < 0.05`);
  await B.eval(`document.querySelector('.look-note').click(); return 1`);
  ok(await A.until(`return Math.abs(document.querySelector('.together-host .look-3d')._viewer.getCam().yaw - 2) < 0.05`), 'clicking the note brings everyone back to that view');
  await B.eval(click('[data-act=tg-menu]'));
  await B.eval(`[...document.querySelectorAll('#menu button')].find(b => b.textContent.includes('Close it for everyone')).click(); return 1`);
  ok(await A.until(`return !document.querySelector('.together-host')`), '✕ Close it for everyone');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  console.log('instant replay');
  await A.eval(`commsReplay.stagger = 2000; commsReplay.life = 7000; commsReplay.want = 4000; return 1`);
  await B.eval(`commsReplay.stagger = 2000; commsReplay.life = 7000; commsReplay.want = 4000; return 1`);
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 2`, 15000);
  const shared = await A.eval(`try { await Voice.call.shareScreen('720p30', false, true); return true; } catch (e) { return e.name + ': ' + e.message; }`);
  ok(shared === true, 'Ann shares her screen: ' + shared);
  ok(await B.until(`return !!document.querySelector('.vtile [data-act=replay]')`, 20000), 'Bob sees ⏺ Replay on Ann\'s screen');
  ok(await B.until(`return commsReplay.recs.length >= 2`, 10000), 'Bob\'s app keeps recordings of it in turns');
  await sleep(5000);
  ok(await B.eval(`return commsReplay.recs.length <= 4 && commsReplay.recs.every(r => Date.now() - r.started <= commsReplay.life + 1500)`), 'old recordings are let go');
  await B.eval(`document.querySelector('.vtile [data-act=replay]').click(); return 1`);
  ok(await B.until(`const f = (pending.main || []).find(f => /^replay Ann's screen/.test(f.name)); return f && f.size > 2000 && /^video.(webm|mp4)$/.test(f.type)`, 10000), '⏺ puts a clip of Ann\'s screen in Bob\'s message box');
  ok(await B.eval(`return window.lastReplay.secs >= 4 && window.lastReplay.secs <= 9`), 'it holds the last few seconds (' + await B.eval(`return window.lastReplay.secs`) + ' s here; 30 to 45 s normally)');
  await B.eval(`await send('main'); return 1`);
  ok(await B.until(`return [...document.querySelectorAll('#msgs .play-file[data-kind=video]')].some(l => /replay Ann/.test(l.textContent))`, 15000), 'sent, it shows in the chat with ▶');
  ok(await A.until(`return (accounts[0].msgs.get(${ch}) || []).some(m => (m.files || []).some(f => /^replay Ann/.test(f.name)))`, 10000), 'and Ann gets it too');
  ok(await B.until(`return commsReplay.recs.length >= 1`, 6000), 'and recording goes on');
  await B.eval(`[...document.querySelectorAll('#msgs .play-file[data-kind=video]')].find(l => /replay Ann/.test(l.textContent)).querySelector('[data-act=play-file]').click(); return 1`);
  ok(await B.until(`const v = document.querySelector('.player-modal video'); return v && v.readyState >= 2 && v.videoWidth > 0`, 10000), 'the clip plays in the big player');
  await B.eval(`closeModal(); return 1`);
  await A.eval(`Voice.call.stopScreen ? Voice.call.stopScreen() : document.querySelector('[data-act=share]').click(); return 1`);
  ok(await B.until(`return commsReplay.recs.length === 0`, 15000), 'when the share ends, nothing more is recorded');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  console.log('party games');
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 2`, 15000);
  for (const p of [A, B]) await p.eval(`view.stage = true; renderMain(); return 1`);
  await A.eval(click('[data-act=tg-menu]'));
  await A.eval(`[...document.querySelectorAll('#menu button')].find(b => b.textContent.includes('Party games')).click(); return 1`);
  ok(await A.until(`return document.querySelectorAll('.party-pick [data-g]').length === 3`), 'Party games offers Sketch It, Quick Quiz and Dice Table');
  // Sketch It: short rounds for the test
  await A.eval(`commsParty.roundMs = 20000; document.querySelector('.party-pick [data-g=sketch]').click(); return 1`);
  ok(await B.until(`return !!document.querySelector('.together-host .pg-sketch canvas.pg-board')`), 'Bob sees Sketch It start');
  await A.until(`return !!document.querySelector('.together-host .pg-sketch')`);
  const sk = await A.eval(`const s = commsTogether.kept.game.state; return { drawer: s.drawerName, word: commsParty.hd.word }`);
  const [drawer, guesser] = sk.drawer === 'Ann' ? [A, B] : [B, A];
  ok(await drawer.until(`return document.querySelector('.pg-word')?.textContent === ${JSON.stringify(sk.word)}`), 'only the drawer is shown the word');
  ok(await guesser.eval(`return !document.body.innerHTML.includes('>' + ${JSON.stringify(sk.word)} + '<') && !JSON.stringify(commsTogether.kept).includes(${JSON.stringify('"' + sk.word + '"')}) && /^[_ ]+$/.test(commsTogether.kept.game.state.hint)`), 'the guesser sees only blanks, and the word never reaches them');
  await drawer.eval(`const c = document.querySelector('canvas.pg-board'); const r = c.getBoundingClientRect(); const ev = (t, x) => c.dispatchEvent(new PointerEvent(t, { clientX: r.left + r.width * x, clientY: r.top + r.height * 0.5, pointerId: 5, bubbles: true })); ev('pointerdown', 0.2); for (let x = 0.22; x <= 0.8; x += 0.03) ev('pointermove', x); ev('pointerup', 0.8); return 1`);
  ok(await guesser.until(`return (commsTogether.kept.gboard?.list.length || 0) > 0`, 6000), 'the guesser sees the drawing');
  await guesser.eval(`const c = document.querySelector('canvas.pg-board'); const r = c.getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointerdown', { clientX: r.left + 50, clientY: r.top + 50, pointerId: 6, bubbles: true })); c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + 200, clientY: r.top + 80, pointerId: 6, bubbles: true })); c.dispatchEvent(new PointerEvent('pointerup', { clientX: r.left + 200, clientY: r.top + 80, pointerId: 6, bubbles: true })); return 1`);
  await sleep(400);
  ok(await drawer.eval(`return commsTogether.kept.gboard.list.every(s => s.p.length > 4)`), 'the guesser can\'t draw');
  await guesser.eval(`const i = document.querySelector('.pg-guess input'); i.value = 'definitely wrong'; document.querySelector('.pg-guess').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); return 1`);
  ok(await drawer.until(`return [...document.querySelectorAll('.pg-feed div')].some(d => d.textContent.includes('definitely wrong'))`), 'a wrong guess shows for everyone');
  await guesser.eval(`const i = document.querySelector('.pg-guess input'); i.value = ${JSON.stringify(sk.word.toUpperCase() + ' ')}; document.querySelector('.pg-guess').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })); return 1`);
  ok(await A.until(`const s = commsTogether.kept.game.state; return s.phase === 'reveal' && s.word === ${JSON.stringify(sk.word)}`, 6000), 'the right guess (any case) ends the round and shows the word');
  ok(await B.until(`const s = commsTogether.kept.game.state.scores; return s.length === 2 && s.every(x => x.pts > 0)`), 'both the guesser and the drawer score');
  await A.shot('party-sketch.png');
  ok(await A.until(`const s = commsTogether.kept.game.state; return s.phase === 'draw' && s.round === 2 && s.drawerName !== ${JSON.stringify(sk.drawer)}`, 10000), 'next round, the other one draws');

  // Quick Quiz, started over the sketch game
  await B.eval(`commsParty.questionMs = 8000; commsParty.quizCount = 2; gamesDialog(); return 1`);
  await B.until(`return !!document.querySelector('.party-pick [data-g=quiz]')`);
  await B.eval(`document.querySelector('.party-pick [data-g=quiz]').click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.together-host .pg-quiz .pg-options button')`), 'Bob starts Quick Quiz and Ann gets the question');
  await sleep(500);
  ok(await A.eval(`return !commsParty.hd`), 'Ann\'s sketch game stopped when the quiz began');
  const qz = await B.eval(`return { right: commsParty.hd.right, n: commsParty.hd.options.length }`);
  ok(await A.eval(`return commsTogether.kept.game.state.right === -1`), 'the right answer isn\'t sent before the end');
  await A.eval(`document.querySelectorAll('.pg-options button')[${qz.right}].click(); return 1`);
  await B.eval(`document.querySelectorAll('.pg-options button')[${(qz.right + 1) % qz.n}].click(); return 1`);
  ok(await A.until(`const s = commsTogether.kept.game.state; return s.phase === 'reveal' && s.right === ${qz.right}`, 6000), 'when both have answered, the right answer shows');
  ok(await A.eval(`const s = commsTogether.kept.game.state.scores; return s[0].name === 'Ann' && s[0].pts > 100 && s[1].pts === 0`), 'Ann scored and Bob did not');
  await A.shot('party-quiz.png');
  ok(await B.until(`return commsTogether.kept.game.state.phase === 'q' && commsTogether.kept.game.state.n === 2`, 8000), 'it moves on to the next question');
  ok(await A.until(`return commsTogether.kept.game.state.phase === 'over'`, 20000), 'no answers: the time runs out and the game ends');
  ok(await A.until(`return /Game over/.test(document.querySelector('.pg-status')?.textContent || '')`), 'Game over shows the winner');

  // Dice Table
  await A.eval(`gamesDialog(); return 1`);
  await A.until(`return !!document.querySelector('.party-pick [data-g=dice]')`);
  await A.eval(`document.querySelector('.party-pick [data-g=dice]').click(); return 1`);
  await B.until(`return !!document.querySelector('.together-host .pg-dice [data-roll]')`);
  await B.eval(`document.querySelector('[data-roll="2d6"]').click(); return 1`);
  ok(await A.until(`return /Bob rolled 2d6: \\d \\+ \\d = \\d+/.test(document.querySelector('.pg-log')?.textContent || '')`), 'Bob rolls two dice and Ann sees it');
  await B.eval(`document.querySelector('[data-card]').click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.pg-log .pg-card') && commsTogether.kept.game.state.left === 51`), 'Bob draws a card from the 52');
  await A.shot('party-dice.png');
  // the one running a game leaves: it ends
  await A.eval(`leaveCall(); return 1`);
  ok(await B.until(`return !commsTogether.act && !document.querySelector('.together-host')`, 10000), 'Ann, who runs it, leaves: the game ends for Bob');
  await B.eval(`leaveCall(); return 1`);

  console.log('live captions and call notes');
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  // the speech model is stood in for: each piece of speech becomes "piece N (S s)"
  await A.eval(`let n = 0; commsCaptions.maxMs = 2500; commsCaptions.pauseMs = 500; commsCaptions.transcribe = async (s) => 'piece ' + (++n) + ' (' + (s.length / 16000).toFixed(1) + ' s)'; return 1`);
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 2`, 15000);
  for (const p of [A, B]) await p.eval(`view.stage = true; renderMain(); return 1`);
  await A.eval(click('[data-act=tg-menu]'));
  await A.eval(`[...document.querySelectorAll('#menu button')].find(b => b.textContent.includes('Live captions')).click(); return 1`);
  ok(await A.until(`return !!document.querySelector('#cap-mine') && !document.querySelector('#cap-mine').disabled`), 'Live captions asks each person about their own voice');
  ok(await B.eval(`return !canCaption()`) && true, 'Bob, in a browser with no speech model, can only read them');
  await A.eval(`document.querySelector('#cap-mine').click(); return 1`);
  ok(await B.until(`return /Written out: Ann/.test(document.querySelector('.captions')?.textContent || '')`, 6000), 'everyone sees that Ann\'s voice is written out');
  ok(await B.eval(`return !commsCaptions.on && !document.querySelector('.cap-line')`), 'Bob doesn\'t see the words until he turns captions on');
  await B.eval(`document.querySelector('.captions').click(); return 1`);
  await B.until(`return !!document.querySelector('#cap-show')`);
  await B.eval(`document.querySelector('#cap-show').click(); closeModal(); return 1`);
  ok(await B.until(`return [...document.querySelectorAll('.cap-line')].some(l => /Ann\\s*piece \\d/.test(l.textContent))`, 15000), 'Ann talks and Bob reads her words');
  const piece = await B.eval(`return commsTogether.kept.cap.list[0].text`);
  ok(/\((\d+\.\d) s\)/.test(piece) && +piece.match(/\((\d+\.\d)/)[1] <= 3.2, 'speech goes in short pieces (' + piece + ')');
  await A.eval(`Voice.call.setMute(true); return 1`);
  await sleep(1500);
  const n1 = await B.eval(`return commsTogether.kept.cap.list.length`);
  await sleep(3500);
  ok(await B.eval(`return commsTogether.kept.cap.list.length`) === n1, 'muted, nothing of Ann is written out');
  await A.eval(`Voice.call.setMute(false); return 1`);
  await B.shot('captions.png');
  await B.eval(`document.querySelector('.captions').click(); return 1`);
  await B.until(`return !!document.querySelector('[data-x=notes]') && !document.querySelector('[data-x=notes]').disabled`);
  await B.eval(`document.querySelector('[data-x=notes]').click(); return 1`);
  ok(await B.until(`return (pending.main || []).some(f => /^call notes .*\\.txt$/.test(f.name)) && /Ann: piece 1/.test(window.lastNotes) && /Only the people who chose/.test(window.lastNotes)`), '📝 Call notes puts what was said in the message box');
  ok(await A.until(`return [...document.querySelectorAll('.toast')].some(t => /Bob saved notes of this call/.test(t.textContent))`), 'and Ann is told Bob saved notes');
  await B.eval(`pending.main = []; view.stage = true; renderMain(); return 1`);
  await A.eval(`captionsStop(); return 1`);
  ok(await B.until(`return /Nobody is written out/.test(document.querySelector('.captions')?.textContent || '')`, 6000), 'Ann stops and everyone sees it');
  ok(await B.eval(`return document.querySelectorAll('.cap-line').length > 0`), 'what she said stays on Bob\'s screen');
  const n2 = await B.eval(`return commsTogether.kept.cap.list.length`);
  await sleep(4000);
  ok(await B.eval(`return commsTogether.kept.cap.list.length`) === n2, 'nothing more is written out');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  console.log('About: our website, and the license');
  await A.eval(`settingsDialog('about'); return 1`);
  ok(await A.until(`const a = document.querySelector('a.about-site'); return a && a.textContent === 'link' && a.href === 'https://devliquid.github.io/games/#apps' && /More free apps/.test(a.parentElement.textContent)`), 'About has a link to our website, saying "link", with More free apps next to it');
  ok(await A.eval(`return /If you paid for comms, you were cheated/.test(document.querySelector('.free-note').textContent)`), 'and says comms is free and never to be sold');
  await A.shot('about.png');
  await A.eval(`document.querySelector('[data-act=show-text][data-f="license.txt"]').click(); return 1`);
  ok(await A.until(`return /YOU MAY NOT[\\s\\S]*sell comms/.test(document.querySelector('pre.text-file')?.textContent || '')`), '📜 License shows the comms license');
  await A.shot('license.png');
  await A.eval(`closeModal(); settingsDialog('about'); return 1`);
  await A.until(`return !!document.querySelector('[data-f="notices.txt"]')`);
  await A.eval(`document.querySelector('[data-act=show-text][data-f="notices.txt"]').click(); return 1`);
  ok(await A.until(`const t = document.querySelector('pre.text-file')?.textContent || ''; return /whisper-rs/.test(t) && /Apache License/.test(t) && /MIT License/i.test(t)`), '🧩 Parts made by others lists them with their licenses');
  await A.eval(`closeModal(); return 1`);

  //@@MORE@@

  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
