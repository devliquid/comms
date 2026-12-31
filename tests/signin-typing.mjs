// What you type on the sign-in screen stays there: a saved account whose server doesn't answer keeps
// reconnecting in the background, and that must never empty the form (it did, up to 0.1.23). Accounts
// of the old public host (switched off for good) are set aside at the start.
// Usage: node tests/signin-typing.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18797, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));
for (let i = 0; i < 100; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }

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

const fill = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); }`;
const values = `return ['#au-name','#au-display','#au-pw','#au-pw2'].map((s) => document.querySelector(s)?.value).join('|')`;
const saved = (url) => JSON.stringify([{ url, host: url.replace(/^https?:\/\//, ''), token: 'x', name: 'bruce', addr: 'bruce@old', priv: 'x', pub: 'x' }]);

try {
  const p = await openBrowser('typing', 19397);
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-host')`);

  // 1. an account on a server that doesn't answer
  await p.eval(`localStorage.setItem('comms.accounts', ${JSON.stringify(saved('http://127.0.0.1:1'))});`);
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('.app .rail')`);
  await p.eval(`adding = true; authMode = 'up'; accounts[0].backoff = 200; render();`);
  await p.eval(`${fill('#au-name', 'ann_85')} ${fill('#au-display', 'Captain Ann')} ${fill('#au-pw', 'password one')} ${fill('#au-pw2', 'password')}
    const b = document.querySelector('#au-pw2'); b.focus(); window.__box = b; window.__tries = 0;
    const c = accounts[0].connect; accounts[0].connect = function () { window.__tries++; return c.call(this); };`);
  await sleep(9000);
  const tries = await p.eval(`return window.__tries`);
  ok(tries >= 2, `the server that doesn't answer was tried again while typing (${tries} times)`);
  const v = await p.eval(values);
  ok(v === 'ann_85|Captain Ann|password one|password', `everything typed is still there ("${v}")`);
  ok(await p.eval(`return document.activeElement === window.__box && document.contains(window.__box)`), 'the cursor is still in the same box');

  // 2. changing your mind between the three choices keeps what you typed
  await p.eval(`document.querySelector('[data-mode=in]').click();`);
  ok(await p.eval(`return document.querySelector('#au-name').value + '|' + document.querySelector('#au-pw').value`) === 'ann_85|password one', 'switching to Sign in keeps the name and password');
  await p.eval(`document.querySelector('[data-mode=up]').click();`);
  ok((await p.eval(values)).startsWith('ann_85|') && (await p.eval(values)).includes('|password one|'), 'and switching back does too');

  // 3. the form still works: make the account while the other server stays unreachable
  await p.eval(`${fill('#au-host', `127.0.0.1:${PORT}`)} ${fill('#au-pw2', 'password one')} document.querySelector('#au-go').click();`);
  ok(await p.until(`return !!document.querySelector('.app .rail') && accounts.length === 2 && !!accounts[1].conn`, 20000), 'the account is made and signed in');

  // 4. accounts of the old public host are set aside, with a line saying why
  await p.eval(`localStorage.setItem('comms.accounts', ${JSON.stringify(saved('https://comms-host.onrender.com'))});`);
  await p.go(HOST + '/');
  ok(await p.until(`return !!document.querySelector('#au-host')`), 'only an account on the old public host: the sign-in screen shows');
  ok(await p.eval(`return accounts.length === 0 && store.get('accounts', []).length === 0 && store.get('oldAccounts', []).length === 1`), 'the old account is set aside, not thrown away');
  ok(await p.eval(`return /new server/.test(document.querySelector('#au-moved')?.textContent || '')`), 'and the screen says comms moved');
  await p.shot('moved.png');
  ok(!p.errors.length, 'no script errors' + (p.errors.length ? ': ' + p.errors[0] : ''));
} catch (e) { ok(false, e.message); }
for (const pr of procs) try { pr.kill(); } catch (e) {}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
