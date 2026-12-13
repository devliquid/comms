// Drives three headless Chrome/Edge windows in one call: two people talk directly, and when a
// third joins the call moves to the host's relay. Checks sound from everyone, a screen share and
// a camera through the relay, a Podium listener who isn't passed on, and the way back to direct
// connections when the relay can't be reached.
// Usage: node tests/relay.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18761, HOST = `http://127.0.0.1:${PORT}`;

// calls of 3 or more people go through the relay (UDP 18762)
const hostLog = fs.openSync(path.join(scratch, 'host.log'), 'w');
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0', '--relay-port', '18762', '--relay-from', '3'], { stdio: ['ignore', hostLog, hostLog] }));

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
  const A = await openBrowser('ann', 9321), B = await openBrowser('bob', 9322), C = await openBrowser('cat', 9323);
  ok(await signUp(A, 'ann', 'password one') && await signUp(B, 'bob', 'password two') && await signUp(C, 'cat', 'password three'), 'three people sign up');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Big Room')} ${click('#ns-create')}`);
  await A.until(`return document.querySelector('.side-head .title')?.textContent === 'Big Room'`);
  const invite = await A.eval(`return accounts[0].state.spaces[0].invite`);
  for (const p of [B, C]) {
    await p.eval(click('[data-act=new-space]'));
    await p.eval(`${set('#ns-code', invite)} ${click('#ns-join')}`);
    await p.until(`return document.querySelector('.side-head .title')?.textContent === 'Big Room'`);
  }
  const join = async (p, name) => { await p.until(`return [...document.querySelectorAll('.ch[data-act=voice]')].some((c) => c.textContent.includes(${JSON.stringify(name)}))`); await p.eval(`[...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes(${JSON.stringify(name)})).click();`); };

  // two people: straight between them
  await join(A, 'Hangout'); await join(B, 'Hangout');
  ok(await A.until(`return Voice.call && !Voice.call.relayed && [...Voice.call.peers.values()].some((p) => p.pc.connectionState === 'connected')`, 20000), 'two people talk straight to each other');
  ok(await A.until(`return document.querySelector('.call-topic').textContent.includes('end-to-end')`), 'the call says it is end-to-end encrypted');

  // a third joins: everyone moves to the relay
  await join(C, 'Hangout');
  for (const p of [A, B, C]) ok(await p.until(`return Voice.call && Voice.call.relayed && Voice.call.relay.pc.connectionState === 'connected'`, 20000), p.name + ' connects to the relay');
  for (const p of [A, B, C]) ok(await p.until(`return Voice.call.peers.size === 2 && [...Voice.call.peers.values()].every((p) => p.virtual && p.audios.size > 0)`, 15000), p.name + ' gets sound from both others through the relay');
  const names = { ann: 'Ann', bob: 'Bob', cat: 'Cat' };
  if (process.env.DEBUG_RELAY) for (const p of [A, B, C]) console.log(p.name, JSON.stringify(await p.eval(`const c = Voice.call; return { me: c.myKey, users: (c.users || []).map((u) => u.user_id + ':' + u.conn + ' ' + u.display), peers: [...c.peers.keys()], audios: [...c.peers.values()].map((p) => p.key + '=' + [...p.audios.values()].map((a) => a.kind + '/' + a.stream.id).join(',')), tr: c.relay.pc.getTransceivers().map((t) => t.mid + ' ' + t.direction + ' ' + t.currentDirection + ' ' + (t.receiver.track && t.receiver.track.kind)), sig: c.relay.pc.signalingState }`)));
  for (const [p, other] of [[A, 'Bob'], [B, 'Cat'], [C, 'Ann']]) {
    const b1 = await p.eval(soundFrom(other)); await sleep(1500); const b2 = await p.eval(soundFrom(other));
    ok(b2 > b1 && b1 >= 0, `${p.name} hears ${other} (${b1} → ${b2} bytes)`);
  }
  ok(await A.until(`return document.querySelector('.call-topic').textContent.includes('relay')`), 'the call says it goes through the host and is not end-to-end encrypted');
  await A.shot('relay-call.png');

  // a screen share and a camera through the relay
  const shared = await A.eval(`try { await Voice.call.shareScreen('720p30', false, true); return true; } catch (e) { return e.name + ': ' + e.message; }`);
  ok(shared === true, 'Ann shares her screen: ' + shared);
  ok(await B.until(`const p = [...Voice.call.peers.values()].find((p) => p.info.display === 'Ann'); return p && [...p.videos.values()].some((v) => v.kind === 'screen')`, 20000), 'Bob sees Ann\u2019s screen through the relay');
  const cam = await B.eval(`try { await Voice.call.toggleCamera(); return true; } catch (e) { return e.name + ': ' + e.message; }`);
  ok(cam === true, 'Bob turns his camera on: ' + cam);
  ok(await C.until(`const p = [...Voice.call.peers.values()].find((p) => p.info.display === 'Bob'); return p && [...p.videos.values()].some((v) => v.kind === 'camera')`, 20000), 'Cat sees Bob\u2019s camera, marked as a camera');
  ok(await C.until(`const p = [...Voice.call.peers.values()].find((p) => p.info.display === 'Ann'); return p && [...p.videos.values()].some((v) => v.kind === 'screen')`, 20000), 'and Ann\u2019s screen');
  if (process.env.DEBUG_RELAY) console.log('cat videos', JSON.stringify(await C.eval(`return [...Voice.call.peers.values()].map((p) => p.key + ' ' + p.info.display + ': ' + [...p.videos.entries()].map(([k, v]) => k + '=' + v.kind).join(', '))`)), 'bob kinds', JSON.stringify(await B.eval(`return Voice.call.kindMap()`)));
  await C.shot('relay-video.png');
  await A.eval(`Voice.call.stopScreen(); return 1`);


  // a Podium through the relay: a listener's sound isn't passed on, even if their app sends it
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);
  await A.eval(`await accounts[0].api('POST', '/api/spaces/' + accounts[0].state.spaces[0].id + '/channels', { name: 'Stage', kind: 'stage' }); return 1`);
  for (const p of [A, B, C]) await join(p, 'Stage');
  for (const p of [A, B, C]) ok(await p.until(`return Voice.call && Voice.call.relayed && Voice.call.relay.pc.connectionState === 'connected' && Voice.call.peers.size === 2 && [...Voice.call.peers.values()].every((p) => p.audios.size > 0)`, 20000), p.name + ' is on the Podium through the relay');
  await C.eval(`Voice.call.muted = false; Voice.call.micOut.enabled = true; return 1`); // a listener's app that sends anyway
  await sleep(1500);
  const c1 = await A.eval(soundFrom('Cat')); await sleep(2000); const c2 = await A.eval(soundFrom('Cat'));
  ok(c1 >= 0 && c2 - c1 < 300, `the relay doesn't pass a listener on (${c1} → ${c2} bytes)`);
  const bobId = await B.eval(`return accounts[0].state.user.id`);
  await A.eval(`Voice.call.acc.send({ t: 'stage_speaker', room: Voice.call.room, user: ${bobId}, speaker: true }); return 1`);
  await B.until(`return Voice.call.maySpeak()`);
  await B.eval(`Voice.call.setMute(false); return 1`);
  await sleep(1500);
  const s1 = await A.eval(soundFrom('Bob')); await sleep(2000); const s2 = await A.eval(soundFrom('Bob'));
  ok(s2 - s1 > 2000, `once Bob is brought up to speak, Ann hears him (${s1} → ${s2} bytes)`);
  await C.shot('relay-podium.png');
  await C.eval(`leaveCall(); return 1`);
  ok(await A.until(`return Voice.call.peers.size === 1 && Voice.call.relayed`, 10000), 'when Cat leaves, the others drop her and stay on the relay');

  // the relay can't be reached: back to talking straight
  await A.eval(`Voice.call.relayFailed(); return 1`);
  ok(await B.until(`return Voice.call && !Voice.call.relayed && [...Voice.call.peers.values()].some((p) => !p.virtual && p.pc.connectionState === 'connected')`, 20000), 'when the relay can\u2019t be reached, the call goes back to direct connections');
  const b1 = await B.eval(soundFrom('Ann')); await sleep(1500); const b2 = await B.eval(soundFrom('Ann'));
  ok(b2 > b1 && b1 >= 0, `and Bob hears Ann again (${b1} → ${b2} bytes)`);
  ok(fs.readFileSync(path.join(scratch, 'host.log'), 'utf8').includes('calls stay direct for ten minutes'), 'the host rests the relay for a while');
  for (const p of [A, B]) await p.eval(`leaveCall(); return 1`);

  for (const p of [A, B, C]) ok(p.errors.length === 0, `${p.name}: no script errors${p.errors.length ? ': ' + p.errors.slice(0, 3).join(' | ') : ''}`);
} catch (e) {
  console.error(e);
  failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
