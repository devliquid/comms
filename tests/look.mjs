// Themes and custom CSS, and the 3D viewer for STL, OBJ and 3MF files (in a channel and in an
// encrypted conversation). Usage: node tests/look.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18781, HOST = `http://127.0.0.1:${PORT}`;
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
    '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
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


// ---- test models ----
function cubeTris(s) { // 12 triangles, s mm
  const v = [[0,0,0],[s,0,0],[s,s,0],[0,s,0],[0,0,s],[s,0,s],[s,s,s],[0,s,s]];
  const f = [[0,2,1],[0,3,2],[4,5,6],[4,6,7],[0,1,5],[0,5,4],[1,2,6],[1,6,5],[2,3,7],[2,7,6],[3,0,4],[3,4,7]];
  return { v, f };
}
function stlBinary(w, d, h) {
  const { v, f } = cubeTris(1);
  const b = Buffer.alloc(84 + f.length * 50); b.writeUInt32LE(f.length, 80);
  f.forEach((t, i) => t.forEach((k, j) => { const p = v[k]; [p[0] * w, p[1] * d, p[2] * h].forEach((x, a) => b.writeFloatLE(x, 84 + i * 50 + 12 + j * 12 + a * 4)); }));
  return b;
}
function obj() { const { v, f } = cubeTris(10); return Buffer.from(v.map((p) => `v ${p.join(' ')}`).join('\n') + '\n' + f.map((t) => `f ${t.map((k) => k + 1).join(' ')}`).join('\n') + '\n'); }
function crc32(buf) { let c, crc = ~0; for (const x of buf) { c = (crc ^ x) & 255; for (let k = 0; k < 8; k++) c = c & 1 ? (c >>> 1) ^ 0xedb88320 : c >>> 1; crc = (crc >>> 8) ^ c; } return ~crc >>> 0; }
function zip(files) {
  const parts = [], central = []; let off = 0;
  for (const [name, text] of files) {
    const data = Buffer.from(text), comp = zlib.deflateRawSync(data), nb = Buffer.from(name), crc = crc32(data);
    const lh = Buffer.alloc(30); lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(8, 8); lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(comp.length, 18); lh.writeUInt32LE(data.length, 22); lh.writeUInt16LE(nb.length, 26);
    parts.push(lh, nb, comp);
    const ch = Buffer.alloc(46); ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(8, 10); ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(comp.length, 20); ch.writeUInt32LE(data.length, 24); ch.writeUInt16LE(nb.length, 28); ch.writeUInt32LE(off, 42);
    central.push(ch, nb); off += 30 + nb.length + comp.length;
  }
  const cd = Buffer.concat(central), e = Buffer.alloc(22); e.writeUInt32LE(0x06054b50, 0); e.writeUInt16LE(files.length, 8); e.writeUInt16LE(files.length, 10); e.writeUInt32LE(cd.length, 12); e.writeUInt32LE(off, 16);
  return Buffer.concat([...parts, cd, e]);
}
function threeMf() {
  const { v, f } = cubeTris(20);
  const mesh = `<mesh><vertices>${v.map((p) => `<vertex x="${p[0]}" y="${p[1]}" z="${p[2]}"/>`).join('')}</vertices><triangles>${f.map((t, i) => `<triangle v1="${t[0]}" v2="${t[1]}" v3="${t[2]}"${i < 6 ? ' p1="1"' : ''}/>`).join('')}</triangles></mesh>`;
  const model = `<?xml version="1.0" encoding="UTF-8"?><model unit="millimeter" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02"><resources><basematerials id="1"><base name="Red" displaycolor="#FF0000"/><base name="Blue" displaycolor="#0000FF"/></basematerials><object id="2" type="model" pid="1" pindex="0">${mesh}</object><object id="3" type="model"><components><component objectid="2" transform="1 0 0 0 1 0 0 0 1 30 0 0"/></components></object></resources><build><item objectid="2"/><item objectid="3"/></build></model>`;
  return zip([['[Content_Types].xml', '<Types/>'], ['_rels/.rels', '<Relationships><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>'], ['3D/3dmodel.model', model]]);
}
const files = { 'bracket.stl': stlBinary(40, 20, 10), 'box.obj': obj(), 'pair.3mf': threeMf() };
const asFile = (name) => `new File([Uint8Array.from(atob(${JSON.stringify(files[name].toString('base64'))}), c => c.charCodeAt(0))], ${JSON.stringify(name)})`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9331), B = await openBrowser('bob', 9332);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; return 1`);

  console.log('themes');
  await A.eval(`settingsDialog('look'); return 1`);
  ok(await A.until(`return document.querySelectorAll('.preset').length === 8`), 'Appearance shows 8 looks (Panel first)');
  await A.eval(`document.querySelector('[data-preset=midnight]').click(); return 1`);
  ok(await A.eval(`return getComputedStyle(document.documentElement).getPropertyValue('--bg0').trim() === '#0b0d1a'`), 'choosing Midnight changes the colours at once');
  await A.eval(`const i = document.querySelector('[data-var=accent]'); i.value = '#ff3366'; i.dispatchEvent(new Event('input')); return 1`);
  ok(await A.eval(`return getComputedStyle(document.querySelector('button.primary') || document.body).getPropertyValue('--accent').trim() === '#ff3366'`), 'an own accent colour applies');
  await A.eval(`${set('#th-css', '.msg .author { color: rgb(1, 2, 3) }')} return 1`);
  await A.eval(`${set('#th-density', 'compact')} ${set('#th-radius', '4')} return 1`);
  await sleep(400);
  ok(await A.eval(`return document.getElementById('user-css').textContent.includes('rgb(1, 2, 3)') && document.body.classList.contains('compact') && getComputedStyle(document.documentElement).getPropertyValue('--radius').trim() === '4px'`), 'own CSS, compact spacing and corners apply');
  const exported = await A.eval(`return Theme.exportJson()`);
  await A.go(HOST + '/'); await A.until(`return accounts[0] && accounts[0].conn`, 15000);
  ok(await A.eval(`return getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff3366' && document.getElementById('user-css').textContent.includes('rgb(1, 2, 3)')`), 'the look is kept after a restart');
  await B.eval(`Theme.save(Theme.importJson(${JSON.stringify(exported)})); return 1`);
  ok(await B.eval(`return getComputedStyle(document.documentElement).getPropertyValue('--bg0').trim() === '#0b0d1a' && getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() === '#ff3366'`), 'a saved theme loads on another device');
  ok(await B.eval(`try { Theme.importJson('{"x":1}'); return false; } catch (e) { return true; }`), 'other files are refused');
  ok(await A.eval(`return getComputedStyle(document.documentElement).getPropertyValue('--on-accent').trim() !== ''`), 'button text colour follows the accent');
  await A.eval(`closeModal(); Theme.save({ ...Theme.get(), preset: 'light', base: 'light', colors: {}, css: '' }); return 1`);
  ok(await A.eval(`return document.documentElement.classList.contains('light')`), 'Light still works');
  await A.eval(`Theme.save({ ...Theme.get(), preset: 'dark', base: 'dark', colors: {}, css: '', density: 'cozy', radius: 10 }); return 1`);

  console.log('3D models in a channel');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Makers')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const ch = sp.channels.find((c) => c.kind === 'text').id;
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await B.until(`return accounts[0].state.spaces.length === 1`);
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  for (const name of Object.keys(files)) await A.eval(`pending.main = [${asFile(name)}]; await send('main'); return 1`);
  ok(await B.until(`return document.querySelectorAll('.play-file[data-kind="3d"] [data-act=play-file]').length === 3`), 'Bob sees three 3D models, each with ▶');
  ok(await B.eval(`return !document.querySelector('#msgs canvas')`), 'nothing is drawn in the chat itself');
  // ▶ opens each in the big player
  const openModel = (p, name) => p.eval(`[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes(${JSON.stringify(name)})).querySelector('[data-act=play-file]').click(); return 1`);
  const viewed = (p) => p.until(`const b = document.querySelector('.player-modal .player-body'); const v = b && b._viewer; return v && v.frames > 0 && { t: v.triangles, s: v.size.map(x => Math.round(x)), col: !!b._model.col, info: document.querySelector('.player-modal .pl-info').textContent }`, 15000);
  const stats = {};
  for (const name of ['bracket.stl', 'box.obj', 'pair.3mf']) {
    await openModel(B, name);
    stats[name] = await viewed(B);
    if (name === 'bracket.stl') {
      const painted = await B.eval(`const c = document.querySelector('.player-modal canvas'); const gl = c.getContext('webgl'); const px = new Uint8Array(4); gl.readPixels(Math.floor(c.width / 2), Math.floor(c.height / 2), 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); return [...px]`);
      ok(painted && (painted[0] + painted[1] + painted[2]) > 60, 'the model is drawn big (centre pixel ' + painted + ')');
      await B.shot('model-big.png');
    }
    await B.eval(`closeModal(); return 1`);
  }
  ok(stats['bracket.stl'] && stats['bracket.stl'].t === 12 && stats['bracket.stl'].s.join() === '40,20,10', 'STL: 12 triangles, 40 × 20 × 10');
  ok(stats['bracket.stl'] && stats['bracket.stl'].info.includes('40 × 20 × 10'), 'the player shows the size');
  ok(stats['box.obj'] && stats['box.obj'].t === 12 && stats['box.obj'].s.join() === '10,10,10', 'OBJ: 12 triangles, 10 × 10 × 10');
  ok(stats['pair.3mf'] && stats['pair.3mf'].t === 24 && stats['pair.3mf'].s.join() === '50,20,20' && stats['pair.3mf'].col, '3MF: two placed parts (24 triangles, 50 × 20 × 20) with their colours');
  ok(await B.eval(`return !document.querySelector('.player-modal') && !document.querySelector('canvas')`), 'closing the player frees the 3D view');
  await B.shot('models.png');

  console.log('3D model in an encrypted conversation');
  const conv = await A.eval(`const c = await accounts[0].api('POST', '/api/convs', { members: ['bob'] }); if (!accounts[0].conv(c.id)) accounts[0].state.convs.push(c); go({ kind: 'home', convId: c.id }); return c.id`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await A.eval(`pending.main = [${asFile('bracket.stl')}]; await send('main'); return 1`);
  await B.until(`return !!accounts[0].conv('${conv}')`);
  await B.eval(`go({ kind: 'home', convId: '${conv}' }); return 1`);
  await B.until(`return !!document.querySelector('#msgs .play-file[data-kind="3d"]')`, 15000);
  await openModel(B, 'bracket.stl');
  const encd = await viewed(B);
  ok(encd && encd.t === 12, 'an encrypted STL is decrypted and shown');
  await B.eval(`closeModal(); return 1`);

  console.log('event cards');
  await B.cmd('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' });
  await A.cmd('Emulation.setTimezoneOverride', { timezoneId: 'America/New_York' });
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.until(`return !!document.querySelector('[data-act=new-event]')`);
  await A.eval(click('[data-act=new-event]'));
  ok(await A.until(`return !!document.querySelector('#ev-title')`), 'the 📅 button opens the new event form');
  await A.eval(`${set('#ev-title', 'Raid night')} ${set('#ev-game', 'Space Miners')} ${set('#ev-when', '2031-03-14T20:00')} ${set('#ev-max', '2')} ${set('#ev-about', 'Meet in Hangout')} ${click('#ev-go')} return 1`);
  ok(await B.until(`return document.querySelector('.event .ev-title')?.textContent === 'Raid night'`), 'Bob sees the event card');
  const ev = await A.eval(`return accounts[0].msgs.get(${ch}).find(m => m.event).event`);
  ok(ev.starts === Date.UTC(2031, 2, 15, 0, 0) && ev.tz === 'America/New_York', 'the time is saved as 8 PM New York time (00:00 UTC)');
  ok(await B.eval(`const t = document.querySelector('.event').textContent; return t.includes('Asia/Tokyo'.replace('_', ' ')) && /09:00|9:00/.test(t) && t.includes('organiser')`), 'Bob in Tokyo sees 9:00 his time, plus the organiser\'s time');
  ok(await A.eval(`return document.querySelector('.event .ev-who')?.textContent.includes('Ann')`), 'the organiser is going');
  await B.eval(`document.querySelector('[data-act=rsvp][data-a=going]').click(); return 1`);
  ok(await A.until(`const w = document.querySelector('.event .ev-who'); return w && w.textContent.includes('(2/2)') && w.textContent.includes('Bob')`), 'Bob says Going and Ann sees 2/2');
  const cat = await apiUser('cat');
  await api(cat, 'POST', '/api/spaces/join', { code: sp.invite });
  ok(await status(() => api(cat, 'POST', `/api/events/${ev.id}/rsvp`, { answer: 'going' })) === 400, 'a full event refuses a third Going');
  await api(cat, 'POST', `/api/events/${ev.id}/rsvp`, { answer: 'maybe' });
  ok(await A.until(`return [...document.querySelectorAll('.event .ev-who')].some(w => w.textContent.includes('Maybe (1)') && w.textContent.includes('Cat'))`), 'Cat says Maybe instead');
  await B.eval(`document.querySelector('[data-act=rsvp][data-a=going]').click(); return 1`);
  ok(await A.until(`return document.querySelector('.event .ev-who').textContent.includes('(1/2)')`), 'clicking Going again takes the answer back');
  const ics = await A.eval(`return icsFor(accounts[0].msgs.get(${ch}).find(m => m.event))`);
  ok(ics.includes('DTSTART:20310315T000000Z') && ics.includes('SUMMARY:Raid night') && ics.includes('BEGIN:VALARM'), 'the calendar file has the right time and a reminder');
  ok(await status(() => api(cat, 'POST', `/api/channels/${ch}/events`, { title: '', starts: Date.now() })) === 400, 'an event needs a name');
  await A.shot('event.png'); await B.shot('event-tokyo.png');

  console.log('watch together');
  // a 12-second sound file stands in for a video (same player, easy to make here)
  const wav = (() => { const rate = 8000, n = rate * 12, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(rate, 24); b.writeUInt32LE(rate * 2, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i / 8) * 3000), 44 + i * 2); return b; })();
  files['movie night.wav'] = wav;
  for (const p of [A, B]) await p.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.eval(`pending.main = [${asFile('movie night.wav')}]; await send('main'); return 1`);
  const mid = await A.until(`return accounts[0].msgs.get(${ch}).find(m => m.files?.[0]?.name === 'movie night.wav')?.id`);
  console.log('the big player');
  const playLine = (name) => `[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes(${JSON.stringify(name)}))`;
  ok(await A.until(`const l = ${playLine('movie night.wav')}; return l && l.dataset.kind === 'audio' && !l.querySelector('audio')`), 'a sound file is one line with ▶, without a player in the chat');
  await A.eval(`${playLine('movie night.wav')}.querySelector('[data-act=play-file]').click(); return 1`);
  ok(await A.until(`const a = document.querySelector('.player-modal audio'); return a && !a.paused && a.currentTime > 0.3`, 10000), '▶ opens the big player and it plays');
  ok(await A.eval(`return !document.querySelector('.player-modal [data-x=w]')`), 'outside a call there is no Watch together button');
  await A.shot('player.png');
  await A.eval(`window._pa = document.querySelector('.player-modal audio'); closeModal(); return 1`);
  ok(await A.eval(`return !document.querySelector('.player-modal') && window._pa.paused`), 'closing it stops the sound');
  await A.eval(click('.ch[data-act=voice]'));
  await A.until(`return Voice.call && accounts[0].state.voice[Voice.call.room]?.length === 1`);
  await A.eval(click('[data-act=watch-start]'));
  ok(await A.until(`return [...document.querySelectorAll('.watch-list button')].some(b => b.textContent.includes('movie night.wav'))`), 'the Watch together window lists the video posted in the channel');
  await A.eval(`[...document.querySelectorAll('.watch-list button')].find(b => b.textContent.includes('movie night.wav')).click(); return 1`);
  ok(await A.until(`return commsWatch.state && commsWatch.el && commsWatch.el.readyState >= 1 && !!document.querySelector('.watch-frame video')`), 'Ann starts it and the player appears above the call');
  await B.eval(click('.ch[data-act=voice]'));
  ok(await B.until(`return commsWatch.state?.src.name === 'movie night.wav' && commsWatch.el?.readyState >= 1`), 'Bob joins the call and gets the same video');
  await A.until(`return Voice.call.users?.length === 2 && commsWatch.el.isConnected`);
  await sleep(500);
  await A.eval(`commsWatch.el.play(); return 1`);
  ok(await B.until(`return !commsWatch.el.paused && commsWatch.el.currentTime > 0.3`), 'Ann presses play and Bob\'s player plays');
  await sleep(1500);
  const t = await Promise.all([A.eval(`return commsWatch.el.currentTime`), B.eval(`return commsWatch.el.currentTime`)]);
  ok(Math.abs(t[0] - t[1]) < 0.8, `both are at the same moment (${t[0].toFixed(2)} s and ${t[1].toFixed(2)} s)`);
  await B.eval(`commsWatch.el.pause(); commsWatch.el.currentTime = 8; return 1`);
  ok(await A.until(`return commsWatch.el.paused && Math.abs(commsWatch.el.currentTime - 8) < 0.5`), 'Bob pauses and skips to 0:08; Ann follows');
  await A.eval(`commsWatch.el.playbackRate = 1.5; return 1`);
  ok(await B.until(`return commsWatch.el.playbackRate === 1.5`), 'speed changes are shared');
  await B.eval(`leaveCall(); return 1`);
  ok(await B.eval(`return !commsWatch.state && !document.querySelector('.watch-frame')`), 'leaving the call closes Bob\'s player');
  await B.eval(click('.ch[data-act=voice]'));
  ok(await B.until(`return commsWatch.state && commsWatch.el.readyState >= 1 && Math.abs(commsWatch.el.currentTime - 8) < 0.5 && commsWatch.el.paused`), 'coming back he lands paused at 0:08 again');
  await A.eval(`watchSend({ src: { kind: 'own', name: 'holiday.mp4' }, playing: false, pos: 0, rate: 1 }); return 1`);
  ok(await B.until(`return commsWatch.need && document.querySelector('.watch-over')?.textContent.includes('holiday.mp4')`), 'with "everyone uses their own copy", Bob is asked to pick his copy');
  await B.shot('watch.png');
  await A.eval(click('[data-act=watch-stop]'));
  ok(await B.until(`return !commsWatch.state && !document.querySelector('.watch-frame')`), 'Stop for everyone ends it for Bob too');
  // in a call, the big player hands the file to Watch together
  await A.eval(`view.stage = false; renderMain(); return 1`);
  await A.until(`return !!(${playLine('movie night.wav')})`);
  await A.eval(`${playLine('movie night.wav')}.querySelector('[data-act=play-file]').click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.player-modal [data-x=w]')`), 'in a call, the big player has a Watch together button');
  await A.eval(`document.querySelector('.player-modal [data-x=w]').click(); return 1`);
  ok(await B.until(`return commsWatch.state?.src.name === 'movie night.wav' && commsWatch.el?.readyState >= 1`), 'it starts Watch together, and Bob gets it');
  ok(await A.eval(`return !document.querySelector('.player-modal') && !!document.querySelector('.watch-frame')`), 'the big player makes way for the shared one');
  await A.eval(click('[data-act=watch-stop]'));
  await B.until(`return !commsWatch.state`);
  ok(await B.until(`return !!document.querySelector('.stage .vtile')`), 'the call goes on as before');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  console.log("version and what's new");
  const ver = JSON.parse(fs.readFileSync(new URL('../ui/changes.json', import.meta.url), 'utf8'));
  const cargo = fs.readFileSync(new URL('../Cargo.toml', import.meta.url), 'utf8').match(/^version = "(.+)"/m)[1];
  // The newest entry is this version, or the next one while it is being made (no date yet).
  ok(ver[0].version === cargo || (!ver[0].date && ver[1].version === cargo), `the list of changes starts at this version (${cargo})`);
  ok(ver.every((v) => v.version && v.groups.length && v.groups.every((g) => g.title && g.items.length)), 'every version in the list has changes');
  ok(await A.until(`return document.querySelector('.rail .ver')?.textContent === 'v${cargo}'`), 'the version shows at the top of the app');
  ok(await A.eval(`return document.title.startsWith('comms ${cargo}')`), 'and in the window title');
  await A.eval(click('.rail .ver'));
  ok(await A.until(`return document.querySelectorAll('.settings .chg').length === ${ver.length}`), "clicking it opens What's new with every version");
  ok(await A.eval(`const c = document.querySelector('.settings .chg.cur'); return c && c.querySelector('h4').textContent.includes('${cargo}') && c.textContent.includes('you have this one') && c.textContent.includes(${JSON.stringify(ver.find((v) => v.version === cargo).groups[0].items[0].slice(0, 40))})`), 'the version you have is marked, with its changes');
  ok(await A.eval(`return [...document.querySelectorAll('.settings .chg h4')].map(h => h.textContent).join('|').includes('0.1.0')`), 'down to the first version');
  await A.shot('whats-new.png');
  await A.eval(`closeModal(); store.set('seenVersion', '0.1.0'); document.querySelectorAll('.toast').forEach(t => t.remove()); await whatsNewOnce(); return 1`);
  ok(await A.until(`return [...document.querySelectorAll('.toast')].some(t => t.textContent.includes('updated to ${cargo}'))`), 'after an update the app says so once');
  await A.eval(`[...document.querySelectorAll('.toast button')].find(b => /what's new/i.test(b.textContent)).click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.settings .chg.cur')`), "and its button opens What's new");
  await A.eval(`closeModal(); document.querySelectorAll('.toast').forEach(t => t.remove()); await whatsNewOnce(); return 1`);
  ok(await A.eval(`return ![...document.querySelectorAll('.toast')].some(t => t.textContent.includes('updated to'))`), 'but not again');
  ok((await fetch(HOST + '/changes.json')).ok, 'a host serves the list too');

  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
