// End-to-end test: two hosts, real accounts, nested channels, threads, wiki, files,
// end-to-end encrypted conversations across hosts (federation), live events and STUN.
// Usage: node tests/e2e.mjs <path to comms binary> <scratch folder>
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import dgram from 'node:dgram';

const [bin, scratch] = process.argv.slice(2);
if (!bin || !scratch) { console.error('usage: node tests/e2e.mjs <comms binary> <scratch folder>'); process.exit(2); }
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });

// Load the client's crypto.js exactly as the app uses it.
const ctx = { crypto: globalThis.crypto, TextEncoder, TextDecoder, btoa, atob, console };
vm.createContext(ctx);
vm.runInContext(fs.readFileSync(new URL('../ui/crypto.js', import.meta.url), 'utf8') + '\nthis.CX = CX;', ctx);
const CX = ctx.CX;

let failed = 0;
const ok = (cond, what) => { console.log((cond ? '  ok   ' : '  FAIL ') + what); if (!cond) failed++; };
const procs = [];
function host(port, stun) {
  const p = spawn(bin, ['serve', '--port', String(port), '--host', `127.0.0.1:${port}`, '--data', path.join(scratch, 'h' + port), '--name', 'Test ' + port, '--stun-port', String(stun), '--max-upload-mb', '2'], { stdio: ['ignore', 'pipe', 'pipe'] });
  p.stderr.on('data', (d) => process.env.VERBOSE && process.stderr.write(`[${port}] ${d}`));
  procs.push(p);
  return `http://127.0.0.1:${port}`;
}
async function waitUp(url) { for (let i = 0; i < 100; i++) { try { if ((await fetch(url + '/api/info')).ok) return; } catch (e) {} await new Promise((r) => setTimeout(r, 100)); } throw new Error('host did not start: ' + url); }

