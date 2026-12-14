// Settings → Host usage: only people in COMMS_ADMINS see it; it shows the month's bandwidth, the
// server, comms's own numbers and (with a DigitalOcean key) what was spent this month.
// Usage: node tests/host-usage.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import zlib from 'node:zlib';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what, why) => { console.log((c ? '  ok   ' : '  FAIL ') + what + (!c && why ? '  [' + String(why).replace(/\n/g, ' / ') + ']' : '')); if (!c) failed++; };
const procs = [];
const PORT = 18797, HOST = `http://127.0.0.1:${PORT}`;
// a stand-in for DigitalOcean's API
import http from 'node:http';
const DO_PORT = 18798; let doCalls = 0;
const fake = http.createServer((req, res) => {
  doCalls++;
  if (req.headers.authorization !== 'Bearer test-do-key') { res.writeHead(401); return res.end('{}'); }
  res.writeHead(200, { 'Content-Type': 'application/json' });
  if (req.url.startsWith('/v2/customers/my/balance')) return res.end(JSON.stringify({ month_to_date_usage: '4.17', month_to_date_balance: '4.17', account_balance: '0.00', generated_at: new Date().toISOString() }));
  if (req.url.startsWith('/v2/droplets')) return res.end(JSON.stringify({ droplets: [{ name: 'comms-test', size_slug: 's-1vcpu-1gb', memory: 1024, disk: 25, region: { name: 'New York 3' }, size: { price_monthly: 6, transfer: 1 }, networks: { v4: [{ ip_address: '127.0.0.1' }] } }] }));
  res.writeHead(404); res.end('{}');
}).listen(DO_PORT);
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0', '--relay-port', '0'],
  { stdio: 'ignore', env: { ...process.env, COMMS_ADMINS: 'ann', COMMS_DO_TOKEN: 'test-do-key', COMMS_DO_API: `http://127.0.0.1:${DO_PORT}`, COMMS_RELAY_IP: '127.0.0.1' } }));

