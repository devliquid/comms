// What 0.1.9 added: profiles, nicknames, friends, blocking, time-outs, slow mode, the activity log,
// automatic filters, invite codes, reports (and, further down, the rest of 0.1.9). The host over its
// API, then the app in headless Chrome/Edge.
// Usage: node tests/people.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { createHmac } from 'node:crypto';

const [bin, scratch, browserArg] = process.argv.slice(2);
if (!bin || !scratch) { console.error('usage: node tests/people.mjs <comms binary> <scratch folder> [browser exe]'); process.exit(2); }
const browser = browserArg || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18781, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: ['ignore', 'ignore', process.env.VERBOSE ? 'inherit' : 'ignore'], env: { ...process.env, COMMS_TEST_PREVIEW_LOCAL: '1' } }));

// A small website for link previews.
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
let siteHits = 0;
const site = http.createServer((q, r) => {
  siteHits++;
  if (q.url === '/page') { r.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }); r.end('<html><head><title>Fallback</title><meta property="og:title" content="Boats &amp; More"><meta property="og:description" content="Everything about boats."><meta property="og:image" content="/pic.png"><meta name="theme-color" content="#228844"></head><body>hi</body></html>'); }
  else if (q.url === '/moved') { r.writeHead(302, { Location: '/page' }); r.end(); }
  else if (q.url === '/pic.png') { r.writeHead(200, { 'Content-Type': 'image/png' }); r.end(PNG); }
  else if (q.url === '/evil.svg') { r.writeHead(200, { 'Content-Type': 'image/svg+xml' }); r.end('<svg/>'); }
  else { r.writeHead(404); r.end(); }
}).listen(18782);
const SITE = 'http://127.0.0.1:18782';
function totp(secretB32, t = Date.now()) {
  const A = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'; let bits = '', bytes = [];
  for (const c of secretB32.replace(/\s/g, '')) bits += A.indexOf(c).toString(2).padStart(5, '0');
  for (let i = 0; i + 8 <= bits.length; i += 8) bytes.push(parseInt(bits.slice(i, i + 8), 2));
  const step = Buffer.alloc(8); step.writeBigUInt64BE(BigInt(Math.floor(t / 1000 / 30)));
  const h = createHmac('sha1', Buffer.from(bytes)).update(step).digest(), o = h[19] & 15;
  return String(((h.readUInt32BE(o) & 0x7fffffff) % 1000000)).padStart(6, '0');
}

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
const status = async (f) => { try { await f(); return 200; } catch (e) { return e.status; } };
const errOf = async (f) => { try { await f(); return ''; } catch (e) { return e.message; } };
async function apiUser(name) {
  const keys = await CX.passwordKeys('pass ' + name, name);
  const id = await CX.newIdentity();
  const v = await api({}, 'POST', '/api/register', { name, display: name[0].toUpperCase() + name.slice(1), auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) });
  const u = { name, token: v.token, id: v.user.id, addr: v.addr, events: [] };
  u.ws = new WebSocket(HOST.replace('http', 'ws') + '/api/ws?token=' + v.token);
  u.ws.onmessage = (e) => u.events.push(JSON.parse(e.data));
  await new Promise((r) => (u.ws.onopen = r));
  return u;
}
const waitEvent = async (u, pred, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = u.events.find(pred); if (e) return e; await sleep(40); } return null; };

