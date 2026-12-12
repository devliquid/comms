// Prints docs/manual/manual.html to docs/manual/comms-manual.pdf with headless Chrome, with the
// version from Cargo.toml and page numbers. Take the pictures first with docs/manual/shots.mjs.
// Usage: node docs/manual/make-pdf.mjs [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const dir = path.dirname(fileURLToPath(import.meta.url));
const browser = process.argv[2] || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const version = fs.readFileSync(path.join(dir, '../../Cargo.toml'), 'utf8').match(/^version = "(.+)"/m)[1];
const html = fs.readFileSync(path.join(dir, 'manual.html'), 'utf8').replaceAll('{{VERSION}}', version);
const tmp = path.join(dir, '.manual-print.html');
fs.writeFileSync(tmp, html);
const prof = path.join(process.env.TEMP || dir, 'comms-manual-profile');
const p = spawn(browser, ['--headless=new', '--remote-debugging-port=9377', `--user-data-dir=${prof}`, '--no-first-run', 'about:blank'], { stdio: 'ignore' });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
try {
  let t;
  for (let i = 0; i < 60 && !t; i++) { try { t = (await (await fetch('http://127.0.0.1:9377/json/list')).json()).find((x) => x.type === 'page' && !x.url.startsWith('chrome')); } catch (e) {} if (!t) await sleep(200); }
  const ws = new WebSocket(t.webSocketDebuggerUrl); await new Promise((r) => (ws.onopen = r));
  let id = 0; const wait = {};
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (wait[m.id]) { wait[m.id](m); delete wait[m.id]; } };
  const cmd = (method, params = {}) => new Promise((r) => { wait[++id] = r; ws.send(JSON.stringify({ id, method, params })); });
  await cmd('Page.enable');
  await cmd('Page.navigate', { url: pathToFileURL(tmp).href });
  for (let i = 0; i < 100; i++) { const r = await cmd('Runtime.evaluate', { expression: "document.readyState === 'complete' && [...document.images].every(i => i.complete && i.naturalWidth > 0)", returnByValue: true }); if (r.result.result.value) break; await sleep(200); }
  const missing = (await cmd('Runtime.evaluate', { expression: "[...document.images].filter(i => !i.naturalWidth).map(i => i.getAttribute('src')).join(', ')", returnByValue: true })).result.result.value;
  if (missing) throw new Error('pictures missing: ' + missing);
  const foot = `<div style="font: 8px Segoe UI, sans-serif; color: #8693a0; width: 100%; padding: 0 16mm; display: flex; justify-content: space-between"><span>comms ${version} user manual</span><span><span class="pageNumber"></span> / <span class="totalPages"></span></span></div>`;
  const r = await cmd('Page.printToPDF', { printBackground: true, preferCSSPageSize: true, displayHeaderFooter: true, headerTemplate: '<div></div>', footerTemplate: foot, generateDocumentOutline: true, generateTaggedPDF: true });
  if (!r.result) throw new Error(JSON.stringify(r.error));
  const out = path.join(dir, 'comms-manual.pdf');
  fs.writeFileSync(out, Buffer.from(r.result.data, 'base64'));
  console.log(`${out}: ${(fs.statSync(out).size / 1048576).toFixed(1)} MB`);
} finally {
  p.kill(); fs.rmSync(tmp, { force: true });
}
process.exit(0);
