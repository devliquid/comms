// Right-click a person: one menu with everything (profile, message, mention, nickname, roles, copy ID,
// and for moderators mute / deafen / move / disconnect in voice). Moderators can also drag someone onto
// another voice channel. Usage: node tests/voicemod.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18797, HOST = `http://127.0.0.1:${PORT}`;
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
const menuItems = (p) => p.eval(`return [...document.querySelectorAll('#menu button')].map(b => b.textContent)`);
const pick = (p, re) => p.eval(`const b = [...document.querySelectorAll('#menu button')].find(b => ${re}.test(b.textContent)); if (!b) return false; b.click(); return true;`);
const rightClick = (p, sel) => p.eval(`const el = document.querySelector(${JSON.stringify(sel)}); if (!el) return false; const r = el.getBoundingClientRect(); el.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: r.left + 5, clientY: r.top + 5 })); await new Promise(r => setTimeout(r, 400)); return !!document.querySelector('#menu');`);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9361), B = await openBrowser('bob', 9362);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; window.__copied = []; navigator.clipboard.writeText = async (t) => { window.__copied.push(t); }; return 1`);
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Raid Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  let sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await A.eval(`await accounts[0].api('POST', '/api/spaces/${sp.id}/channels', { name: 'Lounge', kind: 'voice' }); return 1`);
  await A.until(`return accounts[0].state.spaces[0].channels.filter(c => c.kind === 'voice').length === 2`);
  sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const ch1 = sp.channels.find((c) => c.kind === 'text').id;
  const [v1, v2] = sp.channels.filter((c) => c.kind === 'voice').map((c) => c.id);
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await B.until(`return accounts[0].state.spaces.length === 1`);
  for (const p of [A, B]) await p.eval(`closeModal(); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch1} }); return 1`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await B.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await post(B, 'Hi from Bob');
  ok(await A.until(`return !!document.querySelector('.msg [data-act=profile][data-uid="' + accounts[0].space(${sp.id}).members.find(m => m.name === 'bob').id + '"]')`), 'Ann sees Bob\u2019s message');
  for (const p of [A, B]) await p.eval(click(`.ch[data-act=voice][data-id="${v1}"]`));
  ok(await A.until(`return Voice.call && [...Voice.call.peers.values()].some(p => p.pc.connectionState === 'connected')`, 20000), 'Ann and Bob are in a call');
  const bobId = await B.eval(`return accounts[0].state.user.id`);
  const bobRow = `.ch[data-id="${v1}"] + .voice-users .vu[data-uid="${bobId}"], .vu[data-uid="${bobId}"]`;
  await A.until(`return !!document.querySelector('.vu[data-uid="${bobId}"]')`);

  console.log('the owner right-clicks Bob in the voice channel');
  ok(await rightClick(A, `.vu[data-uid="${bobId}"]`), 'a menu opens');
  let items = await menuItems(A);
  for (const want of [/Profile/, /Message privately/, /Mention/, /Nickname/, /Add friend/, /Block/, /Mute for everyone/, /Deafen/, /Move to another talk room/, /Disconnect/, /Time-out/, /Make moderator/, /Remove from the group/, /Ban from the group/, /Copy user ID/, /Copy name/])
    ok(items.some((t) => want.test(t)), 'it has ' + want.source.replace(/\\/g, ''));
  ok(await A.eval(`return !!document.querySelector('#menu input[type=range]')`), 'and Bob\u2019s volume slider, since he is in her call');
  ok(await A.eval(`return document.querySelectorAll('#menu hr').length >= 3`), 'grouped with lines between the parts');

  console.log('mute for everyone');
  await pick(A, '/Mute for everyone/');
  ok(await B.until(`return Voice.call.muted && Voice.call.held.muted`), 'Bob is muted');
  await B.eval(`Voice.call.setMute(false); return 1`);
  ok(await B.eval(`return Voice.call.muted`), 'and can\u2019t unmute himself');
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /muted you for everyone/.test(t.textContent))`, 3000), 'he is told Ann muted him');
  ok(await A.until(`return !!document.querySelector('.vu[data-uid="${bobId}"] .held')`), 'Ann sees a muted mark next to Bob');
  await rightClick(A, `.vu[data-uid="${bobId}"]`);
  ok((await menuItems(A)).some((t) => /Unmute for everyone/.test(t)), 'the menu now offers Unmute for everyone');
  await pick(A, '/Unmute for everyone/');
  ok(await B.until(`return !Voice.call.muted && !Voice.call.held.muted`), 'Bob can talk again (he wasn\u2019t muted before)');

  console.log('deafen');
  await rightClick(A, `.vu[data-uid="${bobId}"]`); await pick(A, '/Deafen/');
  ok(await B.until(`return Voice.call.deafened && Voice.call.muted`), 'Bob is deafened (and muted)');
  await B.eval(`Voice.call.setDeafen(false); return 1`);
  ok(await B.eval(`return Voice.call.deafened`), 'and can\u2019t undeafen himself');
  await rightClick(A, `.vu[data-uid="${bobId}"]`); await pick(A, '/Undeafen/');
  ok(await B.until(`return !Voice.call.deafened && !Voice.call.muted`), 'undeafened: Bob hears and talks again');

  console.log('move to another voice channel');
  await rightClick(A, `.vu[data-uid="${bobId}"]`); await pick(A, '/Move to another/');
  ok(await A.eval(`return [...document.querySelectorAll('#menu button')].map(b => b.textContent).join('|')`) === '🔊 Lounge', 'a second menu lists the other voice channels');
  await pick(A, '/Lounge/');
  ok(await B.until(`return Voice.call && Voice.call.room === 'ch:${v2}'`, 8000), 'Bob\u2019s app moves to Lounge');
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /moved you to/.test(t.textContent))`, 3000), 'and tells him who moved him');
  ok(await A.until(`return !!document.querySelector('.ch[data-id="${v2}"] + .voice-users .vu[data-uid="${bobId}"]')`, 6000), 'Ann sees Bob under Lounge');

  console.log('drag Bob back');
  ok(await A.eval(`return document.querySelector('.vu[data-uid="${bobId}"]').draggable`), 'Bob can be dragged');
  await A.eval(`const dt = new DataTransfer(); const from = document.querySelector('.vu[data-uid="${bobId}"]'); const to = document.querySelector('.ch[data-act=voice][data-id="${v1}"]');
    from.dispatchEvent(new DragEvent('dragstart', { bubbles: true, dataTransfer: dt }));
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt }); to.dispatchEvent(over); window.__overOk = over.defaultPrevented && to.classList.contains('drop-here');
    to.dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt })); from.dispatchEvent(new DragEvent('dragend', { bubbles: true, dataTransfer: dt })); return 1`);
  ok(await A.eval(`return window.__overOk`), 'the voice channel lights up as a place to drop him');
  ok(await B.until(`return Voice.call && Voice.call.room === 'ch:${v1}'`, 8000), 'dropping him moves Bob back');
  ok(await B.until(`return Voice.call && [...Voice.call.peers.values()].some(p => p.pc.connectionState === 'connected')`, 20000), 'and he is talking with Ann again');

  console.log('copy user ID, from a message');
  await A.eval(`document.querySelector('.ch[data-act=channel][data-id="${ch1}"]').click(); return 1`);
  ok(await A.until(`return !!document.querySelector('.msg [data-act=profile][data-uid="${bobId}"]')`), 'Ann opens the text channel (still in the call)');
  ok(await rightClick(A, `.msg [data-act=profile][data-uid="${bobId}"]`), 'right-clicking Bob\u2019s name on his message opens the same menu');
  await pick(A, '/Copy user ID/');
  ok(await A.until(`return window.__copied.includes('bob@' + accounts[0].host)`), 'Copy user ID copies bob@host, ready to paste in Add friend');

  console.log('what a member may not do');
  const annId = await A.eval(`return accounts[0].state.user.id`);
  ok(await rightClick(B, `.vu[data-uid="${annId}"]`), 'Bob right-clicks Ann');
  items = await menuItems(B);
  ok(items.some((t) => /Profile/.test(t)) && items.some((t) => /Copy user ID/.test(t)), 'he gets Profile and Copy user ID');
  ok(!items.some((t) => /for everyone|Deafen|Move to|Disconnect|Ban|Remove/.test(t)), 'but no moderator items');
  await B.eval(`closeMenu(); return 1`);
  ok(await B.eval(`try { await accounts[0].api('POST', '/api/spaces/${sp.id}/members/${annId}/voice', { mute: true }); return false; } catch (e) { return true; }`), 'and the host refuses if he tries anyway');
  await A.eval(`await accounts[0].api('PATCH', '/api/spaces/${sp.id}/members/${bobId}', { role: 'moderator' }); return 1`);
  ok(await B.until(`return can(accounts[0].space(${sp.id}), 'mute_members') && can(accounts[0].space(${sp.id}), 'move_members')`), 'made a moderator, Bob may mute and move people');
  ok(await B.eval(`try { await accounts[0].api('POST', '/api/spaces/${sp.id}/members/${annId}/voice', { mute: true }); return false; } catch (e) { return true; }`), 'but not the owner');

  console.log('disconnect');
  await rightClick(A, `.vu[data-uid="${bobId}"]`); await pick(A, '/Disconnect/');
  ok(await B.until(`return !Voice.call`, 6000), 'Bob is taken out of the call');
  ok(await B.until(`return [...document.querySelectorAll('.toast')].some(t => /took you out of the call/.test(t.textContent))`, 3000), 'and told who did it');
  await A.shot('menu.png');
  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
