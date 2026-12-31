#!/usr/bin/env node
// Mac: lets every test here run in the Mac's own web view. It takes the place of Chrome as the tests'
// "browser exe": it opens the comms window (built with --features drive; COMMS_BIN) with a made-up
// microphone, camera and screen, and answers the few remote control questions the tests ask.
//   COMMS_BIN=target/release/comms node tests/ui.mjs target/release/comms /tmp/t tests/mac-browser.mjs
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';

const arg = (n) => (process.argv.find((a) => a.startsWith(`--${n}=`)) || '').split('=').slice(1).join('=');
const port = +arg('remote-debugging-port'), home = path.join(arg('user-data-dir'), 'webkit');
let [w, h] = (arg('window-size') || '1400,880').split(',').map(Number);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
fs.mkdirSync(home, { recursive: true });
const app = spawn(process.env.COMMS_BIN, [], { stdio: ['ignore', 'inherit', 'inherit'], env: { ...process.env, COMMS_HOME: home, COMMS_HEADLESS: undefined, COMMS_APP_PORT: '0', COMMS_MOCK: arg('use-file-for-fake-audio-capture') ? '' : '1' } });
const end = () => { app.kill(); process.exit(); };
app.on('exit', () => process.exit()); for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, end);
let line = Promise.resolve();
const ask = (x) => (line = line.then(async () => {
  const said = path.join(home, 'said.json');
  fs.rmSync(said, { force: true }); fs.writeFileSync(path.join(home, 'ask.new'), x); fs.renameSync(path.join(home, 'ask.new'), path.join(home, 'ask.js'));
  for (let i = 0; i < 6000; i++) { if (fs.existsSync(said)) return JSON.parse(fs.readFileSync(said, 'utf8')); await sleep(10); }
  return { error: 'the window does not answer' };
}));
// an answer that takes long must not hold up the others, so it is started and then fetched
let n = 0;
async function run(expr, wait) {
  const k = 'r' + ++n;
  const st = await ask(`window.__r = window.__r || {}; const v = (async () => (${expr}\n))(); v.then((v) => (__r.${k} = { v }), (e) => (__r.${k} = { e: String((e && e.stack && e.message + '\\n' + e.stack) || e) })); return 1`);
  if (st.error) return { e: st.error };
  if (!wait) return { v: undefined };
  for (let i = 0; i < 12000; i++) {
    const a = await ask(`const x = (window.__r || {}).${k}; if (!x) return window.__r ? '' : 'gone'; delete __r.${k}; return JSON.stringify(x)`);
    if (a.error) return { e: a.error }; if (a.value === 'gone') return { v: undefined }; if (a.value) return JSON.parse(a.value);
    await sleep(15);
  }
  return { e: 'no answer' };
}
let at = '', before = '';
async function answer(m, p, send) {
  if (/history\.back\(\)/.test(p.expression || '')) { at = before; await ask(`//go ${w} ${h} ${before}`); return { result: {} }; } // the app has no Back button
  if (m === 'Runtime.evaluate') {
    const r = await run(p.expression, p.awaitPromise);
    const bad = await ask('const b = window.__bad || []; window.__bad = []; return JSON.stringify(b)');
    for (const t of JSON.parse(bad.value || '[]')) send({ method: 'Runtime.exceptionThrown', params: { exceptionDetails: { text: t, exception: { description: t } } } });
    return r.e ? { exceptionDetails: { text: r.e } } : { result: { value: r.v } };
  }
  if (m === 'Page.navigate') { before = at; at = p.url; await ask(`//go ${w} ${h} ${p.url}`); return {}; }
  if (m === 'Page.reload') { await ask('setTimeout(() => location.reload(), 0); return 1'); return {}; }
  if (m === 'Emulation.setDeviceMetricsOverride') { await ask(`//go ${p.width} ${p.height} `); await sleep(300); return {}; }
  if (m === 'Emulation.clearDeviceMetricsOverride') { await ask(`//go ${w} ${h} `); await sleep(300); return {}; }
  if (m === 'Page.captureScreenshot') { const f = path.join(home, 'shot.png'); await ask('//shot ' + f); return { data: fs.readFileSync(f).toString('base64') }; }
  if (!/\.enable$/.test(m)) console.log('       (not on a Mac: ' + m + ')');
  return {};
}
const srv = http.createServer((q, r) => { r.setHeader('Content-Type', 'application/json'); r.end(JSON.stringify([{ type: 'page', url: 'about:blank', webSocketDebuggerUrl: `ws://127.0.0.1:${port}/page` }])); });
srv.on('upgrade', (q, s) => {
  s.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + createHash('sha1').update(q.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64') + '\r\n\r\n');
  const send = (o) => { const b = Buffer.from(JSON.stringify(o)), l = b.length; let hd; if (l < 126) hd = Buffer.from([0x81, l]); else if (l < 65536) { hd = Buffer.from([0x81, 126, 0, 0]); hd.writeUInt16BE(l, 2); } else { hd = Buffer.alloc(10); hd[0] = 0x81; hd[1] = 127; hd.writeBigUInt64BE(BigInt(l), 2); } s.write(Buffer.concat([hd, b])); };
  let buf = Buffer.alloc(0), parts = [];
  s.on('error', () => {});
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    for (;;) {
      if (buf.length < 2) return;
      let l = buf[1] & 127, o = 2;
      if (l === 126) { if (buf.length < 4) return; l = buf.readUInt16BE(2); o = 4; } else if (l === 127) { if (buf.length < 10) return; l = Number(buf.readBigUInt64BE(2)); o = 10; }
      if (buf.length < o + 4 + l) return;
      const mask = buf.subarray(o, o + 4), x = Buffer.from(buf.subarray(o + 4, o + 4 + l)), op = buf[0] & 15, fin = buf[0] & 128;
      for (let i = 0; i < l; i++) x[i] ^= mask[i & 3];
      buf = buf.subarray(o + 4 + l);
      if (op === 8) { s.end(); return; }
      if (op > 2) continue;
      parts.push(x); if (!fin) continue;
      const m = JSON.parse(Buffer.concat(parts).toString()); parts = [];
      answer(m.method, m.params || {}, send).then((result) => send({ id: m.id, result }), (e) => send({ id: m.id, result: { exceptionDetails: { text: String(e) } } }));
    }
  });
});
for (let i = 0; i < 200 && (await ask('return 1')).error; i++) await sleep(100);
srv.listen(port, '127.0.0.1');
