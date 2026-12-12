// Own file storage: a host that keeps files in another folder, and one that keeps them in an
// S3-compatible bucket (a small stand-in bucket here that checks every signature itself).
// Usage: node tests/storage.mjs <comms binary> <scratch folder>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import crypto from 'node:crypto';
import vm from 'node:vm';

const [bin, scratch] = process.argv.slice(2);
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const cx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, console };
vm.createContext(cx);
vm.runInContext(fs.readFileSync(new URL('../ui/crypto.js', import.meta.url), 'utf8') + '\nthis.CX = CX;', cx);
const CX = cx.CX;

// ---- a stand-in bucket ----
const KEY = 'TESTKEY123', SECRET = 'test/secret+key', REGION = 'auto', BUCKET = 'club-files';
const objects = new Map(); const log = [];
const hmac = (k, d) => crypto.createHmac('sha256', k).update(d).digest();
const enc = (s, slash) => [...Buffer.from(s)].map((b) => (/[A-Za-z0-9\-_.~]/.test(String.fromCharCode(b)) || (slash && b === 47) ? String.fromCharCode(b) : '%' + b.toString(16).toUpperCase().padStart(2, '0'))).join('');
function signature(date, sts) { let k = hmac('AWS4' + SECRET, date.slice(0, 8)); k = hmac(k, REGION); k = hmac(k, 's3'); k = hmac(k, 'aws4_request'); return hmac(k, sts).toString('hex'); }
const bucket = http.createServer((req, res) => {
  const u = new URL(req.url, 'http://' + req.headers.host);
  const cors = { 'Access-Control-Allow-Origin': '*' };
  let good = false;
  if (u.searchParams.has('X-Amz-Signature')) {
    const q = [...u.searchParams].filter(([k]) => k !== 'X-Amz-Signature').sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0)).map(([k, v]) => enc(k) + '=' + enc(v)).join('&');
    const canon = `${req.method}\n${u.pathname}\n${q}\nhost:${req.headers.host}\n\nhost\nUNSIGNED-PAYLOAD`;
    const date = u.searchParams.get('X-Amz-Date');
    const sts = `AWS4-HMAC-SHA256\n${date}\n${date.slice(0, 8)}/${REGION}/s3/aws4_request\n${crypto.createHash('sha256').update(canon).digest('hex')}`;
    good = signature(date, sts) === u.searchParams.get('X-Amz-Signature') && u.searchParams.get('X-Amz-Credential').startsWith(KEY + '/');
  } else if (req.headers.authorization) {
    const date = req.headers['x-amz-date'];
    const canon = `${req.method}\n${u.pathname}\n\nhost:${req.headers.host}\nx-amz-content-sha256:${req.headers['x-amz-content-sha256']}\nx-amz-date:${date}\n\nhost;x-amz-content-sha256;x-amz-date\nUNSIGNED-PAYLOAD`;
    const sts = `AWS4-HMAC-SHA256\n${date}\n${date.slice(0, 8)}/${REGION}/s3/aws4_request\n${crypto.createHash('sha256').update(canon).digest('hex')}`;
    good = req.headers.authorization.endsWith('Signature=' + signature(date, sts)) && req.headers.authorization.includes('Credential=' + KEY + '/');
  }
  log.push({ method: req.method, path: u.pathname, good, query: Object.fromEntries(u.searchParams) });
  if (!good) { res.writeHead(403, cors); res.end('<Error><Code>SignatureDoesNotMatch</Code><Message>bad signature</Message></Error>'); return; }
  const prefix = `/${BUCKET}/`;
  if (!u.pathname.startsWith(prefix)) { res.writeHead(404, cors); res.end(); return; }
  const key = decodeURIComponent(u.pathname.slice(prefix.length));
  if (req.method === 'PUT') { const parts = []; req.on('data', (d) => parts.push(d)); req.on('end', () => { objects.set(key, { data: Buffer.concat(parts), type: req.headers['content-type'] }); res.writeHead(200, cors); res.end(); }); return; }
  if (req.method === 'DELETE') { objects.delete(key); res.writeHead(204, cors); res.end(); return; }
  const o = objects.get(key); if (!o) { res.writeHead(404, cors); res.end(); return; }
  const range = /bytes=(\d+)-(\d*)/.exec(req.headers.range || '');
  const head = { ...cors, 'Content-Type': u.searchParams.get('response-content-type') || o.type, 'Content-Disposition': u.searchParams.get('response-content-disposition') || '' };
  if (range) { const a = +range[1], b = range[2] ? +range[2] : o.data.length - 1; res.writeHead(206, { ...head, 'Content-Range': `bytes ${a}-${b}/${o.data.length}` }); res.end(o.data.subarray(a, b + 1)); return; }
  res.writeHead(200, head); res.end(o.data);
});
await new Promise((r) => bucket.listen(18799, '127.0.0.1', r));

