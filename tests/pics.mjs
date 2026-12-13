// Profile pictures: choose one in Settings > Profile and everyone sees it in the round icons (live, and after
// a reload); go back to your initials. Also the small "update available" note on the left bar.
// Usage: node tests/pics.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18799, HOST = `http://127.0.0.1:${PORT}`;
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
// the next file picker gets this picture: an 800 x 600 PNG drawn in the page
const givePicture = (p) => p.eval(`const cv = document.createElement('canvas'); cv.width = 800; cv.height = 600; const g = cv.getContext('2d'); g.fillStyle = '#d33'; g.fillRect(0, 0, 800, 600); g.fillStyle = '#3d3'; g.fillRect(250, 150, 300, 300);
  const blob = await new Promise(r => cv.toBlob(r, 'image/png')); window.__file = new File([blob], 'me.png', { type: 'image/png' });
  HTMLInputElement.prototype.click = function () { if (this.type === 'file') { const dt = new DataTransfer(); dt.items.add(window.__file); this.files = dt.files; this.dispatchEvent(new Event('change')); } };
  return 1`);
const picShown = (p, uid, sel = '') => `return [...document.querySelectorAll('${sel} .avatar[data-pic$="|${uid}"]')].length > 0 && [...document.querySelectorAll('${sel} .avatar[data-pic$="|${uid}"]')].every(a => a.classList.contains('has-pic') && /url\\(/.test(a.style.backgroundImage))`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9381), B = await openBrowser('bob', 9382);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Raid Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const ch = sp.channels.find((c) => c.kind === 'text').id, vc = sp.channels.find((c) => c.kind === 'voice').id;
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await B.until(`return accounts[0].state.spaces.length === 1`);
  for (const p of [A, B]) await p.eval(`closeModal(); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await post(A, 'Hello from Ann');
  const annId = await A.eval(`return accounts[0].state.user.id`);
  ok(await B.until(`return !!document.querySelector('.msg .avatar[data-pic$="|${annId}"]')`), 'Bob sees Ann\u2019s message, with her initials');
  ok(await B.eval(`return !document.querySelector('.avatar[data-pic$="|${annId}"]').classList.contains('has-pic')`), 'no picture yet');

  console.log('Ann chooses a profile picture');
  await givePicture(A);
  await A.eval(`settingsDialog('profile'); return 1`);
  ok(await A.until(`return !!document.querySelector('#pf-face')`), 'Settings \u2192 Profile has "Choose a picture"');
  await A.eval(click('#pf-face'));
  ok(await A.until(`return !!accounts[0].state.pic`, 10000), 'the picture is saved');
  const size = await A.eval(`const b = await createImageBitmap(await (await fetch(accounts[0].url + accounts[0].state.pic)).blob()); return b.width + 'x' + b.height`);
  ok(size === '512x512', `cut square and made smaller (${size})`);
  ok(await A.until(picShown(A, annId, '.pf-preview')), 'her preview shows it');
  ok(await A.until(`return !!document.querySelector('#pf-face-x')`), 'with "Use my initials" to go back');
  await A.eval(`closeModal(); return 1`);
  ok(await A.until(picShown(A, annId, '.msg')), 'her own messages show it');
  ok(await B.until(picShown(B, annId, '.msg'), 6000), 'Bob sees it on her message at once, without reloading');
  ok(await B.until(picShown(B, annId, '#right'), 6000), 'and in the member list');
  await B.eval(`profileCard(accounts[0], ${annId}, ${sp.id}); return 1`);
  ok(await B.until(picShown(B, annId, '.profile'), 6000), 'and on her profile card');
  await B.eval(`closeModal(); return 1`);
  for (const p of [A, B]) await p.eval(click(`.ch[data-act=voice][data-id="${vc}"]`));
  ok(await B.until(picShown(B, annId, '.voice-users'), 10000), 'and under the voice channel');
  ok(await B.until(picShown(B, annId, '.vtile'), 10000), 'and on her tile in the call');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);
  await B.go(HOST + '/'); await B.until(`return accounts[0] && accounts[0].state`, 15000);
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  ok(await B.until(picShown(B, annId, '.msg'), 8000), 'after a reload Bob still sees it');
  await B.shot('pic.png');

  console.log('back to initials');
  await A.eval(`settingsDialog('profile'); return 1`);
  await A.until(`return !!document.querySelector('#pf-face-x')`);
  await A.eval(click('#pf-face-x'));
  ok(await A.until(`return accounts[0].state.pic === ''`), 'Ann goes back to her initials');
  ok(await B.until(`return document.querySelector('.msg .avatar[data-pic$="|${annId}"]') && !document.querySelector('.msg .avatar[data-pic$="|${annId}"]').classList.contains('has-pic')`, 6000), 'Bob sees her initials again at once');
  await A.eval(`closeModal(); return 1`);

  console.log('the host');
  ok((await fetch(HOST + '/api/pics?ids=1')).status === 401, 'only signed-in people can look pictures up');
  ok(await A.eval(`try { await accounts[0].api('PATCH', '/api/me', { pic: 'https://elsewhere.example/x.png' }); return false; } catch (e) { return true; }`), 'a picture from somewhere else is refused');

  console.log('update note');
  ok(await A.eval(`return !document.querySelector('.upd-note')`), 'no update note when there\u2019s nothing new');
  await A.eval(`window.commsUpdate('9.9.9'); return 1`);
  ok(await A.until(`const b = document.querySelector('.rail .upd-note'); return b && /9\\.9\\.9/.test(b.textContent) && /available/.test(b.title)`), 'when there is one, a small note shows on the left bar');
  ok(await A.eval(`return !document.querySelector('.modal') && ![...document.querySelectorAll('.toast')].some(t => /9\\.9\\.9|available/.test(t.textContent))`), 'and nothing pops up');
  await A.shot('update-note.png');
  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
