// Talking in a voice channel while reading or writing in text channels: the call keeps sending
// your voice, by itself (voice activity) and with push to talk, wherever you click.
// Usage: node tests/talk.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18795, HOST = `http://127.0.0.1:${PORT}`;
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



try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9351), B = await openBrowser('bob', 9352);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; return 1`);
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Raid Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  let sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await A.eval(`await accounts[0].api('POST', '/api/spaces/${sp.id}/channels', { name: 'strategy', kind: 'text' }); return 1`);
  await A.until(`return accounts[0].state.spaces[0].channels.filter(c => c.kind === 'text').length === 2`);
  sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const [ch1, ch2] = sp.channels.filter((c) => c.kind === 'text').map((c) => c.id);
  const voiceCh = sp.channels.find((c) => c.kind === 'voice').id;
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await B.until(`return accounts[0].state.spaces.length === 1`);
  for (const p of [A, B]) await p.eval(`closeModal(); go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch1} }); return 1`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await post(A, 'Hello before the call');

  // both join the voice channel
  await A.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  await B.eval(click(`.ch[data-act=voice][data-id="${voiceCh}"]`));
  ok(await A.until(`return Voice.call && [...Voice.call.peers.values()].some(p => p.pc.connectionState === 'connected')`, 20000), 'Ann and Bob are in a call');
  // Bob hears Ann: her voice comes through to him (the test microphone always makes a tone)
  const annKey = await A.eval(`return Voice.call.myKey`);
  const bobHearsAnn = (ms = 6000) => B.until(`return Voice.call && Voice.call.speaking.has(${JSON.stringify(annKey)})`, ms);
  const bobHearsNothing = async () => { await sleep(1500); for (let i = 0; i < 10; i++) { if (await B.eval(`return Voice.call.speaking.has(${JSON.stringify(annKey)})`)) return false; await sleep(150); } return true; };
  ok(await bobHearsAnn(10000), 'Bob hears Ann on the call screen');
  ok(await B.until(`return !!document.querySelector('.vtile .avatar.speaking')`, 4000) && await B.eval(`return [...document.querySelectorAll('.vtile')].every(t => !t.classList.contains('speaking') && getComputedStyle(t).borderColor === getComputedStyle(document.querySelector('.vtile')).borderColor)`), 'on the call screen only the round avatar lights up, not the tile around it');

  console.log('voice activity (talk by speaking)');
  const clickText = (p, id) => p.eval(`document.querySelector('.ch[data-act=channel][data-id="${id}"]').click(); return 1`);
  await clickText(A, ch1);
  await A.until(`return !!document.querySelector('#msgs')`);
  ok(await A.eval(`return !!Voice.call && !view.stage`), 'Ann clicks a text channel: she sees the chat and is still in the call');
  ok(await bobHearsAnn(), 'Bob still hears Ann while she reads a text channel');
  ok(await A.until(`return [...document.querySelectorAll('.avatar.speaking')].some(a => a.dataset.speak === Voice.call.myKey)`, 4000), 'and her round avatar in the channel list lights up while she is in the text channel');
  await A.eval(`Voice.call.setMute(true); return 1`);
  ok(await A.until(`return /muted: nobody hears you/.test(document.querySelector('.voice-box').textContent)`, 4000), 'muted: the voice box says nobody hears her');
  await A.eval(`Voice.call.setMute(false); return 1`);
  ok(await A.until(`return !/muted/.test(document.querySelector('.voice-box').textContent)`, 4000), 'unmuted: the note goes away');
  await A.eval(`document.querySelector('textarea[data-draft=main]').focus(); return 1`);
  await post(A, 'typing while talking');
  ok(await bobHearsAnn(), 'and while she writes a message');
  await clickText(A, ch2);
  await A.until(`return view.channelId === ${ch2}`);
  ok(await bobHearsAnn(), 'and after she goes to another text channel');
  await A.eval(`go({ kind: 'home' }); return 1`);
  ok(await bobHearsAnn(), 'and on the home screen');
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch1} }); return 1`);

  console.log('push to talk with a letter key (V)');
  await A.eval(`AudioPrefs.set({ mode: 'ptt', ptt: { code: 'KeyV', label: 'V', vk: 86 } }); syncPtt(); return 1`);
  await sleep(800);
  ok(await bobHearsNothing(), 'push to talk: not holding V, Bob hears nothing');
  const holdV = (p) => p.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', bubbles: true, cancelable: true })); return 1`);
  const letV = (p) => p.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyV', key: 'v', bubbles: true, cancelable: true })); return 1`);
  // Ann clicks a text channel (the cursor goes nowhere by itself) and holds V
  await A.eval(`document.activeElement && document.activeElement.blur(); return 1`);
  await clickText(A, ch2);
  await A.until(`return view.channelId === ${ch2}`);
  ok(await A.eval(`return document.activeElement.tagName !== 'TEXTAREA'`), 'clicking a text channel doesn\'t put the cursor in the message box');
  await holdV(A);
  ok(await bobHearsAnn(), 'holding V in a text channel, Bob hears Ann');
  await letV(A);
  ok(await bobHearsNothing(), 'letting go, he doesn\'t');
  // the cursor was in the message box in one channel; she goes to another: it doesn't follow her there
  await A.eval(`document.querySelector('textarea[data-draft=main]').focus(); return 1`);
  await clickText(A, ch1);
  await A.until(`return view.channelId === ${ch1}`);
  ok(await A.eval(`return document.activeElement.tagName !== 'TEXTAREA'`), 'in a call with a letter key, the cursor doesn\'t follow her to the next channel');
  await holdV(A);
  ok(await bobHearsAnn(), 'so V talks there');
  await letV(A);
  // she clicks into the message box herself: then V types a v
  await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.focus(); t.value = ''; return 1`);
  const typed = await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); const e = new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', bubbles: true, cancelable: true }); t.dispatchEvent(e); return e.defaultPrevented ? 'blocked' : 'types'`);
  ok(typed === 'types', 'with the cursor in the message box, V types a v (it doesn\'t talk)');
  await letV(A);
  ok(await A.eval(`return /letter key|types into/.test(document.querySelector('.ptt-hint')?.textContent || '')`), 'and a hint says V is typing, and how to talk');
  await A.shot('ptt-hint.png');
  // Escape (or clicking anywhere else) takes the cursor out of the box: V talks again
  await A.eval(`document.querySelector('textarea[data-draft=main]').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); return 1`);
  ok(await A.eval(`return document.activeElement.tagName !== 'TEXTAREA'`), 'Escape takes the cursor out of the message box');
  await holdV(A);
  ok(await bobHearsAnn(), 'and V talks again');
  await letV(A);

  console.log('push to talk with a key that doesn\'t type (F8)');
  await A.eval(`AudioPrefs.set({ mode: 'ptt', ptt: { code: 'F8', label: 'F8', vk: 119 } }); syncPtt(); const t = document.querySelector('textarea[data-draft=main]'); t.focus(); return 1`);
  await A.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { code: 'F8', key: 'F8', bubbles: true, cancelable: true })); return 1`);
  ok(await bobHearsAnn(), 'F8 talks even while Ann writes a message');
  await A.eval(`document.activeElement.dispatchEvent(new KeyboardEvent('keyup', { code: 'F8', key: 'F8', bubbles: true, cancelable: true })); return 1`);
  ok(await bobHearsNothing(), 'and stops when she lets go');
  await A.eval(`AudioPrefs.set({ mode: 'voice' }); syncPtt(); return 1`);
  ok(await bobHearsAnn(), 'back to voice activity: Bob hears Ann again');

  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);
  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
