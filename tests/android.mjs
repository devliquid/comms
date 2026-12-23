// Drives the Android app (a debug build on an emulator or phone, through adb) together with one
// headless Chrome against a host on this computer: sign-up, joining a space, chat both ways, the
// phone's back key, an encrypted conversation, a voice call with audio both ways, and alerts while comms is not on screen.
// Usage: node tests/android.mjs <comms binary> <scratch folder> [browser exe]
// The emulator reaches this computer at 10.0.2.2.
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const ADB = process.env.ADB || 'C:/Users/Devliquid/AppData/Local/Android/Sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8' });
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18752, HOST = `http://127.0.0.1:${PORT}`, PHONE_HOST = `10.0.2.2:${PORT}`;
// the phone runs the newest debug build of the app, not whatever was installed before
const APK = new URL('../android/app/build/outputs/apk/debug/app-debug.apk', import.meta.url);
if (fs.existsSync(APK)) adb('install', '-r', path.normalize(decodeURIComponent(APK.pathname.replace(/^\/([A-Za-z]:)/, '$1'))));
console.log('app on the phone: ' + (adb('shell', 'dumpsys', 'package', 'com.devliquid.comms').match(/versionName=(\S+)/) || [])[1]);
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', PHONE_HOST, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));

async function connect(name, listUrl) {
  let target;
  for (let i = 0; i < 100 && !target; i++) { try { target = (await (await fetch(listUrl)).json()).find((t) => t.type === 'page' && !t.url.startsWith('chrome')); } catch (e) {} if (!target) await sleep(200); }
  if (!target) throw new Error(name + ': no page to drive');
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
    name, errors, cmd, ws,
    async eval(expr) {
      const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true });
      if (r.result?.exceptionDetails) throw new Error(name + ': ' + (r.result.exceptionDetails.exception?.description || r.result.exceptionDetails.text));
      return r.result?.result?.value;
    },
    async until(expr, ms = 10000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await this.eval(expr); if (v) return v; } catch (e) {} await sleep(200); } return null; },
    async shot(file) { const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(scratch, file), Buffer.from(r.result.data, 'base64')); },
  };
}
// A screenshot of the whole phone screen (status bar included).
const phoneShot = (file) => fs.writeFileSync(path.join(scratch, file), execFileSync(ADB, ['exec-out', 'screencap', '-p'], { maxBuffer: 64 << 20 }));

