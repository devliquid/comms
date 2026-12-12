// Game servers: status from stand-in Minecraft and Steam-query servers, the admin console over
// RCON and telnet, who may do what, and the private-address rule. Usage: node tests/games.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import net from 'node:net';
import dgram from 'node:dgram';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18801, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0', '--allow-private-game-servers'], { stdio: 'ignore' }));
procs.push(spawn(bin, ['serve', '--port', String(PORT + 1), '--host', `127.0.0.1:${PORT + 1}`, '--data', path.join(scratch, 'public'), '--stun-port', '0'], { stdio: 'ignore' }));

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
const key = (sel, k) => `document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }));`;
async function signUp(p, name, pw) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('[data-mode=up]')`);
  await p.eval(click('[data-mode=up]'));
  await p.eval(`${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}
const post = (p, text, extra = '') => p.eval(`${set('textarea[data-draft=main]', text)} ${extra} await send('main'); return true;`);


// ---- stand-in game servers ----
const varint = (n) => { const o = []; do { let b = n & 0x7f; n >>>= 7; if (n) b |= 0x80; o.push(b); } while (n); return Buffer.from(o); };
const mc = net.createServer((sock) => {
  sock.once('data', () => {
    const json = Buffer.from(JSON.stringify({ version: { name: '1.21.4' }, players: { max: 20, online: 3, sample: [{ name: 'Steve' }, { name: '§aAlex' }, { name: 'Notch' }] }, description: { text: 'Survival ', extra: [{ text: '§6World' }] } }));
    const body = Buffer.concat([varint(0), varint(json.length), json]);
    sock.write(Buffer.concat([varint(body.length), body]));
  });
  sock.on('error', () => {});
});
await new Promise((r) => mc.listen(25700, '127.0.0.1', r));
const a2s = dgram.createSocket('udp4');
const CH = Buffer.from([1, 2, 3, 4]);
a2s.on('message', (msg, from) => {
  const send = (b) => a2s.send(b, from.port, from.address);
  const hdr = Buffer.from([0xff, 0xff, 0xff, 0xff]);
  if (msg[4] === 0x54) {
    if (msg.length < 29 || !msg.subarray(25, 29).equals(CH)) { send(Buffer.concat([hdr, Buffer.from([0x41]), CH])); return; } // challenge first, like newer servers
    const str = (s) => Buffer.concat([Buffer.from(s), Buffer.from([0])]);
    send(Buffer.concat([hdr, Buffer.from([0x49, 17]), str('Viking Hall'), str('Meadows'), str('valheim'), str('Valheim'), Buffer.from([0, 0, 4, 10, 1, 0x64, 0x77, 1, 0]), str('0.219.16')]));
  } else if (msg[4] === 0x55) {
    if (!msg.subarray(5, 9).equals(CH)) { send(Buffer.concat([hdr, Buffer.from([0x41]), CH])); return; }
    const p = (i, n) => { const b = Buffer.alloc(9); b.writeInt32LE(5 * i, 0); b.writeFloatLE(60.5, 4); return Buffer.concat([Buffer.from([i]), Buffer.from(n), Buffer.from([0]), b.subarray(0, 8)]); };
    send(Buffer.concat([hdr, Buffer.from([0x44, 3]), p(0, 'Freya'), p(1, 'Odin'), p(2, 'Loki')]));
  }
});
await new Promise((r) => a2s.bind(27500, '127.0.0.1', r));
const rconLog = [];
const rcon = net.createServer((sock) => {
  let buf = Buffer.alloc(0), authed = false;
  const pkt = (id, type, body) => { const b = Buffer.from(body); const o = Buffer.alloc(14 + b.length); o.writeInt32LE(10 + b.length, 0); o.writeInt32LE(id, 4); o.writeInt32LE(type, 8); b.copy(o, 12); sock.write(o); };
  sock.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 4 && buf.length >= 4 + buf.readInt32LE(0)) {
      const len = buf.readInt32LE(0), id = buf.readInt32LE(4), type = buf.readInt32LE(8), body = buf.subarray(12, 4 + len - 2).toString();
      buf = buf.subarray(4 + len);
      if (type === 3) { authed = body === 'creeper'; pkt(id, 0, ''); pkt(authed ? id : -1, 2, ''); }
      else if (type === 2 && authed) { rconLog.push(body); pkt(id, 0, body === 'list' ? 'There are 3 of a max of 20 players online: Steve, Alex, Notch' : 'Ran: ' + body); }
      else if (type === 0) pkt(id, 0, '');
    }
  });
  sock.on('error', () => {});
});
await new Promise((r) => rcon.listen(25701, '127.0.0.1', r));
const telnet = net.createServer((sock) => {
  let stage = 0;
  sock.write('*** Connected with 7DTD server.\r\nPlease enter password:\r\n');
  sock.on('data', (d) => {
    for (const line of d.toString().split(/\r?\n/).filter(Boolean)) {
      if (stage === 0) { if (line === 'zombies') { stage = 1; sock.write('Logon successful.\r\n'); } else { sock.write('Password incorrect, please enter password:\r\n'); } }
      else if (line === 'exit') sock.end();
      else sock.write(line === 'lp' ? 'Total of 2 in the game\r\n0. id=171, Sam\r\n1. id=172, Ria\r\n' : 'Executing command \'' + line + '\'\r\n');
    }
  });
  sock.on('error', () => {});
});
await new Promise((r) => telnet.listen(25702, '127.0.0.1', r));

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9341);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  await A.eval(`window.confirm = () => true; return 1`);
  const bob = await apiUser('bob');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Gamers')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await api(bob, 'POST', '/api/spaces/join', { code: sp.invite });

  console.log('servers tab');
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, tab: 'servers' }); return 1`);
  ok(await A.until(`return document.querySelector('.main .empty h2')?.textContent.includes('No servers')`), 'the Servers tab starts empty with an Add button for the owner');
  await A.eval(click('.main-head [data-act=server-add]'));
  await A.until(`return !!document.querySelector('#gs-game')`);
  ok(await A.eval(`return document.querySelector('#gs-port').value === '25565' && document.querySelector('#gs-con').value === 'rcon'`), 'Minecraft is filled in with its usual ports');
  await A.eval(`${set('#gs-name', 'Survival')} ${set('#gs-addr', '127.0.0.1')} ${set('#gs-port', '25700')} ${set('#gs-cport', '25701')} ${set('#gs-cpw', 'creeper')} ${click('#gs-save')} return 1`);
  ok(await A.until(`const c = document.querySelector('.gsrv'); return c && c.classList.contains('up') && c.textContent.includes('3') && c.textContent.includes('20')`), 'the Minecraft server shows online with 3 / 20 players');
  ok(await A.eval(`const c = document.querySelector('.gsrv'); return c.textContent.includes('Survival World') && c.textContent.includes('v1.21.4') && c.querySelector('.gnames').textContent.includes('Alex') && !c.textContent.includes('§')`), 'with its message, version and player names (colour codes removed)');
  await A.eval(click('.main-head [data-act=server-add]'));
  await A.until(`return !!document.querySelector('#gs-game')`);
  await A.eval(`${set('#gs-game', 'valheim')} ${set('#gs-name', 'Viking world')} ${set('#gs-addr', 'localhost')} ${set('#gs-port', '27499')} ${set('#gs-qport', '27500')} ${click('#gs-save')} return 1`);
  ok(await A.until(`const c = [...document.querySelectorAll('.gsrv')].find(x => x.textContent.includes('Viking world')); return c && c.classList.contains('up') && c.textContent.includes('Meadows') && c.querySelector('.gnames')?.textContent.includes('Odin')`), 'the Steam-query server (after its challenge) shows the map and player names');
  ok(await A.eval(`const c = [...document.querySelectorAll('.gsrv')].find(x => x.textContent.includes('Viking world')); return c.textContent.includes('🔒') && c.querySelector('.gplayers').textContent.replace(/ +/g, ' ').includes('3 / 10') && c.textContent.includes('+1 bots')`), 'with players, bots and the password lock');
  const sdtd = await A.eval(`return (await accounts[0].api('POST', '/api/spaces/${sp.id}/servers', { name: 'Horde', game: 'sdtd', query: 'steam', address: '127.0.0.1', port: 26999, query_port: 26998, console: 'telnet', console_port: 25702, console_password: 'zombies' })).id`);
  ok(await A.until(`const c = document.querySelector('.gsrv[data-gid="${sdtd}"]'); return c && c.classList.contains('down') && c.querySelector('.gdown')`), 'a server that doesn\'t answer shows Offline');
  ok(await A.eval(`return document.querySelectorAll('.side .ch[data-act=server-jump]').length === 3`), 'the side list shows the three servers');

  await A.shot('servers.png');
  console.log('console');
  const mcId = await A.eval(`return accounts[0].servers.get(${sp.id}).list.find(g => g.name === 'Survival').id`);
  await A.eval(`document.querySelector('.gsrv[data-gid="${mcId}"] [data-act=server-console]').click(); return 1`);
  await A.until(`return !!document.querySelector('#con-in')`);
  await A.eval(`document.querySelector('#con-in').value = 'list'; document.querySelector('#con-go').click(); return 1`);
  ok(await A.until(`return document.querySelector('#con-out .res')?.textContent.includes('Steve, Alex, Notch')`), 'RCON: "list" comes back from the Minecraft console');
  await A.eval(`document.querySelector('#con-in').value = 'say hello'; document.querySelector('#con-go').click(); return 1`);
  ok(await A.until(`return [...document.querySelectorAll('#con-out .res')].some(r => r.textContent === 'Ran: say hello')`) && rconLog.includes('say hello'), 'and "say hello" reaches the server');
  await A.shot('console.png');
  await A.eval(`closeModal(); return 1`);
  const t = await A.eval(`return (await accounts[0].api('POST', '/api/servers/${sdtd}/console', { command: 'lp' })).output`);
  ok(t.includes('Total of 2') && t.includes('Ria'), 'telnet: the 7 Days to Die console answers "lp"');
  await A.eval(`await accounts[0].api('PATCH', '/api/servers/${sdtd}', { console_password: 'wrong' }); return 1`);
  ok((await A.eval(`try { await accounts[0].api('POST', '/api/servers/${sdtd}/console', { command: 'lp' }); return ''; } catch (e) { return e.message; }`)).includes('password is wrong'), 'a wrong console password is reported');
  await A.eval(`await accounts[0].api('PATCH', '/api/servers/${mcId}', { console_password: 'nope' }); return 1`);
  ok((await A.eval(`try { await accounts[0].api('POST', '/api/servers/${mcId}/console', { command: 'list' }); return ''; } catch (e) { return e.message; }`)).includes('password is wrong'), 'for RCON too');
  ok(await A.eval(`try { await accounts[0].api('POST', '/api/servers/${mcId}/console', { command: 'a\\nb' }); return false; } catch (e) { return true; }`), 'one command at a time');

  console.log('who may do what');
  const list = await api(bob, 'GET', `/api/spaces/${sp.id}/servers`);
  ok(list.servers.length === 3 && list.servers.every((g) => g.console_password === undefined) && list.servers.some((g) => g.console_set), 'members see the servers, never the console passwords');
  ok(await status(() => api(bob, 'POST', `/api/servers/${mcId}/console`, { command: 'op bob' })) === 403, 'members can\'t use the console');
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/servers`, { name: 'x', game: 'steam', query: 'steam', address: '1.2.3.4', port: 1, console: 'none' })) === 403, 'or add servers');
  ok(await status(() => api(bob, 'DELETE', `/api/servers/${mcId}`)) === 403, 'or remove them');
  const dan = await apiUser('dan');
  ok(await status(() => api(dan, 'GET', `/api/spaces/${sp.id}/servers`)) === 404, 'people outside the space see nothing');

  console.log('any game, and servers that are not games');
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, tab: 'servers' }); return 1`);
  await A.until(`return !!document.querySelector('.main-head [data-act=server-add]')`);
  await A.eval(click('.main-head [data-act=server-add]'));
  await A.until(`return !!document.querySelector('#gs-game')`);
  ok(await A.eval(`return document.querySelector('#gs-game').tagName === 'INPUT' && document.querySelectorAll('#gs-games option').length >= 10`), 'the game is typed in, with the known games as suggestions');
  await A.eval(`${set('#gs-game', 'Terraria')} ${set('#gs-name', 'Our Terraria')} ${set('#gs-addr', '127.0.0.1')} ${set('#gs-port', '25701')} document.querySelector('#gs-query').value = 'tcp'; ${click('#gs-save')} return 1`);
  ok(await A.until(`const c = [...document.querySelectorAll('.gsrv')].find(x => x.textContent.includes('Our Terraria')); return c && c.classList.contains('up') && c.textContent.includes('Terraria') && !c.textContent.includes('🖥') && !c.querySelector('[data-act=server-console]') && /Up/.test(c.querySelector('.gplayers')?.textContent || '')`), 'a game that is not on the list keeps its typed name, has no console, and shows Up when its port answers');
  await A.eval(click('.main-head [data-act=server-add]'));
  await A.until(`return !!document.querySelector('#gs-kind')`);
  await A.eval(`document.querySelector('#gs-kind [data-k=other]').click(); return 1`);
  ok(await A.eval(`return document.querySelector('#gs-game-box').hidden && !document.querySelector('#gs-what-box').hidden && document.querySelector('#gs-query').value === 'tcp' && [...document.querySelectorAll('.gs-gameonly')].every(e => e.hidden)`), '"Other server" hides the game, query port and console');
  await A.eval(`${set('#gs-what', 'File server')} ${set('#gs-name', 'NAS')} ${set('#gs-addr', '127.0.0.1')} ${set('#gs-port', '25702')} ${click('#gs-save')} return 1`);
  ok(await A.until(`const c = [...document.querySelectorAll('.gsrv')].find(x => x.textContent.includes('NAS')); return c && c.classList.contains('up') && c.textContent.includes('File server') && !c.querySelector('[data-act=server-console]')`), 'a server that is not a game shows Up, with what it is and no console');
  const quiet = await A.eval(`return (await accounts[0].api('POST', '/api/spaces/${sp.id}/servers', { kind: 'other', name: 'Website', game: 'Website', query: 'none', address: 'example.invalid', port: 443, console: 'none' })).id`);
  ok(await A.until(`const c = document.querySelector('.gsrv[data-gid="${quiet}"]'); return c && c.textContent.includes('Not checked') && c.querySelector('.gdot.idle')`), 'one that is never checked says so');
  ok(await A.eval(`try { await accounts[0].api('POST', '/api/spaces/${sp.id}/servers', { kind: 'other', name: 'x', game: '', query: 'tcp', address: '1.2.3.4', port: 1, console: 'rcon', console_port: 1 }); return false; } catch (e) { return /console/.test(e.message); }`), 'and a server that isn\'t a game can\'t have a console');
  await A.shot('servers-other.png');

  console.log('a public host');
  const P = `http://127.0.0.1:${PORT + 1}`;
  const reg = async (name) => { const keys = await CX.passwordKeys('pw', name); const id = await CX.newIdentity(); return (await (await fetch(P + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, display: name, auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) }) })).json()).token; };
  const tok = await reg('eve');
  const call = async (m, p, b) => { const r = await fetch(P + p, { method: m, headers: { Authorization: 'Bearer ' + tok, 'Content-Type': 'application/json' }, body: b ? JSON.stringify(b) : undefined }); return r.json(); };
  const psp = await call('POST', '/api/spaces', { name: 'Public' });
  await call('POST', `/api/spaces/${psp.id}/servers`, { name: 'Sneaky', game: 'minecraft', query: 'minecraft', address: '127.0.0.1', port: 25700, console: 'rcon', console_port: 25701, console_password: 'creeper' });
  const pl = await call('GET', `/api/spaces/${psp.id}/servers`);
  ok(!pl.servers[0].status.online && /private/.test(pl.servers[0].status.error), 'a public host won\'t reach private addresses (status)');
  const pc = await call('POST', `/api/servers/${pl.servers[0].id}/console`, { command: 'list' });
  ok(/private/.test(pc.error || ''), 'nor run console commands there');

  ok(A.errors.length === 0, 'no script errors' + (A.errors.length ? ' — ' + A.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
  mc.close(); rcon.close(); telnet.close(); a2s.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
