// A small call between two networks that allow no direct connection (routers that block it):
// it stays on "Connecting" with direct connections only, so it moves to the host's relay and
// the two hear each other. A call that can connect directly stays direct.
// Usage: node tests/relay-fallback.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18771, HOST = `http://127.0.0.1:${PORT}`;

// the relay on UDP 18772; calls of 5 or more go through it, and smaller ones that cannot connect directly
const hostLog = fs.openSync(path.join(scratch, 'host.log'), 'w');
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0', '--relay-port', '18772'], { stdio: ['ignore', hostLog, hostLog] }));

async function openBrowser(name, port) {
  const p = spawn(browser, ['--headless=new', `--remote-debugging-port=${port}`, `--user-data-dir=${path.join(scratch, 'profile-' + name)}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--auto-select-desktop-capture-source=Entire screen', '--autoplay-policy=no-user-gesture-required', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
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
    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push(m.params.args.map((a) => a.value ?? a.description).join(' '));
  };
  const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  const page = {
    name, errors, cmd,
    async eval(expr) {
      const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.result?.exceptionDetails) throw new Error(name + ': ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    },
    async until(expr, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await this.eval(expr); if (v) return v; } catch (e) {} await sleep(150); } return null; },
    async shot(file) { const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(scratch, file), Buffer.from(r.result.data, 'base64')); },
    async go(url) { await cmd('Page.navigate', { url }); await sleep(600); },
  };
  return page;
}

const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); }`;
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click();`;

async function signUp(p, name, pw) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('[data-mode=up]')`);
  await p.eval(click('[data-mode=up]'));
  await p.eval(`${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}


// bytes of sound that came in from one person (through the relay or straight from them)
const soundFrom = (name) => `const c = Voice.call; const u = (c.users || []).find((u) => u.display === ${JSON.stringify(name)}); if (!u) return -1;
  const p = c.peers.get(u.user_id + ':' + u.conn); if (!p) return -2;
  const ch = [...p.audios.values()].find((a) => a.kind === 'voice'); if (!ch) return -3;
  const tid = ch.stream.getAudioTracks()[0]?.id; const pc = c.relayed ? c.relay.pc : p.pc;
  const r = pc.getReceivers().find((r) => r.track && r.track.id === tid); if (!r) return -4;
  let b = 0; (await r.getStats()).forEach((x) => { if (x.type === 'inbound-rtp') b += x.bytesReceived; }); return b;`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9331), B = await openBrowser('bob', 9332);
  ok(await signUp(A, 'ann', 'password one') && await signUp(B, 'bob', 'password two'), 'two people sign up');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Two Homes')} ${click('#ns-create')}`);
  await A.until(`return document.querySelector('.side-head .title')?.textContent === 'Two Homes'`);
  const invite = await A.eval(`return accounts[0].state.spaces[0].invite`);
  await B.eval(click('[data-act=new-space]'));
  await B.eval(`${set('#ns-code', invite)} ${click('#ns-join')}`);
  await B.until(`return document.querySelector('.side-head .title')?.textContent === 'Two Homes'`);
  const join = async (p, name) => { await p.until(`return [...document.querySelectorAll('.ch[data-act=voice]')].some((c) => c.textContent.includes(${JSON.stringify(name)}))`); await p.eval(`[...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes(${JSON.stringify(name)})).click();`); };

  console.log('networks that allow direct connections');
  await join(A, 'Hangout'); await join(B, 'Hangout');
  ok(await A.until(`return Voice.call && !Voice.call.relayed && [...Voice.call.peers.values()].some((p) => p.pc.connectionState === 'connected')`, 20000), 'two people talk straight to each other');
  await sleep(12000);
  ok(await A.eval(`return !Voice.call.relayed`) && await B.eval(`return !Voice.call.relayed`), 'and the call stays direct');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);
  await sleep(1000);

  console.log('networks that block direct connections');
  // neither side can use the other's addresses: like two homes whose routers allow no direct connection
  for (const p of [A, B]) await p.eval(`RTCPeerConnection.prototype.addIceCandidate = async function () {}; return 1`);
  await join(A, 'Hangout'); await join(B, 'Hangout');
  ok(await A.until(`return Voice.call && Voice.call.peers.size === 1`, 10000), 'they are in the call together');
  for (const p of [A, B]) ok(await p.until(`return Voice.call && Voice.call.relayed && Voice.call.relay.pc.connectionState === 'connected'`, 30000), p.name + ': the call moves to the relay and connects');
  const s1 = await A.eval(soundFrom('Bob')), s2 = await B.eval(soundFrom('Ann'));
  await sleep(2500);
  const s3 = await A.eval(soundFrom('Bob')), s4 = await B.eval(soundFrom('Ann'));
  ok(s3 > s1 && s1 >= 0, `Ann hears Bob (${s1} -> ${s3} bytes)`);
  ok(s4 > s2 && s2 >= 0, `Bob hears Ann (${s2} -> ${s4} bytes)`);
  ok(/couldn't connect directly/.test(fs.readFileSync(path.join(scratch, 'host.log'), 'utf8')), 'the host log says why the call went through the relay');
  await A.shot('relay-fallback.png');
  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
