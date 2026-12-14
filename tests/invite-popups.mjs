// Invitation pop-ups: a friend request, a space invitation and a call can be answered right on the
// pop-up (Accept/Join or Decline), clicking its text opens where it waits, and a pop-up for an
// invitation answered somewhere else goes away.
// Usage: node tests/invite-popups.mjs <comms binary> <scratch folder> [browser exe]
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
const toastBtn = (p, text, label) => p.eval(`const t = [...document.querySelectorAll('.toast')].find(t => t.textContent.includes(${JSON.stringify(text)})); const b = t && [...t.querySelectorAll('button')].find(b => b.textContent === ${JSON.stringify(label)}); if (b) b.click(); return !!b`);
const toastText = (p, text) => p.eval(`const t = [...document.querySelectorAll('.toast')].find(t => t.textContent.includes(${JSON.stringify(text)})); if (t) t.firstChild.click(); return !!t`);
const hasToast = (p, text) => p.eval(`return [...document.querySelectorAll('.toast')].some(t => t.textContent.includes(${JSON.stringify(text)}))`);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const B = await openBrowser('bob', 9372);
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  const bobId = await B.eval(`return accounts[0].state.user.id`);
  const [cara, dan, eve, finn] = [await apiUser('cara'), await apiUser('dan'), await apiUser('eve'), await apiUser('finn')];
  const friendOf = (name) => B.eval(`return (accounts[0].state.friends || []).find(f => f.name === ${JSON.stringify(name)})?.state || ''`);

  console.log('friend requests');
  await api(cara, 'POST', '/api/friends', { name: 'bob' });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Cara wants to be your friend/.test(t.textContent) && /Accept/.test(t.textContent) && /Decline/.test(t.textContent))`, 5000), 'a friend request pop-up has Accept and Decline');
  await B.shot('popup-friend.png');
  ok(await toastBtn(B, 'Cara wants', 'Accept'), 'Bob clicks Accept on the pop-up');
  ok(await B.until(`return (accounts[0].state.friends || []).some(f => f.name === 'cara' && f.state === 'yes')`, 5000), 'and Cara is his friend');
  ok(!(await hasToast(B, 'Cara wants')), 'and the pop-up is gone');

  await api(dan, 'POST', '/api/friends', { name: 'bob' });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Dan wants/.test(t.textContent))`, 5000), 'Dan sends a request');
  ok(await toastBtn(B, 'Dan wants', 'Decline'), 'Bob clicks Decline on the pop-up');
  ok(await B.until(`return !(accounts[0].state.friends || []).some(f => f.name === 'dan')`, 5000), 'and the request is gone');
  ok((await api(dan, 'GET', '/api/friends')).friends.every((f) => f.name !== 'bob'), 'Dan is not his friend');

  await api(eve, 'POST', '/api/friends', { name: 'bob' });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Eve wants/.test(t.textContent))`, 5000), 'Eve sends a request');
  await B.eval(`go({ kind: 'home', convId: null, friends: false }); return 1`);
  ok(await toastText(B, 'Eve wants'), 'Bob clicks the pop-up\'s text');
  ok(await B.until(`return view.friends && view.friendsTab === 'requests' && !!document.querySelector('[data-act=friend-accept][data-name=eve]')`, 5000), 'it opens Friends → Requests, where Eve\'s request waits as before');
  ok(await friendOf('eve') === 'in', 'still unanswered');

  await api(finn, 'POST', '/api/friends', { name: 'bob' });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Finn wants/.test(t.textContent))`, 5000), 'Finn sends a request');
  await B.eval(`addFriend(accounts[0], 'finn'); return 1`);
  ok(await B.until(`return !document.querySelector('.toast[data-key^="friend:"]') || ![...document.querySelectorAll('.toast')].some(t => /Finn wants/.test(t.textContent))`, 5000), 'accepting on the Friends page takes the pop-up away');

  console.log('space invitations');
  const sp1 = await api(dan, 'POST', '/api/spaces', { name: 'Dan Club' });
  await api(dan, 'POST', `/api/spaces/${sp1.id}/add-person`, { user_id: bobId });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Dan invited you to Dan Club/.test(t.textContent) && /Join/.test(t.textContent) && /Decline/.test(t.textContent))`, 5000), 'a space invitation pop-up has Join and Decline');
  ok(await B.until(`return (accounts[0].state.space_invites || []).length === 1`, 5000) && await B.eval(`return !!document.querySelector('[data-act=space-invite]')`), 'the invitation is also on the left bar, as before');
  await B.shot('popup-space.png');
  ok(await toastBtn(B, 'Dan Club', 'Join'), 'Bob clicks Join on the pop-up');
  ok(await B.until(`return accounts[0].state.spaces.some(s => s.name === 'Dan Club') && view.kind === 'space' && view.spaceId === ${sp1.id}`, 5000), 'he is in Dan Club, and it is open');
  ok(await B.until(`return !document.querySelector('[data-act=space-invite]')`, 3000), 'and the left bar\'s invitation is gone');

  const sp2 = await api(dan, 'POST', '/api/spaces', { name: 'Dan Two' });
  await api(dan, 'POST', `/api/spaces/${sp2.id}/add-person`, { user_id: bobId });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Dan Two/.test(t.textContent))`, 5000), 'a second invitation');
  ok(await toastBtn(B, 'Dan Two', 'Decline'), 'Bob clicks Decline');
  ok(await B.until(`return (accounts[0].state.space_invites || []).length === 0 && !accounts[0].state.spaces.some(s => s.name === 'Dan Two')`, 5000), 'the invitation is gone and he did not join');

  const sp3 = await api(dan, 'POST', '/api/spaces', { name: 'Dan Three' });
  await api(dan, 'POST', `/api/spaces/${sp3.id}/add-person`, { user_id: bobId });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Dan Three/.test(t.textContent))`, 5000) && await B.until(`return (accounts[0].state.space_invites || []).length === 1`, 5000), 'a third invitation');
  ok(await toastText(B, 'Dan Three'), 'Bob clicks the pop-up\'s text');
  ok(await B.until(`return /Dan Three/.test(document.querySelector('.modal')?.textContent || '')`, 5000), 'it opens the invitation card, as clicking it on the left bar does');
  await B.eval(`joinInvite(accounts[0], ${sp3.id}); return 1`);
  ok(await B.until(`return accounts[0].state.spaces.some(s => s.name === 'Dan Three')`, 5000), 'he joins from the card');

  const sp4 = await api(dan, 'POST', '/api/spaces', { name: 'Dan Four' });
  await api(dan, 'POST', `/api/spaces/${sp4.id}/add-person`, { user_id: bobId });
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Dan Four/.test(t.textContent))`, 5000), 'a fourth invitation');
  await api({ token: await B.eval(`return accounts[0].token`) }, 'DELETE', '/api/space-invites/' + sp4.id);
  ok(await B.until(`return ![...document.querySelectorAll('.toast')].some(t => /Dan Four/.test(t.textContent))`, 5000), 'declined on another device: the pop-up goes away');

  console.log('older hosts');
  await B.eval(`socialEvent(accounts[0], { t: 'space_invites', from: 'Dan', space: 'Old Host Space' }); return 1`);
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /Old Host Space/.test(t.textContent) && /Join/.test(t.textContent))`, 3000), 'a host that sends no space id still gets the buttons');

  await B.shot('invite-popups.png');
  ok(B.errors.length === 0, 'bob: no script errors' + (B.errors.length ? ' — ' + B.errors.join(' | ') : ''));
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
