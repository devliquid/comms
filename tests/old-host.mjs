// A comms that once used the old public host (comms-host.onrender.com, switched off) offers the new
// one, comms.kb3dprints.com, on the sign-in screen, also after a reinstall (the app's storage stays).
// Usage: node tests/old-host.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18799, HOST = `http://127.0.0.1:${PORT}`;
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

try {
  const p = await openBrowser('old', 19399);
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-host')`);
  // what 0.1.17 and earlier left behind after signing in to the Render host
  await p.eval(`localStorage.setItem('comms.lastHost', JSON.stringify('comms-host.onrender.com'));
    localStorage.setItem('comms.signin', JSON.stringify({ host: 'comms-host.onrender.com', name: 'bruce', remember: true }));`);
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-host')`);
  await p.eval(`document.querySelector('[data-mode=in]').click();`);
  await sleep(300);
  const host = await p.eval(`return document.querySelector('#au-host').value`);
  ok(host === 'comms.kb3dprints.com', `Sign in offers the new public host (${host})`);
  const name = await p.eval(`return document.querySelector('#au-name').value`);
  ok(name === '', `and doesn't fill in the old account's name, which isn't on the new host ("${name}")`);
  await p.eval(`document.querySelector('[data-mode=up]').click();`);
  await sleep(300);
  ok(await p.eval(`return document.querySelector('#au-host').value`) === 'comms.kb3dprints.com', 'Create account offers it too');
  ok(JSON.parse(await p.eval(`return localStorage.getItem('comms.lastHost')`)) === 'comms.kb3dprints.com', 'the change is kept');
  // someone else's own host is left alone
  await p.eval(`localStorage.setItem('comms.lastHost', JSON.stringify('chat.example.com')); localStorage.setItem('comms.signin', JSON.stringify({ host: 'chat.example.com', name: 'ann' }));`);
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-host')`);
  await p.eval(`document.querySelector('[data-mode=in]').click();`);
  await sleep(300);
  ok(await p.eval(`return document.querySelector('#au-host').value`) === 'chat.example.com', 'a host of your own stays as it is');
  ok(!p.errors.length, 'no script errors' + (p.errors.length ? ': ' + p.errors[0] : ''));
} catch (e) { ok(false, e.message); }
for (const pr of procs) try { pr.kill(); } catch (e) {}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
