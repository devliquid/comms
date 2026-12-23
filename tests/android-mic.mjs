// The phone joins a voice channel before comms may use the microphone (fresh install, or the person
// said no): Android asks, and comms keeps running whatever the answer (it used to close at once).
// Usage: node tests/android-mic.mjs <comms binary> <scratch folder>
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
const PORT = 18753, HOST = `http://127.0.0.1:${PORT}`, PHONE_HOST = `10.0.2.2:${PORT}`;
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
  const cmd = (method, params = {}) => new Promise((r, no) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); setTimeout(() => { if (waiting.delete(i)) no(new Error('the app stopped answering')); }, 15000); });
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
  const offered = await p.eval(`return document.querySelector('#au-host').value`);
  ok(offered === 'comms.kb3dprints.com', `a fresh install offers the public host (${offered})`);
  await p.eval(`${set('#au-host', host)} ${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)}`);
  await sleep(800);
  await p.eval(click('#au-go'));
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 30000);
}
const alive = () => { try { return adb('shell', 'pidof', 'com.devliquid.comms').trim(); } catch (e) { return ''; } };
const crashes = () => { try { return adb('logcat', '-d', '-b', 'crash'); } catch (e) { return ''; } };
// taps a button of Android's permission dialog by its text
function tapDialog(re) {
  for (let i = 0; i < 20; i++) {
    adb('shell', 'uiautomator', 'dump', '/sdcard/ui.xml');
    const xml = adb('shell', 'cat', '/sdcard/ui.xml');
    const m = [...xml.matchAll(/<node [^>]*text="([^"]*)"[^>]*bounds="\[(\d+),(\d+)\]\[(\d+),(\d+)\]"/g)].find((n) => re.test(n[1]));
    if (m) { adb('shell', 'input', 'tap', String((+m[2] + +m[4]) >> 1), String((+m[3] + +m[5]) >> 1)); return m[1]; }
    execFileSync('powershell', ['-NoProfile', '-Command', 'Start-Sleep -Milliseconds 400']);
  }
  return null;
}

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  adb('shell', 'pm', 'clear', 'com.devliquid.comms');
  adb('shell', 'pm', 'grant', 'com.devliquid.comms', 'android.permission.POST_NOTIFICATIONS');
  adb('shell', 'pm', 'revoke', 'com.devliquid.comms', 'android.permission.RECORD_AUDIO');
  adb('shell', 'pm', 'clear-permission-flags', 'com.devliquid.comms', 'android.permission.RECORD_AUDIO', 'user-set', 'user-fixed');
  adb('logcat', '-b', 'crash', '-c');
  adb('shell', 'am', 'start', '-n', 'com.devliquid.comms/.MainActivity');
  let pid = '';
  for (let i = 0; i < 50 && !pid; i++) { pid = alive(); if (!pid) await sleep(200); }
  await sleep(1500);
  adb('forward', 'tcp:9321', `localabstract:webview_devtools_remote_${pid}`);
  const P = await connect('phone', 'http://127.0.0.1:9321/json/list');
  ok(await signUp(P, PHONE_HOST, 'pat', 'phone password'), 'the phone creates an account');
  await P.eval(click('[data-act=new-space]'));
  await P.eval(`${set('#ns-name', 'Game Night')} ${click('#ns-create')}`);
  ok(await P.until(`return accounts[0].state.spaces.length === 1 && !!document.querySelector('.ch[data-act=voice]')`, 10000), 'it makes a space with a voice channel');

  console.log('joining a voice channel before the microphone is allowed');
  await P.eval(`document.querySelector('.ch[data-act=voice]').click(); return 1`).catch(() => {});
  await sleep(2500);
  ok(alive() === pid, 'comms is still running (it used to close here)' + (alive() === pid ? '' : '\n' + crashes().split('\n').slice(0, 12).join('\n')));
  const said = tapDialog(/^(Don.t allow|Deny)$/i);
  ok(!!said, 'Android asks to allow the microphone' + (said ? ` (tapped "${said}")` : ''));
  await sleep(2000);
  ok(alive() === pid, 'saying no: comms keeps running' + (alive() === pid ? '' : '\n' + crashes().split('\n').slice(0, 12).join('\n')));

  // and saying yes the next time works: the call starts
  if (alive() === pid) {
    await P.eval(`leaveCall(); return 1`).catch(() => {});
    await sleep(500);
    await P.eval(`document.querySelector('.ch[data-act=voice]').click(); return 1`).catch(() => {});
    const yes = tapDialog(/^(While using the app|Only this time|Allow)$/i);
    await sleep(2500);
    ok(alive() === pid && !!yes, 'asking again and allowing it: comms keeps running');
    ok(await P.until(`return !!Voice.call && !Voice.call.micError`, 8000), 'and the call has the microphone');
    ok(/In a call/.test(adb('shell', 'dumpsys', 'notification', '--noredact')), 'with the "In a call" notification that keeps it going');
  }
  ok(!crashes().includes('com.devliquid.comms'), 'no crash at all' );
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
