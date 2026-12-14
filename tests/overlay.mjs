// The game overlay (Windows app): the call's people, who's talking, mute and deafen, shown by the
// overlay page and worked from its buttons. Runs the app without a window and opens the overlay's
// page in its own browser.
// Usage: node tests/overlay.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18801, HOST = `http://127.0.0.1:${PORT}`;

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



// the app without a window (as the Windows app runs it), with its own folder
const home = path.join(scratch, 'app');
fs.mkdirSync(home, { recursive: true });
procs.push(spawn(bin, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: home, COMMS_HEADLESS: '1', COMMS_APP_PORT: '18802' } }));
const APP = 'http://127.0.0.1:18802';

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(HOST + '/api/info')).ok && (await fetch(APP + '/local/info')).ok) break; } catch (e) {} await sleep(150); }
  const A = await openBrowser('ann', 9341), B = await openBrowser('bob', 9342), O = await openBrowser('overlay', 9343);
  // Ann uses the app's page (as in the Windows app); Bob is on the host's web page
  await A.go(APP + '/');
  await A.until(`return !!document.querySelector('[data-mode=up]')`);
  await A.eval(click('[data-mode=up]'));
  await A.eval(`${set('#au-host', HOST)} ${set('#au-name', 'ann')} ${set('#au-display', 'Ann')} ${set('#au-pw', 'password one')} ${set('#au-pw2', 'password one')} ${click('#au-go')}`);
  ok(await A.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'Ann signs up in the app');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up on the web');
  // the headless app has no windows, so it says there is no overlay; the page is told there is one
  ok(await A.eval(`return Local.app === true && !Local.info.overlay`), 'without a window the app offers no overlay');
  await A.eval(`const li = localInfo; localInfo = async () => { const v = await li(); if (v) v.overlay = true; return v; }; Local.info.overlay = true; return 1`);
  await A.eval(`settingsDialog('audio'); return 1`);
  ok(await A.until(`return !!document.querySelector('#ov-on')`), 'Voice & audio has the game overlay settings');
  await A.eval(`document.querySelector('#ov-on').click(); closeModal(); return 1`);
  ok(await A.eval(`return overlayPrefs().on === true`), 'the overlay is turned on');

  await O.go(APP + '/overlay.html');
  ok(await O.until(`return window.overlayState === null && /Not in a call/.test(document.body.textContent)`), 'outside a call the overlay has nothing to show');

  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Game Night')} ${click('#ns-create')}`);
  await A.until(`return document.querySelector('.side-head .title')?.textContent === 'Game Night'`);
  const invite = await A.eval(`return accounts[0].state.spaces[0].invite`);
  await B.eval(click('[data-act=new-space]'));
  await B.eval(`${set('#ns-code', invite)} ${click('#ns-join')}`);
  await B.until(`return document.querySelector('.side-head .title')?.textContent === 'Game Night'`);
  const join = async (p, name) => { await p.until(`return [...document.querySelectorAll('.ch[data-act=voice]')].some((c) => c.textContent.includes(${JSON.stringify(name)}))`); await p.eval(`[...document.querySelectorAll('.ch[data-act=voice]')].find((c) => c.textContent.includes(${JSON.stringify(name)})).click();`); };
  await join(A, 'Hangout'); await join(B, 'Hangout');
  ok(await O.until(`return (window.overlayState?.people || []).length === 2`, 15000), 'the overlay shows both people in the call', await O.eval(`return JSON.stringify(window.overlayState)`));
  const names = await O.eval(`return [...document.querySelectorAll('.p .name')].map((n) => n.textContent).join(', ')`);
  ok(/Ann \(you\)/.test(names) && /Bob/.test(names), 'by name, with “(you)”', names);
  ok(/Hangout/.test(await O.eval(`return document.querySelector('#label').textContent`)), 'and the channel’s name on top');
  ok(await O.until(`return document.querySelectorAll('.p.talking').length > 0`, 15000), 'whoever talks lights up (the test microphones play a tone)');

  // the overlay's buttons work the call in the app
  await O.eval(click('#b-mute'));
  ok(await A.until(`return Voice.call.muted === true`, 5000), 'Mute on the overlay mutes Ann');
  ok(await O.until(`return document.querySelector('#b-mute').classList.contains('on') && /Muted/.test(document.querySelector('#b-mute').textContent)`, 5000), 'and the overlay shows it');
  ok(await B.until(`return (Voice.call.users || []).some((u) => u.display === 'Ann' && u.muted)`, 5000), 'Bob sees Ann muted');
  ok(await O.until(`return [...document.querySelectorAll('.p')].some((p) => /Ann/.test(p.textContent) && p.querySelector('.ic'))`, 5000), 'Ann has the muted mark on the overlay');
  await O.eval(click('#b-mute'));
  ok(await A.until(`return Voice.call.muted === false`, 5000), 'pressed again, she can talk');
  await O.eval(click('#b-deafen'));
  ok(await A.until(`return Voice.call.deafened === true`, 5000) && await O.until(`return document.querySelector('#b-deafen').classList.contains('on')`, 5000), 'Deafen works from the overlay');
  await O.eval(click('#b-deafen'));
  ok(await A.until(`return Voice.call.deafened === false`, 5000), 'and back');
  await B.eval(`Voice.call.setMute(true); return 1`);
  ok(await O.until(`return [...document.querySelectorAll('.p')].some((p) => /Bob/.test(p.textContent) && p.querySelector('.ic'))`, 8000), 'Bob muting himself shows on Ann’s overlay');

  // settings change the overlay right away
  await A.eval(`store.set('overlay', { ...overlayPrefs(), opacity: 40, only_talking: true }); Overlay.last = ''; overlaySync(); return 1`);
  ok(await O.until(`return getComputedStyle(document.querySelector('#box')).getPropertyValue('--alpha').trim() === '0.4' && document.querySelector('#box').classList.contains('small')`, 5000), 'how solid it looks and “only who’s talking” reach the overlay');
  await O.shot('overlay-small.png');
  await A.eval(`store.set('overlay', { ...overlayPrefs(), opacity: 85, only_talking: false }); Overlay.last = ''; overlaySync(); return 1`);
  await sleep(500);
  await O.eval(`document.body.style.background = '#3a5f3a'; return 1`);
  await O.shot('overlay.png');

  // Bob leaves, then Ann
  await B.eval(`leaveCall(); return 1`);
  ok(await O.until(`return (window.overlayState?.people || []).length === 1`, 10000), 'someone leaving goes off the overlay');
  await A.eval(`leaveCall(); return 1`);
  ok(await O.until(`return window.overlayState === null`, 5000), 'when Ann leaves the call the overlay empties (and the app hides it)');
  ok(await A.eval(`return Overlay.es === null && Overlay.shown === false`), 'the page stops listening for the overlay');
  // turning it off while in a call
  await join(A, 'Hangout');
  ok(await O.until(`return (window.overlayState?.people || []).length === 1`, 10000), 'back in a call, it shows again');
  await A.eval(`store.set('overlay', { ...overlayPrefs(), on: false }); overlaySync(); return 1`);
  ok(await O.until(`return window.overlayState === null`, 5000), 'turned off, it goes away');

  // another web page can't drive the overlay
  const r = await fetch(APP + '/local/overlay/cmd', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'http://evil.example' }, body: '{"cmd":"mute"}' });
  ok(r.status === 403, 'other web pages can’t press its buttons');
  for (const p of [A, B, O]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
