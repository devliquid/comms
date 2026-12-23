// Friends and inviting people: requests reach the other person, Friends → Online lists everyone on
// the host, and right-clicking a space invites friends (straight in) or people online (an invitation).
// Usage: node tests/friends.mjs <comms binary> <scratch folder> [browser exe]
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
const ok = (c, what, why) => { console.log((c ? '  ok   ' : '  FAIL ') + what + (!c && why ? '  [' + String(why).replace(/\n/g, ' / ') + ']' : '')); if (!c) failed++; };
const procs = [];
const PORT = 18796, HOST = `http://127.0.0.1:${PORT}`;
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

const toasts = (p) => p.eval(`return [...document.querySelectorAll('.toast')].map(t => t.textContent).join(' | ')`);
const menuItem = (p, label) => p.eval(`const b = [...document.querySelectorAll('#menu button')].find(b => b.textContent.includes(${JSON.stringify(label)})); if (b) b.click(); return !!b`);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9361), B = await openBrowser('bob', 9362);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  const cara = await apiUser('cara'); // Cara is on too (connected), but not a friend of anyone
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; return 1`);
  const bobId = await B.eval(`return accounts[0].state.user.id`);

  console.log('Friends → Online');
  await A.eval(`go({ kind: 'home' }); return 1`); await A.eval(click('[data-act=friends]'));
  await A.eval(click('[data-act=friends-tab][data-tab=online]'));
  ok(await A.until(`return [...document.querySelectorAll('.online-person b')].map(b => b.textContent).sort().join() === 'Bob,Cara'`, 8000), 'Online lists everyone on the host who is on, though they are not friends (Bob and Cara)');
  ok(await A.eval(`return [...document.querySelectorAll('.online-person')].every(r => /Add friend/.test(r.textContent))`), 'each with an Add friend button');

  console.log('friend requests');
  await A.eval(`[...document.querySelectorAll('.online-person')].find(r => r.textContent.includes('Bob')).querySelector('[data-act=friend-accept]').click(); return 1`);
  ok(await A.until(`return /Friend request sent/.test([...document.querySelectorAll('.toast')].map(t => t.textContent).join())`, 5000), 'Ann clicks Add friend on Bob: "Friend request sent"');
  ok(await A.until(`return [...document.querySelectorAll('.online-person')].find(r => r.textContent.includes('Bob'))?.textContent.includes('Request sent')`, 5000), 'and his row says Request sent');
  ok(await B.until(`return accounts[0].state.friends.some(f => f.name === 'ann' && f.state === 'in')`, 5000), 'Bob receives the request');
  ok(await B.until(`return /Ann wants to be your friend/.test([...document.querySelectorAll('.toast')].map(t => t.textContent).join())`, 5000), 'and is told: "Ann wants to be your friend"');
  await B.eval(`go({ kind: 'home' }); return 1`); await B.eval(click('[data-act=friends]')); await B.eval(click('[data-act=friends-tab][data-tab=requests]'));
  ok(await B.until(`return !!document.querySelector('[data-act=friend-accept][data-name=ann]')`), 'it is in his Requests, with Accept');
  await B.eval(click('[data-act=friend-accept][data-name=ann]'));
  ok(await A.until(`return accounts[0].state.friends.some(f => f.name === 'bob' && f.state === 'yes')`, 5000) && await B.until(`return accounts[0].state.friends.some(f => f.name === 'ann' && f.state === 'yes')`, 5000), 'Bob accepts: they are friends on both sides');

  console.log('right-click a space → Invite people…');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Game Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await A.eval(`closeModal(); const t = document.querySelector('.rail .tile[data-act=space][data-id="${sp.id}"]'); const r = t.getBoundingClientRect(); t.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 10, clientY: r.top + 10 })); return 1`);
  ok(await menuItem(A, 'Invite people'), 'right-clicking the space on the left bar shows Invite people…');
  ok(await A.until(`const h = [...document.querySelectorAll('.invite-people .online-head')].map(x => x.textContent); const rows = [...document.querySelectorAll('.invite-people .friend')].map(r => r.querySelector('b').textContent + ':' + r.querySelector('[data-add]')?.textContent); return /Your friends/.test(h[0]) && /Online/.test(h[1]) && rows.join() === 'Bob:Add,Cara:Invite'`, 8000), 'it lists her friends first (Bob: Add), then people online (Cara: Invite)', await A.eval(`return (document.querySelector('.invite-people') || document.querySelector('#modal-layer')).innerText.slice(0, 400)`));
  await A.shot('invite-people.png');
  ok(await A.eval(`return /Friend · online/.test([...document.querySelectorAll('.invite-people .friend')].find(r => r.textContent.includes('Bob')).textContent)`), 'and shows Bob as online, though he became her friend after she opened comms');
  await A.eval(`document.querySelector('.invite-people [data-add="${bobId}"]').click(); return 1`);
  ok(await B.until(`return accounts[0].state.spaces.some(s => s.name === 'Game Night') && !!document.querySelector('.rail .tile[data-act=space][data-id="${sp.id}"]')`, 8000), 'Ann adds Bob: Game Night pops up on his left bar');
  ok(await A.until(`return /Added ✓/.test(document.querySelector('.invite-people').textContent)`, 4000), 'and her list says Added ✓');
  await B.go(HOST + '/');
  ok(await B.until(`return !!document.querySelector('.rail .tile[data-act=space][data-id="${sp.id}"]')`, 15000), 'it stays: after Bob reopens comms, Game Night is still on his left bar');
  const caraId = cara.id;
  await A.eval(`document.querySelector('.invite-people [data-add="${caraId}"]').click(); return 1`);
  ok(await A.until(`return /Invited ✓/.test(document.querySelector('.invite-people').textContent)`, 4000), 'Ann invites Cara (not a friend): Invited ✓');
  const inv = (await api(cara, 'GET', '/api/space-invites')).invites;
  ok(inv.length === 1 && inv[0].name === 'Game Night' && inv[0].from.display === 'Ann', 'Cara has the invitation waiting (shown on her left bar until she answers)');
  ok(cara.events.some((e) => e.t === 'space_invites' && e.from === 'Ann'), 'and is told at once');
  await api(cara, 'POST', `/api/space-invites/${sp.id}/accept`);
  ok((await api(cara, 'GET', '/api/state')).spaces.some((s) => s.id === sp.id), 'she joins with one click and is in the space');
  ok((await api(cara, 'GET', '/api/space-invites')).invites.length === 0, 'and the invitation is gone');
  await A.eval(`closeModal(); return 1`);

  console.log('an invitation shows on the left bar');
  const dan = await apiUser('dan');
  await api(dan, 'POST', '/api/spaces', { name: 'Dan Den' }).then(async (s) => api(dan, 'POST', `/api/spaces/${s.id}/add-person`, { user_id: bobId }));
  ok(await B.until(`return !!document.querySelector('.rail .tile.invite')`, 8000), 'Bob gets a space invitation from Dan: a dashed tile appears on his left bar');
  await B.eval(click('.rail .tile.invite'));
  ok(await B.until(`return /Join Dan Den\\?/.test(document.querySelector('#modal-layer').textContent)`, 4000), 'clicking it asks to join');
  await B.eval(`[...document.querySelectorAll('#modal-layer button')].find(b => b.textContent === 'Join').click(); return 1`);
  ok(await B.until(`return accounts[0].state.spaces.some(s => s.name === 'Dan Den') && !document.querySelector('.rail .tile.invite')`, 8000), 'Join: Dan Den is on his left bar for good');

  console.log('friends coming online');
  await A.eval(`closeModal(); go({ kind: 'home' }); return 1`); await A.eval(click('[data-act=friends]')); await A.eval(click('[data-act=friends-tab][data-tab=online]'));
  ok(await A.until(`return [...document.querySelectorAll('.friend:not(.online-person) b')].some(b => b.textContent === 'Bob')`, 5000), 'Friends → Online shows Bob under Friends');
  await B.go('about:blank');
  ok(await A.until(`return ![...document.querySelectorAll('.friend:not(.online-person) b')].some(b => b.textContent === 'Bob')`, 8000), 'when Bob closes comms he leaves the list by himself');
  await B.eval(`setTimeout(() => history.back(), 50); return 1`); // the browser's Back button
  ok(await A.until(`return [...document.querySelectorAll('.friend:not(.online-person) b')].some(b => b.textContent === 'Bob')`, 15000), 'and when he comes back he shows up again, without Ann reloading');
  await B.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 15000);

  console.log('privacy');
  await api(cara, 'PATCH', '/api/me', { listed: false });
  const online = (await api({ token: await A.eval(`return accounts[0].token`) }, 'GET', '/api/people/online')).people.map((p) => p.name);
  ok(!online.includes('cara') && online.includes('bob'), 'someone who turns off "Show me in Online" is left out of the list');
  await B.eval(`settingsDialog('privacy'); return 1`);
  ok(await B.until(`return !!document.querySelector('[data-listed="0"]')`), 'Settings → Privacy has the "Show me in Online" switch');

  console.log('older hosts');
  const msg = await A.eval(`try { await accounts[0].api('GET', '/api/not-there-yet'); return 'no error'; } catch (e) { return e.message; }`);
  ok(/runs comms .*doesn't have this yet/.test(msg), 'a feature the host doesn\'t have says the host needs updating, not "Not Found"');

  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
