// Every space's wiki starts with "How to use comms": the manual, chapter by chapter with its pictures,
// folded away until opened; the space's own pages (rules, guides, answers) come below it.
// Usage: node tests/help.mjs <comms binary> <scratch folder> [browser exe]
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
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18798, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));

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
const post = (p, text, extra = '') => p.eval(`${set('textarea[data-draft=main]', text)} ${extra} await send('main'); return true;`);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const man = fs.readFileSync(new URL('../docs/manual/manual.html', import.meta.url), 'utf8');
  const chapters = (man.match(/<section id="[\w-]+">\s*<h2>/g) || []).length;
  const r = await fetch(HOST + '/help.json'); const help = await r.json();
  ok(r.ok && help.length === chapters, `the host serves the help: ${help.length} chapters, like the manual`);
  ok(help.every((c) => !/src="img\//.test(c.html)), 'with every picture built in (works without the internet)');
  const A = await openBrowser('ann', 9371);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  await A.eval(`localStorage.removeItem('comms.helpOpen'); ${click('[data-act=new-space]')}`);
  await A.eval(`${set('#ns-name', 'Raid Night')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await A.eval(`closeModal(); go({ kind: 'space', spaceId: ${sp.id} }); return 1`);
  await A.until(`return !!document.querySelector('[data-act=tab][data-tab=wiki]')`);
  await A.eval(click('[data-act=tab][data-tab=wiki]'));
  ok(await A.until(`return !!document.querySelector('.help-group')`), 'the wiki has "How to use comms"');
  ok(await A.eval(`return !document.querySelector('.help-group').open`), 'folded away at first');
  await A.until(`return !!document.querySelector('.help-group')`);   ok(await A.until(`return /How to use comms at the top/.test(document.querySelector('.wiki .body').textContent)`), 'the space\u2019s Welcome page points to it');
  await A.eval(`document.querySelector('.help-group > summary').click(); return 1`);
  ok(await A.until(`return document.querySelector('.help-group').open && document.querySelectorAll('.help-group [data-act=wiki-page]').length === ${chapters}`), `clicking it opens the list of all ${chapters} chapters`);
  await A.eval(`document.querySelector('.help-group [data-slug="help:calls"]').click(); return 1`);
  ok(await A.until(`return /Voice calls/.test(document.querySelector('.main-head .title').textContent)`), 'a chapter opens in the wiki');
  ok(await A.until(`const imgs = [...document.querySelectorAll('.help-page img')]; imgs.slice(0, 3).forEach(i => i.loading = 'eager'); return imgs.length > 2 && imgs.slice(0, 3).every(i => i.complete && i.naturalWidth > 100)`, 8000), 'with its pictures');
  ok(await A.eval(`return !document.querySelector('[data-act=wiki-edit]')`), 'nobody edits it (it is the same in every space)');
  await A.shot('help.png');
  await A.eval(`[...document.querySelectorAll('.help-nav button')].pop().click(); return 1`);
  ok(await A.until(`return /Watch together/.test(document.querySelector('.main-head .title').textContent)`), 'the next-chapter button goes on to the next one');
  ok(await A.eval(`return document.querySelector('.help-group').open && document.querySelector('.help-group .ch.on').dataset.slug === 'help:watch'`), 'and the list shows where you are');
  // the space's own pages come below it
  await A.eval(`await accounts[0].api('PUT', '/api/spaces/${sp.id}/wiki/rules', { title: 'House rules', body: '# Be nice\\nNo spoilers.' }); return 1`);
  ok(await A.until(`return [...document.querySelectorAll('.side [data-act=wiki-page]')].some(e => e.dataset.slug === 'rules')`, 6000), 'the space\u2019s own page shows below it');
  ok(await A.eval(`const all = [...document.querySelectorAll('.side [data-act=wiki-page]')]; return all.findIndex(e => e.dataset.slug === 'rules') > all.findIndex(e => e.dataset.slug.startsWith('help:'))`), 'after the help');
  await A.eval(`document.querySelector('.side [data-slug=rules]').click(); return 1`);
  ok(await A.until(`return /House rules/.test(document.querySelector('.main-head .title').textContent) && !!document.querySelector('[data-act=wiki-edit]')`), 'and opens with Edit, as before');
  await A.go(HOST + '/'); await A.until(`return accounts[0] && accounts[0].state`, 15000);
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id} }); return 1`);
  await A.until(`return !!document.querySelector('[data-act=tab][data-tab=wiki]')`);
  await A.eval(click('[data-act=tab][data-tab=wiki]'));
  ok(await A.until(`return document.querySelector('.help-group') && document.querySelector('.help-group').open`), 'it stays open next time if you left it open');
  ok(A.errors.length === 0, 'no script errors' + (A.errors.length ? ' — ' + A.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