const cx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, console };
vm.createContext(cx);
vm.runInContext(fs.readFileSync(new URL('../ui/crypto.js', import.meta.url), 'utf8') + '\nthis.CX = CX;', cx);
const CX = cx.CX;
async function api(u, method, p, body) {
  const r = await fetch(HOST + p, { method, headers: { ...(u.token ? { Authorization: 'Bearer ' + u.token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(v.error || r.status); e.status = r.status; throw e; }
  return v;
}
async function apiUser(name) {
  const keys = await CX.passwordKeys('pass ' + name, name);
  const id = await CX.newIdentity();
  const v = await api({}, 'POST', '/api/register', { name, display: name[0].toUpperCase() + name.slice(1), auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) });
  const u = { name, token: v.token, id: v.user.id, events: [] };
  u.ws = new WebSocket(HOST.replace('http', 'ws') + '/api/ws?token=' + v.token);
  u.ws.onmessage = (e) => u.events.push(JSON.parse(e.data));
  await new Promise((r) => (u.ws.onopen = r));
  return u;
}
const status = async (f) => { try { await f(); return 200; } catch (e) { return e.status; } };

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
const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); el.dispatchEvent(new Event('change', {bubbles:true})); }`;
const click = (sel) => `document.querySelector(${JSON.stringify(sel)}).click();`;
const key = (sel, k) => `document.querySelector(${JSON.stringify(sel)}).dispatchEvent(new KeyboardEvent('keydown', { key: ${JSON.stringify(k)}, bubbles: true, cancelable: true }));`;
async function signUp(p, name, pw) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('[data-mode=up]')`);
  await p.eval(click('[data-mode=up]'));
  await p.eval(`${set('#au-name', name)} ${set('#au-display', name[0].toUpperCase() + name.slice(1))} ${set('#au-pw', pw)} ${set('#au-pw2', pw)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}

const tabs = (p) => p.eval(`return [...document.querySelectorAll('.settings nav button')].map(b => b.textContent)`);
try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const bob = await apiUser('bob');
  ok(await status(() => api(bob, 'GET', '/api/host/usage')) === 403, 'someone not in COMMS_ADMINS can\u2019t read the usage');
  ok(await status(() => api({}, 'GET', '/api/host/usage')) === 401, 'nor can someone signed out');
  ok((await api(bob, 'GET', '/api/state')).host_admin === false, 'their state says they are not a host admin');

  const A = await openBrowser('ann', 9373);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await A.eval(`return accounts[0].state.host_admin === true`), 'Ann is a host admin');
  const u = await A.eval(`return await accounts[0].api('GET', '/api/host/usage')`);
  ok(u && u.comms.accounts === 2, 'the report counts the accounts', JSON.stringify(u?.comms));
  ok(u.billing.month_to_date_usage === '4.17' && u.billing.server?.plan === 's-1vcpu-1gb', 'it reads this month\u2019s spending and the plan from DigitalOcean', JSON.stringify(u.billing));
  ok(u.live.online >= 1 && typeof u.bandwidth.sent === 'number', 'it shows who is on and the bandwidth', JSON.stringify(u.live));
  const calls = doCalls;
  await A.eval(`return await accounts[0].api('GET', '/api/host/usage')`);
  ok(doCalls === calls, 'DigitalOcean is asked at most every 10 minutes');

  await A.eval(`settingsDialog('usage'); return 1`);
  ok((await tabs(A)).includes('Host usage'), 'Settings has Host usage for her');
  ok(await A.until(`return document.querySelector('#sec').textContent.includes('$4.17')`, 8000), 'the page shows what was spent this month');
  const text = await A.eval(`return document.querySelector('#sec').textContent`);
  for (const w of ['Bandwidth this month', 's-1vcpu-1gb', '$6.00 a month', 'Accounts', 'Spaces', 'On now'])
    ok(text.includes(w), `the page shows \u201c${w}\u201d`, text.slice(0, 300));
  ok(/of 1,000 GB/.test(text) || !u.bandwidth.days.length, 'the allowance comes from the plan (1 TB)', text.slice(0, 400));
  await A.eval(`document.querySelector('#us-refresh').click(); return 1`);
  ok(await A.until(`return document.querySelector('#sec').textContent.includes('$4.17')`, 8000), 'Refresh reads it again');
  await A.shot('host-usage.png');

  // what a Linux host with files in Cloudflare R2 adds: the server card, past months and the bucket
  await A.eval(`const real = accounts[0].api.bind(accounts[0]); accounts[0].api = async (m, p, b) => {
    const v = await real(m, p, b); if (p !== '/api/host/usage') return v;
    const day = (d) => ({ date: v.bandwidth.month + '-' + String(d).padStart(2, '0'), in: 2e8 * d, out: 9e8 * d });
    v.bandwidth.days = [1, 2, 3, 4, 5].map(day); v.bandwidth.sent = 1.35e10; v.bandwidth.received = 3e9; v.bandwidth.over_usd = 0;
    v.bandwidth.months = [{ month: v.bandwidth.month, in: 3e9, out: 1.35e10 }, { month: '2026-11', in: 1e9, out: 4.2e9 }];
    v.disk = { total: 25e9, free: 20e9 }; v.memory = { total: 1e9, available: 4e8, swap_total: 0, swap_free: 0 };
    v.load = { one: 0.12, five: 0.1, fifteen: 0.08, cpus: 1 }; v.uptime = 90061;
    v.bucket = { bucket: 'comms-files', r2: true, bytes: 2.5e9, files: 41, estimated_monthly_usd: 0 };
    v.live.relayed_calls = 1; v.live.calls = 1; v.live.in_calls = 2;
    return v; }; settingsDialog('usage'); return 1`);
  ok(await A.until(`return document.querySelector('#sec').textContent.includes('comms-files')`, 8000), 'a Linux host\u2019s page opens');
  const t2 = await A.eval(`return document.querySelector('#sec').textContent`);
  for (const w of ['13.5 GB of 1,000 GB', '1.35% of this month', 'Disk', '1 days 1 hours 1 minutes', '2026-11', 'Files in Cloudflare R2', '41 files', 'inside the free 10 GB', '1 through the relay'])
    ok(t2.includes(w), `it shows \u201c${w}\u201d`, t2.slice(0, 600));
  ok(await A.eval(`return document.querySelectorAll('.usage-chart > div').length`) === 5, 'a bar for each day');
  await A.eval(`document.querySelector('#sec').scrollTop = 0; return 1`);
  await A.shot('host-usage-linux.png');

  const B = await openBrowser('bob', 9374);
  await B.go(HOST + '/');
  await B.until(`return !!document.querySelector('[data-mode=in]') || !!document.querySelector('#au-name')`);
  ok(await signUp(B, 'cara', 'password three'), 'Cara signs up');
  await B.eval(`settingsDialog('account'); return 1`);
  ok(!(await tabs(B)).includes('Host usage'), 'Settings has no Host usage for someone else');
  ok(A.errors.length === 0 && B.errors.length === 0, 'no script errors' + [...A.errors, ...B.errors].join(' | '));
} catch (e) {
  console.log('EXC ' + (e.stack || e)); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
  fake.close();
}
console.log(failed ? `\n${failed} check(s) FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