async function openBrowser(name, port) {
  const p = spawn(browser, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(scratch, 'profile-' + name)}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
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
async function signIn(p, name) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-name')`);
  await p.eval(click('[data-mode=in]'));
  await p.eval(`${set('#au-name', name)} ${set('#au-pw', 'pass ' + name)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const ann = await apiUser('ann'), bob = await apiUser('bob'), cat = await apiUser('cat'), dan = await apiUser('dan');
  const sp = await api(ann, 'POST', '/api/spaces', { name: 'Club' });
  for (const u of [bob, cat]) await api(u, 'POST', '/api/spaces/join', { code: sp.invite });
  const lobby = sp.channels.find((c) => c.kind === 'text');
  await api(ann, 'PATCH', `/api/spaces/${sp.id}/members/${bob.id}`, { role: 'moderator' });

  console.log('profiles and nicknames');
  await api(cat, 'PATCH', '/api/me', { about: 'I like **boats**.\nAnd cats.', banner: '#3366FF' });
  let prof = await api(ann, 'GET', `/api/users/${cat.id}/profile?space=${sp.id}`);
  ok(prof.about === 'I like **boats**.\nAnd cats.' && prof.banner === '#3366ff', 'about me and a banner colour are saved and shown');
  ok(prof.mutual.length === 1 && prof.here && prof.here.joined > 0, 'the profile lists shared spaces and when they joined this one');
  ok(await status(() => api(cat, 'PATCH', '/api/me', { banner: 'https://evil.example/x.png' })) === 400, 'a banner from another site is refused');
  await api(cat, 'PATCH', '/api/me', { listed: false });
  ok(await status(() => api(dan, 'GET', `/api/users/${cat.id}/profile`)) === 404, 'strangers can\'t see a profile (of someone hidden from Online)');
  await api(cat, 'PATCH', '/api/me', { listed: true });
  ok(await status(() => api(dan, 'GET', `/api/users/${cat.id}/profile`)) === 200, 'but can see the card of someone in Online right now, to look before asking to be friends');
  await api(cat, 'PUT', `/api/spaces/${sp.id}/members/${cat.id}/nick`, { nick: 'Captain Cat' });
  let s = await api(ann, 'GET', '/api/spaces/' + sp.id);
  const cm = s.members.find((m) => m.id === cat.id);
  ok(cm.display === 'Captain Cat' && cm.account_display === 'Cat' && cm.nick === 'Captain Cat', 'a nickname shows in the space in place of the name');
  const msg = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'ahoy' });
  ok(msg.author.display === 'Captain Cat', 'messages show the nickname');
  ok(await status(() => api(cat, 'PUT', `/api/spaces/${sp.id}/members/${ann.id}/nick`, { nick: 'x' })) === 403, 'members can\'t change other people\'s nicknames');
  await api(bob, 'PUT', `/api/spaces/${sp.id}/members/${cat.id}/nick`, { nick: '' });
  s = await api(ann, 'GET', '/api/spaces/' + sp.id);
  ok(s.members.find((m) => m.id === cat.id).display === 'Cat', 'a moderator can clear a nickname');

  console.log('friends');
  await api(ann, 'POST', '/api/friends', { name: 'dan' });
  ok(!!(await waitEvent(dan, (e) => e.t === 'friends' && e.request)), 'the other person hears about the request');
  let fl = (await api(dan, 'GET', '/api/friends')).friends;
  ok(fl.length === 1 && fl[0].state === 'in', 'it shows as a request for them');
  const r2 = await api(dan, 'POST', '/api/friends', { name: 'ann' });
  ok(r2.state === 'yes', 'asking back accepts');
  fl = (await api(ann, 'GET', '/api/friends')).friends;
  ok(fl[0].state === 'yes' && fl[0].name === 'dan', 'they are friends both ways');
  ok((await api(dan, 'GET', `/api/users/${ann.id}/profile`)).friend === 'yes', 'friends can see each other\'s profile without a shared space');
  const full = await api(ann, 'GET', '/api/state');
  ok(full.online.includes(dan.id), 'a friend who shares no space shows as online');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'nobody' })) === 404, 'nobody by that name');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'ann' })) === 400, 'not yourself');

  console.log('blocking');
  await api(dan, 'PUT', '/api/blocks/ann', null);
  ok((await api(dan, 'GET', '/api/blocks')).blocks[0].addr === ann.addr, 'a block is kept by address');
  ok((await api(ann, 'GET', '/api/friends')).friends.length === 0, 'blocking ends the friendship');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'dan' })) === 403, 'a blocked person can\'t send a friend request');
  ok(await status(() => api(ann, 'POST', '/api/convs', { members: ['dan'] })) === 403, 'a blocked person can\'t start a private conversation');
  await api(dan, 'DELETE', '/api/blocks/ann');
  const conv = await api(ann, 'POST', '/api/convs', { members: ['dan'] });
  await api(dan, 'PUT', '/api/blocks/ann', null);
  ok(await status(() => api(ann, 'POST', `/api/convs/${conv.id}/messages`, { id: 'ab'.repeat(12), envelope: {} })) === 403, 'nor write in an old one');
  await api(dan, 'DELETE', '/api/blocks/ann');
  ok((await api(ann, 'POST', `/api/convs/${conv.id}/messages`, { id: 'cd'.repeat(12), envelope: {} })).seq > 0, 'after unblocking it works again');

  console.log('time-outs');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/members/${bob.id}/timeout`, { minutes: 10 })) === 403, 'members can\'t give time-outs');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 10, reason: 'calm down' });
  ok(!!(await waitEvent(cat, (e) => e.t === 'voice_kicked')), 'the person is taken out of calls');
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.members.find((m) => m.id === cat.id).quiet_until > Date.now() && !s.perms.includes('send') && s.perms.includes('view'), 'in a time-out they can read but not write');
  ok(await status(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hey' })) === 403, 'their messages are refused');
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/members/${ann.id}/timeout`, { minutes: 10 })) === 403, 'nobody can time-out someone above them');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  ok((await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'sorry' })).id > 0, 'ending the time-out lets them write again');

  console.log('slow mode');
  await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 30 });
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.channels.find((c) => c.id === lobby.id).slow === 30, 'the channel shows its slow mode');
  await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'one' }).catch(() => {});
  const slowErr = await errOf(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'two' }));
  ok(/slow mode/.test(slowErr) && /\d+ s/.test(slowErr), 'a second message too soon is refused with the wait: ' + slowErr);
  await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'mod 1' });
  ok((await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'mod 2' })).id > 0, 'moderators don\'t wait');
  await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 0 });

  console.log('automatic filters');
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/filters`)) === 403, 'only people allowed can see the filters');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn', 'heck*', 'free money'], links: true, invites: true, caps: true, flood: false, mentions: 2, action: 'block', exempt: [] });
  const ferr = (b) => errOf(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: b }));
  ok(/word/.test(await ferr('well DARN it')), 'a filtered word is stopped, whatever its case');
  ok(/word/.test(await ferr('what the heckity')), 'a word with * catches longer words');
  ok(/word/.test(await ferr('get free money now')), 'a phrase is caught');
  ok((await ferr('darned socks')) === '', 'a word without * only matches whole words');
  ok(/links/.test(await ferr('see https://example.com')), 'links are stopped');
  ok(/invites/.test(await ferr('join discord.gg/abc')), 'invites to other apps are stopped');
  ok(/capital/.test(await ferr('WHY IS NOBODY ANSWERING ME')), 'shouting is stopped');
  ok(/mentions/.test(await ferr('@ann @bob @dan look')), 'too many mentions are stopped');
  ok((await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'darn, says the moderator' })).id > 0, 'moderators are not filtered');
  const editable = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'fine words' });
  ok(await status(() => api(cat, 'PATCH', `/api/messages/${editable.id}`, { body: 'darn' })) === 403, 'edits are filtered too');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn'], links: false, invites: false, caps: false, flood: true, mentions: 0, action: 'timeout', exempt: [] });
  ok(/time-out/.test(await ferr('darn')), 'the filter can give a 10-minute time-out');
  ok(await status(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'nice words' })) === 403, 'and the time-out holds');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: [], links: false, invites: false, caps: false, flood: true, mentions: 0, action: 'block', exempt: [] });
  for (let i = 0; i < 6; i++) await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'flood ' + i }).catch(() => {});
  ok(/quickly/.test(await ferr('flood again')), 'flooding is stopped');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn'], links: false, invites: false, caps: false, flood: false, mentions: 0, action: 'block', exempt: [] });

  console.log('invite codes');
  const inv = await api(ann, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 1, max_uses: 1, note: 'for dan' });
  ok(/^[0-9a-f]{12}$/.test(inv.code) && inv.invites[0].note === 'for dan', 'a code with a limit and a note');
  await api(dan, 'POST', '/api/spaces/join', { code: inv.code });
  const eve = await apiUser('eve');
  ok(await status(() => api(eve, 'POST', '/api/spaces/join', { code: inv.code })) === 410, 'a used-up code stops working');
  const listInv = await api(ann, 'GET', `/api/spaces/${sp.id}/invites`);
  ok(listInv.invites[0].uses === 1 && listInv.invites[0].spent && listInv.main === sp.invite, 'the list counts uses and keeps the main code');
  ok((await api(eve, 'POST', '/api/spaces/join', { code: sp.invite })).id === sp.id, 'the main code still works');
  const inv2 = await api(ann, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 0, max_uses: 0 });
  await api(ann, 'DELETE', '/api/invites/' + inv2.code);
  const fay = await apiUser('fay');
  ok(await status(() => api(fay, 'POST', '/api/spaces/join', { code: inv2.code })) === 404, 'a removed code stops working');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 1, max_uses: 0 })) === 403, 'people without the invite permission can\'t make codes');

  console.log('reports');
  const bad = await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'something nasty' });
  ok(await status(() => api(dan, 'POST', `/api/messages/${bad.id}/report`, { reason: 'x' })) === 400, 'you can\'t report yourself');
  await api(cat, 'POST', `/api/messages/${bad.id}/report`, { reason: 'rude' });
  ok(!!(await waitEvent(bob, (e) => e.t === 'report')), 'moderators hear about a report');
  ok(await status(() => api(cat, 'POST', `/api/messages/${bad.id}/report`, {})) === 409, 'the same person can\'t report it twice');
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/reports`)) === 403, 'members can\'t see reports');
  s = await api(bob, 'GET', '/api/spaces/' + sp.id);
  ok(s.open_reports === 1, 'the space shows moderators how many reports are open');
  await api(dan, 'PATCH', `/api/messages/${bad.id}`, { body: 'something nice' });
  let reps = (await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports;
  ok(reps.length === 1 && reps[0].message.body === 'something nasty' && reps[0].reason === 'rude' && reps[0].by === 'Cat', 'the report keeps the message as it was');
  await api(bob, 'POST', '/api/reports/' + reps[0].id, { outcome: 'deleted the message' });
  ok((await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports.length === 0 && (await api(bob, 'GET', `/api/spaces/${sp.id}/reports?closed=true`)).reports[0].outcome === 'deleted the message', 'closing moves it to the handled list');

  console.log('activity log');
  await api(bob, 'DELETE', `/api/messages/${bad.id}`);
  await api(ann, 'POST', `/api/spaces/${sp.id}/bans`, { user_id: fay.id, reason: 'test' }).catch(() => {});
  await api(ann, 'POST', `/api/spaces/${sp.id}/bans`, { user_id: eve.id, reason: 'spam' });
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/audit`)) === 403, 'members can\'t see the log');
  const log = (await api(bob, 'GET', `/api/spaces/${sp.id}/audit`)).entries;
  const acts = log.map((e) => e.action);
  for (const a of ['ban', 'delete_message', 'report_closed', 'filter', 'timeout', 'untimeout', 'nick', 'slow_mode', 'invite_create', 'invite_delete', 'join', 'role', 'filters'])
    ok(acts.includes(a), 'the log has ' + a);
  const ban = log.find((e) => e.action === 'ban');
  ok(ban.by === 'Ann' && ban.target === 'Eve' && ban.detail === 'spam', 'entries say who did what to whom');
  ok((await api(bob, 'GET', `/api/spaces/${sp.id}/audit?action=ban`)).entries.every((e) => e.action === 'ban'), 'the log can show one kind');

  console.log('two-step sign-in');
  const keysG = await CX.passwordKeys('pass bob', 'bob');
  const setup = await api(bob, 'POST', '/api/me/two-step');
  if (process.env.DEBUG) console.log(JSON.stringify(setup).slice(0, 300));
  ok(/^[A-Z2-7 ]{32,}$/.test(setup.secret) && setup.uri.startsWith('otpauth://totp/comms:bob@127.0.0.1:') && setup.qr.length >= 21 && /^[01]+$/.test(setup.qr[0]), 'setting up gives a secret, a link and a QR code');
  ok(await status(() => api(bob, 'POST', '/api/me/two-step/confirm', { code: '000000' })) === 400, 'a wrong first code doesn\'t turn it on');
  const conf = await api(bob, 'POST', '/api/me/two-step/confirm', { code: totp(setup.secret) });
  ok(conf.recovery.length === 10 && /^[a-z2-7]{4}-[a-z2-7]{4}$/.test(conf.recovery[0]), 'turning it on hands out 10 recovery codes');
  const pwOnly = await api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey });
  ok(pwOnly.two_step === true && !pwOnly.token, 'the password alone now only asks for the code');
  ok(await status(() => api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey, code: '123456' })) === 401, 'a wrong code is refused');
  ok(await status(() => api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey, code: totp(setup.secret) })) === 401, 'the code used to turn it on can\'t be used again');
  const viaNext = await api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey, code: totp(setup.secret, Date.now() + 30000) }).catch((e) => ({ err: e.status }));
  ok(!!viaNext.token, 'the next code signs in (clocks a little off are fine)');
  const viaRec = await api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey, code: conf.recovery[0].toUpperCase() });
  ok(!!viaRec.token, 'a recovery code signs in');
  ok(await status(() => api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey, code: conf.recovery[0] })) === 401, 'a recovery code works only once');
  ok((await api(bob, 'GET', '/api/me')).recovery_left === 9, 'the app can see how many recovery codes are left');
  ok(await status(() => api({}, 'POST', '/api/login', { name: 'bob', auth_key: 'wrong', code: conf.recovery[1] })) === 401, 'a code without the password does nothing');
  ok(await status(() => api(bob, 'POST', '/api/me/two-step/off', { code: '111111' })) === 403, 'turning it off needs a code');
  await api(bob, 'POST', '/api/me/two-step/off', { code: conf.recovery[2] });
  ok(!!(await api({}, 'POST', '/api/login', { name: 'bob', auth_key: keysG.authKey })).token, 'off again: the password is enough');

  console.log('link previews');
  const pv = await api(ann, 'GET', '/api/preview?url=' + encodeURIComponent(SITE + '/moved'));
  ok(pv.title === 'Boats & More' && pv.description === 'Everything about boats.' && pv.color === '#228844' && pv.site === '127.0.0.1', 'a preview has the title, description and colour (after a redirect)');
  const img = await fetch(HOST + pv.image);
  ok(img.ok && img.headers.get('content-type') === 'image/png' && Buffer.from(await img.arrayBuffer()).equals(PNG), 'the picture comes through the host');
  const hits = siteHits;
  await api(ann, 'GET', '/api/preview?url=' + encodeURIComponent(SITE + '/moved'));
  ok(siteHits === hits, 'a second look comes from the cache');
  ok((await fetch(HOST + '/api/preview/img/0123456789abcdef01234567')).status === 404, 'the host fetches no picture it wasn\'t asked to preview');
  const direct = await api(ann, 'GET', '/api/preview?url=' + encodeURIComponent(SITE + '/pic.png'));
  ok(direct.only_image && direct.image, 'a link to a picture previews as the picture');
  const svg = await api(ann, 'GET', '/api/preview?url=' + encodeURIComponent(SITE + '/evil.svg'));
  if (process.env.DEBUG) console.log(JSON.stringify(svg));
  ok(svg.none, 'no preview for SVG');
  ok(await status(() => api(ann, 'GET', '/api/preview?url=' + encodeURIComponent('file:///etc/passwd'))) === 400, 'only web links');
  ok(await status(() => api({}, 'GET', '/api/preview?url=' + encodeURIComponent(SITE + '/page'))) === 401, 'only for people signed in');

  console.log('alerts while comms is closed');
  const first = await api(cat, 'GET', '/api/alerts');
  ok(Array.isArray(first.alerts) && first.alerts.length === 0 && first.last >= 0, 'the first look starts from now (nothing old)');
  let last = first.last;
  const t0 = Date.now();
  const waiting = api(cat, 'GET', `/api/alerts?after=${last}&wait=20`);
  await sleep(300);
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hey @cat, look' });
  let got = await waiting;
  ok(got.alerts.length === 1 && /Dan mentioned you in #lobby/.test(got.alerts[0].title) && got.alerts[0].body === 'hey @cat, look' && got.alerts[0].tag === 'ch:' + lobby.id && Date.now() - t0 < 5000, 'a waiting phone hears about a mention at once');
  last = got.last;
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hey @catherine' });
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'nothing for anyone' });
  const myMsg = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'my thought' });
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'I agree', reply_to: myMsg.id });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 1 && /replied to you/.test(got.alerts[0].title), 'replies alert; other names and plain messages don\'t');
  last = got.last;
  await api(cat, 'PUT', '/api/mutes/' + encodeURIComponent('ch:' + lobby.id));
  await api(ann, 'POST', `/api/channels/${lobby.id}/messages`, { body: '@everyone meeting' });
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: '@cat still you' });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 1 && /still you/.test(got.alerts[0].body), 'a muted channel: @everyone is quiet, your name still comes through');
  last = got.last;
  await api(cat, 'DELETE', '/api/mutes/' + encodeURIComponent('ch:' + lobby.id));
  await api(cat, 'PATCH', '/api/me', { status: 'dnd' });
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: '@cat are you there' });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 0, 'Do not disturb: no alerts');
  await api(cat, 'PATCH', '/api/me', { status: '' });
  const dmc = await api(dan, 'POST', '/api/convs', { members: ['cat'] });
  await api(dan, 'POST', `/api/convs/${dmc.id}/messages`, { id: 'ef'.repeat(12), envelope: { secret: 1 } });
  await api(dan, 'POST', `/api/convs/${dmc.id}/messages`, { id: 'fe'.repeat(12), envelope: { r: 1 }, quiet: true });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 1 && /Dan sent you a private message/.test(got.alerts[0].title) && !/secret/.test(JSON.stringify(got.alerts)) && got.alerts[0].tag === 'conv:' + dmc.id, 'a private message alerts without what it says (reactions don\'t)');
  last = got.last;
  await api(dan, 'PUT', '/api/blocks/cat', null); await api(dan, 'DELETE', '/api/blocks/cat');
  await api(eve, 'POST', '/api/friends', { name: 'cat' });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 1 && /Eve wants to be your friend/.test(got.alerts[0].title) && got.alerts[0].tag === 'friends', 'friend requests alert');
  last = got.last;
  await api(cat, 'PUT', '/api/blocks/dan', null);
  await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: '@cat blocked?' });
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=1`);
  ok(got.alerts.length === 0, 'nothing from blocked people');
  await api(cat, 'DELETE', '/api/blocks/dan');
  const ringConv = await api(ann, 'POST', '/api/convs', { members: ['cat'] });
  ann.ws.send(JSON.stringify({ t: 'voice_join', room: 'conv:' + ringConv.id }));
  await sleep(400);
  ann.ws.send(JSON.stringify({ t: 'voice_leave' }));
  got = await api(cat, 'GET', `/api/alerts?after=${last}&wait=2`);
  ok(got.alerts.some((a) => /Ann is calling you/.test(a.title) && a.tag === 'call:' + ringConv.id), 'a call alerts');
  ok(await status(() => api({}, 'GET', '/api/alerts')) === 401, 'alerts need signing in');

  console.log('stickers, forwarding');
  const upFile = async (u, name, buf, type) => { const r = await fetch(HOST + '/api/files?name=' + encodeURIComponent(name), { method: 'POST', headers: { Authorization: 'Bearer ' + u.token, 'Content-Type': type }, body: buf }); return r.json(); };
  const pic = await upFile(ann, 'wave.png', PNG, 'image/png');
  await api(ann, 'POST', `/api/spaces/${sp.id}/stickers`, { name: 'Wave', file: pic.id });
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.stickers.length === 1 && s.stickers[0].name === 'Wave' && s.stickers[0].url.startsWith('/files/'), 'a space has stickers');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/stickers`, { name: 'x', file: pic.id })) === 403, 'only people allowed can add stickers');
  const stMsg = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { sticker: s.stickers[0].id });
  ok(stMsg.files.length === 1 && stMsg.files[0].sticker === s.stickers[0].id && stMsg.files[0].type === 'image/png', 'a sticker is sent as a message of its own');
  const other = await api(dan, 'POST', '/api/spaces', { name: 'Other' });
  const otherCh = other.channels.find((c) => c.kind === 'text');
  ok(await status(() => api(dan, 'POST', `/api/channels/${otherCh.id}/messages`, { sticker: s.stickers[0].id })) === 400, 'a sticker only works in its own space');
  const fw = await api(cat, 'POST', `/api/channels/${otherCh.id}/messages`, { body: 'x', fwd: { from: 'Ann' } }).catch((e) => e.status);
  ok(fw === 403 || fw === 404, 'forwarding needs the right to write there');
  const fwd = await api(dan, 'POST', `/api/channels/${otherCh.id}/messages`, { body: 'ahoy', fwd: { from: 'Captain Cat', where: '#lobby · Club', created: 5, extra: 'x'.repeat(5000) } });
  ok(fwd.fwd && fwd.fwd.from === 'Captain Cat' && fwd.fwd.where === '#lobby · Club' && fwd.fwd.created === 5 && !fwd.fwd.extra, 'a forwarded message says where it came from (and nothing else)');
  const snd = await upFile(ann, 'horn.mp3', Buffer.alloc(2000, 1), 'audio/mpeg');
  await api(ann, 'POST', `/api/spaces/${sp.id}/sounds`, { name: 'Horn', emoji: '📯', file: snd.id, volume: 0.5 });
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.sounds.length === 1 && s.sounds[0].emoji === '📯' && s.sounds[0].volume === 0.5, 'a space has a sound pad');
  ok(await status(() => api(ann, 'POST', `/api/spaces/${sp.id}/sounds`, { name: 'Pic', file: pic.id })) === 400, 'a sound must be a sound file');

  console.log('people limits, the Podium, the sound pad');
  const fresh = (...us) => us.forEach((u) => (u.events.length = 0));
  const roomOf = (u, room) => { const e = [...u.events].reverse().find((x) => x.t === 'voice' && x.room === room); return e ? e.users : null; };
  const small = await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'Duo', kind: 'voice', user_limit: 2 });
  ok((await api(dan, 'GET', '/api/spaces/' + sp.id)).channels.find((c) => c.id === small.id).user_limit === 2, 'a voice channel can have a people limit');
  const duo = 'ch:' + small.id;
  fresh(cat, dan, bob, ann);
  cat.ws.send(JSON.stringify({ t: 'voice_join', room: duo }));
  dan.ws.send(JSON.stringify({ t: 'voice_join', room: duo }));
  await waitEvent(ann, (e) => e.t === 'voice' && e.room === duo && e.users.length === 2);
  bob.ws.send(JSON.stringify({ t: 'voice_join', room: duo }));
  const isFull = await waitEvent(bob, (e) => e.t === 'voice_full');
  ok(isFull && /full \(2 of 2/.test(isFull.error), 'a full channel turns the next person away: ' + (isFull && isFull.error));
  ann.ws.send(JSON.stringify({ t: 'voice_join', room: duo }));
  ok(!!(await waitEvent(ann, (e) => e.t === 'voice_joined' && e.room === duo)), 'people who manage channels still get in');
  // the sound pad
  fresh(cat, dan, bob, ann);
  cat.ws.send(JSON.stringify({ t: 'sound', room: duo, id: s.sounds[0].id }));
  const heard = await waitEvent(dan, (e) => e.t === 'sound');
  ok(heard && heard.name === 'Horn' && heard.by === 'Cat' && heard.url.startsWith('/files/'), 'a sound from the pad reaches everyone in the call');
  ok(!!(await waitEvent(ann, (e) => e.t === 'sound')) && !(await waitEvent(bob, (e) => e.t === 'sound', 500)), 'but nobody outside it');
  fresh(dan);
  cat.ws.send(JSON.stringify({ t: 'sound', room: duo, id: s.sounds[0].id }));
  ok(!(await waitEvent(dan, (e) => e.t === 'sound', 800)), 'one sound every 3 seconds per person');
  fresh(dan);
  bob.ws.send(JSON.stringify({ t: 'sound', room: duo, id: s.sounds[0].id }));
  ok(!(await waitEvent(dan, (e) => e.t === 'sound', 800)), 'only people in the call can play sounds');
  for (const u of [cat, dan, ann]) u.ws.send(JSON.stringify({ t: 'voice_leave' }));
  // the Podium
  const pod = await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'Town hall', kind: 'stage' });
  const town = 'ch:' + pod.id;
  fresh(cat, dan, bob, ann);
  bob.ws.send(JSON.stringify({ t: 'voice_join', room: town }));
  cat.ws.send(JSON.stringify({ t: 'voice_join', room: town }));
  await waitEvent(dan, (e) => e.t === 'voice' && e.room === town && e.users.length === 2, 8000);
  if ((roomOf(dan, town) || []).length !== 2) console.log('    town:', JSON.stringify(dan.events.filter((e) => e.t === 'voice')));
  let us = roomOf(dan, town);
  ok(us.find((u) => u.user_id === bob.id).speaker && !us.find((u) => u.user_id === cat.id).speaker, 'on a Podium moderators speak and members listen');
  cat.ws.send(JSON.stringify({ t: 'voice_state', muted: false }));
  await sleep(300); us = roomOf(dan, town);
  ok(us.find((u) => u.user_id === cat.id).muted, 'a listener stays muted');
  cat.ws.send(JSON.stringify({ t: 'stage_hand', room: town, up: true }));
  await waitEvent(dan, (e) => e.t === 'voice' && e.room === town && e.users.some((u) => u.user_id === cat.id && u.hand));
  ok(true, 'a listener can raise a hand');
  fresh(dan);
  cat.ws.send(JSON.stringify({ t: 'stage_speaker', room: town, user: cat.id, speaker: true }));
  ok(!(await waitEvent(dan, (e) => e.t === 'voice' && e.room === town, 600)), 'listeners can\'t bring themselves up');
  bob.ws.send(JSON.stringify({ t: 'stage_speaker', room: town, user: cat.id, speaker: true }));
  const up = await waitEvent(dan, (e) => e.t === 'voice' && e.room === town && e.users.some((u) => u.user_id === cat.id && u.speaker));
  ok(up && !up.users.find((u) => u.user_id === cat.id).hand, 'a moderator brings them up to speak (and the hand comes down)');
  cat.ws.send(JSON.stringify({ t: 'voice_state', muted: false }));
  ok(!!(await waitEvent(dan, (e) => e.t === 'voice' && e.room === town && e.users.some((u) => u.user_id === cat.id && !u.muted))), 'a speaker can unmute');
  cat.ws.send(JSON.stringify({ t: 'stage_speaker', room: town, user: cat.id, speaker: false }));
  ok(!!(await waitEvent(dan, (e) => e.t === 'voice' && e.room === town && e.users.some((u) => u.user_id === cat.id && !u.speaker && u.muted))), 'and step down again (muted)');
  const podLog = await api(ann, 'GET', `/api/spaces/${sp.id}/audit`);
  ok(podLog.entries.some((e) => e.action === 'stage_speaker' && e.target_id === cat.id), 'bringing someone up is in the activity log');
  for (const u of [cat, bob]) u.ws.send(JSON.stringify({ t: 'voice_leave' }));

  // ---------- the app ----------
  if (!browser) { console.log('  (no Chrome or Edge found: skipping the app checks)'); }
  else {
    console.log('in the app');
    const P = await openBrowser('ann', 9391);
    ok(await signIn(P, 'ann'), 'Ann signs in');
    await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hello from cat' });
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.msg .author')].some((a) => a.textContent === 'Cat')`), 'the channel shows messages');
    await P.eval(`[...document.querySelectorAll('.msg .author')].find((a) => a.textContent === 'Cat').click(); return true;`);
    ok(await P.until(`return document.querySelector('.profile .pf-about')?.textContent.includes('boats') && getComputedStyle(document.querySelector('.profile .pf-banner')).backgroundColor === 'rgb(51, 102, 255)'`), 'clicking a name opens the profile card with about me and banner');
    await P.shot('profile.png');
    await P.eval(`closeModal(); return true;`);
    // blocking hides messages
    await api(ann, 'PUT', '/api/blocks/cat', null);
    ok(await P.until(`return document.querySelectorAll('.blocked-msg').length > 0 && ![...document.querySelectorAll('.msg .body')].some((b) => b.textContent.includes('hello from cat'))`), 'a blocked person\'s messages are hidden');
    await P.eval(`[...document.querySelectorAll('[data-act=blocked-show]')].pop().click(); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.msg .body')].some((b) => b.textContent.includes('hello from cat'))`), 'Show shows one anyway');
    await api(ann, 'DELETE', '/api/blocks/cat');
    // space menu items
    await P.eval(`spaceMenu(300, 100); return true;`);
    const labels = await P.eval(`return [...document.querySelectorAll('.menu button, .menu .item, .menu > *')].map((b) => b.textContent).join('|')`);
    ok(/Reports/.test(labels) && /Activity log/.test(labels) && /Automatic filters/.test(labels) && /Invite people/.test(labels), 'the space menu has reports, the log, filters and invites');
    await P.eval(`closeMenu(); invitesDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelectorAll('.inv').length === 1 && !!document.querySelector('.inv.spent')`), 'the invite dialog lists the codes, used-up ones greyed');
    await P.eval(`document.querySelector('.modal [data-x=new]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.inv').length === 2`), 'a code can be made from the dialog');
    await P.eval(`closeModal(); auditDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelectorAll('.audit').length > 10 && document.querySelector('.audit-list').textContent.includes('banned')`), 'the activity log reads well');
    await P.shot('audit.png');
    await P.eval(`closeModal(); filtersDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelector('#fl-w')?.value === 'darn'`), 'the filter dialog shows the words');
    await P.eval(`closeModal(); return true;`);
    // friends page
    await api(cat, 'POST', '/api/friends', { name: 'ann' });
    await P.eval(`document.querySelector('.rail [data-act=home], [data-act=home]')?.click(); return true;`);
    ok(await P.until(`return document.querySelector('[data-act=friends] .badge')?.textContent === '1'`), 'a friend request shows a badge on Friends');
    await P.eval(`document.querySelector('[data-act=friends]').click(); return true;`);
    await P.eval(`document.querySelector('[data-act=friends-tab][data-tab=requests]').click(); return true;`);
    ok(await P.until(`return !!document.querySelector('[data-act=friend-accept]')`), 'the request is listed with Accept');
    await P.eval(`document.querySelector('[data-act=friend-accept]').click(); return true;`);
    ok(await P.until(`return curAcc().state.friends.some((f) => f.name === 'cat' && f.state === 'yes')`), 'accepting makes them friends');
    await P.eval(`document.querySelector('[data-act=friends-tab][data-tab=all]').click(); return true;`);
    await P.shot('friends.png');
    // time-out note
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${ann.id}/timeout`, { minutes: 5 }).catch(() => {});
    const C = await openBrowser('cat', 9392);
    ok(await signIn(C, 'cat'), 'Cat signs in');
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 5 });
    await C.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    ok(await C.until(`return !!document.querySelector('.quiet-note') && !document.querySelector('textarea[data-draft=main]')`), 'someone in a time-out sees why they can\'t write');
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
    ok(await C.until(`return !document.querySelector('.quiet-note') && !!document.querySelector('textarea[data-draft=main]')`), 'and can write again when it ends');
    await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 60 });
    ok(await C.until(`return document.querySelector('.slow-tag')?.textContent.includes('1 min')`), 'slow mode shows in the channel head');
    // report from the app
    await C.eval(`window.ask = async () => ({ r: 'spam' }); document.querySelector('.msg [data-act=report-msg]').click(); return true;`);
    ok(await waitEvent(bob, (e) => e.t === 'report' && Date.now()) && (await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports.some((r) => r.reason === 'spam'), 'a message can be reported from the app');
    // profile settings
    await C.eval(`settingsDialog('profile'); return true;`);
    ok(await C.until(`return !!document.querySelector('#pf-about')`), 'Settings has a Profile tab');
    await C.eval(`${set('#pf-about', 'Changed in the app')} document.querySelector('#pf-save').click(); return true;`);
    await sleep(500);
    ok((await api(ann, 'GET', `/api/users/${cat.id}/profile`)).about === 'Changed in the app', 'about me saves from the app');
    await C.eval(`closeModal(); return true;`);
    await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 0 });
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'look at ' + SITE + '/page and `' + SITE + '/moved`' });
    ok(await P.until(`return document.querySelector('.lp-card .lp-title')?.textContent === 'Boats & More' && document.querySelectorAll('.lp-card').length === 1 && document.querySelector('.lp-card img')?.naturalWidth === 1`), 'a link shows a preview card with its picture (links in code don\'t)');
    if (process.env.DEBUG) console.log(await P.eval(`return [...document.querySelectorAll('.lp')].map((e) => e.dataset.lp + ' => ' + e.innerHTML.slice(0, 300)).join('\\n') + ' | ' + JSON.stringify([...(curAcc().previews || new Map())])`));
    await P.eval(`document.querySelector('.lp-card')?.scrollIntoView(); return true;`);
    await P.shot('preview.png');
    // voice messages (the browser's fake microphone plays a tone)
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    await P.until(`return !!document.querySelector('[data-vrec=main]')`);
    await P.eval(`document.querySelector('[data-vrec=main]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); return true;`);
    ok(await P.until(`return !!document.querySelector('.vrec-bar') && VoiceRec.rec && VoiceRec.rec.state === 'recording'`), 'holding 🎙️ records (with a level meter)');
    await sleep(2200);
    await P.eval(`document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); return true;`);
    ok(await P.until(`return !document.querySelector('.vrec-bar') && !!document.querySelector('.msg .voice-card')`, 15000), 'letting go sends a voice message');
    const vm = (await api(ann, 'GET', `/api/channels/${lobby.id}/messages`)).messages.filter((m) => m.files.some((f) => f.voice)).pop();
    const vf = vm && vm.files[0];
    ok(vf && vf.voice && vf.dur >= 1.5 && vf.dur < 4 && vf.peaks.length === 48 && vf.peaks.some((p) => p > 0.5) && /^audio\//.test(vf.type), 'it carries its length and a waveform: ' + (vf && vf.dur + ' s, ' + vf.type));
    await P.eval(`[...document.querySelectorAll('.voice-card')].pop().querySelector('[data-vplay]').click(); return true;`);
    ok(await P.until(`const a = [...document.querySelectorAll('.voice-card audio')].pop(); return a.currentTime > 0.3 && [...document.querySelectorAll('.voice-card')].pop().querySelectorAll('.vwave i.on').length > 0`), 'it plays, and the waveform fills as it goes');
    await P.shot('voice.png');
    // tap to start, then Send
    await P.eval(`document.querySelector('[data-vrec=main]').dispatchEvent(new PointerEvent('pointerdown', { bubbles: true })); document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true })); return true;`);
    await sleep(1500);
    ok(await P.eval(`return !!(VoiceRec.rec && document.querySelector('.vrec-bar'))`), 'a short tap keeps recording until Send');
    await P.eval(`document.querySelector('[data-vstop=cancel]').click(); return true;`);
    ok(await P.until(`return !VoiceRec.rec && !document.querySelector('.vrec-bar')`), 'and 🗑 throws it away');
    // stickers
    await P.until(`return !!document.querySelector('[data-act=sticker-pick]')`);
    await P.eval(`document.querySelector('[data-act=sticker-pick]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.sticker-grid [data-st]').length === 1`), 'the sticker button shows the space\'s stickers');
    await P.eval(`document.querySelector('.sticker-grid [data-st]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.msg img.sticker').length >= 2`), 'picking one sends it');
    // forward a channel message into a private conversation
    await P.eval(`[...document.querySelectorAll('.msg')].find((m) => m.textContent.includes('hello from cat')).querySelector('[data-act=forward-msg]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.fw-t').length === 3 && document.querySelector('.fw-list').textContent.includes('# lobby')`), 'Forward lists channels and conversations');
    await P.eval(`${set('#fw-q', 'Dan')} return true;`);
    await P.eval(`document.querySelector('.fw-t').click(); return true;`);
    await P.until(`return !document.querySelector('.fw-list')`, 15000);
    await P.eval(`go({ kind: 'home', convId: ${JSON.stringify(conv.id)} }); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.msg')].some((m) => m.querySelector('.fwd') && m.textContent.includes('hello from cat') && m.textContent.includes('Cat'))`, 15000), 'it arrives in the private conversation, marked as forwarded from Cat');
    // forward a voice message: into the conversation (the file is encrypted on the way)
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    await P.until(`return !!document.querySelector('.msg .voice-card')`);
    await P.eval(`[...document.querySelectorAll('.msg')].filter((m) => m.querySelector('.voice-card')).pop().querySelector('[data-act=forward-msg]').click(); return true;`);
    await P.until(`return document.querySelectorAll('.fw-t').length === 3`);
    await P.eval(`${set('#fw-q', 'Dan')} document.querySelector('.fw-t').click(); return true;`);
    await P.until(`return !document.querySelector('.fw-list')`, 15000);
    await P.eval(`go({ kind: 'home', convId: ${JSON.stringify(conv.id)} }); return true;`);
    ok(await P.until(`const a = [...document.querySelectorAll('.msg .voice-card audio')].pop(); return a && a.src.startsWith('blob:')`, 15000), 'a forwarded voice message arrives encrypted and opens');
    await P.shot('forwarded.png');

    // the Podium in the app: Ann (the owner) speaks, Cat listens with a hand up
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.ch[data-act=voice]')].some((c) => c.textContent.includes('Town hall') && c.querySelector('.ico').textContent === '🎤')`), 'a Podium shows in the channel list with 🎤');
    ok(await P.until(`const c = [...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes('Duo')); return c && c.querySelector('.vcount').textContent === '0/2'`), 'a voice channel with a limit shows how full it is (0/2)');
    await P.eval(`[...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes('Town hall')).click(); return true;`);
    ok(await P.until(`return !!document.querySelector('.stage.podium .pd-speakers .pd-person')`, 15000), 'joining shows the Podium, with Ann speaking');
    fresh(cat);
    cat.ws.send(JSON.stringify({ t: 'voice_join', room: town }));
    await sleep(600);
    cat.ws.send(JSON.stringify({ t: 'stage_hand', room: town, up: true }));
    ok(await P.until(`return [...document.querySelectorAll('.pd-person')].some((p) => p.textContent.includes('Cat') && p.querySelector('[data-act=stage-up]'))`), 'a raised hand shows under "Asking to speak" with ⬆ Speak');
    await P.shot('podium.png');
    await P.eval(`[...document.querySelectorAll('.pd-person')].find((p) => p.textContent.includes('Cat')).querySelector('[data-act=stage-up]').click(); return true;`);
    ok(!!(await waitEvent(cat, (e) => e.t === 'voice' && e.room === town && e.users.some((u) => u.user_id === cat.id && u.speaker))), '⬆ Speak brings Cat up');
    await P.eval(`document.querySelector('[data-act=stage-down]').click(); return true;`);
    ok(await P.until(`return !!document.querySelector('[data-act=stage-hand]') && Voice.call.muted && !document.querySelector('.callbar [data-act=mute]')`), 'stepping down leaves Ann listening: muted, with ✋ Raise hand');
    await P.eval(`document.querySelector('[data-act=stage-hand]').click(); return true;`);
    ok(await P.until(`return document.querySelector('[data-act=stage-hand]').textContent.includes('Lower')`), 'and her hand goes up');
    await P.shot('podium-listening.png');
    cat.ws.send(JSON.stringify({ t: 'voice_leave' }));
    // the sound pad in a call
    await P.eval(`[...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes('Duo')).click(); return true;`);
    ok(await P.until(`return Voice.call && Voice.call.room === ${JSON.stringify(duo)} && !!document.querySelector('[data-act=sound-pad]')`, 15000), 'a call has 🔉 Sounds when the space has some');
    await P.eval(`document.querySelector('[data-act=sound-pad]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.pad-grid [data-snd]').length === 1`), 'it shows the sound pad');
    await sleep(3100);
    await P.eval(`document.querySelector('.pad-grid [data-snd]').click(); return true;`);
    ok(await P.until(`return window.lastPadSound && window.lastPadSound.name === 'Horn'`), 'playing one plays it for everyone in the call, Ann too');
    await P.shot('soundpad.png');
    await P.eval(`closeMenu(); leaveCall(); return true;`);

    // signing in with two-step sign-in on
    const dset = await api(dan, 'POST', '/api/me/two-step');
    await api(dan, 'POST', '/api/me/two-step/confirm', { code: totp(dset.secret) });
    const D = await openBrowser('dan', 9393);
    await D.go(HOST + '/');
    await D.until(`return !!document.querySelector('#au-name')`);
    await D.eval(click('[data-mode=in]'));
    await D.eval(`${set('#au-name', 'dan')} ${set('#au-pw', 'pass dan')} ${click('#au-go')}`);
    ok(await D.until(`return !!document.querySelector('#au-code') && !accounts.length`), 'after the right password the sign-in screen asks for the code');
    await D.shot('two-step.png');
    await D.eval(`${set('#au-code', '000000')} ${click('#au-go')}`);
    ok(await D.until(`return /doesn't match/.test(document.querySelector('#au-err').textContent)`), 'a wrong code says so');
    const dcode = totp(dset.secret, Date.now() + 30000);
    await D.eval(`${set('#au-code', dcode)} ${click('#au-go')}`);
    ok(await D.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'the right code signs in');
    await D.eval(`settingsDialog('account'); return true;`);
    ok(await D.until(`return [...document.querySelectorAll('[data-acc-two]')].some((b) => /: on/.test(b.textContent))`), 'Settings shows two-step sign-in is on');
    await D.eval(`document.querySelector('[data-acc-two]').click(); return true;`);
    ok(await D.until(`return /recovery code/.test(document.querySelector('.modal').textContent)`), 'and how many recovery codes are left');
    ok(!D.errors.length, 'no script errors while signing in' + (D.errors.length ? ': ' + D.errors.join(' / ') : ''));
    const B = await openBrowser('bob', 9394);
    ok(await signIn(B, 'bob'), 'Bob signs in');
    await B.eval(`twoStepDialog(curAcc()); return true;`);
    ok(await B.until(`return document.querySelectorAll('.qr svg path').length === 1 && document.querySelector('.qr svg').getBoundingClientRect().width >= 190`), 'turning it on shows a QR code drawn by the app');
    await B.shot('two-step-setup.png');
    ok(!P.errors.length && !C.errors.length, 'no script errors' + (P.errors.length + C.errors.length ? ': ' + [...P.errors, ...C.errors].join(' / ') : ''));
  }
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) p.kill();
  site.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
