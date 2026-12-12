// The desktop app keeps what you saved between starts: runs a host and the app (headless) twice,
// and checks the app comes back on the same local address with you still signed in, that a
// wiped window profile gets everything back from the app's folder, and that the sign-in box
// remembers host and name (and the password only when "Remember password" is ticked).
// Usage: node tests/signin.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18783, HOST = `127.0.0.1:${PORT}`;
const home = path.join(scratch, 'app');
const host = spawn(bin, ['serve', '--port', String(PORT), '--host', HOST, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' });
let app = null, chrome = null, page = null;

function startApp() {
  try { fs.rmSync(path.join(home, 'app.port')); } catch (e) {}
  app = spawn(bin, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: home, COMMS_HEADLESS: '1', COMMS_APP_PORT: '' } });
}
async function appPort() {
  for (let i = 0; i < 100; i++) { try { const p = +fs.readFileSync(path.join(home, 'app.port'), 'utf8'); if (p && (await fetch(`http://127.0.0.1:${p}/local/info`)).ok) return p; } catch (e) {} await sleep(150); }
  return 0;
}
async function stopApp() { app.kill(); await sleep(600); }

async function openPage(profile, url) {
  chrome = spawn(browser, ['--headless=new', '--remote-debugging-port=9321', `--user-data-dir=${path.join(scratch, profile)}`, '--window-size=1200,820', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  let target;
  for (let i = 0; i < 100 && !target; i++) { try { target = (await (await fetch('http://127.0.0.1:9321/json/list')).json()).find((t) => t.type === 'page' && !t.url.startsWith('chrome')); } catch (e) {} if (!target) await sleep(150); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map(); const errors = [];
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); } if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description); };
  const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  await cmd('Runtime.enable'); await cmd('Page.enable');
  const p = {
    errors, ws,
    async ev(expr) { const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description); return r.result?.result?.value; },
    async until(expr, ms = 15000) { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await this.ev(expr); if (v) return v; } catch (e) {} await sleep(150); } return null; },
    async shot(f) { const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(scratch, f), Buffer.from(r.result.data, 'base64')); },
    async go(u) { await cmd('Page.navigate', { url: u }); await sleep(700); },
  };
  await p.go(url);
  return p;
}
async function closePage() { try { page.ws.close(); } catch (e) {} chrome.kill(); await sleep(800); }
const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); }`;

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(`http://${HOST}/api/info`)).ok) break; } catch (e) {} await sleep(100); }
  startApp();
  const port1 = await appPort();
  ok(port1 > 0, 'the app starts on a local address');
  page = await openPage('profile-1', `http://127.0.0.1:${port1}/`);
  await page.until(`return !!document.querySelector('[data-mode=up]')`);
  await page.ev(`document.querySelector('[data-mode=up]').click();`);
  await page.ev(`${set('#au-host', HOST)} ${set('#au-name', 'kim')} ${set('#au-display', 'Kim')} ${set('#au-pw', 'password one')} ${set('#au-pw2', 'password one')} document.querySelector('#au-go').click();`);
  ok(await page.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'Kim creates an account in the app');
  await page.ev(`AudioPrefs.set({ mode: 'ptt' });`);
  await sleep(900); // the copy is written shortly after a change
  await closePage();
  await stopApp();

  // start again: same address, still signed in
  startApp();
  const port2 = await appPort();
  ok(port2 === port1, `the app comes back on the same local address (${port1} → ${port2})`);
  page = await openPage('profile-1', `http://127.0.0.1:${port2}/`);
  ok(await page.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'after a restart Kim is still signed in');
  ok(await page.ev(`return AudioPrefs.get().mode === 'ptt'`), 'and the audio settings are kept');
  await closePage();
  await stopApp();

  // a fresh window profile (nothing saved in the window): the app's folder has a copy
  ok(fs.existsSync(path.join(home, 'ui-store.json')), 'a copy of the saved settings is in the app folder');
  startApp();
  const port3 = await appPort();
  page = await openPage('profile-2', `http://127.0.0.1:${port3}/`);
  ok(await page.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'with an empty window profile, Kim is signed back in from the copy');

  // the sign-in box: sign out, then come back to it
  await page.ev(`window.confirm = () => true; document.querySelector('[data-act=settings]').click();`);
  await page.until(`return !!document.querySelector('[data-acc-out]')`);
  await page.ev(`document.querySelector('[data-acc-out]').click();`);
  ok(await page.until(`return !!document.querySelector('#au-host')`), 'signed out: the sign-in box shows');
  ok(await page.ev(`return document.querySelector('#au-host').value === ${JSON.stringify(HOST)} && document.querySelector('#au-name').value === 'kim'`), 'host and name are filled in');
  ok(await page.ev(`return document.querySelector('#au-pw').value === '' && !document.querySelector('#au-remember').checked`), 'the password is not kept unless asked');
  await page.shot('signin-1-remembered.png');
  // sign in with Remember password
  await page.ev(`${set('#au-pw', 'password one')} document.querySelector('#au-remember').click(); document.querySelector('#au-go').click();`);
  ok(await page.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'Kim signs in again with Remember password ticked');
  await page.ev(`document.querySelector('[data-act=settings]').click();`);
  await page.until(`return !!document.querySelector('[data-acc-out]')`);
  await page.ev(`document.querySelector('[data-acc-out]').click();`);
  await page.until(`return !!document.querySelector('#au-host')`);
  ok(await page.ev(`return document.querySelector('#au-pw').value === 'password one' && document.querySelector('#au-remember').checked`), 'now the password is filled in too, with the box ticked');
  await page.shot('signin-2-password.png');
  // typing another name clears it; going back brings it back
  await page.ev(`${set('#au-name', 'kimberly')}`);
  ok(await page.ev(`return document.querySelector('#au-pw').value === ''`), 'a different name does not get Kim\u2019s password');
  await page.ev(`${set('#au-name', 'kim')}`);
  ok(await page.ev(`return document.querySelector('#au-pw').value === 'password one'`), 'back to Kim, the password comes back');
  // unticking forgets it
  await page.ev(`document.querySelector('#au-remember').click();`);
  ok(await page.ev(`return !Object.keys(store.get('passwords', {})).length`), 'unticking Remember password forgets it at once');
  // the host and name survive a restart while signed out
  await sleep(900);
  await closePage(); await stopApp();
  startApp();
  const port4 = await appPort();
  page = await openPage('profile-2', `http://127.0.0.1:${port4}/`);
  ok(await page.until(`return document.querySelector('#au-host')?.value === ${JSON.stringify(HOST)} && document.querySelector('#au-name').value === 'kim'`), 'after a restart the sign-in box still has host and name');
  ok(page.errors.length === 0, 'no script errors' + (page.errors.length ? ': ' + page.errors.join(' | ') : ''));
  await closePage();
} catch (e) {
  console.log('  FAIL ' + e.stack); failed++;
} finally {
  try { app.kill(); } catch (e) {} try { chrome.kill(); } catch (e) {} host.kill();
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
