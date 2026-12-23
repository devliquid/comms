// Takes the pictures for the comms user manual: a host and the desktop app (headless), filled with
// an example group, then every screen the manual explains. Pictures go to docs/manual/img.
// Usage: node docs/manual/shots.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';
import net from 'node:net';
import dgram from 'node:dgram';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
// COMMS_SHOTS_DIR sends them elsewhere, for a trial run that leaves the manual's pictures alone.
const IMG = process.env.COMMS_SHOTS_DIR || new URL('./img/', import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1');
fs.mkdirSync(IMG, { recursive: true });
const taken = [];
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18861, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', 'game-night.local', '--name', 'Friends of comms', '--data', path.join(scratch, 'host'), '--stun-port', '0', '--allow-private-game-servers'], { stdio: 'ignore' }));

const cx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, console };
vm.createContext(cx);
vm.runInContext(fs.readFileSync(new URL('../../ui/crypto.js', import.meta.url), 'utf8') + '\nthis.CX = CX;', cx);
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
    '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required', '--enable-unsafe-swiftshader', '--use-angle=swiftshader', '--window-size=1280,800', '--hide-scrollbars', `--host-resolver-rules=MAP game-night.local 127.0.0.1:${PORT}`, '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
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
  await cmd('Runtime.enable'); await cmd('Page.enable'); await cmd('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
  return {
    name, errors, cmd,
    async eval(expr) {
      const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.result?.exceptionDetails) throw new Error(name + ': ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    },
    async until(expr, ms = 8000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await this.eval(expr); if (v) return v; } catch (e) {} await sleep(120); } return null; },
    async shot(file) { await sleep(350); const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(IMG, file), Buffer.from(r.result.data, 'base64')); taken.push(file); },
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

// ---- stand-in game servers (same as tests/games.mjs) ----
const varint = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return Buffer.from(o); };
const mc = net.createServer((sock) => { sock.once('data', () => { const json = Buffer.from(JSON.stringify({ version: { name: '1.21.4' }, players: { max: 20, online: 4, sample: [{ name: 'Ann' }, { name: 'Bob' }, { name: 'Cat' }, { name: 'Dan' }] }, description: { text: 'Our survival world' } })); const body = Buffer.concat([varint(0), varint(json.length), json]); sock.write(Buffer.concat([varint(body.length), body])); }); sock.on('error', () => {}); });
await new Promise((r) => mc.listen(25710, '127.0.0.1', r));
const a2s = dgram.createSocket('udp4');
a2s.on('message', (msg, from) => {
  const send = (b) => a2s.send(b, from.port, from.address), hdr = Buffer.from([0xff, 0xff, 0xff, 0xff]), str = (s) => Buffer.concat([Buffer.from(s), Buffer.from([0])]);
  if (msg[4] === 0x54) send(Buffer.concat([hdr, Buffer.from([0x49, 17]), str('Viking Hall'), str('Meadows'), str('valheim'), str('Valheim'), Buffer.from([0, 0, 3, 10, 0, 0x64, 0x77, 0, 0]), str('0.219.16')]));
  else if (msg[4] === 0x55) { const p = (i, n) => { const b = Buffer.alloc(8); b.writeInt32LE(5 * i, 0); b.writeFloatLE(600, 4); return Buffer.concat([Buffer.from([i]), Buffer.from(n), Buffer.from([0]), b]); }; send(Buffer.concat([hdr, Buffer.from([0x44, 3]), p(0, 'Freya'), p(1, 'Bob'), p(2, 'Cat')])); }
});
await new Promise((r) => a2s.bind(27510, '127.0.0.1', r));
const rcon = net.createServer((sock) => {
  let buf = Buffer.alloc(0), authed = false;
  const pkt = (id, type, body) => { const b = Buffer.from(body); const o = Buffer.alloc(14 + b.length); o.writeInt32LE(10 + b.length, 0); o.writeInt32LE(id, 4); o.writeInt32LE(type, 8); b.copy(o, 12); sock.write(o); };
  sock.on('data', (d) => { buf = Buffer.concat([buf, d]); while (buf.length >= 4 && buf.length >= 4 + buf.readInt32LE(0)) { const len = buf.readInt32LE(0), id = buf.readInt32LE(4), type = buf.readInt32LE(8), body = buf.subarray(12, 4 + len - 2).toString(); buf = buf.subarray(4 + len);
    if (type === 3) { authed = body === 'creeper'; pkt(id, 0, ''); pkt(authed ? id : -1, 2, ''); } else if (type === 2 && authed) pkt(id, 0, body === 'list' ? 'There are 4 of a max of 20 players online: Ann, Bob, Cat, Dan' : body.startsWith('say') ? '' : 'Done: ' + body); else if (type === 0) pkt(id, 0, ''); } });
  sock.on('error', () => {});
});
await new Promise((r) => rcon.listen(25711, '127.0.0.1', r));

