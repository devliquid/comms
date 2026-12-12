// Reactions, replies, editing, @mentions, unread counts, muting, roles and bans, pins, search,
// status and presence, and sound effects: two people in headless Chrome/Edge and a third over the API.
// Usage: node tests/social.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const [bin, scratch, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18771, HOST = `http://127.0.0.1:${PORT}`;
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
    '--autoplay-policy=no-user-gesture-required', '--window-size=1400,880', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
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
  const A = await openBrowser('ann', 9321), B = await openBrowser('bob', 9322);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  ok(await signUp(B, 'bob', 'password two'), 'Bob signs up');
  for (const p of [A, B]) await p.eval(`window.confirm = () => true; return 1`);
  const cat = await apiUser('cat'), dan = await apiUser('dan');

  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Club')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  const sp = await A.eval(`return accounts[0].state.spaces[0]`);
  const ch = sp.channels.find((c) => c.kind === 'text').id, voiceCh = sp.channels.find((c) => c.kind === 'voice')?.id;
  await B.eval(`await accounts[0].api('POST', '/api/spaces/join', { code: ${JSON.stringify(sp.invite)} }); return 1`);
  await api(cat, 'POST', '/api/spaces/join', { code: sp.invite });
  await B.until(`return accounts[0].state.spaces.length === 1`);
  await A.until(`return accounts[0].state.spaces[0].members.length === 3`);
  ok(await A.until(`const ids = accounts[0].state.spaces[0].members.filter(m => m.name !== 'ann').map(m => m.id); return ids.every(id => accounts[0].online.has(id))`), 'Ann sees Bob and Cat online as soon as they join');
  ok(await B.until(`return accounts[0].online.has(${await A.eval(`return accounts[0].state.user.id`)})`), 'and Bob sees Ann online');

  console.log('unread counts and @mentions');
  // Ann waits in another channel of the same space
  await A.eval(`await accounts[0].api('POST', '/api/spaces/${sp.id}/channels', { name: 'other', kind: 'text' }); return 1`);
  const other = await A.until(`return accounts[0].state.spaces[0].channels.find(c => c.name === 'other')?.id`);
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${other}, tab: 'channels' }); return 1`);
  await A.until(`return accounts[0].msgs.has(${other})`);
  await sleep(300);
  ok(await A.eval(`return view.channelId === ${other}`), 'Ann waits in another channel');
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await B.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  const sfx0 = await A.eval(`return commsSfx.count`);
  await post(B, 'hello everyone, pizza tonight?');
  await post(B, 'hey @ann are you coming?');
  ok(await A.until(`const c = accounts[0].state.spaces[0].channels.find(c => c.id === ${ch}); return c.unread === 2 && c.mentions === 1`), 'two unread messages and one mention counted while away');
  ok(await A.until(`return document.querySelector('.ch[data-id="${ch}"] .badge.sm')?.textContent === '1' && document.querySelector('.ch[data-id="${ch}"]').classList.contains('unread')`), 'the channel shows the unread mark and a mention badge');
  ok(await A.eval(`return commsSfx.last === 'mention' && commsSfx.count > ${sfx0}`), 'a mention plays the mention sound');
  await api(cat, 'POST', `/api/channels/${ch}/messages`, { body: 'one more from cat' });
  const fresh = await A.eval(`return (await accounts[0].api('GET', '/api/state')).spaces[0].channels.find(c => c.id === ${ch})`);
  ok(fresh.unread === 3 && fresh.mentions === 1, 'the host keeps the counts (3 unread, 1 mention) for the next start');
  await A.eval(`go({ channelId: ${ch} }); return 1`);
  ok(await A.until(`return document.querySelectorAll('#msgs .msg').length === 3`), 'Ann opens the channel and sees the messages');
  ok(await A.until(`return !document.querySelector('.ch[data-id="${ch}"] .badge.sm') && !accounts[0].state.spaces[0].channels.find(c => c.id === ${ch}).unread`), 'opening the channel clears the counts');
  await sleep(300);
  const after = await A.eval(`return (await accounts[0].api('GET', '/api/state')).spaces[0].channels.find(c => c.id === ${ch})`);
  ok(after.unread === 0 && after.mentions === 0, 'and the host remembers it was read');
  ok(await A.eval(`return document.querySelector('#msgs .msg.mentioned .body')?.textContent.includes('@ann')`), 'the message that mentions Ann is highlighted');

  console.log('@mention suggestions');
  await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.focus(); t.value = 'thanks @b'; t.selectionStart = t.selectionEnd = t.value.length; t.dispatchEvent(new Event('input', { bubbles: true })); return 1`);
  ok(await A.until(`return document.querySelector('#mention-pop')?.textContent.includes('@bob')`), 'typing @b suggests Bob');
  await A.eval(key('textarea[data-draft=main]', 'Enter'));
  ok(await A.eval(`return document.querySelector('textarea[data-draft=main]').value === 'thanks @bob ' && !document.querySelector('#mention-pop')`), 'Enter picks the suggestion instead of sending');
  await A.eval(`document.querySelector('textarea[data-draft=main]').value = ''; return 1`);

  console.log('reactions');
  const bobMsg = await A.eval(`return accounts[0].msgs.get(${ch}).find(m => m.body.startsWith('hello')).id`);
  await A.eval(`document.querySelector('[data-mid="${bobMsg}"] .tools [data-act=react-pick]').click(); return 1`);
  ok(await A.until(`return document.querySelectorAll('.emoji-pick button').length >= 20`), 'the reaction picker opens');
  await A.eval(`document.querySelector('.emoji-pick button[data-e="👍"]').click(); return 1`);
  ok(await B.until(`const r = document.querySelector('[data-mid="${bobMsg}"] .react:not(.add)'); return r && r.textContent.includes('👍') && r.textContent.includes('1')`), 'Bob sees Ann\'s 👍 straight away');
  await B.eval(`document.querySelector('[data-mid="${bobMsg}"] .react:not(.add)').click(); return 1`);
  ok(await A.until(`const r = document.querySelector('[data-mid="${bobMsg}"] .react.mine'); return r && r.textContent.includes('2')`), 'Bob adds his own by clicking the chip: 2');
  await A.eval(`document.querySelector('[data-mid="${bobMsg}"] .react.mine').click(); return 1`);
  ok(await B.until(`const r = document.querySelector('[data-mid="${bobMsg}"] .react:not(.add)'); return r && r.textContent.includes('1') && r.classList.contains('mine')`), 'clicking it again takes Ann\'s away');
  ok(await status(() => api(cat, 'POST', `/api/messages/${bobMsg}/reactions`, { emoji: 'hello there' })) === 400, 'a reaction has to be an emoji');
  ok(await status(() => api(dan, 'POST', `/api/messages/${bobMsg}/reactions`, { emoji: '👍' })) === 404, 'someone outside the space can\'t react');

  console.log('replies');
  await A.eval(`document.querySelector('[data-mid="${bobMsg}"] .tools [data-act=reply]').click(); return 1`);
  ok(await A.until(`return document.querySelector('.replying')?.textContent.includes('Bob')`), 'the composer shows who Ann is replying to');
  await post(A, 'yes, pepperoni please');
  ok(await B.until(`const m = [...document.querySelectorAll('#msgs .msg')].pop(); return m && m.querySelector('.reply')?.textContent.includes('hello everyone')`), 'Bob sees the reply with a quote of his message');
  ok(await A.eval(`return !document.querySelector('.replying')`), 'the reply bar goes away after sending');
  await B.eval(`[...document.querySelectorAll('#msgs .msg')].pop().querySelector('.reply').click(); return 1`);
  ok(await B.until(`return document.querySelector('[data-mid="${bobMsg}"]').classList.contains('flash')`), 'clicking the quote shows the original message');

  console.log('editing and deleting');
  await A.eval(`const t = document.querySelector('textarea[data-draft=main]'); t.focus(); ${key('textarea[data-draft=main]', 'ArrowUp')} return 1`);
  ok(await A.until(`return !!document.querySelector('textarea.edit')`), 'the Up arrow in an empty box edits Ann\'s last message');
  await A.eval(`document.querySelector('textarea.edit').value = 'yes, mushroom please'; ${key('textarea.edit', 'Enter')} return 1`);
  ok(await B.until(`return [...document.querySelectorAll('#msgs .msg .body')].some(b => b.textContent.includes('mushroom') && b.textContent.includes('(edited)'))`), 'Bob sees the edit marked (edited)');
  await post(A, 'oops wrong channel');
  const oops = await A.until(`return accounts[0].msgs.get(${ch}).find(m => m.body === 'oops wrong channel')?.id`);
  await A.eval(`document.querySelector('[data-mid="${oops}"] [data-act=del-msg]').click(); return 1`);
  ok(await B.until(`return !document.querySelector('[data-mid="${oops}"]')`), 'Ann deletes her own message and it goes for Bob too');
  ok(await B.eval(`return !document.querySelector('[data-mid="${bobMsg}"] .tools [data-act=pin]')`), 'Bob (a member) has no pin button');

  console.log('pins');
  await A.eval(`document.querySelector('[data-mid="${bobMsg}"] .tools [data-act=pin]').click(); return 1`);
  ok(await B.until(`return !!document.querySelector('[data-mid="${bobMsg}"] .pin-tag')`), 'Ann pins Bob\'s message and Bob sees it marked');
  await B.eval(click('[data-act=pins]'));
  ok(await B.until(`return document.querySelectorAll('#pins-list .hit').length === 1`), 'the 📌 list shows the pinned message');
  const catMsg = (await api(cat, 'GET', `/api/channels/${ch}/messages`)).messages.find((m) => m.body === 'one more from cat').id;
  ok(await status(() => api(cat, 'POST', `/api/messages/${catMsg}/pin`, { pinned: true })) === 403, 'members can\'t pin');
  await B.eval(click('[data-act=close-panel]'));

  console.log('roles, moderation and bans');
  ok(await status(() => api(cat, 'DELETE', `/api/messages/${bobMsg}`)) === 403, 'a member can\'t delete someone else\'s message');
  await A.eval(`await accounts[0].api('PATCH', '/api/spaces/${sp.id}/members/' + accounts[0].state.spaces[0].members.find(m => m.name === 'bob').id, { role: 'moderator' }); return 1`);
  ok(await B.until(`return accounts[0].state.spaces[0].role === 'moderator'`), 'Ann makes Bob a moderator');
  ok(await B.until(`return !!document.querySelector('[data-mid="${catMsg}"] .tools [data-act=pin]') && !!document.querySelector('[data-mid="${catMsg}"] .tools [data-act=del-msg]')`), 'Bob now gets pin and delete on other people\'s messages');
  ok(await B.eval(`try { await accounts[0].api('POST', '/api/spaces/${sp.id}/channels', { name: 'mods-only', kind: 'text' }); return false; } catch (e) { return true; }`), 'a moderator still can\'t change channels');
  ok(await B.eval(`try { await accounts[0].api('PATCH', '/api/spaces/${sp.id}/members/${cat.id}', { role: 'moderator' }); return false; } catch (e) { return true; }`), 'a moderator can\'t hand out roles');
  ok(await B.eval(`try { await accounts[0].api('DELETE', '/api/spaces/${sp.id}/members/' + accounts[0].state.spaces[0].members.find(m => m.name === 'ann').id); return false; } catch (e) { return true; }`), 'a moderator can\'t remove the owner');
  ok(await B.eval(`await accounts[0].api('DELETE', '/api/messages/${catMsg}'); return true`), 'a moderator removes Cat\'s message');
  await B.eval(`await accounts[0].api('POST', '/api/spaces/${sp.id}/bans', { user_id: ${cat.id}, reason: 'spam' }); return 1`);
  const removed = await (async () => { for (let i = 0; i < 40; i++) { if (cat.events.some((e) => e.t === 'space_removed' && e.space === sp.id)) return true; await sleep(100); } return false; })();
  ok(removed, 'Bob bans Cat and Cat is taken out of the space');
  ok(await status(() => api(cat, 'POST', '/api/spaces/join', { code: sp.invite })) === 403, 'Cat can\'t come back with the invite code');
  const bans = await B.eval(`return (await accounts[0].api('GET', '/api/spaces/${sp.id}/bans')).bans`);
  ok(bans.length === 1 && bans[0].reason === 'spam' && bans[0].by === 'Bob', 'the ban list shows who, why and by whom');
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/bans`)) !== 200, 'Cat can\'t see the ban list');
  await B.eval(`spaceMenu(100, 100); return 1`);
  ok(await B.eval(`return [...document.querySelectorAll('#menu button')].some(b => b.textContent.includes('Banned people'))`), 'the space menu has a Banned people entry for moderators');
  await B.eval(`closeMenu(); await bansDialog(accounts[0], accounts[0].state.spaces[0]); return 1`);
  await B.eval(`document.querySelector('[data-unban]').click(); return 1`);
  await sleep(400);
  await B.eval(`closeModal(); return 1`);
  ok(await status(() => api(cat, 'POST', '/api/spaces/join', { code: sp.invite })) === 200, 'after an unban Cat can join again');

  console.log('search');
  await api(cat, 'POST', `/api/channels/${ch}/messages`, { body: '100% sure the file is in the_folder' });
  await A.eval(click('[data-act=search]'));
  await A.until(`return !!document.querySelector('#search-q')`);
  await A.eval(`${set('#search-q', 'pizza')} return 1`);
  ok(await A.until(`return document.querySelectorAll('#search-hits .hit').length === 1 && document.querySelector('#search-hits mark')?.textContent.toLowerCase() === 'pizza'`), 'searching "pizza" finds Bob\'s message with the word marked');
  const pct = await api(cat, 'GET', '/api/search?q=' + encodeURIComponent('%') + '&space=' + sp.id);
  ok(pct.messages.length === 1 && pct.messages[0].body.startsWith('100%'), '% is searched as a plain character');
  const und = await api(cat, 'GET', '/api/search?q=the_folder');
  ok(und.messages.length === 1 && und.messages[0].channel_name, '_ too, and results carry the channel name');
  ok((await api(dan, 'GET', '/api/search?q=pizza')).messages.length === 0, 'someone outside the space finds nothing');
  // a jump to a message that isn't loaded
  for (let i = 0; i < 70; i++) await api(cat, 'POST', `/api/channels/${ch}/messages`, { body: 'filler ' + i });
  await A.eval(`accounts[0].msgs.delete(${ch}); go({ channelId: ${ch} }); return 1`);
  await A.until(`return accounts[0].msgs.get(${ch})?.length === 60`);
  ok(await A.eval(`return !!document.querySelector('[data-act=older]') && !document.querySelector('[data-mid="${bobMsg}"]')`), 'a long channel loads the newest 60 and offers "Load older messages"');
  await A.eval(`${set('#search-q', 'pizza tonight')} return 1`);
  await A.until(`return document.querySelectorAll('#search-hits .hit').length === 1`);
  await A.eval(click('#search-hits .hit'));
  ok(await A.until(`return document.querySelector('[data-mid="${bobMsg}"]')?.classList.contains('flash')`), 'clicking a result far back loads that part of the channel and shows it');
  ok(await A.eval(`return accounts[0].msgs.get(${ch}).at(-1).body === 'filler 69' && !document.querySelector('[data-act=newest]')`), 'up to the newest message, as they fit');
  await A.eval(`accounts[0].msgs.delete(${ch}); go({ channelId: ${ch} }); return 1`);
  await A.until(`return accounts[0].msgs.get(${ch})?.length === 60`);
  await A.eval(click('[data-act=older]'));
  ok(await A.until(`return accounts[0].msgs.get(${ch}).length > 60 && !!document.querySelector('[data-mid="${bobMsg}"]')`), 'Load older messages adds the earlier ones');
  await A.eval(click('[data-act=close-panel]'));

  console.log('muting');
  await A.eval(`go({ kind: 'home' }); return 1`);
  await A.eval(`await setMute(accounts[0], 'ch:${ch}', true); return 1`);
  const s1 = await A.eval(`return commsSfx.count`);
  await post(B, 'just chatting');
  await sleep(700);
  ok(await A.eval(`const el = document.querySelector('.ch[data-id="${ch}"]'); return !el || (!el.classList.contains('unread'))`), 'a muted channel gets no unread mark');
  ok(await A.eval(`return commsSfx.count === ${s1}`), 'and no sound');
  await post(B, '@ann still need you though');
  ok(await A.until(`return accounts[0].state.spaces[0].channels.find(c => c.id === ${ch}).mentions === 1`), 'mentions still come through');
  ok((await A.eval(`return (await accounts[0].api('GET', '/api/state')).mutes`)).includes('ch:' + ch), 'the mute is kept on the host');
  await A.eval(`await setMute(accounts[0], 'ch:${ch}', false); return 1`);
  ok(await status(() => api(cat, 'PUT', '/api/mutes/' + encodeURIComponent('x:<script>'), null)) === 400, 'mute targets are checked');

  console.log('status and presence');
  await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); store.set('members', true); renderMain(); return 1`);
  const annId = await A.eval(`return accounts[0].state.user.id`);
  await A.eval(`await setStatus(accounts[0], 'dnd', 'In a meeting'); return 1`);
  ok(await B.until(`const r = document.querySelector('.member[data-uid="${annId}"]'); return r && r.querySelector('.sdot.dnd') && r.textContent.includes('In a meeting')`), 'Bob sees Ann as Do not disturb with her custom status');
  ok(await A.eval(`return document.querySelector('.who .sdot.dnd') && document.querySelector('.who').textContent.includes('In a meeting')`), 'Ann\'s own bar shows it too');
  const s2 = await A.eval(`return commsSfx.count`);
  await post(B, '@ann ping during dnd');
  await sleep(600);
  ok(await A.eval(`return commsSfx.count === ${s2}`), 'Do not disturb keeps mention sounds quiet');
  await A.eval(`await setStatus(accounts[0], 'invisible'); return 1`);
  ok(await B.until(`return !accounts[0].online.has(${annId}) && !!document.querySelector('.member.off[data-uid="${annId}"]')`), 'invisible: Ann shows as offline to Bob');
  ok(!(await api(cat, 'GET', '/api/state')).online.includes(annId), 'and the host leaves her out of the online list');
  await A.eval(`await setStatus(accounts[0], '', ''); return 1`);
  ok(await B.until(`return accounts[0].online.has(${annId}) && !!document.querySelector('.member[data-uid="${annId}"] .sdot.on')`), 'back to Online');
  await A.eval(`store.set('awayMinutes', 1); commsIdle.last = 0; commsIdle.check(); return 1`);
  ok(await B.until(`return !!document.querySelector('.member[data-uid="${annId}"] .sdot.away')`), 'after a while without use Ann shows as Away');
  await A.eval(`document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Shift' })); return 1`);
  ok(await B.until(`return !!document.querySelector('.member[data-uid="${annId}"] .sdot.on')`), 'and comes back by herself when she uses comms again');
  ok(await status(() => api(cat, 'PATCH', '/api/me', { status: 'sleeping' })) === 400, 'unknown statuses are refused');

  console.log('private conversations (end-to-end encrypted)');
  const conv = await A.eval(`const c = await accounts[0].api('POST', '/api/convs', { members: ['bob'] }); if (!accounts[0].conv(c.id)) accounts[0].state.convs.push(c); go({ kind: 'home', convId: c.id }); return c.id`);
  await A.until(`return !!document.querySelector('textarea[data-draft=main]')`);
  await post(A, 'secret plans for saturday');
  await B.until(`return !!accounts[0].conv('${conv}')`);
  await B.eval(`go({ kind: 'home', convId: '${conv}' }); return 1`);
  const dm = await B.until(`return accounts[0].dmShown.get('${conv}')?.find(m => m.body.startsWith('secret'))?.id`);
  ok(!!dm, 'Bob reads Ann\'s private message');
  const annSeq = await A.eval(`return (await accounts[0].api('GET', '/api/state')).convs.find(c => c.id === '${conv}').last_seq`);
  await B.eval(`await toggleReaction(accounts[0], '${dm}', '🎉'); return 1`);
  ok(await A.until(`const r = document.querySelector('[data-mid="${dm}"] .react'); return r && r.textContent.includes('🎉')`), 'Bob\'s sealed reaction shows on Ann\'s side');
  ok((await A.eval(`return (await accounts[0].api('GET', '/api/state')).convs.find(c => c.id === '${conv}').last_seq`)) === annSeq, 'a reaction doesn\'t count as a new message');
  await A.eval(`document.querySelector('[data-mid="${dm}"] [data-act=edit-msg]').click(); return 1`);
  await A.until(`return !!document.querySelector('textarea.edit')`);
  await A.eval(`document.querySelector('textarea.edit').value = 'secret plans for sunday'; ${key('textarea.edit', 'Enter')} return 1`);
  ok(await B.until(`return document.querySelector('[data-mid="${dm}"] .body')?.textContent.includes('sunday')`), 'Ann\'s edit reaches Bob, sealed');
  await B.eval(`await sendControl(accounts[0], { kind: 'edit', target: '${dm}', text: 'forged' }); return 1`);
  await sleep(700);
  ok(await A.eval(`return document.querySelector('[data-mid="${dm}"] .body').textContent.includes('sunday')`), 'Bob can\'t edit Ann\'s message');
  await B.eval(`document.querySelector('[data-mid="${dm}"] [data-act=reply]').click(); return 1`);
  await post(B, 'sunday works');
  ok(await A.until(`return [...document.querySelectorAll('#msgs .msg .reply')].some(r => r.textContent.includes('secret plans'))`), 'replies work in private conversations');
  await A.eval(`document.querySelector('[data-mid="${dm}"] [data-act=pin]').click(); return 1`);
  await B.eval(click('[data-act=pins]'));
  ok(await B.until(`return document.querySelectorAll('#pins-list .hit').length === 1`), 'pins work in private conversations');
  await B.eval(click('[data-act=search]'));
  await B.until(`return !!document.querySelector('#search-q')`);
  await B.eval(`${set('#search-q', 'sunday')} return 1`);
  ok(await B.until(`return document.querySelectorAll('#search-hits .hit').length === 2`), 'searching a private conversation works on the device');
  await B.eval(click('[data-act=close-panel]'));

  console.log('call sounds');
  if (voiceCh) {
    await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
    await B.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
    await A.until(`return !!document.querySelector('.ch[data-act=voice]')`);
    await A.eval(click('.ch[data-act=voice]'));
    ok(await A.until(`return Voice.call && commsSfx.last === 'join'`), 'joining a call plays the join sound');
    await A.eval(`commsSfx.last = ''; return 1`);
    await B.until(`return !!document.querySelector('.ch[data-act=voice]')`);
    await B.eval(click('.ch[data-act=voice]'));
    ok(await A.until(`return commsSfx.last === 'join'`), 'Ann hears a sound when Bob joins');
    await A.eval(click('[data-act=mute]'));
    ok(await A.eval(`return commsSfx.last === 'mute'`), 'muting plays the mute sound');
    await A.eval(click('[data-act=mute]'));
    ok(await A.eval(`return commsSfx.last === 'unmute'`), 'unmuting plays the unmute sound');
    await B.eval(`leaveCall(); return 1`);
    ok(await A.until(`return commsSfx.last === 'leave'`), 'Ann hears a sound when Bob leaves');
    await A.eval(`leaveCall(); return 1`);
  } else ok(false, 'the space has a voice channel');
  await A.eval(`settingsDialog('sounds'); return 1`);
  ok(await A.until(`return !!document.querySelector('#s-vol') && !!document.querySelector('#s-away')`), 'Settings has a Sounds & alerts page');
  await A.shot('sounds-settings.png');
  await A.eval(`closeModal(); return 1`);
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${ch} }); return 1`);
  await A.shot('channel.png');

  for (const p of [A, B]) ok(p.errors.length === 0, p.name + ': no script errors' + (p.errors.length ? ' — ' + p.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