function host(port, extraEnv, args = []) {
  const p = spawn(bin, ['serve', '--port', String(port), '--host', `127.0.0.1:${port}`, '--data', path.join(scratch, 'h' + port), '--stun-port', '0', ...args], { stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, ...extraEnv } });
  let err = ''; p.stderr.on('data', (d) => { err += d; });
  procs.push(p); p.err = () => err;
  return { url: `http://127.0.0.1:${port}`, p, err: () => err };
}
async function waitUp(url) { for (let i = 0; i < 100; i++) { try { if ((await fetch(url + '/api/info')).ok) return; } catch (e) {} await sleep(100); } throw new Error('host did not start'); }
async function account(url, name) {
  const keys = await CX.passwordKeys('pw ' + name, name); const id = await CX.newIdentity();
  const r = await fetch(url + '/api/register', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name, display: name, auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) }) });
  return (await r.json()).token;
}
const upload = async (url, token, name, data) => (await fetch(url + '/api/files?name=' + encodeURIComponent(name), { method: 'POST', headers: { Authorization: 'Bearer ' + token }, body: data })).json();

try {
  console.log('files in another folder (a NAS share)');
  const nas = path.join(scratch, 'nas share');
  const A = host(18791, {}, ['--files-dir', nas]);
  await waitUp(A.url);
  const ta = await account(A.url, 'ann');
  const data = crypto.randomBytes(300000);
  const f = await upload(A.url, ta, 'map.png', data);
  ok(fs.existsSync(path.join(nas, f.id)) && !fs.existsSync(path.join(scratch, 'h18791', 'files', f.id)), 'the upload lands in the chosen folder, not the data folder');
  const back = Buffer.from(await (await fetch(f.url)).arrayBuffer());
  ok(back.equals(data), 'and downloads the same');
  ok((await (await fetch(A.url + '/api/info')).json()).storage === 'folder', 'the host says files are kept in a folder');

  console.log('files in a bucket');
  const env = { COMMS_S3_ENDPOINT: 'http://127.0.0.1:18799', COMMS_S3_BUCKET: BUCKET, COMMS_S3_REGION: REGION, COMMS_S3_KEY: KEY, COMMS_S3_SECRET: SECRET };
  const B = host(18792, env);
  await waitUp(B.url);
  ok(B.err().includes('club-files') && !B.err().includes(SECRET), 'the host names the bucket in its log, never the secret');
  ok((await (await fetch(B.url + '/api/info')).json()).storage === 'bucket', 'the host says files are kept in a bucket');
  const tb = await account(B.url, 'bob');
  const big = crypto.randomBytes(2_500_000);
  const g = await upload(B.url, tb, 'clip 1.mp4', big);
  ok(objects.has('comms/' + g.id) && objects.get('comms/' + g.id).data.equals(big), 'the upload is in the bucket (2.5 MB, signed request accepted)');
  ok(objects.get('comms/' + g.id).type === 'video/mp4', 'with its type');
  ok(!fs.existsSync(path.join(scratch, 'h18792', 'files', g.id)), 'and not left on the host');
  const r = await fetch(g.url, { redirect: 'manual' });
  const loc = r.headers.get('location') || '';
  ok(r.status === 302 && loc.startsWith('http://127.0.0.1:18799/club-files/comms/' + g.id + '?') && loc.includes('X-Amz-Signature='), 'downloading sends people straight to the bucket with a signed link');
  const fromBucket = await fetch(g.url);
  ok(fromBucket.ok && Buffer.from(await fromBucket.arrayBuffer()).equals(big), 'the link works and the bytes match');
  ok(fromBucket.headers.get('content-type') === 'video/mp4' && fromBucket.headers.get('content-disposition').includes('clip 1.mp4'), 'with the right type and name');
  const part = await fetch(g.url, { headers: { Range: 'bytes=1000-1999' } });
  ok(part.status === 206 && Buffer.from(await part.arrayBuffer()).equals(big.subarray(1000, 2000)), 'video seeking (byte ranges) works through the bucket');
  ok(log.every((l) => l.good), 'every request the host made was signed correctly (' + log.length + ')');
  const tampered = new URL(loc); tampered.searchParams.set('response-content-type', 'text/html');
  ok((await fetch(tampered)).status === 403, 'a changed link is refused by the bucket');

  console.log('a bucket that fails');
  const C = host(18793, { ...env, COMMS_S3_SECRET: 'wrong' });
  await waitUp(C.url);
  const tc = await account(C.url, 'cat');
  const h = await upload(C.url, tc, 'notes.txt', Buffer.from('still here'));
  ok(h.id && (await (await fetch(h.url)).text()) === 'still here', 'if the bucket refuses, the file is kept on the host and still works');
  ok(C.err().includes('keeping it here'), 'and the host log says why');
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
  bucket.close();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