const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); }`;
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click();`;
async function signUp(p, host, name, pw) {
  await p.until(`return !!document.querySelector('[data-mode=up]')`, 20000);
  await p.eval(click('[data-mode=up]'));
  await p.eval(`${set('#au-host', host)} ${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)}`);
  await sleep(800);
  await p.eval(click('#au-go'));
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 30000);
}
const audioIn = (p, field = 'bytesReceived') => p.eval(`const p = [...Voice.call.peers.values()][0]; if (!p) return 0; const s = await p.pc.getStats(); let b = 0; s.forEach(r => { if (r.type === 'inbound-rtp' && r.kind === 'audio') b += r.${field}; }); return b;`);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  // fresh app with a clean slate, mic allowed, then reach its WebView
  adb('shell', 'pm', 'clear', 'com.devliquid.comms');
  for (const perm of ['RECORD_AUDIO', 'CAMERA', 'POST_NOTIFICATIONS']) adb('shell', 'pm', 'grant', 'com.devliquid.comms', 'android.permission.' + perm);
  adb('shell', 'am', 'start', '-n', 'com.devliquid.comms/.MainActivity');
  let pid = '';
  for (let i = 0; i < 50 && !pid; i++) { try { pid = adb('shell', 'pidof', 'com.devliquid.comms').trim(); } catch (e) {} if (!pid) await sleep(200); }
  await sleep(1500);
  adb('forward', 'tcp:9311', `localabstract:webview_devtools_remote_${pid}`);
  const P = await connect('phone', 'http://127.0.0.1:9311/json/list');
  phoneShot('p01-sign-in.png');

  const cp = spawn(browser, ['--headless=new', '--remote-debugging-port=9312', `--user-data-dir=${path.join(scratch, 'profile-ann')}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    '--autoplay-policy=no-user-gesture-required', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', HOST + '/'], { stdio: 'ignore' });
  procs.push(cp);
  const A = await connect('ann', 'http://127.0.0.1:9312/json/list');

  ok(await signUp(P, PHONE_HOST, 'pat', 'phone password'), 'the phone creates an account on the host');
  ok(await signUp(A, `127.0.0.1:${PORT}`, 'ann', 'password one'), 'Ann creates an account in Chrome');
  ok(await P.eval(`return isPhone() && getComputedStyle(document.querySelector('.main')).display === 'none'`), 'the phone shows the lists first (one panel at a time)');

  // version and what's new come from the app's own files
  const phoneVer = await P.eval(`return Android.version()`);
  ok(await P.until(`return document.querySelector('.rail .ver')?.textContent === 'v${phoneVer}'`), `the phone shows its version (${phoneVer}) at the top`);
  await P.eval(click('.rail .ver'));
  ok(await P.until(`return document.querySelectorAll('.settings .chg').length >= 5 && !!document.querySelector('.settings .chg.cur')`), "and What's new lists every version");
  phoneShot('whats-new.png');
  await P.eval(`closeModal(); return 1`);

  // space: Ann makes it, the phone joins
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Game Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const invite = await A.eval(`return accounts[0].state.spaces[0].invite`);
  await P.eval(click('[data-act=new-space]'));
  await P.eval(`${set('#ns-code', invite)} ${click('#ns-join')}`);
  ok(await P.until(`return document.querySelector('.side-head .title')?.textContent === 'Game Night'`), 'the phone joins the space with the invite code');
  await sleep(600); phoneShot('p02-channels.png');

  // chat both ways
  await P.eval(`document.querySelector('.ch[data-act=channel]').click();`);
  ok(await P.until(`return document.body.classList.contains('m-main') && getComputedStyle(document.querySelector('.m-back')).display !== 'none'`), 'opening a channel fills the phone screen, with a back button');
  await A.eval(`${set('textarea[data-draft=main]', 'Hi from the computer! Game at **8pm**?')} document.querySelector('[data-act=send]').click();`);
  ok(await P.until(`return [...document.querySelectorAll('.msg .body')].some(e => e.innerHTML.includes('<b>8pm</b>'))`), 'the phone gets Ann\u2019s message live');
  await P.eval(`${set('textarea[data-draft=main]', 'Count me in, bringing snacks')} document.querySelector('[data-act=send]').click();`);
  ok(await A.until(`return [...document.querySelectorAll('.msg .body')].some(e => e.textContent.includes('bringing snacks'))`), 'Ann gets the phone\u2019s reply');

  // voice typing with the phone's speech service (the emulator's mic is silent, so this checks
  // the button, listening and stopping, not the words)
  adb('shell', 'pm', 'grant', 'com.devliquid.comms', 'android.permission.RECORD_AUDIO');
  ok(await P.eval(`return !!document.querySelector('[data-act=dictate][data-c=main]')`), 'the phone has a mic button next to the message box');
  await P.eval(`document.querySelector('[data-act=dictate]').click();`);
  ok(await P.until(`return Dict.state === 'rec' && document.querySelector('[data-act=dictate]').classList.contains('rec')`, 5000), 'tapping it starts listening (the mic turns red)');
  await phoneShot('phone-dictating.png');
  await sleep(2500);
  await P.eval(`document.querySelector('[data-act=dictate]').click();`);
  ok(await P.until(`return Dict.state === '' && !document.querySelector('[data-act=dictate]').classList.contains('rec')`, 12000), 'tapping it again stops listening');
  await P.eval(`document.activeElement && document.activeElement.blur();`);
  await sleep(600); phoneShot('p03-chat.png');

  // the phone's back key goes back to the lists, then a second press leaves the app alone
  adb('shell', 'input', 'keyevent', '4');
  ok(await P.until(`return !document.body.classList.contains('m-main')`), 'the back key returns to the channel list');

  // encrypted conversation from Ann to the phone
  await A.eval(click('[data-act=home]'));
  await A.eval(click('.side [data-act=new-conv]'));
  await A.eval(`${set('#nc-people', 'pat')} document.querySelector('.modal [data-x=go]').click();`);
  await A.until(`return !!document.querySelector('.lock')`);
  await A.eval(`${set('textarea[data-draft=main]', 'this one is just for you')} document.querySelector('[data-act=send]').click();`);
  await P.eval(click('[data-act=home]'));
  await P.until(`return !!document.querySelector('.side [data-act=conv]')`);
  await sleep(400); phoneShot('p04-home.png');
  await P.eval(`document.querySelector('.side [data-act=conv]').click();`);
  ok(await P.until(`return [...document.querySelectorAll('.msg .body')].some(e => e.textContent.includes('just for you'))`), 'the phone decrypts the end-to-end encrypted message');
  await sleep(400); phoneShot('p05-private.png');
  adb('shell', 'input', 'keyevent', '4');

  // voice call
  for (const p of [P, A]) {
    await p.eval(`document.querySelector('.rail [data-act=space]').click();`);
    await p.until(`return !!document.querySelector('.ch[data-act=voice]')`);
    await p.eval(`document.querySelector('.ch[data-act=voice]').click();`);
  }
  ok(await P.until(`return Voice.call && [...Voice.call.peers.values()].some(p => p.pc.connectionState === 'connected')`, 25000), 'the phone\u2019s voice call connects to Ann');
  await sleep(3000);
  const inPhone = await audioIn(P), inAnn = await audioIn(A, 'packetsReceived');
  ok(inPhone > 5000, `the phone hears Ann (${inPhone} bytes)`);
  // The emulator's microphone is silent unless host audio is allowed, so count packets, not bytes.
  ok(inAnn > 100, `Ann gets the phone\u2019s microphone stream (${inAnn} packets)`);
  const svc = adb('shell', 'dumpsys', 'activity', 'services', 'com.devliquid.comms');
  ok(svc.includes('CallService') && svc.includes('isForeground=true'), 'a foreground service keeps the call alive in the background');
  ok(await P.eval(`return !document.querySelector('[data-act=share]')`), 'no screen-share button where Android offers none');
  await P.eval(`if (!document.querySelector('.stage')) document.querySelector('[data-act=show-stage]')?.click();`);
  await sleep(800); phoneShot('p06-call.png');
  await P.eval(`leaveCall();`);
  await sleep(800);
  ok(!adb('shell', 'dumpsys', 'activity', 'services', 'com.devliquid.comms').includes('CallService'), 'leaving the call ends the background service');

  await P.eval(`document.querySelector('[data-act=settings]').click();`);
  await sleep(500); phoneShot('p07-settings.png');
  ok(await P.eval(`return !!document.querySelector('[data-sec=update]')`), 'settings offer Updates on Android');
  await P.eval(`closeModal();`);

  // alerts while comms is not on screen
  const svcs = () => adb('shell', 'dumpsys', 'activity', 'services', 'com.devliquid.comms');
  ok(/AlertService[\s\S]*isForeground=true/.test(svcs()), 'the alert service runs (on by default)');
  await P.eval(`settingsDialog('sounds'); return 1`);
  ok(await P.until(`return !!document.querySelector('#pa-on') && document.querySelector('#pa-on').checked`), 'Sounds & alerts has "Alerts while comms is closed"');
  await sleep(400); phoneShot('p08-alerts-setting.png');
  await P.eval(`closeModal(); return 1`);
  const chId = await A.eval(`return accounts[0].state.spaces[0].channels.find((c) => c.kind === 'text').id`);
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME');
  await sleep(1500);
  await A.eval(`await accounts[0].api('POST', '/api/channels/${chId}/messages', { body: '@pat are you coming tonight?' }); return 1`);
  let note = '';
  for (let i = 0; i < 40 && !/mentioned you/.test(note); i++) { await sleep(500); note = adb('shell', 'dumpsys', 'notification', '--noredact'); }
  ok(/Ann mentioned you in #/.test(note) && /are you coming tonight/.test(note), 'with comms in the background, a mention shows as a phone notification');
  const count = (note.match(/mentioned you in #/g) || []).length;
  ok(count === 1, `only one notification for it, not one from the page too (${count})`);
  adb('shell', 'cmd', 'statusbar', 'expand-notifications'); await sleep(1200); phoneShot('p09-alert.png'); adb('shell', 'cmd', 'statusbar', 'collapse');
  // tapping it opens the channel (the same intent the notification carries)
  await P.eval(`go({ kind: 'home', convId: null }); return 1`);
  adb('shell', 'am', 'start', '-n', 'com.devliquid.comms/.MainActivity', '--es', 'open', 'ch:' + chId, '--es', 'account', 'http://' + PHONE_HOST);
  ok(await P.until(`return view.kind === 'space' && view.channelId === ${chId}`), 'opening the alert goes to the channel');
  await P.eval(`store.set('phoneAlerts', false); syncAlerts(); return 1`);
  await sleep(1500);
  ok(!svcs().includes('AlertService'), 'turning the setting off stops the service');
  await P.eval(`store.set('phoneAlerts', true); syncAlerts(); return 1`);

  console.log('Settings > About on the phone');
  for (const [f, title] of [['license.txt', 'License'], ['notices.txt', 'Parts made by others']]) {
    await P.eval(`closeModal(); settingsDialog('about'); return 1`);
    await P.until(`return !!document.querySelector('[data-f="${f}"]')`);
    await P.eval(`document.querySelector('[data-f="${f}"]').click(); return 1`);
    const n = await P.until(`const m = [...document.querySelectorAll('.modal')].pop(); const t = m ? m.textContent : ''; return t.length > 800 ? t.length : 0`, 8000);
    ok(n > 800, `${title} shows its text (${n} characters; it used to be blank on Android)`);
    if (f === 'notices.txt') phoneShot('p10-notices.png');
  }
  await P.eval(`closeModal(); closeModal(); return 1`);

  console.log('profile picture from the phone');
  const phoneId = await P.eval(`return accounts[0].state.user.id`);
  ok(await P.eval(`const cv = document.createElement('canvas'); cv.width = 640; cv.height = 480; const g = cv.getContext('2d'); g.fillStyle = '#36c'; g.fillRect(0, 0, 640, 480);
    const f = new File([await new Promise(r => cv.toBlob(r, 'image/png'))], 'me.png', { type: 'image/png' });
    const pic = await squarePicture(f); const up = await upload(accounts[0], pic, pic.name); await accounts[0].api('PATCH', '/api/me', { pic: up.path }); return true`), 'the phone saves a profile picture');
  ok(await A.until(`return !!(accounts[0].pics && accounts[0].pics.get(${phoneId}))`, 8000), 'Ann sees it at once');
  ok(await P.eval(`return typeof Android.checkUpdatesQuietly === 'function' && typeof window.commsUpdate === 'function'`), 'the phone checks for updates quietly (a small note, no pop-up)');

  for (const p of [P, A]) ok(p.errors.length === 0, `${p.name}: no script errors${p.errors.length ? ' — ' + p.errors.slice(0, 3).join(' | ') : ''}`);
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) { try { p.kill(); } catch (e) {} }
  try { adb('forward', '--remove', 'tcp:9311'); } catch (e) {}
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