async function api(u, method, p, body) {
  const r = await fetch(u.url + p, { method, headers: { ...(u.token ? { Authorization: 'Bearer ' + u.token } : {}), ...(body ? { 'Content-Type': 'application/json' } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const v = await r.json().catch(() => ({}));
  if (!r.ok) { const e = new Error(v.error || r.status); e.status = r.status; throw e; }
  return v;
}
async function register(url, name, pw) {
  const keys = await CX.passwordKeys(pw, name);
  const id = await CX.newIdentity();
  const v = await api({ url }, 'POST', '/api/register', { name, display: name.toUpperCase(), auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) });
  const u = { url, name, token: v.token, addr: v.addr, priv: id.priv, pub: id.pub, id: v.user.id, events: [] };
  u.ws = new WebSocket(url.replace('http', 'ws') + '/api/ws?token=' + v.token);
  u.ws.onmessage = (e) => u.events.push(JSON.parse(e.data));
  await new Promise((r) => (u.ws.onopen = r));
  u.conn = (await waitEvent(u, (e) => e.t === 'hello')).conn;
  return u;
}
const waitEvent = async (u, pred, ms = 5000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = u.events.find(pred); if (e) return e; await new Promise((r) => setTimeout(r, 50)); } return null; };

try {
  const A = host(18741, 13478), B = host(18742, 0);
  await waitUp(A); await waitUp(B);
  const info = await api({ url: A }, 'GET', '/api/info');
  ok(info.host === '127.0.0.1:18741' && info.ice.length === 1, 'host info and built-in STUN listed');

  console.log('accounts');
  const ann = await register(A, 'ann', 'correct horse 1');
  const bob = await register(A, 'bob', 'battery staple 2');
  const cat = await register(B, 'cat', 'another pass 3');
  try { await register(A, 'ann', 'x'); ok(false, 'duplicate name refused'); } catch (e) { ok(e.status === 409, 'duplicate name refused'); }
  const k2 = await CX.passwordKeys('correct horse 1', 'ann');
  const login = await api({ url: A }, 'POST', '/api/login', { name: 'ann', auth_key: k2.authKey });
  const restored = await CX.openBackup(k2.sealKey, login.key_backup);
  ok(restored.d === ann.priv.d, 'sign-in restores the identity key from the sealed backup');
  try { await api({ url: A }, 'POST', '/api/login', { name: 'ann', auth_key: (await CX.passwordKeys('wrong', 'ann')).authKey }); ok(false, 'wrong password refused'); } catch (e) { ok(e.status === 401, 'wrong password refused'); }

  console.log('spaces, nested channels, threads');
  const sp = await api(ann, 'POST', '/api/spaces', { name: 'Friends' });
  ok(sp.channels.length === 3 && sp.role === 'owner', 'new space has a category, text and voice channel');
  const lobby = sp.channels.find((c) => c.kind === 'text');
  await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'games', kind: 'text', parent_id: lobby.id });
  let s2 = await api(ann, 'GET', '/api/spaces/' + sp.id);
  const games = s2.channels.find((c) => c.name === 'games');
  await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'minecraft', kind: 'text', parent_id: games.id });
  s2 = await api(ann, 'GET', '/api/spaces/' + sp.id);
  ok(s2.channels.find((c) => c.name === 'minecraft').parent_id === games.id, 'sub-channel inside a sub-channel');
  try { await api(ann, 'PATCH', '/api/channels/' + games.id, { parent_id: s2.channels.find((c) => c.name === 'minecraft').id }); ok(false, 'loops refused'); } catch (e) { ok(e.status === 400, 'a channel cannot move inside its own child'); }
  try { await api(bob, 'POST', '/api/spaces/join', { code: 'nope' }); ok(false, 'bad invite'); } catch (e) { ok(e.status === 404, 'bad invite refused'); }
  await api(bob, 'POST', '/api/spaces/join', { code: sp.invite });
  try { await api(bob, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'x' }); ok(false, 'members cannot make channels'); } catch (e) { ok(e.status === 403, 'members cannot make channels'); }
  bob.events.length = 0;
  const m1 = await api(ann, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hello @bob' });
  ok(!!(await waitEvent(bob, (e) => e.t === 'message' && e.message.id === m1.id)), 'live message reaches the other member');
  await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'a reply', thread_root: m1.id });
  const main = await api(bob, 'GET', `/api/channels/${lobby.id}/messages`);
  ok(main.messages.length === 1 && main.messages[0].replies === 1, 'thread replies stay out of the channel and are counted');
  const th = await api(bob, 'GET', `/api/channels/${lobby.id}/messages?thread=${m1.id}`);
  ok(th.messages.length === 2 && th.messages[1].thread_root === m1.id, 'thread lists its root and replies');
  try { await api(bob, 'DELETE', '/api/messages/' + m1.id); ok(false, 'cannot delete others'); } catch (e) { ok(e.status === 403, "members cannot delete others' messages"); }

  console.log('wiki');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/wiki/rules`, { title: 'Rules', body: '# Rules\n- be kind' });
  const w = await api(bob, 'GET', `/api/spaces/${sp.id}/wiki`);
  ok(w.pages.some((p) => p.slug === 'rules') && w.pages.some((p) => p.slug === 'welcome'), 'wiki pages readable by members');
  try { await api(bob, 'PUT', `/api/spaces/${sp.id}/wiki/x`, { title: 'x', body: '' }); ok(false, 'wiki write'); } catch (e) { ok(e.status === 403, 'members cannot change the wiki'); }

  console.log('files');
  const data = new Uint8Array(1024 * 1024).map((_, i) => i % 251);
  const up = await (await fetch(A + '/api/files?name=clip.bin', { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token }, body: data })).json();
  const got = new Uint8Array(await (await fetch(up.url)).arrayBuffer());
  ok(got.length === data.length && got[1000] === data[1000], 'upload and download a 1 MB file');
  const part = await fetch(up.url, { headers: { Range: 'bytes=10-19' } });
  ok(part.status === 206 && (await part.arrayBuffer()).byteLength === 10, 'byte ranges (video seeking)');
  const big = await fetch(A + '/api/files?name=big.bin', { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token }, body: new Uint8Array(3 * 1024 * 1024) });
  ok(big.status === 413, 'uploads over the host limit are refused');

  console.log('end-to-end encrypted conversation across two hosts');
  const conv = await api(ann, 'POST', '/api/convs', { members: ['bob', 'cat@127.0.0.1:18742'] });
  ok(conv.members.length === 3, 'group conversation with a person on another host');
  const look = await api(ann, 'GET', '/api/lookup?addr=' + encodeURIComponent('cat@127.0.0.1:18742'));
  ok(look.identity_pub === cat.pub, "the other host's public key is found through federation");
  const recipients = [{ addr: ann.addr, pub: ann.pub }, { addr: bob.addr, pub: bob.pub }, { addr: cat.addr, pub: cat.pub }];
  const msgId = CX.newId();
  const env = await CX.seal({ text: 'secret plans' }, { msgId, sender: ann.addr, myPriv: ann.priv, recipients });
  cat.events.length = 0;
  await api(ann, 'POST', `/api/convs/${conv.id}/messages`, { id: msgId, envelope: env });
  const stored = JSON.stringify(fs.readFileSync(path.join(scratch, 'h18741', 'comms.db')));
  ok(!stored.includes('secret plans'), 'the host stores no readable text');
  const ev = await waitEvent(cat, (e) => e.t === 'dm', 15000);
  ok(!!ev, 'message delivered to the other host and pushed live');
  if (ev) {
    const plain = await CX.open(ev.message.envelope, { msgId: ev.message.id, sender: ev.message.sender, senderPub: ann.pub, me: cat.addr, myPriv: cat.priv });
    ok(plain.text === 'secret plans', 'recipient on the other host decrypts it');
    const forged = await CX.open(ev.message.envelope, { msgId: ev.message.id, sender: bob.addr, senderPub: bob.pub, me: cat.addr, myPriv: cat.priv }).then(() => true, () => false);
    ok(!forged, 'cannot be passed off as coming from someone else');
  }
  const bplain = await CX.open(env, { msgId, sender: ann.addr, senderPub: ann.pub, me: bob.addr, myPriv: bob.priv });
  ok(bplain.text === 'secret plans', 'recipient on the same host decrypts it');
  const catList = await api(cat, 'GET', `/api/convs/${conv.id}/messages`);
  ok(catList.messages.length === 1, 'the other host keeps the conversation');
  // reply from the other host back
  const rid = CX.newId();
  const renv = await CX.seal({ text: 'count me in' }, { msgId: rid, sender: cat.addr, myPriv: cat.priv, recipients });
  ann.events.length = 0;
  await api(cat, 'POST', `/api/convs/${conv.id}/messages`, { id: rid, envelope: renv });
  const back = await waitEvent(ann, (e) => e.t === 'dm' && e.message.id === rid, 15000);
  ok(!!back && (await CX.open(back.message.envelope, { msgId: rid, sender: cat.addr, senderPub: cat.pub, me: ann.addr, myPriv: ann.priv })).text === 'count me in', 'reply travels back across hosts');
  // a forged federation message (no matching outbox entry) is refused
  const fake = await fetch(B + '/fed/inbox', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ origin: '127.0.0.1:18741', id: CX.newId(), conv: { id: conv.id, members: conv.members }, sender: ann.addr, envelope: env, created: 1 }) });
  ok(fake.status === 403, 'a forged federated message is refused (the sending host is asked)');

  console.log('voice signalling');
  const voice = sp.channels.find((c) => c.kind === 'voice');
  const [ac, bc] = [ann.conn, bob.conn];
  ann.ws.send(JSON.stringify({ t: 'voice_join', room: 'ch:' + voice.id }));
  await waitEvent(ann, (e) => e.t === 'voice_joined');
  bob.ws.send(JSON.stringify({ t: 'voice_join', room: 'ch:' + voice.id }));
  const joined = await waitEvent(bob, (e) => e.t === 'voice_joined');
  ok(joined && joined.peers.length === 1 && joined.peers[0].user_id === ann.id, 'second person learns who is in the call');
  bob.ws.send(JSON.stringify({ t: 'rtc', to: ann.id, to_conn: ac, data: { desc: { type: 'offer', sdp: 'x' } } }));
  const sig = await waitEvent(ann, (e) => e.t === 'rtc');
  ok(sig && sig.from === bob.id && sig.from_conn === bc, 'call set-up passes between the two');
  cat.ws.send(JSON.stringify({ t: 'voice_join', room: 'ch:' + voice.id }));
  await new Promise((r) => setTimeout(r, 300));
  ok(!cat.events.some((e) => e.t === 'voice_joined'), 'outsiders cannot join a space call');

  console.log('STUN');
  const sock = dgram.createSocket('udp4');
  const req = Buffer.alloc(20); req.writeUInt16BE(1, 0); req.writeUInt32BE(0x2112a442, 4); req.fill(9, 8);
  const reply = await new Promise((res) => { sock.on('message', res); sock.send(req, 13478, '127.0.0.1'); setTimeout(() => res(null), 2000); });
  sock.close();
  ok(reply && reply.readUInt16BE(0) === 0x0101, 'built-in STUN answers');

  console.log('client page');
  const page = await (await fetch(A + '/')).text();
  ok(page.includes('app.js') && (await fetch(A + '/app.js')).ok, 'the host serves the web client');
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) p.kill();
  console.log(failed ? `\n${failed} FAILED` : '\nall passed');
  process.exit(failed ? 1 : 0);
}
