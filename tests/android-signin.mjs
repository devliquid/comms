// The Android app's sign-in screen, typed into with the phone's own input: a saved account whose server
// doesn't answer must not empty the form while you type, a bigger text size must not either, and an
// account of the old public host is set aside. Needs a debug build on the emulator.
// Usage: node tests/android-signin.mjs <comms binary> <scratch folder>
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [bin, scratch] = process.argv.slice(2);
const ADB = process.env.ADB || 'C:/Users/Devliquid/AppData/Local/Android/Sdk/platform-tools/adb.exe';
const adb = (...a) => execFileSync(ADB, a, { encoding: 'utf8' });
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const PKG = 'com.devliquid.comms', PORT = 18796, PHONE_HOST = `10.0.2.2:${PORT}`;
const host = spawn(bin, ['serve', '--port', String(PORT), '--host', PHONE_HOST, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' });
const shot = (f) => fs.writeFileSync(path.join(scratch, f), execFileSync(ADB, ['exec-out', 'screencap', '-p'], { maxBuffer: 64 << 20 }));
const saved = (url) => JSON.stringify([{ url, host: url.replace(/^https?:\/\//, ''), token: 'x', name: 'bruce', addr: 'bruce@old', priv: 'x', pub: 'x' }]);

async function attach() {
  let pid = '';
  for (let i = 0; i < 50 && !pid; i++) { try { pid = adb('shell', 'pidof', PKG).trim(); } catch (e) {} if (!pid) await sleep(200); }
  await sleep(1500);
  adb('forward', 'tcp:9313', `localabstract:webview_devtools_remote_${pid}`);
  let t; for (let i = 0; i < 60 && !t; i++) { try { t = (await (await fetch('http://127.0.0.1:9313/json/list')).json()).find((x) => x.type === 'page'); } catch (e) {} if (!t) await sleep(250); }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } };
  const ev = (expr) => new Promise((r, no) => { const i = ++id; waiting.set(i, (m) => m.result?.exceptionDetails ? no(new Error(m.result.exceptionDetails.exception?.description)) : r(m.result?.result?.value)); ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true } })); });
  return { ev, async until(x, ms = 15000) { const t0 = Date.now(); while (Date.now() - t0 < ms) { try { const v = await ev(x); if (v) return v; } catch (e) {} await sleep(200); } return null; }, close() { ws.close(); } };
}
async function start(seed) { // seed: accounts already saved in the app
  adb('shell', 'am', 'force-stop', PKG); adb('shell', 'am', 'start', '-n', PKG + '/.MainActivity');
  let P = await attach(); await P.until(`return !!document.querySelector('#root > *')`);
  if (!seed) return P;
  await P.ev(`localStorage.setItem('comms.accounts', ${JSON.stringify(seed)}); setTimeout(() => location.reload(), 50);`);
  await sleep(1500); await P.until(`return !!document.querySelector('#root > *')`); return P;
}
const type = async (P, sel, text) => { await P.ev(`const b = document.querySelector('${sel}'); b.scrollIntoView({ block: 'center' }); b.focus();`); await sleep(400); adb('shell', 'input', 'text', text); await sleep(900); };
const values = `return ['#au-name','#au-display','#au-pw','#au-pw2'].map((s) => document.querySelector(s)?.value).join('|')`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://127.0.0.1:${PORT}/api/info`)).ok) break; } catch (e) {} await sleep(100); }
  adb('shell', 'pm', 'clear', PKG); adb('shell', 'pm', 'grant', PKG, 'android.permission.POST_NOTIFICATIONS');

  let P = await start(saved('http://10.0.2.2:1'));
  await P.ev(`adding = true; authMode = 'up'; render(); window.__redraws = 0; new MutationObserver(() => window.__redraws++).observe(document.querySelector('#root'), { childList: true });`);
  await P.ev(`document.querySelector('#au-name').focus()`); await sleep(3000); // the first keyboard of a fresh emulator opens slowly
  await type(P, '#au-name', 'ann_85'); await type(P, '#au-display', 'Ann'); await type(P, '#au-pw', 'passwordone'); await type(P, '#au-pw2', 'passwordone');
  await sleep(15000);
  ok(await P.ev(`return accounts[0].backoff`) >= 8000, "the server that doesn't answer kept being tried");
  let v = await P.ev(values); ok(v === 'ann_85|Ann|passwordone|passwordone', `what was typed is still there after 20 seconds ("${v}")`);
  ok(await P.ev(`return window.__redraws`) === 0, 'and the form was never drawn again');
  shot('typed.png');
  adb('shell', 'settings', 'put', 'system', 'font_scale', '1.15'); await sleep(3000);
  v = await P.ev(values).catch((e) => 'page gone'); ok(v === 'ann_85|Ann|passwordone|passwordone', 'also after the phone\'s text size changes');
  adb('shell', 'settings', 'put', 'system', 'font_scale', '1.0'); await sleep(1500);
  adb('shell', 'input', 'keyevent', 'KEYCODE_HOME'); await sleep(2500); adb('shell', 'am', 'start', '-n', PKG + '/.MainActivity'); await sleep(2000);
  v = await P.ev(values).catch((e) => 'page gone'); ok(v === 'ann_85|Ann|passwordone|passwordone', 'and after leaving the app and coming back');
  await P.ev(`const h = document.querySelector('#au-host'); h.value = '${PHONE_HOST}'; h.dispatchEvent(new Event('input', { bubbles: true })); document.querySelector('#au-go').click();`);
  ok(await P.until(`return !!document.querySelector('.app .rail') && accounts.length === 2 && !!accounts[1].conn`, 30000), 'the account is made and signed in');
  P.close();

  adb('shell', 'pm', 'clear', PKG); adb('shell', 'pm', 'grant', PKG, 'android.permission.POST_NOTIFICATIONS');
  P = await start(saved('https://comms-host.onrender.com'));
  ok(await P.until(`return !!document.querySelector('#au-moved')`), 'an old Render account: the sign-in screen says comms moved');
  ok(await P.ev(`return document.querySelector('#au-host').value`) === 'comms.kb3dprints.com', 'and offers the new server');
  await P.ev(`document.querySelector('[data-mode=in]').click();`);
  await type(P, '#au-name', 'ann_85'); await type(P, '#au-pw', 'passwordone'); await sleep(12000);
  ok(await P.ev(`return document.querySelector('#au-name').value + '|' + document.querySelector('#au-pw').value`) === 'ann_85|passwordone', 'signing in: what was typed stays');
  await P.ev(`document.querySelector('.card').scrollTop = 0; document.activeElement.blur();`); await sleep(800); shot('moved.png');
  P.close();
} catch (e) { ok(false, e.stack); }
adb('shell', 'settings', 'put', 'system', 'font_scale', '1.0');
host.kill();
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