// a step that hangs (a dialog waiting for an answer) fails after 90 seconds instead of stopping the run
const step = async (name, f) => { try { await Promise.race([f(), sleep(90000).then(() => { throw new Error('took too long'); })]); } catch (e) { console.log('  FAIL ' + name + ': ' + e.message); failed++; } };
const H = 60 * 60 * 1000;
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  // Ann uses the desktop app (run headless here and shown in a browser), so Settings has everything.
  const home = path.join(scratch, 'app-home');
  procs.push(spawn(bin, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: home, COMMS_HEADLESS: '1', COMMS_APP_PORT: '' } }));
  let appPort = 0;
  for (let i = 0; i < 100 && !appPort; i++) { try { appPort = +fs.readFileSync(path.join(home, 'app.port'), 'utf8'); } catch (e) {} await sleep(150); }
  const A = await openBrowser('ann', 9461);
  await A.go(`http://127.0.0.1:${appPort}/`);
  await A.until(`return !!document.querySelector('[data-mode=up]')`, 15000);
  await A.eval(click('[data-mode=up]'));
  await step('sign-up', async () => {
    await A.eval(`${set('#au-host', 'game-night.local')} ${set('#au-name', 'ann')} ${set('#au-display', 'Ann')} ${set('#au-pw', 'a long password')} ${set('#au-pw2', 'a long password')} return 1`);
    await A.shot('signup.png');
  });
  await A.eval(`${click('#au-go')} return 1`);
  await A.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
  await A.eval(`window.confirm = () => true; return 1`);
  const bob = await apiUser('bob'), cat = await apiUser('cat'), dan = await apiUser('dan');
  for (const [u, st, txt] of [[cat, 'dnd', 'Raiding, back at 9'], [dan, 'away', '']]) await api(u, 'PATCH', '/api/me', { status: st, status_text: txt });
  await step('home', async () => { await A.until(`return !!document.querySelector('[data-act=new-space]')`); await A.shot('home-empty.png'); });

  // the space
  await step('new space', async () => { await A.eval(click('[data-act=new-space]')); await A.until(`return !!document.querySelector('#ns-name')`); await A.eval(`${set('#ns-name', 'Game Night')} return 1`); await A.shot('new-space.png'); await A.eval(click('#ns-create')); });
  await A.until(`return accounts[0].state.spaces.length === 1`);
  await step('new group', async () => { await A.until(`return !!document.querySelector('.helpful .steps')`); await A.shot('new-group.png'); });
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  for (const u of [bob, cat, dan]) await api(u, 'POST', '/api/spaces/join', { code: sp.invite });
  const ann = { token: await A.eval(`return accounts[0].token`) };
  const lobby = sp.channels.find((c) => c.kind === 'text') || sp.channels[0];
  const mk = async (name, kind, parent_id, topic) => { await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name, kind, parent_id, topic }); const v = await api(ann, 'GET', `/api/spaces/${sp.id}`); return (v.channels || v.space.channels).filter((c) => c.name === name).pop(); };
  const shots = await mk('screenshots', 'text', null, 'Show off your builds');
  const builds = await mk('3d-prints', 'text', shots.id, 'Models to look at or print');
  const plans = await mk('plans', 'text', null, 'Game nights and raids');
  const raid = await mk('Raid room', 'voice');
  await api(ann, 'PATCH', `/api/spaces/${sp.id}/members/${bob.id}`, { role: 'admin' });
  await api(ann, 'PATCH', `/api/spaces/${sp.id}/members/${cat.id}`, { role: 'moderator' });
  // a conversation in the lobby
  const say = (u, ch, body, extra = {}) => api(u, 'POST', `/api/channels/${ch}/messages`, { body, ...extra });
  await say(bob, lobby.id, 'Evening all! Who is around for some Valheim later?');
  const m2 = await say(cat, lobby.id, 'Me! I need to finish the longhouse roof first though.');
  await say(dan, lobby.id, 'Count me in. Do we still have the boat from last week?');
  const m4 = await say(bob, lobby.id, 'We do, it is parked at the dock by the meadow base.');
  await say(cat, lobby.id, '@ann can you bring the spare iron? We are short for the new swords.');
  const m6 = await say(dan, lobby.id, 'Rules for tonight are in Notes, please give them a quick read.');
  await api(bob, 'POST', `/api/messages/${m6.id}/pin`, { pinned: true });
  for (const [u, e] of [[bob, '👍'], [cat, '👍'], [dan, '🎉']]) await api(u, 'POST', `/api/messages/${m2.id}/reactions`, { emoji: e });
  await api(cat, 'POST', `/api/messages/${m4.id}/reactions`, { emoji: '⛵' });
  await say(cat, lobby.id, 'I can bring torches too', { thread_root: m4.id });
  await say(dan, lobby.id, 'and some food, the stew is ready', { thread_root: m4.id });
  await api(ann, 'PUT', `/api/spaces/${sp.id}/wiki/rules`, { title: 'House rules', body: '# House rules\n\n* Be kind, and keep it friendly for everyone.\n* No spoilers in **lobby**: use a thread.\n* Ask before you invite new people.\n\nSee also [[welcome]].' }).catch(() => {});
  await api(ann, 'PUT', `/api/spaces/${sp.id}/wiki/welcome`, { title: 'Welcome', body: '# Welcome to Game Night\n\nWe play most Friday evenings. Say hi in **lobby**!' }).catch(() => {});
  await api(ann, 'POST', `/api/channels/${plans.id}/events`, { title: 'Valheim: Moder boss fight', game: 'Valheim', about: 'Bring frost resist potions and arrows. We meet at the meadow base.', starts: Math.ceil((Date.now() + 26 * H) / H) * H, minutes: 120, max: 6, tz: 'America/New_York' }).then(async (ev) => {
    const eid = ev.event.id;
    for (const [u, a] of [[bob, 'going'], [cat, 'going'], [dan, 'maybe']]) await api(u, 'POST', `/api/events/${eid}/rsvp`, { answer: a }).catch(() => {});
  }).catch((e) => console.log('  (event: ' + e.message + ')'));

  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`);
  await A.until(`return document.querySelectorAll('.msg').length >= 6`);
  // a picture from Ann (drawn here) so the channel shows one
  await A.eval(`const c = document.createElement('canvas'); c.width = 960; c.height = 540; const g = c.getContext('2d'); const gr = g.createLinearGradient(0, 0, 0, 540); gr.addColorStop(0, '#2b5876'); gr.addColorStop(0.55, '#f0a35e'); gr.addColorStop(1, '#3b2a4a'); g.fillStyle = gr; g.fillRect(0, 0, 960, 540);
    g.fillStyle = '#fbe3a1'; g.beginPath(); g.arc(480, 330, 70, 0, 7); g.fill(); g.fillStyle = '#1d2433'; for (let i = 0; i < 9; i++) { g.beginPath(); g.moveTo(i * 120 - 60, 540); g.lineTo(i * 120 + 20, 360 + (i % 3) * 30); g.lineTo(i * 120 + 110, 540); g.fill(); }
    const b = await new Promise((r) => c.toBlob(r, 'image/png')); pending.main = [new File([b], 'sunset-from-the-longhouse.png', { type: 'image/png' })]; ${set('textarea[data-draft=main]', 'The view from the new longhouse 🌅')} await send('main'); return 1`);
  await A.until(`const i = document.querySelector('.msg img'); return i && i.complete && i.naturalWidth > 0`, 10000);
  await sleep(800);
  // Ann has a profile picture (a simple drawn sunset), so the pictures show what one looks like
  await step('profile picture', () => A.eval(`const cv = document.createElement('canvas'); cv.width = cv.height = 512; const g = cv.getContext('2d');
    const sky = g.createLinearGradient(0, 0, 0, 512); sky.addColorStop(0, '#2b5876'); sky.addColorStop(1, '#f39c6b'); g.fillStyle = sky; g.fillRect(0, 0, 512, 512);
    g.fillStyle = '#ffe28a'; g.beginPath(); g.arc(256, 300, 90, 0, Math.PI * 2); g.fill(); g.fillStyle = '#1e2a38'; g.fillRect(0, 330, 512, 182);
    const f = new File([await new Promise(r => cv.toBlob(r, 'image/png'))], 'ann.png', { type: 'image/png' });
    const pic = await squarePicture(f); const up = await upload(accounts[0], pic, pic.name); await accounts[0].api('PATCH', '/api/me', { pic: up.path }); accounts[0].state.pic = up.path; setPic(accounts[0], accounts[0].state.user.id, up.path); render(); return 1`));
  // Cat and Dan talk in Hangout, so Live now and Home have something to show
  const hangout = sp.channels.find((c) => c.kind === 'voice');
  for (const u of [cat, dan]) u.ws.send(JSON.stringify({ t: 'voice_join', room: 'ch:' + hangout.id }));
  await A.until(`return document.querySelectorAll('.live-room .vu').length >= 2`);
  await step('channel', () => A.shot('channel.png'));
  await step('home page', async () => { await A.eval(click('[data-act=home]')); await A.until(`return !!document.querySelector('.lcard')`); await A.shot('home.png'); await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`); await A.until(`return document.querySelectorAll('.msg').length >= 6`); });
  for (const u of [cat, dan]) u.ws.send(JSON.stringify({ t: 'voice_leave' }));
  await A.until(`return !document.querySelector('.live-room')`);
  await step('message tools', async () => {
    await A.eval(`const st = document.createElement('style'); st.id = 'demo-hover'; st.textContent = '.msg.demo .tools { display: flex !important; } .msg.demo { background: rgba(255,255,255,.04); }'; document.head.appendChild(st); [...document.querySelectorAll('.msg')].find(m => m.textContent.includes('parked at the dock')).classList.add('demo'); return 1`);
    await A.shot('message-tools.png');
    await A.eval(`document.querySelector('.msg.demo .tools [data-act=more-box]').click(); return 1`); await A.until(`return !!document.querySelector('#menu')`); await A.shot('message-more.png'); await A.eval(`closeMenu(); return 1`);
  });
  await step('add menu', async () => { await A.eval(`document.querySelector('.composer [data-act=more-box]').click(); return 1`); await A.until(`return !!document.querySelector('#menu')`); await A.shot('add-menu.png'); await A.eval(`closeMenu(); return 1`); });
  await step('room menu', async () => { await A.eval(`document.querySelector('.main-head [data-act=more-box]').click(); return 1`); await A.until(`return !!document.querySelector('#menu')`); await A.shot('room-more.png'); await A.eval(`closeMenu(); return 1`); });
  await step('emoji picker', async () => { await A.eval(`const m = document.querySelector('.msg.demo'); const r = m.getBoundingClientRect(); emojiPicker(r.right - 340, r.top + 30, () => {}); return 1`); await A.shot('emoji.png'); await A.eval(`document.body.dispatchEvent(new MouseEvent('mousedown', { bubbles: true })); document.querySelectorAll('.emoji-pick, .menu').forEach(e => e.remove()); return 1`); });
  await step('reply', async () => { await A.eval(`startReply(accounts[0], ${m4.id}); ${set('textarea[data-draft=main]', 'Great, I will meet you at the dock')} document.querySelector('.msg.demo')?.classList.remove('demo'); return 1`); await A.shot('reply.png'); await A.eval(`await send('main'); return 1`); });
  await step('thread', async () => { await A.eval(`document.querySelector('[data-act=thread][data-id="${m4.id}"]')?.click() || (view.thread = ${m4.id}, renderRight()); return 1`); await A.until(`return !!document.querySelector('#right textarea[data-draft=thread]')`); await A.shot('thread.png'); await A.eval(`view.thread = null; renderRight(); return 1`); });
  await step('mention', async () => { await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.focus(); t.value = 'Thanks @c'; t.selectionStart = t.selectionEnd = t.value.length; t.dispatchEvent(new Event('input', { bubbles: true })); return 1`); await A.until(`return !!document.querySelector('.mention-pop, .mentions')`, 3000); await A.shot('mention.png'); await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.value = ''; t.dispatchEvent(new Event('input', { bubbles: true })); document.querySelectorAll('.mention-pop, .mentions').forEach(e => e.remove()); return 1`); });
  await step('search', async () => { await A.eval(click('[data-act=search]')); await A.until(`return !!document.querySelector('#search-q')`); await A.eval(`${set('#search-q', 'boat')} document.querySelector('#search-q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1`); await A.until(`return document.querySelectorAll('#search-hits .hit').length > 0`); await A.shot('search.png'); await A.eval(click('[data-act=close-panel]')); });
  await step('pins', async () => { await A.eval(click('[data-act=pins]')); await A.until(`return document.querySelectorAll('#right .msg, #right .pin, #right .hit').length > 0`); await A.shot('pins.png'); await A.eval(click('[data-act=close-panel]')); });
  await step('status menu', async () => { await A.eval(`document.querySelector('[data-act=status-menu]').click(); return 1`); await sleep(300); await A.shot('status.png'); await A.eval(`document.querySelectorAll('.menu').forEach(e => e.remove()); return 1`); });
  await step('new channel', async () => { await A.eval(`channelDialog(accounts[0], accounts[0].space(${sp.id}), null, null); return 1`); await A.until(`return !!document.querySelector('#cd-name')`); await A.eval(`${set('#cd-name', 'clips')} return 1`); await A.shot('new-channel.png'); await A.eval(`closeModal(); return 1`); });
  // a new space nobody else is in yet, so the list shows people to add; deleted again after the picture
  await step('invite', async () => {
    await A.eval(`const s = await accounts[0].api('POST', '/api/spaces', { name: 'Movie Club' }); if (!accounts[0].space(s.id)) accounts[0].state.spaces.push(s); window.__mc = s.id; await invitePeopleDialog(accounts[0], accounts[0].space(s.id)); return 1`);
    await sleep(700); await A.shot('invite.png');
    await A.eval(`closeModal(); await accounts[0].api('DELETE', '/api/spaces/' + window.__mc); go({ kind: 'space', spaceId: ${sp.id} }); return 1`); await sleep(400);
  });
  await step('space menu', async () => { await A.eval(`const b = document.querySelector('[data-act=space-menu]'); const r = b.getBoundingClientRect(); spaceMenu(r.left, r.bottom + 4); return 1`); await A.shot('space-menu.png'); await A.eval(`document.querySelectorAll('.menu').forEach(e => e.remove()); return 1`); });
  await step('member menu', async () => { await A.eval(`[...document.querySelectorAll('#right .member')].find(m => m.textContent.includes('Dan')).click(); return 1`); await sleep(400); await A.shot('member-menu.png'); await A.eval(`document.querySelectorAll('.menu').forEach(e => e.remove()); return 1`); });
  await step('wiki', async () => { await A.eval(`go({ tab: 'wiki' }); return 1`); await A.until(`return document.querySelectorAll('.side [data-act=wiki-page]').length >= 2`); await A.eval(`document.querySelector('.side [data-act=wiki-page][data-slug=rules]').click(); return 1`); await sleep(500); await A.shot('wiki.png'); await A.eval(`go({ tab: 'channels' }); return 1`); });

  // events
  await step('event card', async () => { await A.eval(`go({ channelId: ${plans.id} }); return 1`); await A.until(`return !!document.querySelector('.event, .ev-card, .evcard')`, 6000); await A.shot('event.png'); });
  await step('event dialog', async () => { await A.eval(`newEventDialog(accounts[0]); return 1`); await A.until(`return !!document.querySelector('#ev-title')`); await A.eval(`${set('#ev-title', 'Minecraft: build the castle walls')} ${set('#ev-game', 'Minecraft')} ${set('#ev-max', '8')} ${set('#ev-about', 'Bring stone and torches.')} return 1`); await A.shot('event-new.png'); await A.eval(`closeModal(); return 1`); });

  // 3D model
  await step('3d', async () => {
    await A.eval(`go({ channelId: ${builds.id} }); return 1`);
    await A.eval(`pending.main = [${asFile('bracket.stl')}]; ${set('textarea[data-draft=main]', 'Here is the shelf bracket, 40 mm wide. Spin it around!')} await send('main'); return 1`);
    await A.until(`return !!document.querySelector('#msgs .play-file[data-kind="3d"]')`, 10000); await sleep(600);
    await A.shot('model.png');
    await A.eval(`[...document.querySelectorAll('#msgs .play-file[data-kind="3d"]')].pop().querySelector('[data-act=play-file]').click(); return 1`);
    await A.until(`const b = document.querySelector('.player-modal .player-body'); return b && b._viewer && b._viewer.frames > 0`, 10000); await sleep(1200);
    await A.shot('model-big.png');
    await A.eval(`closeModal(); return 1`);
  });

  // game servers
  await step('servers', async () => {
    await api(ann, 'POST', `/api/spaces/${sp.id}/servers`, { name: 'Survival', game: 'minecraft', query: 'minecraft', address: '127.0.0.1', port: 25710, console: 'rcon', console_port: 25711, console_password: 'creeper' });
    await api(ann, 'POST', `/api/spaces/${sp.id}/servers`, { name: 'Viking world', game: 'valheim', query: 'steam', address: '127.0.0.1', port: 27509, query_port: 27510, console: 'none' });
    await A.eval(`go({ tab: 'servers' }); return 1`);
    await A.until(`return document.querySelectorAll('.gsrv.up').length === 2`, 10000);
    await A.shot('servers.png');
    await A.eval(`document.querySelector('[data-act=server-console]').click(); return 1`); await A.until(`return !!document.querySelector('#con-in')`);
    await A.eval(`document.querySelector('#con-in').value = 'list'; document.querySelector('#con-go').click(); return 1`); await A.until(`return !!document.querySelector('#con-out .res')`);
    await A.shot('console.png'); await A.eval(`closeModal(); return 1`);
    await A.eval(click('.main-head [data-act=server-add]')); await A.until(`return !!document.querySelector('#gs-game')`);
    await A.eval(`${set('#gs-game', '7 Days to Die')} document.querySelector('#gs-game').dispatchEvent(new Event('change', { bubbles: true })); ${set('#gs-name', 'Horde nights')} ${set('#gs-addr', 'play.example.com')} return 1`);
    await A.shot('server-add.png'); await A.eval(`closeModal(); go({ tab: 'channels', channelId: ${lobby.id} }); return 1`);
  });

  // 0.1.6: roles, channel permissions, forums, chat extras, saved, webhooks and bots
  await step('roles', async () => {
    await api(ann, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Builders', color: '#e67e22', perms: ['manage_wiki', 'pin'] });
    await api(ann, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Streamers', color: '#9b6ddf', perms: ['mention_everyone'] });
    const v = await api(ann, 'GET', `/api/spaces/${sp.id}`);
    const b = v.roles.find((r) => r.name === 'Builders'), s2 = v.roles.find((r) => r.name === 'Streamers');
    await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${dan.id}/roles`, { roles: [b.id] });
    await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${bob.id}/roles`, { roles: [s2.id] });
    await A.eval(`go({ tab: 'channels', channelId: ${lobby.id} }); return 1`); await sleep(700);
    await A.eval(`rolesDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await A.until(`return !!document.querySelector('.matrix')`); await sleep(400);
    await A.shot('roles.png'); await A.eval(`closeModal(); return 1`);
    await A.eval(`[...document.querySelectorAll('#right .member')].find(m => m.textContent.includes('Dan')).click(); return 1`); await sleep(300);
    await A.eval(`[...document.querySelectorAll('.menu > *')].find(e => e.textContent.includes('Roles'))?.click(); return 1`); await A.until(`return !!document.querySelector('.modal input[type=checkbox]')`);
    await A.shot('member-roles.png'); await A.eval(`closeModal(); return 1`);
  });
  const news = await mk('announcements', 'text', null, 'News from the admins');
  await api(ann, 'PUT', `/api/channels/${news.id}/overrides`, { overrides: [{ target: 'member', deny: ['send'] }] });
  await say(ann, news.id, 'Game Night moves to **Saturday** this week. See you there!');
  await step('channel permissions', async () => {
    await A.eval(`overridesDialog(accounts[0], accounts[0].space(${sp.id}), accounts[0].space(${sp.id}).channels.find(c => c.id === ${news.id})); return 1`); await A.until(`return !!document.querySelector('.matrix.ov')`); await sleep(300);
    await A.shot('channel-perms.png'); await A.eval(`closeModal(); return 1`);
    await A.eval(`channelDialog(accounts[0], accounts[0].space(${sp.id}), null, null); return 1`); await A.until(`return !!document.querySelector('#cd-kind')`);
    await A.eval(`${set('#cd-kind', 'forum')} ${set('#cd-name', 'help')} ${set('#cd-tags', 'Question, Mods, Bug, Showcase')} return 1`); await sleep(200);
    await A.shot('new-forum.png'); await A.eval(`closeModal(); return 1`);
  });
  await step('forum', async () => {
    const f = (await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'help', kind: 'forum', topic: 'Ask anything', tags: ['Question', 'Mods', 'Bug', 'Showcase'] })).id;
    const q1 = await say(dan, f, 'Every time I log in, the server says my version is too old. I updated yesterday.', { title: 'Server says my game is out of date', tags: ['Question', 'Bug'] });
    await say(cat, f, 'Look at the screenshots channel for my longhouse. It took three evenings!', { title: 'Finished the longhouse', tags: ['Showcase'] });
    await say(bob, f, 'Which mods do people use for building? I would like more roof pieces.', { title: 'Building mods?', tags: ['Mods', 'Question'] });
    await say(bob, f, 'Try restarting Steam: it only picks up the update after that.', { thread_root: q1.id });
    await say(dan, f, 'That did it, thanks!', { thread_root: q1.id });
    await A.eval(`go({ channelId: ${f} }); return 1`); await A.until(`return document.querySelectorAll('.post-card').length === 3`);
    await A.eval(`document.querySelector('.post-card[data-id="${q1.id}"]').click(); return 1`); await A.until(`return document.querySelectorAll('#thread-msgs .msg').length >= 3`); await sleep(400);
    await A.shot('forum.png');
    await A.eval(`view.thread = null; view.newPost = true; renderMain(); return 1`); await A.until(`return !!document.querySelector('#fp-title')`);
    await A.eval(`${set('#fp-title', 'Lost my pickaxe near the swamp')} ${set('#fp-body', 'Did anyone see a pickaxe in the swamp by the second base?')} document.querySelector('.fp-tag[data-tag=Question]').click(); return 1`);
    await A.shot('forum-new.png'); await A.eval(`view.newPost = false; go({ channelId: ${lobby.id} }); return 1`);
  });
  await step('chat extras', async () => {
    await A.eval(`const c = document.createElement('canvas'); c.width = c.height = 64; const g = c.getContext('2d'); g.fillStyle = '#f2c94c'; g.beginPath(); g.arc(32, 32, 30, 0, 7); g.fill(); g.fillStyle = '#3b2a1a'; g.fillRect(19, 20, 8, 12); g.fillRect(37, 20, 8, 12); g.beginPath(); g.arc(32, 38, 14, 0.15 * Math.PI, 0.85 * Math.PI); g.lineWidth = 5; g.strokeStyle = '#3b2a1a'; g.stroke();
      const b = await new Promise((r) => c.toBlob(r, 'image/png')); const up = await upload(accounts[0], b, 'yay.png'); await accounts[0].api('POST', '/api/spaces/${sp.id}/emojis', { name: 'yay', file: up.id }); return 1`);
    await say(bob, lobby.id, "Here is the little script that backs up the world every night:\n```python\nimport shutil, datetime\n\n# copy the world folder, with today's date in the name\nday = datetime.date.today().isoformat()\nshutil.make_archive(f'backups/world-{day}', 'zip', 'worlds/main')\nprint('Saved', day)\n```");
    await say(cat, lobby.id, 'Finished the new film, the ending is wild: ||the ship was the base all along||');
    const pm = await api(cat, 'POST', `/api/channels/${lobby.id}/polls`, { question: 'What do we play on Saturday?', options: ['Valheim', 'Minecraft', '7 Days to Die'], hours: 48 });
    for (const [u, o] of [[bob, 0], [cat, 0], [dan, 1]]) await api(u, 'POST', `/api/polls/${pm.poll.id}/vote`, { options: [o] });
    await say(dan, lobby.id, '/roll 1d20 to see who goes first');
    await say(dan, lobby.id, 'Poll is in, Valheim it is :yay:');
    await A.until(`return !!document.querySelector('#msgs .poll') && !!document.querySelector('#msgs img.cemoji')`); await sleep(600);
    await A.eval(`document.querySelector('#msgs').scrollTop = 1e9; return 1`); await sleep(300);
    await A.shot('chat-extras.png');
    await A.eval(`[...document.querySelectorAll('#msgs .spoiler')].pop().click(); return 1`);
    await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.focus(); t.value = '/'; t.selectionStart = t.selectionEnd = 1; t.dispatchEvent(new Event('input', { bubbles: true })); return 1`); await A.until(`return !!document.querySelector('#slash-pop')`);
    await A.shot('slash.png'); await A.eval(`closeSlash(); document.querySelector('textarea[data-draft=main]').value = ''; return 1`);
    await A.eval(`[...document.querySelectorAll('#msgs .codeblock')].pop().querySelector('[data-act=run-code]') || 1; return 1`);
  });
  await step('run code', async () => {
    await say(cat, lobby.id, 'A tiny page for the event countdown:\n```html\n<h2 style="font-family:sans-serif;color:#1db99a">Game Night</h2>\n<p id="t" style="font:20px sans-serif"></p>\n<script>\n  const left = 2 * 24 * 3600;\n  document.getElementById("t").textContent = Math.floor(left / 3600) + " hours to go";\n</script>\n```');
    await A.until(`return [...document.querySelectorAll('#msgs .codeblock')].some(c => c.dataset.lang === 'html')`);
    await A.eval(`[...document.querySelectorAll('#msgs .codeblock')].filter(c => c.dataset.lang === 'html').pop().querySelector('[data-act=run-code]').click(); return 1`); await sleep(1200);
    await A.eval(`document.querySelector('#msgs').scrollTop = 1e9; return 1`); await sleep(300);
    await A.shot('run-code.png');
  });
  await step('inline thread and saved', async () => {
    await A.eval(`toggleInline(accounts[0], ${m4.id}); return 1`); await A.until(`return !!document.querySelector('.inline-thread .iline')`);
    await A.eval(`document.querySelector('.msg[data-mid="${m4.id}"]').scrollIntoView({ block: 'start' }); return 1`); await sleep(300);
    await A.shot('thread-inline.png'); await A.eval(`toggleInline(accounts[0], ${m4.id}); return 1`);
    await A.eval(`await toggleSave(accounts[0], ${m6.id}); await toggleSave(accounts[0], ${m4.id}); document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`);
    await A.eval(click('.main-head [data-act=saved]')); await A.until(`return document.querySelectorAll('#right .hit').length >= 2`); await sleep(300);
    await A.shot('saved.png'); await A.eval(click('[data-act=close-panel]'));
    await A.eval(click('.main-head [data-act=search]')); await A.until(`return !!document.querySelector('#search-q')`);
    await A.eval(`${set('#search-q', 'from:bob has:code')} document.querySelector('#search-q').dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true })); return 1`);
    await A.until(`return document.querySelectorAll('#search-hits .hit').length >= 1`); await sleep(300);
    await A.shot('search-filters.png'); await A.eval(click('[data-act=close-panel]'));
  });
  await step('emojis', async () => { await A.eval(`emojisDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(500); await A.shot('emojis.png'); await A.eval(`closeModal(); return 1`); });
  await step('webhooks and bots', async () => {
    const hook = await api(ann, 'POST', `/api/channels/${builds.id}/webhooks`, { name: 'Printer' });
    const gh = await api(ann, 'POST', `/api/channels/${builds.id}/webhooks`, { name: 'GitHub' });
    await fetch(HOST + hook.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: '✅ Print finished: **shelf-bracket.gcode**', username: 'Printer', embeds: [{ fields: [{ name: 'Time', value: '1 h 42 min' }, { name: 'Filament', value: '23 g PETG' }] }] }) });
    await fetch(HOST + gh.path + '/github', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' }, body: JSON.stringify({ ref: 'refs/heads/main', pusher: { name: 'cat' }, repository: { full_name: 'cat/valheim-world-tools', html_url: 'https://example.com/cat/valheim-world-tools' }, commits: [{ id: 'a1b2c3d4e5', url: 'https://example.com/c/1', message: 'Back up the world every night', author: { name: 'Cat' } }] }) });
    const botMade = await api(cat, 'POST', '/api/bots', { name: 'dice-bot', display: 'Dice' });
    await api(ann, 'POST', `/api/spaces/${sp.id}/bots`, { name: 'dice-bot' });
    await say(dan, builds.id, '!coin');
    await api({ token: botMade.token }, 'POST', `/api/channels/${builds.id}/messages`, { body: '🪙 Heads', reply_to: null });
    await A.eval(`go({ channelId: ${builds.id} }); return 1`); await A.until(`return document.querySelectorAll('#msgs .botag').length >= 3`); await sleep(500);
    await A.eval(`document.querySelector('#msgs').scrollTop = 1e9; return 1`); await sleep(300);
    await A.shot('webhooks-chat.png');
    await A.eval(`integrationsDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await A.until(`return !!document.querySelector('.hookurl')`); await sleep(300);
    await A.shot('integrations.png'); await A.eval(`closeModal(); return 1`);
  });
  await step('other server', async () => {
    await A.eval(`go({ tab: 'servers' }); return 1`); await A.until(`return document.querySelectorAll('.gsrv').length >= 2`);
    await A.eval(click('.main-head [data-act=server-add]')); await A.until(`return !!document.querySelector('#gs-kind')`);
    await A.eval(`document.querySelector('#gs-kind [data-k=other]').click(); ${set('#gs-what', 'File server')} ${set('#gs-name', 'Our NAS')} ${set('#gs-addr', '127.0.0.1')} ${set('#gs-port', '25711')} return 1`);
    await A.shot('server-other.png'); await A.eval(`${click('#gs-save')} return 1`);
    await api(ann, 'POST', `/api/spaces/${sp.id}/servers`, { name: 'Terraria world', game: 'Terraria', query: 'tcp', address: '127.0.0.1', port: 25710, console: 'none' });
    await A.until(`return document.querySelectorAll('.gsrv.up').length >= 4`, 10000); await sleep(500);
    await A.shot('servers-all.png'); await A.eval(`go({ tab: 'channels', channelId: ${lobby.id} }); return 1`);
  });

  // private conversation
  await step('private', async () => {
    await A.eval(click('[data-act=home]'));
    await A.eval(click('.side [data-act=new-conv]')); await A.until(`return !!document.querySelector('#nc-people')`);
    await A.eval(`${set('#nc-people', 'bob')} return 1`); await A.shot('new-conv.png');
    await A.eval(`document.querySelector('.modal .primary:last-child, #nc-go').click(); return 1`);
    await A.until(`return view.convId != null`, 10000);
    await A.eval(`${set('textarea[data-draft=main]', 'Only you and I can read this one. Want to plan a surprise for Cat?')} await send('main'); return 1`);
    await sleep(800); await A.shot('private.png');
    await A.eval(`safetyDialog(); return 1`); await sleep(600); await A.shot('safety.png'); await A.eval(`closeModal(); return 1`);
  });

  // a call with Bob (in a second browser) and watch together
  const B = await openBrowser('bob', 9462);
  // what a friend sees when they open an invite link
  await step('invite link', async () => {
    await B.go('http://game-night.local/#join=' + sp.invite); await B.until(`return !!document.querySelector('#au-invite')`); await sleep(500); await B.shot('welcome-invite.png');
  });
  await step('call', async () => {
    await B.go(HOST + '/');
    await B.until(`return !!document.querySelector('#au-name')`);
    await B.eval(`${click('[data-mode=in]')} return 1`);
    await B.eval(`${set('#au-name', 'bob')} ${set('#au-pw', 'pass bob')} ${click('#au-go')} return 1`);
    await B.until(`return accounts[0] && accounts[0].conn && accounts[0].state.spaces.length === 1`, 20000);
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`);
    // a short clip made here, for watch together
    await A.eval(`const c = document.createElement('canvas'); c.width = 640; c.height = 360; const g = c.getContext('2d'); const s = c.captureStream(30); const rec = new MediaRecorder(s, { mimeType: 'video/webm' }); const parts = []; rec.ondataavailable = (e) => parts.push(e.data);
      let t = 0; const draw = () => { t++; const gr = g.createLinearGradient(0, 0, 640, 360); gr.addColorStop(0, 'hsl(' + (t * 2) % 360 + ',60%,35%)'); gr.addColorStop(1, 'hsl(' + (t * 2 + 120) % 360 + ',60%,25%)'); g.fillStyle = gr; g.fillRect(0, 0, 640, 360); g.fillStyle = '#fff'; g.font = 'bold 46px sans-serif'; g.fillText('Season finale', 170, 170); g.font = '24px sans-serif'; g.fillText('Our trailer, episode 12', 200, 215); };
      const iv = setInterval(draw, 33); draw(); rec.start(); await new Promise(r => setTimeout(r, 4000)); rec.stop(); await new Promise(r => rec.onstop = r); clearInterval(iv);
      pending.main = [new File([new Blob(parts, { type: 'video/webm' })], 'season-finale-trailer.webm', { type: 'video/webm' })]; ${set('textarea[data-draft=main]', 'Trailer for tonight')} await send('main'); return 1`);
    await sleep(1500);
    // the big player
    await A.eval(`[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes('trailer')).querySelector('[data-act=play-file]').click(); return 1`);
    await A.until(`const v = document.querySelector('.player-modal video'); return v && v.currentTime > 1.2`, 10000);
    await A.eval(`document.querySelector('.player-modal video').pause(); return 1`); await sleep(300);
    await A.shot('player.png');
    await A.eval(`closeModal(); return 1`);
    const hang = sp.channels.find((c) => c.kind === 'voice');
    await A.eval(click(`.ch[data-act=voice][data-id="${hang.id}"]`));
    await B.eval(`go({ kind: 'space', spaceId: ${sp.id} }); return 1`); await sleep(500);
    await B.eval(click(`.ch[data-act=voice][data-id="${hang.id}"]`));
    await A.until(`return Voice.call && accounts[0].state.voice['ch:${hang.id}']?.length === 2`, 15000);
    await B.eval(`document.querySelector('[data-act=camera]').click(); return 1`);
    await sleep(3000); await A.shot('call.png');
    await sleep(1500);
    await A.eval(click('[data-act=watch-start]')); await A.until(`return document.querySelectorAll('.watch-list button').length > 0`, 8000);
    await A.shot('watch-start.png');
    await A.eval(`[...document.querySelectorAll('.watch-list button')].find(b => b.textContent.includes('trailer')).click(); return 1`);
    await A.until(`return commsWatch.el && commsWatch.el.readyState >= 2`, 10000);
    await A.eval(`commsWatch.el.muted = true; await commsWatch.el.play().catch(() => {}); return 1`); await sleep(2000); await A.eval(`commsWatch.el.pause(); return 1`); await sleep(800);
    await A.shot('watch.png');
    await A.eval(click('[data-act=watch-stop]')); await sleep(500);
    for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);
  });

  // people: profiles, friends, moderation
  const close = `closeModal(); document.querySelectorAll('.menu, .toast').forEach((e) => e.remove()); return 1`;
  await api(cat, 'PATCH', '/api/me', { about: 'Builder of longhouses. Usually on Fridays after 8.', banner: '#2f6f5e' }).catch(() => {});
  await step('profile', async () => { await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`); await sleep(500); await A.eval(`await profileCard(accounts[0], ${cat.id}, ${sp.id}); return 1`); await sleep(700); await A.shot('profile.png'); await A.eval(close); });
  await step('profile settings', async () => { await A.eval(`settingsDialog('profile'); return 1`); await sleep(700); await A.shot('settings-profile.png'); await A.eval(close); });
  await step('friends', async () => {
    await api(bob, 'POST', '/api/friends', { name: 'ann' }).catch(() => {});
    await A.eval(`await accounts[0].api('POST', '/api/friends', { name: 'bob' }); return 1`).catch(() => {});
    await api(dan, 'POST', '/api/friends', { name: 'ann' }).catch(() => {});
    await A.eval(`document.querySelector('.rail [data-act=home]').click(); return 1`); await sleep(300);
    await A.eval(`document.querySelector('[data-act=friends]').click(); return 1`); await sleep(600);
    await A.eval(`document.querySelector('[data-act=friends-tab][data-tab=all], [data-act=friends-tab]')?.click(); return 1`); await sleep(500);
    await A.shot('friends.png');
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`);
  });
  await step('nickname', async () => { await A.eval(`const sp = accounts[0].space(${sp.id}); nickDialog(accounts[0], sp, sp.members.find((m) => m.id === ${dan.id})); return 1`); await sleep(500); await A.eval(`const i = document.querySelector('.modal input'); if (i) { i.value = 'Dan the Builder'; i.dispatchEvent(new Event('input', { bubbles: true })); } return 1`); await A.shot('nickname.png'); await A.eval(close); });
  await step('time-out', async () => { await A.eval(`const sp = accounts[0].space(${sp.id}); await timeoutDialog(accounts[0], sp, sp.members.find((m) => m.id === ${dan.id})); return 1`); await sleep(500); await A.shot('timeout.png'); await A.eval(close); });
  await step('invites', async () => {
    await A.eval(`await accounts[0].api('POST', '/api/spaces/${sp.id}/invites', { max_uses: 10, hours: 24, note: 'Friday group' }); return 1`).catch(() => {});
    await A.eval(`await invitesDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(600); await A.shot('invites.png'); await A.eval(close);
  });
  await step('filters', async () => { await A.eval(`await filtersDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(600); await A.shot('filters.png'); await A.eval(close); });
  await step('reports', async () => {
    const bad = await say(dan, lobby.id, 'buy cheap gold at my site, best prices!!!').catch(() => null);
    if (bad) await api(bob, 'POST', `/api/messages/${bad.id}/report`, { reason: 'Spam' }).catch(() => {});
    await A.eval(`await reportsDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(600); await A.shot('reports.png'); await A.eval(close);
  });
  await step('activity log', async () => { await A.eval(`await auditDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(600); await A.shot('audit.png'); await A.eval(close); });
  await step('two-step', async () => { await A.eval(`twoStepDialog(accounts[0]); return 1`); await sleep(900); await A.shot('twostep.png'); await A.eval(close); });

  // chat extras: a voice message, forwarding, stickers
  await step('voice message', async () => {
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`);
    await A.until(`return !!document.querySelector('[data-vrec=main]')`);
    await A.eval(`document.querySelector('[data-vrec=main]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return 1`);
    await sleep(1500); await A.shot('voice-recording.png');
    await sleep(1500);
    await A.eval(`document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); return 1`);
    await A.until(`return !!document.querySelector('.msg .voice-card')`, 15000); await sleep(800);
    await A.eval(`const m = [...document.querySelectorAll('.msg .voice-card')].pop(); m.scrollIntoView({ block: 'center' }); return 1`); await sleep(400);
    await A.shot('voice-message.png');
  });
  await step('forward', async () => { await A.eval(`[...document.querySelectorAll('.msg')].find((m) => m.textContent.includes('longhouse roof')).querySelector('[data-act=forward-msg]').click(); return 1`); await A.until(`return document.querySelectorAll('.fw-t').length > 0`); await A.shot('forward.png'); await A.eval(close); });
  await step('stickers', async () => {
    await A.eval(`const acc = accounts[0];
      for (const [name, a, b, txt] of [['Nice build', '#f0a35e', '#c2410c', '👍'], ['GG', '#60a5fa', '#1d4ed8', 'GG'], ['On my way', '#4ade80', '#15803d', '⛵']]) {
        const c = document.createElement('canvas'); c.width = c.height = 320; const g = c.getContext('2d'); const gr = g.createLinearGradient(0, 0, 320, 320); gr.addColorStop(0, a); gr.addColorStop(1, b);
        g.fillStyle = gr; g.beginPath(); g.arc(160, 160, 150, 0, 7); g.fill(); g.fillStyle = '#fff'; g.font = 'bold 120px sans-serif'; g.textAlign = 'center'; g.textBaseline = 'middle'; g.fillText(txt, 160, 170);
        const blob = await new Promise((r) => c.toBlob(r, 'image/png')); const up = await upload(acc, blob, name + '.png'); await acc.api('POST', '/api/spaces/${sp.id}/stickers', { name, file: up.id }); }
      await freshSpace(acc, acc.space(${sp.id})); return 1`);
    await A.eval(`stickersDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(800); await A.shot('stickers.png'); await A.eval(close);
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`); await sleep(400);
    await A.eval(`document.querySelector('.composer [data-act=more-box]').click(); return 1`); await sleep(200); await A.eval(`[...document.querySelectorAll('#menu button')].find((b) => b.textContent.includes('sticker')).click(); return 1`); ok(await A.until(`return !!document.querySelector('.sticker-grid')`), 'the sticker window opens from + Add'); await sleep(500); await A.shot('sticker-pick.png');
    await A.eval(`document.querySelector('.sticker-grid [data-st]').click(); return 1`); await sleep(1200);
  });

  // voice extras: the sound pad, the Podium, a people limit
  await step('sound pad', async () => {
    const wav = (freq) => { const n = 22050, b = Buffer.alloc(44 + n * 2); b.write('RIFF', 0); b.writeUInt32LE(36 + n * 2, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22); b.writeUInt32LE(22050, 24); b.writeUInt32LE(44100, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(n * 2, 40); for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(Math.sin(i * freq * 2 * Math.PI / 22050) * 8000 * (1 - i / n)), 44 + i * 2); return b; };
    for (const [name, emoji, f] of [['Air horn', '📯', 440], ['Drum roll', '🥁', 180], ['Ding', '🔔', 880], ['Applause', '👏', 300]]) {
      const up = await (await fetch(HOST + '/api/files?name=' + encodeURIComponent(name + '.wav'), { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token, 'Content-Type': 'audio/wav' }, body: wav(f) })).json();
      await api(ann, 'POST', `/api/spaces/${sp.id}/sounds`, { name, emoji, file: up.id, volume: 0.6 });
    }
    await A.eval(`await freshSpace(accounts[0], accounts[0].space(${sp.id})); soundsDialog(accounts[0], accounts[0].space(${sp.id})); return 1`); await sleep(700); await A.shot('sounds.png'); await A.eval(close);
    await A.eval(click(`.ch[data-act=voice][data-id="${raid.id}"]`));
    await A.until(`return Voice.call && !!document.querySelector('[data-act=sound-pad]')`, 15000);
    await A.eval(`document.querySelector('[data-act=sound-pad]').click(); return 1`); await sleep(600); await A.shot('sound-pad.png');
    await A.eval(`closeMenu(); leaveCall(); return 1`);
  });
  await step('podium', async () => {
    await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'Town hall', kind: 'stage' });
    await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'Duo queue', kind: 'voice', user_limit: 2 });
    const v = await api(ann, 'GET', `/api/spaces/${sp.id}`); const town = (v.channels || v.space.channels).find((c) => c.name === 'Town hall');
    await A.eval(`await freshSpace(accounts[0], accounts[0].space(${sp.id})); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`); await sleep(500);
    await A.eval(click(`.ch[data-act=voice][data-id="${town.id}"]`));
    await A.until(`return !!document.querySelector('.stage.podium')`, 15000);
    for (const u of [dan, cat]) u.ws.send(JSON.stringify({ t: 'voice_join', room: 'ch:' + town.id }));
    await sleep(800);
    cat.ws.send(JSON.stringify({ t: 'stage_speaker', room: 'ch:' + town.id, user: cat.id, speaker: false }));
    await sleep(300);
    dan.ws.send(JSON.stringify({ t: 'stage_hand', room: 'ch:' + town.id, up: true }));
    await sleep(1200); await A.shot('podium.png');
    for (const u of [dan, cat]) u.ws.send(JSON.stringify({ t: 'voice_leave' }));
    await A.eval(`leaveCall(); return 1`);
    await A.eval(`const sp = accounts[0].space(${sp.id}); channelDialog(accounts[0], sp, sp.channels.find((c) => c.name === 'Duo queue'), null); return 1`); await sleep(600); await A.shot('people-limit.png'); await A.eval(close);
  });

  // 0.1.11: the Shelf, the mini player, ready checks, Up next and doing things together in a call
  const hang = sp.channels.find((c) => c.kind === 'voice');
  const toChannel = (p, id) => p.eval(`closeModal(); document.querySelectorAll('.toast').forEach(t => t.remove()); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${id}, tab: 'channels' }); return 1`);
  const joinBoth = async () => {
    for (const p of [A, B]) { await toChannel(p, lobby.id); await sleep(300); await p.eval(click(`.ch[data-act=voice][data-id="${hang.id}"]`)); await sleep(400); }
    await A.until(`return Voice.call && accounts[0].state.voice['ch:${hang.id}']?.length === 2`, 15000);
    for (const p of [A, B]) await p.eval(`view.stage = true; renderMain(); return 1`);
    await sleep(500);
  };
  const leaveBoth = async () => { for (const p of [A, B]) await p.eval(`try { tgSetActivity(null); } catch (e) {} leaveCall(); return 1`).catch(() => {}); await sleep(500); };
  await step('shelf', async () => {
    await toChannel(A, lobby.id); await sleep(400);
    await A.eval(click('[data-act=shelf]'));
    await A.until(`return document.querySelectorAll('.shelf-tile').length > 0`, 10000); await sleep(1200);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('shelf.png');
    await A.eval(click('[data-act=shelf]'));
  });
  await step('mini player', async () => {
    await toChannel(A, lobby.id); await sleep(500);
    await A.eval(`[...document.querySelectorAll('#msgs .play-file')].find(l => l.textContent.includes('trailer')).querySelector('[data-act=play-file]').click(); return 1`);
    await A.until(`const v = document.querySelector('.player-modal video'); return v && v.readyState >= 2`, 10000);
    await A.eval(`document.querySelector('.player-modal [data-x=mini]').click(); return 1`);
    await A.until(`return !!document.querySelector('#mini-player video')`); await sleep(1500);
    await A.eval(`document.querySelector('#mini-player video').pause(); return 1`); await sleep(300);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('mini-player.png');
    await A.eval(`document.querySelector('#mini-player [data-m=x]').click(); return 1`);
  });
  await step('ready check', async () => {
    await toChannel(A, plans.id);
    await A.until(`return !!document.querySelector('[data-act=ready-op][data-op=start]')`, 8000);
    await A.eval(`document.querySelector('[data-act=ready-op][data-op=start]').click(); return 1`);
    await A.until(`return !!document.querySelector('.ev-ready')`, 8000);
    await A.eval(`document.querySelector('.ev-ready').scrollIntoView({ block: 'center' }); return 1`); await sleep(800);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('ready-check.png');
  });
  await step('up next', async () => {
    await joinBoth();
    await A.eval(click('[data-act=watch-start]')); await A.until(`return document.querySelectorAll('.watch-list button').length > 0`, 8000);
    await A.eval(`[...document.querySelectorAll('.watch-list button')].find(b => b.textContent.includes('trailer')).click(); return 1`);
    await A.until(`return commsWatch.el && commsWatch.el.readyState >= 2`, 10000);
    await A.eval(`commsWatch.el.muted = true; commsWatch.el.pause(); return 1`);
    await A.eval(`queueAdd({ ...commsWatch.state.src, name: 'Behind the scenes.webm' }); queueAdd({ ...commsWatch.state.src, name: 'Bloopers.webm' }); return 1`);
    await A.until(`return (commsWatch.state.queue || []).length === 2`, 6000);
    await sleep(1500);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('watch-queue.png');
    await A.eval(click('[data-act=watch-stop]')); await sleep(500);
  });
  await step('whiteboard', async () => {
    await A.eval(`tgSetActivity({ kind: 'board' }); return 1`);
    await A.until(`return !!document.querySelector('.together-host canvas.board')`); await B.until(`return !!document.querySelector('.together-host canvas.board')`);
    // a little map, drawn by both
    const draw = (p, color, pts) => p.eval(`Board.color = '${color}'; Board.width = 4; const c = document.querySelector('canvas.board'); const r = c.getBoundingClientRect(); const pts = ${JSON.stringify(pts)}; const ev = (t, k) => c.dispatchEvent(new PointerEvent(t, { clientX: r.left + r.width * pts[k][0], clientY: r.top + r.height * pts[k][1], pointerId: 4, bubbles: true })); ev('pointerdown', 0); for (let k = 1; k < pts.length; k++) ev('pointermove', k); ev('pointerup', pts.length - 1); return 1`);
    const ring = (cx, cy, rx, ry) => Array.from({ length: 33 }, (_, k) => [cx + rx * Math.cos(k / 32 * 6.283), cy + ry * Math.sin(k / 32 * 6.283)]);
    await draw(A, '#40c4ff', ring(0.32, 0.5, 0.2, 0.3));
    await draw(A, '#4caf50', ring(0.3, 0.52, 0.08, 0.1));
    await draw(B, '#ffb300', [[0.55, 0.3], [0.62, 0.35], [0.7, 0.33], [0.78, 0.42], [0.74, 0.55], [0.82, 0.68]]);
    await draw(B, '#ff5252', [[0.78, 0.62], [0.86, 0.74]]); await draw(B, '#ff5252', [[0.86, 0.62], [0.78, 0.74]]);
    await sleep(1500);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('whiteboard.png');
  });
  await step('look together', async () => {
    const m = await A.eval(`for (const list of accounts[0].msgs.values()) { const x = list.find(m => (m.files || []).some(f => /bracket\\.stl$/.test(f.name))); if (x) return { mid: x.id, i: x.files.findIndex(f => /bracket\\.stl$/.test(f.name)) }; } return null`);
    await A.eval(`lookTogether({ mid: ${m.mid}, i: ${m.i}, f: { name: 'bracket.stl' } }); return 1`);
    await B.until(`const v = document.querySelector('.together-host .look-3d'); return v && v._viewer && v._viewer.frames > 0`, 15000);
    await A.until(`const v = document.querySelector('.together-host .look-3d'); return v && v._viewer && v._viewer.frames > 0`, 15000);
    await A.eval(`const v = document.querySelector('.together-host .look-3d')._viewer; v.setCam({ yaw: 0.9, pitch: 0.45, dist: 2.4, pan: [0, 0] }); tgSend('look', { cam: v.getCam(), by: 'Ann' }, { keep: 'set' }); window.prompt = () => 'This wall could be 2 mm thicker'; document.querySelector('.lk-note').click(); return 1`);
    await B.eval(`document.querySelector('.lk-ptr').click(); const c = document.querySelector('.together-host .look-3d'); const r = c.getBoundingClientRect(); c.dispatchEvent(new PointerEvent('pointermove', { clientX: r.left + r.width * 0.56, clientY: r.top + r.height * 0.42, pointerId: 9, bubbles: true })); return 1`);
    await A.until(`return !!document.querySelector('.look-ptr') && !!document.querySelector('.look-note')`, 6000);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('look-together.png');
  });
  await step('party games', async () => {
    await A.eval(`tgSetActivity(null); return 1`); await sleep(400);
    await A.eval(`gamesDialog(); return 1`); await sleep(600); await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('party-games.png');
    await A.eval(`commsParty.quizCount = 3; document.querySelector('.party-pick [data-g=quiz]').click(); return 1`);
    await B.until(`return !!document.querySelector('.together-host .pg-options button')`, 8000);
    const right = await A.eval(`return commsParty.hd.right`);
    await B.eval(`document.querySelectorAll('.pg-options button')[${right}].click(); return 1`);
    await sleep(2500);
    await A.eval(`document.querySelectorAll('.pg-options button')[${(right + 1) % 4}].click(); return 1`);
    await A.until(`return commsTogether.kept.game.state.phase === 'reveal'`, 6000); await sleep(400);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('party-quiz.png');
    await A.eval(`tgSetActivity(null); gamesDialog(); return 1`); await sleep(400);
    await A.eval(`commsParty.roundMs = 600000; document.querySelector('.party-pick [data-g=sketch]').click(); return 1`);
    await A.until(`return !!document.querySelector('.together-host canvas.pg-board')`, 8000); await B.until(`return !!document.querySelector('.together-host canvas.pg-board')`, 8000);
    const drawerIsAnn = await A.eval(`return commsTogether.kept.game.state.drawerName === 'Ann'`);
    const [D, G] = drawerIsAnn ? [A, B] : [B, A];
    await D.eval(`Board.color = '#ffb300'; const c = document.querySelector('canvas.pg-board'); const r = c.getBoundingClientRect(); const pts = Array.from({ length: 41 }, (_, k) => [0.5 + 0.18 * Math.cos(k / 40 * 6.283) * 9 / 16, 0.5 + 0.18 * Math.sin(k / 40 * 6.283)]); const ev = (t, k) => c.dispatchEvent(new PointerEvent(t, { clientX: r.left + r.width * pts[k][0], clientY: r.top + r.height * pts[k][1], pointerId: 4, bubbles: true })); ev('pointerdown', 0); for (let k = 1; k < pts.length; k++) ev('pointermove', k); ev('pointerup', 40); return 1`);
    await G.eval(`const i = document.querySelector('.pg-guess input'); i.value = 'the moon?'; document.querySelector('.pg-guess').requestSubmit(); return 1`);
    await sleep(1500);
    await G.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await G.shot('party-sketch.png');
    await A.eval(`tgSetActivity(null); return 1`); await sleep(500);
  });
  await step('captions', async () => {
    await A.eval(`const said = ['Okay, the castle walls are done on the north side.', 'Can someone bring more stone to the gate?', 'I will start on the towers after dinner.']; commsCaptions.transcribe = async () => ''; await captionsStart(); const me = Voice.call.acc.state.user; const t0 = Date.now() - 60000; said.forEach((text, k) => tgSend('cap', { id: me.id + '-' + k, uid: me.id, name: me.display, text, at: t0 + k * 15000 }, { keep: 'add' })); return 1`);
    await B.eval(`commsCaptions.on = true; renderMain(); return 1`);
    await B.until(`return document.querySelectorAll('.cap-line').length >= 2`, 15000);
    await sleep(600); await B.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await B.shot('captions.png');
    await A.eval(`captionsStop(); return 1`); await sleep(600);
    await B.eval(`captionsDialog(); return 1`); await sleep(600); await B.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await B.shot('captions-dialog.png');
    await B.eval(`closeModal(); return 1`);
  });
  await step('instant replay', async () => {
    await A.eval(`commsReplay.stagger = 1500; await Voice.call.shareScreen('720p30', false, true); return 1`);
    await B.until(`return !!document.querySelector('.vtile [data-act=replay]')`, 20000); await sleep(2500);
    await B.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await B.shot('replay.png');
    await A.eval(`Voice.call.stopScreen(); return 1`);
  });
  await step('together menu', async () => {
    await A.eval(click('[data-act=tg-menu]')); await sleep(500);
    await A.eval(`document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`); await A.shot('together-menu.png');
    await A.eval(`closeMenu(); return 1`);
    await leaveBoth();
  });

  // settings
  const sections = [['account', 'settings-account.png'], ['profile', 'settings-profile.png'], ['audio', 'settings-audio.png'], ['stream', 'settings-stream.png'], ['look', 'settings-look.png'], ['sounds', 'settings-sounds.png'], ['chat', 'settings-chat.png'], ['bots', 'settings-bots.png'], ['host', 'settings-host.png'], ['update', 'settings-update.png'], ['privacy', 'settings-privacy.png'], ['changes', 'settings-changes.png'], ['about', 'settings-about.png']];
  for (const [sec, file] of sections) await step('settings ' + sec, async () => { await A.eval(`closeModal(); document.querySelectorAll('.toast').forEach(t => t.remove()); settingsDialog('${sec}'); return 1`); await sleep(900); await A.shot(file); });
  await step('theme light', async () => { await A.eval(`closeModal(); Theme.save({ ...Theme.get(), preset: 'light' }); Theme.apply(); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return 1`); await sleep(800); await A.shot('theme-light.png');
    await A.eval(`Theme.save({ ...Theme.get(), preset: 'forest' }); Theme.apply(); return 1`); await sleep(500); await A.shot('theme-forest.png'); await A.eval(`Theme.save({ ...Theme.get(), preset: 'dark' }); Theme.apply(); return 1`); });
  await A.eval(`closeModal(); return 1`);

  // comms on a phone: the same pages at a phone's size
  await step('phone', async () => {
    await A.eval(`closeModal(); if (Voice.call) hangup?.(); return 1`).catch(() => {});
    await B.eval(`closeModal(); document.querySelectorAll('.toast').forEach(t => t.remove()); return 1`);
    await B.cmd('Emulation.setDeviceMetricsOverride', { width: 360, height: 640, deviceScaleFactor: 2, mobile: true });
    await B.go(HOST + '/'); await B.until(`return accounts[0] && accounts[0].conn && accounts[0].state.spaces.length`, 20000);
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); if (!Voice.call) document.querySelector('[data-act=voice][data-id="${hangout.id}"]').click(); return 1`); await A.until(`return !!Voice.call`, 10000);
    await B.eval(`navigator.mediaDevices.getDisplayMedia = undefined; return 1`); // like the Android app
    await B.eval(`document.querySelector('.rail [data-act=space]').click(); return 1`); await sleep(500);
    await B.eval(`document.querySelector('.app').classList.remove('open'); return 1`);
    await B.shot('phone-channels.png');
    await B.eval(`document.querySelector('.side [data-act=channel][data-id="${lobby.id}"]').click(); return 1`); await sleep(700);
    await B.shot('phone-typing.png');
    await B.eval(`document.querySelector('[data-act=voice][data-id="${hangout.id}"]').click(); return 1`); await B.until(`return Voice.call && !!document.querySelector('.vtile')`, 15000); await sleep(3500);
    await B.shot('phone-call.png');
  });
  console.log('pictures: ' + taken.length + ' — ' + taken.join(', '));
  ok(A.errors.length === 0, 'no script errors' + (A.errors.length ? ' — ' + A.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
  mc.close(); rcon.close(); a2s.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall done');
process.exit(failed ? 1 : 0);
