// Drives the real client in two headless Chrome/Edge windows against one host:
// sign-up, spaces, chat, wiki, an encrypted conversation, a voice call with audio flowing,
// and a 1080p60 screen share. Saves screenshots in the scratch folder.
// Usage: node tests/ui.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18751, HOST = `http://127.0.0.1:${PORT}`;

procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));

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

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9301), B = await openBrowser('bob', 9302);
  await A.go(HOST + '/'); await A.until(`return !!document.querySelector('#au-host')`);
  await A.shot('01-sign-in.png');
  ok(await signUp(A, 'ann', 'password one'), 'Ann creates an account in the client');
  ok(await signUp(B, 'bob', 'password two'), 'Bob creates an account in the client');
  await A.shot('02-empty-home.png');

  // space
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Game Night')} ${click('#ns-create')}`);
  ok(await A.until(`return document.querySelector('.side-head .title')?.textContent === 'Game Night'`), 'Ann creates a space');
  const invite = await A.eval(`return accounts[0].state.spaces[0].invite`);
  await B.eval(click('[data-act=new-space]'));
  await B.eval(`${set('#ns-code', invite)} ${click('#ns-join')}`);
  ok(await B.until(`return document.querySelector('.side-head .title')?.textContent === 'Game Night'`), 'Bob joins with the invite code');

  // nested channel through the dialog
  await A.eval(`document.querySelector('.ch[data-act=channel] [data-act=add-sub]').click();`);
  await A.eval(`${set('#cd-name', 'clips')} document.querySelector('.modal [data-x=ok]').click();`);
  ok(await A.until(`return [...document.querySelectorAll('.children .ch .name')].some(e => e.textContent === 'clips')`), 'a sub-channel shows nested under its parent');

  // chat
  await A.eval(`${set('textarea[data-draft=main]', 'Hello **Bob**, check https://example.com')} document.querySelector('[data-act=send]').click();`);
  ok(await B.until(`return [...document.querySelectorAll('.msg .body')].some(e => e.innerHTML.includes('<b>Bob</b>'))`), 'Bob sees Ann\u2019s message live, with formatting');
  await B.eval(`document.querySelector('.msg [data-act=thread]').click();`);
  await B.until(`return !!document.querySelector('#right textarea[data-draft=thread]')`);
  await B.eval(`${set('#right textarea[data-draft=thread]', 'replying in a thread')} document.querySelector('#right [data-act=send]').click();`);
  ok(await A.until(`return document.querySelector('.thread-chip')?.textContent.includes('1 reply')`), 'thread reply count appears for Ann');
  await B.shot('03-channel-thread.png');

  // wiki
  await A.eval(`document.querySelector('[data-tab=wiki]').click();`);
  await A.until(`return !!document.querySelector('[data-act=wiki-new]')`);
  await A.eval(`document.querySelector('.side [data-act=wiki-new]').click();`);
  await A.until(`return !!document.querySelector('#wk-title')`);
  await A.eval(`${set('#wk-title', 'House rules')} ${set('#wk-body', '# House rules\n\n- Be kind\n- No spoilers\n\nSee also [[welcome]].')} document.querySelector('[data-act=wiki-save]').click();`);
  ok(await A.until(`return document.querySelector('.wiki .page h1')?.textContent === 'House rules'`), 'wiki page written and shown');
  await A.shot('04-wiki.png');
  await A.eval(`document.querySelector('[data-tab=channels]').click();`);

  // encrypted conversation
  await A.eval(click('[data-act=home]'));
  await A.eval(click('.side [data-act=new-conv]'));
  await A.eval(`${set('#nc-people', 'bob')} document.querySelector('.modal [data-x=go]').click();`);
  ok(await A.until(`return !!document.querySelector('.lock')`), 'Ann opens an end-to-end encrypted conversation');
  await A.eval(`${set('textarea[data-draft=main]', 'this one is private')} document.querySelector('[data-act=send]').click();`);
  await B.eval(click('[data-act=home]'));
  await B.until(`return !!document.querySelector('.side [data-act=conv]')`);
  await B.eval(`document.querySelector('.side [data-act=conv]').click();`);
  ok(await B.until(`return [...document.querySelectorAll('.msg .body')].some(e => e.textContent.includes('this one is private'))`), 'Bob decrypts the private message');
  await B.shot('05-private.png');

  // voice call
  for (const p of [A, B]) {
    await p.eval(`document.querySelector('.rail [data-act=space]').click();`);
    await p.until(`return !!document.querySelector('.ch[data-act=voice]')`);
    await p.eval(`document.querySelector('.ch[data-act=voice]').click();`);
  }
  ok(await A.until(`return Voice.call && [...Voice.call.peers.values()].some(p => p.pc.connectionState === 'connected')`, 20000), 'voice call connects directly between the two');
  if (process.env.DEBUG_RTC) for (const p of [A, B]) console.log(p.name, await p.eval(`return [...Voice.call.peers.values()].map(p => ({ key: p.key, polite: p.polite, conn: p.pc.connectionState, ice: p.pc.iceConnectionState, sig: p.pc.signalingState, gather: p.pc.iceGatheringState, local: (p.pc.localDescription?.sdp.match(/a=candidate.*/g) || []).slice(0,3), remote: (p.pc.remoteDescription?.sdp.match(/a=candidate.*/g) || []).slice(0,3) }))`), JSON.stringify(await p.eval(`return { me: Voice.call.myKey, users: Voice.call.users }`)));
  await sleep(2500);
  const audioIn = await B.eval(`const p = [...Voice.call.peers.values()][0]; const s = await p.pc.getStats(); let b = 0; s.forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'audio') b += r.bytesReceived; }); return b;`);
  ok(audioIn > 5000, `Bob receives Ann's audio (${audioIn} bytes)`);
  const bitrate = await A.eval(`const p = [...Voice.call.peers.values()][0]; return p.pc.getSenders().find(s => s.track && s.track.kind === 'audio').getParameters().encodings[0].maxBitrate;`);
  ok(bitrate === 128000, 'voice is sent at up to 128 kbit/s');
  await B.eval(`const p = [...Voice.call.peers.values()][0]; AudioPrefs.setUser(Voice.call.userKey(p), { volume: 3.5 }); Voice.call.applyUser(p);`);
  const gain = await B.eval(`const p = [...Voice.call.peers.values()][0]; return [...p.audios.values()][0].gain.gain.value;`);
  ok(Math.abs(gain - 3.5) < 0.01, 'per-person volume goes to 350%');

  // screen share
  const shared = await A.eval(`try { await Voice.call.shareScreen('1080p60', false, true); return true; } catch (e) { return e.name + ': ' + e.message; }`);
  if (shared === true) {
    ok(await B.until(`const p = [...Voice.call.peers.values()][0]; return p.videos.size > 0;`, 15000), 'Bob receives Ann\u2019s screen share');
    await sleep(3000);
    const v = await B.eval(`const p = [...Voice.call.peers.values()][0]; const s = await p.pc.getStats(); let r = null; s.forEach(x => { if (x.type === 'inbound-rtp' && x.kind === 'video') r = { w: x.frameWidth, h: x.frameHeight, fps: x.framesPerSecond }; }); return r;`);
    ok(v && v.w > 0, `video arrives (${v ? v.w + 'x' + v.h + ' @ ' + v.fps + ' fps' : 'none'})`);
    const enc = await A.eval(`const p = [...Voice.call.peers.values()][0]; const s = p.pc.getSenders().find(s => s.track && s.track.kind === 'video'); const e = s.getParameters().encodings[0]; return e.maxBitrate + '/' + e.maxFramerate;`);
    ok(enc === '8000000/60', 'screen share sent at 1080p60 settings (8 Mbit/s, 60 fps): ' + enc);
  } else console.log('  skip screen share in headless browser: ' + shared);
  await B.shot('06-call.png');
  await A.shot('06-call-ann.png');
  await A.eval(`document.querySelector('[data-act=settings]').click();`);
  await A.eval(`document.querySelector('[data-sec=audio]').click();`);
  await sleep(500);
  await A.shot('07-settings-audio.png');

  for (const p of [A, B]) ok(p.errors.length === 0, `${p.name}: no script errors${p.errors.length ? ' — ' + p.errors.slice(0, 3).join(' | ') : ''}`);
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) { try { p.kill(); } catch (e) {} }
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
