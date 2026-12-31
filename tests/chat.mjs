// 0.1.6: roles and channel permissions, forums, saved messages, polls and dice, search filters,
// the space's own emojis, webhooks (also GitHub's), bots (with the bot kit) and the chat look.
// Usage: node tests/chat.mjs <comms binary> <scratch folder> [browser exe]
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
const PORT = 18821, HOST = `http://127.0.0.1:${PORT}`;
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

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const wait = async (f, ms = 6000) => { const t = Date.now(); while (Date.now() - t < ms) { const v = await f(); if (v) return v; await sleep(100); } return null; };
const spaceOf = (u, id) => api(u, 'GET', '/api/spaces/' + id);
const last = async (u, ch) => (await api(u, 'GET', `/api/channels/${ch}/messages`)).messages.at(-1);

try {
  for (let i = 0; i < 50; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const A = await openBrowser('ann', 9361);
  ok(await signUp(A, 'ann', 'password one'), 'Ann signs up');
  await A.eval(`window.confirm = () => true; return 1`);
  const ann = { token: await A.eval(`return accounts[0].token`), id: await A.eval(`return accounts[0].state.user.id`) };
  const bob = await apiUser('bob'), cat = await apiUser('cat');
  await A.eval(click('[data-act=new-space]'));
  await A.eval(`${set('#ns-name', 'Makers')} ${click('#ns-create')}`);
  await A.until(`return accounts[0].state.spaces.length === 1`);
  let sp = await A.eval(`return accounts[0].state.spaces[0]`);
  await api(bob, 'POST', '/api/spaces/join', { code: sp.invite });
  await api(cat, 'POST', '/api/spaces/join', { code: sp.invite });
  const general = sp.channels.find((c) => c.kind === 'text').id, gname = sp.channels.find((c) => c.id === general).name;

  console.log('roles');
  const bs = await spaceOf(bob, sp.id);
  ok(bs.invite == null && bs.perms.includes('send') && !bs.perms.includes('manage_roles') && !bs.perms.includes('invite'), 'members start with the everyday permissions (no invite code, as before)');
  ok(bs.roles.some((r) => r.base === 'member' && r.name === 'Everyone') && bs.roles.some((r) => r.base === 'moderator'), 'every space has the Everyone and Moderator roles');
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Me', perms: ['ban'] })) === 403, "a member can't make roles");
  await api(ann, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Builders', color: '#E67E22', perms: ['manage_wiki', 'manage_roles', 'pin'] });
  sp = await spaceOf(ann, sp.id);
  const builders = sp.roles.find((r) => r.name === 'Builders');
  ok(builders && builders.color === '#e67e22' && builders.perms.includes('manage_wiki'), 'the owner makes a role with a colour and permissions');
  ok(await status(() => api(bob, 'PUT', `/api/spaces/${sp.id}/wiki/rules`, { title: 'Rules', body: 'Be nice' })) === 403, "without it, Bob can't write the wiki");
  await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${bob.id}/roles`, { roles: [builders.id] });
  ok((await status(() => api(bob, 'PUT', `/api/spaces/${sp.id}/wiki/rules`, { title: 'Rules', body: 'Be nice' }))) === 200, 'with the role, he can');
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Banners', perms: ['ban'] })) === 403, "he can make roles, but not hand out a permission he lacks");
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Helpers', perms: ['pin'] })) === 200, 'one with permissions he has is fine');
  sp = await spaceOf(ann, sp.id);
  const helpers = sp.roles.find((r) => r.name === 'Helpers');
  ok(helpers.position < builders.position, 'and it goes below his own role');
  ok(await status(() => api(bob, 'PATCH', `/api/roles/${builders.id}`, { perms: ['manage_wiki', 'manage_roles', 'ban'] })) === 403, "he can't change his own role");
  ok(await status(() => api(bob, 'DELETE', `/api/spaces/${sp.id}/members/${cat.id}`)) === 403, 'or remove people without the permission');
  ok((await spaceOf(cat, sp.id)).members.find((m) => m.id === bob.id).roles.includes(builders.id), 'everyone sees who has which role');

  console.log('channel permissions');
  const secret = (await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'staff', kind: 'text' })).id;
  ok(secret > 0, 'making a channel gives back its id');
  await api(ann, 'PUT', `/api/channels/${secret}/overrides`, { overrides: [{ target: 'member', deny: ['view'] }, { target: 'moderator', deny: ['view'] }, { target: 'role:' + builders.id, allow: ['view'] }] });
  ok(!(await spaceOf(cat, sp.id)).channels.some((c) => c.id === secret), 'a private channel is hidden from people without a way in');
  ok((await spaceOf(bob, sp.id)).channels.some((c) => c.id === secret), 'and shown to those with an allowed role');
  ok(await status(() => api(cat, 'GET', `/api/channels/${secret}/messages`)) === 404, "its messages can't be read by the others");
  ok(await status(() => api(cat, 'POST', `/api/channels/${secret}/messages`, { body: 'hi' })) === 404, 'or written to');
  const sm = await api(bob, 'POST', `/api/channels/${secret}/messages`, { body: 'staff only secret plan' });
  ok(!(await api(cat, 'GET', `/api/search?q=secret&space=${sp.id}`)).messages.length && (await api(bob, 'GET', `/api/search?q=secret&space=${sp.id}`)).messages.length === 1, "search shows it only to those who see the channel");
  const news = (await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'news', kind: 'text' })).id;
  await api(ann, 'PUT', `/api/channels/${news}/overrides`, { overrides: [{ target: 'member', deny: ['send', 'react'] }] });
  const nc = (await spaceOf(cat, sp.id)).channels.find((c) => c.id === news);
  ok(nc && nc.perms.includes('view') && !nc.perms.includes('send'), 'a read-only channel shows, without send');
  ok(await status(() => api(cat, 'POST', `/api/channels/${news}/messages`, { body: 'hi' })) === 403, 'and posting there is refused');
  const sub = (await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'staff-notes', kind: 'text', parent_id: secret })).id;
  ok(!(await spaceOf(cat, sp.id)).channels.some((c) => c.id === sub) && (await spaceOf(bob, sp.id)).channels.some((c) => c.id === sub), 'channels inside a private one are private too');
  ok((await api(ann, 'GET', `/api/channels/${news}/overrides`)).overrides[0].deny.includes('send'), 'the settings can be read back');

  console.log('forums');
  const forum = (await api(ann, 'POST', `/api/spaces/${sp.id}/channels`, { name: 'help', kind: 'forum', tags: ['Question', 'Bug', 'question', 'Showcase'] })).id;
  ok((await spaceOf(cat, sp.id)).channels.find((c) => c.id === forum).tags.join() === 'Question,Bug,Showcase', 'a forum keeps its tags (no doubles)');
  ok(await status(() => api(cat, 'POST', `/api/channels/${forum}/messages`, { body: 'no title' })) === 400, 'a forum post needs a title');
  const p1 = await api(cat, 'POST', `/api/channels/${forum}/messages`, { body: 'Printer jams', title: 'Jam on layer 3', tags: ['Bug', 'Nope'] });
  ok(p1.title === 'Jam on layer 3' && p1.tags.join() === 'Bug', "a post has a title and only the forum's tags");
  const p2 = await api(bob, 'POST', `/api/channels/${forum}/messages`, { body: 'Look', title: 'My benchy', tags: ['Showcase'] });
  await sleep(5);
  await api(ann, 'POST', `/api/channels/${forum}/messages`, { body: 'Try a hotter nozzle', thread_root: p1.id });
  const posts = (await api(cat, 'GET', `/api/channels/${forum}/posts`)).posts;
  ok(posts.length === 2 && posts[0].id === p1.id && posts[0].replies === 1, 'posts list with the most recent activity first');
  ok((await api(cat, 'GET', `/api/channels/${forum}/posts?sort=new`)).posts[0].id === p2.id, 'or the newest posts first');
  ok((await api(cat, 'GET', `/api/channels/${forum}/posts?tag=Bug`)).posts.map((p) => p.id).join() === String(p1.id), 'and by tag');
  await api(cat, 'PATCH', `/api/messages/${p1.id}`, { title: 'Jam on layer 3 (fixed)', tags: ['Question'] });
  ok((await api(cat, 'GET', `/api/channels/${forum}/posts?tag=Question`)).posts[0]?.title.includes('fixed'), 'the author can change the title and tags');

  console.log('saved messages');
  const m1 = await api(cat, 'POST', `/api/channels/${general}/messages`, { body: 'Remember: the nozzle is 0.4 mm' });
  await api(bob, 'PUT', `/api/saved/${m1.id}`); await sleep(5); await api(bob, 'PUT', `/api/saved/${sm.id}`);
  let saved = await api(bob, 'GET', '/api/saved');
  ok(saved.messages.length === 2 && saved.messages[0].id === sm.id && saved.messages[1].channel_name === gname && saved.messages[1].space_name === 'Makers', 'Saved lists them, newest saved first, with where they are');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${bob.id}/roles`, { roles: [] });
  saved = await api(bob, 'GET', '/api/saved');
  ok(saved.messages.length === 1, 'a saved message from a channel you can no longer see drops out');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${bob.id}/roles`, { roles: [builders.id] });
  ok(await status(() => api(cat, 'PUT', `/api/saved/${sm.id}`)) === 404, "you can't save what you can't see");

  console.log('polls and dice');
  const poll = await api(bob, 'POST', `/api/channels/${general}/polls`, { question: 'Next print?', options: ['Boat', 'Dragon', ' ', 'Vase'], multi: false });
  ok(poll.poll && poll.poll.options.join() === 'Boat,Dragon,Vase' && poll.body === '📊 Next print?', 'a poll has its question and (non-empty) answers');
  await api(cat, 'POST', `/api/polls/${poll.poll.id}/vote`, { options: [1, 2] });
  const pv = await api(ann, 'POST', `/api/polls/${poll.poll.id}/vote`, { options: [1] });
  ok(pv.poll.votes[1].length === 2 && pv.poll.votes[2].length === 0, "one answer each when it isn't a multiple-choice poll");
  ok(await status(() => api(cat, 'POST', `/api/polls/${poll.poll.id}/close`)) === 403, 'only its maker (or a moderator) closes it');
  await api(bob, 'POST', `/api/polls/${poll.poll.id}/close`);
  ok(await status(() => api(cat, 'POST', `/api/polls/${poll.poll.id}/vote`, { options: [0] })) === 400, 'a closed poll takes no votes');
  ok(await status(() => api(cat, 'POST', `/api/channels/${general}/polls`, { question: 'x', options: ['only'] })) === 400, 'a poll needs two answers');
  const dice = await api(cat, 'POST', `/api/channels/${general}/messages`, { body: '/roll 2d6+1 for initiative' });
  ok(/^🎲 rolled 2d6\+1: \d+ \+ \d+ \+ 1 = \*\*\d+\*\* — for initiative$/.test(dice.body), '/roll is rolled by the host, so nobody can fake it');

  console.log('search filters');
  await api(cat, 'POST', `/api/channels/${general}/messages`, { body: 'here is code ```js\nlet x = 1\n```' });
  await api(ann, 'POST', `/api/messages/${m1.id}/pin`, { pinned: true });
  const s1 = await api(ann, 'GET', `/api/search?space=${sp.id}&from=${cat.id}&has=code`);
  ok(s1.messages.length === 1 && s1.messages[0].body.includes('let x'), 'from someone, with code (no words needed)');
  ok((await api(ann, 'GET', `/api/search?space=${sp.id}&pinned=true`)).messages.map((m) => m.id).join() === String(m1.id), 'pinned only');
  ok((await api(ann, 'GET', `/api/search?space=${sp.id}&has=poll`)).messages.length === 1, 'has a poll');
  ok((await api(ann, 'GET', `/api/search?space=${sp.id}&q=0.4&before=${m1.created}`)).messages.length === 0 && (await api(ann, 'GET', `/api/search?space=${sp.id}&q=0.4&after=${m1.created - 1}`)).messages.length >= 1, 'before and after a time');

  console.log('emojis');
  const up = await (await fetch(HOST + '/api/files?name=party.png', { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token }, body: PNG })).json();
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/emojis`, { name: 'party', file: up.id })) === 403, "members can't add emojis");
  await api(ann, 'POST', `/api/spaces/${sp.id}/emojis`, { name: 'party', file: up.id });
  ok(await status(() => api(ann, 'POST', `/api/spaces/${sp.id}/emojis`, { name: 'party', file: up.id })) === 400, 'names are one of a kind');
  ok(await status(() => api(ann, 'POST', `/api/spaces/${sp.id}/emojis`, { name: 'Bad Name!', file: up.id })) === 400, 'and simple');
  ok((await spaceOf(cat, sp.id)).emojis.some((e) => e.name === 'party' && e.url.startsWith('/files/')), "everyone sees the space's emojis");
  await api(cat, 'POST', `/api/messages/${m1.id}/reactions`, { emoji: ':party:' });
  ok(await status(() => api(cat, 'POST', `/api/messages/${m1.id}/reactions`, { emoji: ':nope:' })) === 400, "they work as reactions (unknown ones don't)");

  console.log('webhooks');
  ok(await status(() => api(cat, 'POST', `/api/channels/${general}/webhooks`, { name: 'x' })) === 403, "members can't make webhooks");
  const hook = await api(ann, 'POST', `/api/channels/${general}/webhooks`, { name: 'Printer' });
  ok(hook.path && hook.path.startsWith('/hooks/'), 'a webhook gets a secret address');
  let r = await fetch(HOST + hook.path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ content: 'Print done', username: 'Octo', embeds: [{ title: 'Benchy', fields: [{ name: 'Time', value: '42 min' }] }] }) });
  ok(r.ok, 'posting to it works with no account');
  let hm = await last(cat, general);
  ok(hm.body.startsWith('Print done') && hm.body.includes('**Time:** 42 min') && hm.as_name === 'Octo' && hm.bot === 'hook' && hm.author.display === 'Printer', 'its message carries the name it gave, the embed, and a HOOK tag');
  r = await fetch(HOST + hook.path, { method: 'POST', body: 'plain text works too' });
  ok(r.ok && (await last(cat, general)).body === 'plain text works too', 'plain text works too');
  ok((await fetch(HOST + hook.path.replace(/\/[^/]+$/, '/wrongtoken'), { method: 'POST', body: 'x' })).status === 404, 'a wrong key is refused');
  r = await fetch(HOST + hook.path + '/github', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-GitHub-Event': 'push' }, body: JSON.stringify({ ref: 'refs/heads/main', pusher: { name: 'ann' }, repository: { full_name: 'ann/printer', html_url: 'https://example.com/ann/printer' }, commits: [{ id: '1234567890', url: 'https://example.com/c', message: 'Faster homing', author: { name: 'Ann' } }] }) });
  hm = await last(cat, general);
  ok(r.ok && hm.as_name === 'GitHub' && hm.body.includes('pushed 1 commit to `main`') && hm.body.includes('Faster homing'), 'GitHub pushes come in as a short summary');
  const ig = await api(ann, 'GET', `/api/spaces/${sp.id}/integrations`);
  ok(ig.webhooks.length === 1 && ig.webhooks[0].channel_name === gname, 'the space lists its webhooks');
  await api(ann, 'PATCH', `/api/webhooks/${hook.id}`, { channel_id: news });
  await fetch(HOST + hook.path, { method: 'POST', body: 'to the news' });
  ok((await last(cat, news)).body === 'to the news', 'a webhook can be moved, even into a read-only channel');
  await api(ann, 'PATCH', `/api/webhooks/${hook.id}`, { channel_id: general });

  console.log('bots');
  const made = await api(cat, 'POST', '/api/bots', { name: 'quizzy', display: 'Quizzy' });
  ok(made.token && made.token.startsWith('bot.'), 'anyone can make a bot and gets its key once');
  ok(!(await api(cat, 'GET', '/api/bots')).bots[0].token, 'the list never shows the key again');
  const asBot = { token: made.token };
  ok((await api(asBot, 'GET', '/api/state')).user.name === 'quizzy', 'the bot signs in with its key');
  ok((await (await fetch(HOST + '/api/state', { headers: { Authorization: 'Bot ' + made.token } })).json()).user.bot === 'bot', 'also as "Bot <key>"');
  ok(await status(() => api(asBot, 'POST', '/api/spaces', { name: 'Bot land' })) === 403, "bots can't make spaces");
  ok(await status(() => api(asBot, 'POST', '/api/bots', { name: 'botbot' })) === 403, 'or bots');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/bots`, { name: 'quizzy' })) === 403, 'only people who manage integrations add bots to a space');
  await api(ann, 'POST', `/api/spaces/${sp.id}/bots`, { name: 'quizzy' });
  ok((await spaceOf(ann, sp.id)).members.some((m) => m.name === 'quizzy' && m.bot === 'bot'), 'the bot is in the space, marked as a bot');
  ok(!(await spaceOf(asBot, sp.id)).channels.some((c) => c.id === secret), 'it sees only what its roles allow');
  const sdkText = await (await fetch(HOST + '/sdk/comms-bot.mjs')).text();
  ok(sdkText.includes('export class Bot'), 'the host hands out the bot kit');
  fs.writeFileSync(path.join(scratch, 'comms-bot.mjs'), sdkText);
  const { Bot } = await import('file:///' + path.join(scratch, 'comms-bot.mjs').replace(/\\/g, '/'));
  const bot = new Bot({ host: HOST, token: made.token, log: null });
  bot.command('ping', (msg) => msg.reply('pong'));
  bot.command('quiz', async (msg) => { await bot.poll(msg.channel_id, 'Capital of France?', ['Paris', 'Rome']); });
  let seen = 0; bot.on('message', () => seen++);
  await bot.start();
  ok(bot.user.name === 'quizzy' && bot.spaces.has(sp.id), 'a bot made with the kit comes online');
  await api(cat, 'POST', `/api/channels/${general}/messages`, { body: '!ping' });
  const pong = await wait(async () => (await api(cat, 'GET', `/api/channels/${general}/messages`)).messages.find((m) => m.body === 'pong' && m.author.name === 'quizzy'));
  ok(pong && pong.reply && pong.reply.body === '!ping', 'and answers a command with a reply');
  await api(cat, 'POST', `/api/channels/${general}/messages`, { body: '!quiz' });
  ok(await wait(async () => (await api(cat, 'GET', `/api/channels/${general}/messages`)).messages.some((m) => m.poll && m.poll.question === 'Capital of France?' && m.author.name === 'quizzy')), 'it can start polls');
  const sent = await bot.send(general, 'Over the socket');
  ok(sent.id && sent.body === 'Over the socket', 'sending over the live connection answers with the message');
  ok(await bot.send(secret, 'sneaky').then(() => false, () => true), "and refuses channels it can't see");
  ok(await bot.send(news, 'news!').then(() => false, () => true), "or can't write in");
  ok(seen >= 3, 'it hears what is said');
  await api(cat, 'POST', `/api/bots/${made.id}/token`);
  ok(await status(() => api(asBot, 'GET', '/api/state')) === 401, 'a new key turns the old one off');
  bot.stop();
  await api(cat, 'DELETE', `/api/bots/${made.id}`);
  ok(!(await spaceOf(ann, sp.id)).members.some((m) => m.name === 'quizzy') && (await api(cat, 'GET', `/api/channels/${general}/messages`)).messages.some((m) => m.body === 'pong'), 'a deleted bot leaves its spaces (its messages stay)');
  // the example bots, as the host hands them out
  {
    const dir = path.join(scratch, 'kit'); fs.mkdirSync(dir, { recursive: true });
    for (const f of ['comms-bot.mjs', 'dice-and-trivia.mjs', 'word-filter.mjs']) fs.writeFileSync(path.join(dir, f), await (await fetch(HOST + '/sdk/' + f)).text());
    ok((await (await fetch(HOST + '/sdk/bot-api.md')).text()).includes('# comms bot API'), 'the host hands out the bot guide');
    ok((await fetch(HOST + '/sdk/nope.js')).status === 404, 'and nothing else from that folder');
    const gamey = await api(cat, 'POST', '/api/bots', { name: 'gamey', display: 'Gamey' });
    const guard = await api(cat, 'POST', '/api/bots', { name: 'guard', display: 'Guard' });
    for (const n of ['gamey', 'guard']) await api(ann, 'POST', `/api/spaces/${sp.id}/bots`, { name: n });
    await api(ann, 'POST', `/api/spaces/${sp.id}/roles`, { name: 'Bot mods', perms: ['manage_messages'] });
    const modRole = (await spaceOf(ann, sp.id)).roles.find((r) => r.name === 'Bot mods');
    await api(ann, 'PUT', `/api/spaces/${sp.id}/members/${guard.id}/roles`, { roles: [modRole.id] });
    const run = (file, token, extra = {}) => { const p = spawn(process.execPath, [path.join(dir, file)], { env: { ...process.env, COMMS_HOST: HOST, COMMS_BOT_TOKEN: token, ...extra }, stdio: ['ignore', 'pipe', 'pipe'] }); let out = ''; p.stdout.on('data', (d) => out += d); p.stderr.on('data', (d) => out += d); p.out = () => out; procs.push(p); return p; };
    const pg = run('dice-and-trivia.mjs', gamey.token, { TRIVIA_SECONDS: '3' });
    const pw = run('word-filter.mjs', guard.token);
    const by = (n) => async (m) => m.author.name === n;
    const msgs = async () => (await api(cat, 'GET', `/api/channels/${general}/messages?limit=100`)).messages;
    await sleep(2500);
    await api(cat, 'POST', `/api/channels/${general}/messages`, { body: '!roll 3d6' });
    ok(await wait(async () => (await msgs()).some((m) => m.author.name === 'gamey' && /rolled 3d6/.test(m.body + JSON.stringify(m.event || ''))), 8000), 'the dice example rolls on !roll');
    await api(cat, 'POST', `/api/channels/${general}/messages`, { body: '!trivia' });
    const tq = await wait(async () => (await msgs()).find((m) => m.author.name === 'gamey' && m.poll && !m.poll.closed), 8000);
    ok(!!tq, 'the trivia example starts a poll');
    if (tq) {
      const right = ['Mars', 'ice', 'Pacific', '8', 'Ice'].map((a) => tq.poll.options.indexOf(a)).find((i) => i >= 0);
      await api(cat, 'POST', `/api/polls/${tq.poll.id}/vote`, { options: [right] });
      ok(await wait(async () => (await msgs()).some((m) => m.author.name === 'gamey' && m.body.startsWith('The answer was') && m.body.includes('Cat')), 10000), 'and names who got it right after the time is up');
      ok((await msgs()).find((m) => m.id === tq.id).poll.closed, 'with the poll closed');
    }
    const bad = await api(cat, 'POST', `/api/channels/${general}/messages`, { body: 'what a badword thing' });
    ok(await wait(async () => !(await msgs()).some((m) => m.id === bad.id), 8000), 'the word-filter example removes a message with a listed word');
    ok(await wait(async () => (await msgs()).some((m) => m.author.name === 'guard' && m.body.includes('warning 1')), 5000), 'and says why');
    ok((await msgs()).some((m) => m.body === '!roll 3d6'), 'other messages stay');
    pg.kill(); pw.kill();
    if (failed) console.log(pg.out() + '\n' + pw.out());
  }
  const bot2 = await api(cat, 'POST', '/api/bots', { name: 'helper', display: 'Helper' });
  await api(ann, 'POST', `/api/spaces/${sp.id}/bots`, { name: 'helper' });
  await api({ token: bot2.token }, 'POST', `/api/channels/${general}/messages`, { body: 'Beep, a bot here' });

  console.log('in the app');
  await A.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${general}, tab: 'channels' }); return 1`);
  await A.until(`return document.querySelectorAll('#msgs .msg').length > 5`);
  await post(A, "```\nfunction add(a, b) {\n  // sums\n  return a + 'b';\n}\nconsole.log(add(2, 3));\n```");
  ok(await A.until(`const c = [...document.querySelectorAll('#msgs .codeblock')].pop(); return c && c.dataset.lang === 'js' && c.querySelectorAll('.ln').length === 5 && c.querySelector('.tk-kw') && c.querySelector('.tk-com') && c.querySelector('.tk-str')`), 'code blocks find the language and get colours and line numbers');
  await A.eval(`[...document.querySelectorAll('#msgs .codeblock')].pop().querySelector('[data-act=run-code]').click(); return 1`);
  ok(await A.until(`const f = [...document.querySelectorAll('#msgs .codeblock')].pop().querySelector('iframe.code-run'); return f && f.getAttribute('sandbox') === 'allow-scripts'`), 'web code runs in a sealed-off frame');
  ok(await A.eval(`return Code.textOf([...document.querySelectorAll('#msgs .codeblock')].pop()).startsWith('function add(a, b) {\\n  // sums')`), 'Copy takes the plain code');
  await post(A, 'The ending: ||the butler did it||');
  ok(await A.until(`const s = [...document.querySelectorAll('#msgs .spoiler')].pop(); return s && s.textContent === 'the butler did it' && getComputedStyle(s).color === 'rgba(0, 0, 0, 0)'`), 'spoilers are hidden');
  await A.eval(`[...document.querySelectorAll('#msgs .spoiler')].pop().click(); return 1`);
  ok(await A.eval(`return [...document.querySelectorAll('#msgs .spoiler')].pop().classList.contains('shown')`), 'until clicked');
  await A.eval(`document.querySelector('textarea[data-draft=main]').focus(); ${set('textarea[data-draft=main]', '/sh')} return 1`);
  ok(await A.until(`return document.querySelector('#slash-pop')?.textContent.includes('/shrug')`), 'typing / suggests commands');
  await A.eval(`${key('textarea[data-draft=main]', 'Tab')} return 1`);
  ok(await A.eval(`return document.querySelector('textarea[data-draft=main]').value === '/shrug '`), 'Tab picks one');
  await A.eval(`document.querySelector('textarea[data-draft=main]').value = '/shrug fine'; await send('main'); return 1`);
  ok(await A.until(`const b = [...document.querySelectorAll('#msgs .msg .body')].pop(); return b && b.textContent.includes('fine ¯\\\\_(ツ)_/¯') && !b.querySelector('i')`), '/shrug adds the shrug (its _ stay)');
  await post(A, '/me waves');
  ok(await A.until(`return [...document.querySelectorAll('#msgs .msg .body')].pop()?.querySelector('i')?.textContent === 'waves'`), '/me says it as an action');
  await post(A, '/poll Snack? | Chips | Fruit');
  ok(await A.until(`const p = [...document.querySelectorAll('#msgs .poll')].pop(); return p && p.querySelectorAll('.poll-opt').length === 2 && p.textContent.includes('Snack?')`), '/poll with answers starts a poll at once');
  await A.eval(`[...document.querySelectorAll('#msgs .poll')].pop().querySelector('.poll-opt').click(); return 1`);
  ok(await A.until(`const p = [...document.querySelectorAll('#msgs .poll')].pop(); return p.querySelector('.poll-opt.mine') && p.textContent.includes('100%')`), 'voting shows the results');
  await post(A, 'Party time :party:');
  ok(await A.until(`const b = [...document.querySelectorAll('#msgs .msg .body')].pop(); return b && b.querySelector('img.cemoji[alt=":party:"]')`), "the space's emojis show in messages");
  ok(await A.eval(`return !!document.querySelector('#msgs .react img.cemoji')`), 'and in reactions');
  ok(await A.eval(`return !!document.querySelector('#msgs .botag.hook') && [...document.querySelectorAll('#msgs .msg .author')].some(a => a.textContent === 'Octo')`), 'webhook posts show their name and a HOOK tag');
  ok(await A.eval(`return [...document.querySelectorAll('#msgs .msg')].some(m => m.querySelector('.botag:not(.hook)') && m.textContent.includes('Beep, a bot here'))`), 'bot posts show a BOT tag');
  await A.eval(`await accounts[0].api('POST', '/api/channels/${general}/messages', { body: 'x' }).catch(() => {}); return 1`);
  await api(bob, 'POST', `/api/channels/${general}/messages`, { body: 'Bob here, a builder' });
  ok(await A.until(`const b = [...document.querySelectorAll('#msgs .msg .author')].find(a => a.textContent === 'Bob'); return b && (b.getAttribute('style') || '').includes('#e67e22')`), "names show in their role's colour");
  await A.shot('chat.png');
  const mid = await A.eval(`return accounts[0].msgs.get(${general}).find(m => m.body.startsWith('Remember')).id`);
  await A.eval(`document.querySelector('#msgs [data-act=save-msg][data-id="${mid}"]').click(); return 1`);
  ok(await A.until(`return accounts[0].saved && accounts[0].saved.has('${mid}')`), '🔖 saves a message');
  await A.eval(click('.main-head [data-act=saved]'));
  ok(await A.until(`return document.querySelector('#right .panel')?.textContent.includes('the nozzle is 0.4 mm')`), 'and the Saved panel lists it');
  await A.eval(click('.main-head [data-act=search]'));
  await A.until(`return !!document.querySelector('#search-q')`);
  await A.eval(`${set('#search-q', 'from:cat has:code')} return 1`);
  ok(await A.until(`const h = document.querySelectorAll('#search-hits .hit'); return h.length === 1 && h[0].textContent.includes('let x')`), 'search understands from: and has:');
  await A.eval(`document.querySelector('#search-q').value = ''; Search.q = ''; document.querySelector('[data-f=pinned]').click(); return 1`);
  ok(await A.until(`const h = document.querySelectorAll('#search-hits .hit'); return h.length === 1 && h[0].textContent.includes('nozzle')`), 'and the filter menus');
  await A.eval(click('[data-act=close-panel]'));

  const root = await A.eval(`return (await accounts[0].api('POST', '/api/channels/${general}/messages', { body: 'Thread here' })).id`);
  await A.eval(`await accounts[0].api('POST', '/api/channels/${general}/messages', { body: 'first reply', thread_root: ${root} }); return 1`);
  await A.until(`return !!document.querySelector('#msgs [data-act=thread-inline][data-id="${root}"]')`);
  await A.eval(click(`#msgs [data-act=thread-inline][data-id="${root}"]`));
  ok(await A.until(`return document.querySelector('#msgs .inline-thread')?.textContent.includes('first reply')`), 'a side thread opens right under its message');
  await A.eval(click(`#msgs [data-act=thread-inline][data-id="${root}"]`));
  ok(await A.until(`return !document.querySelector('#msgs .inline-thread')`), 'and folds away again');

  await A.eval(`go({ channelId: ${forum} }); return 1`);
  ok(await A.until(`return document.querySelectorAll('.post-card').length === 2 && document.querySelector('.forum-bar').textContent.includes('Showcase')`), 'a forum shows its posts and tags');
  await A.eval(click('[data-act=forum-tag][data-tag=Showcase]'));
  ok(await A.until(`const c = document.querySelectorAll('.post-card'); return c.length === 1 && c[0].textContent.includes('benchy')`), 'and filters them by tag');
  await A.eval(click('[data-act=forum-new]'));
  await A.until(`return !!document.querySelector('#fp-title')`);
  await A.eval(`${set('#fp-title', 'Best filament?')} ${set('#fp-body', 'PLA or PETG')} document.querySelector('.fp-tag[data-tag=Question]').click(); ${click('[data-act=forum-post]')} return 1`);
  ok(await A.until(`return document.querySelector('#right .panel')?.textContent.includes('Best filament?')`), 'a new post opens with its own thread');
  await A.eval(click('[data-act=forum-tag][data-tag=""]'));
  ok(await A.until(`return [...document.querySelectorAll('.post-card')].some(c => c.textContent.includes('Best filament?') && c.textContent.includes('Question'))`), 'and is listed with its tag');
  await A.shot('forum.png');

  await A.eval(`rolesDialog(accounts[0], accounts[0].space(${sp.id})); return 1`);
  ok(await A.until(`const t = document.querySelector('.matrix'); return t && t.textContent.includes('Builders') && t.textContent.includes('Everyone') && t.querySelectorAll('input[data-perm]').length > 30`), 'Roles & permissions shows every permission for every role');
  await A.eval(`document.querySelector('.matrix input[data-role="${helpers.id}"][data-perm=attach]').click(); return 1`);
  ok(await wait(async () => (await spaceOf(ann, sp.id)).roles.find((x) => x.id === helpers.id).perms.includes('attach')), 'ticking a box changes the role');
  await A.shot('roles.png');
  await A.eval(`closeModal(); overridesDialog(accounts[0], accounts[0].space(${sp.id}), accounts[0].space(${sp.id}).channels.find(c => c.id === ${news})); return 1`);
  ok(await A.until(`return document.querySelector('.matrix.ov .tri.deny[data-t=member][data-p=send]')`), "a channel's permissions show what is turned off there");
  await A.eval(`document.querySelector('.matrix.ov .tri[data-t="role:${helpers.id}"][data-p=send]').click(); document.querySelector('[data-x=ok]').click(); return 1`);
  ok(await wait(async () => (await api(ann, 'GET', `/api/channels/${news}/overrides`)).overrides.some((o) => o.target === 'role:' + helpers.id && o.allow.includes('send'))), 'and a click allows a role');
  await A.shot('channel-perms.png');
  await A.eval(`closeModal(); integrationsDialog(accounts[0], accounts[0].space(${sp.id})); return 1`);
  ok(await A.until(`return document.querySelector('.hookurl')?.textContent.includes('/hooks/')`), 'Webhooks & bots shows the webhook address');
  await A.shot('integrations.png');
  await A.eval(`closeModal(); settingsDialog('bots'); return 1`);
  ok(await A.until(`return document.querySelector('#bot-new')`), 'Settings has a Bots page');
  await A.eval(`closeModal(); go({ channelId: ${news} }); return 1`);
  ok(await A.until(`return !!document.querySelector('textarea[data-draft=main]')`), 'the owner can still write in a read-only channel');

  // files: players for video and sound even when the app sent no type, a View window for text,
  // and names with letters a header can't hold as they are
  await A.eval(`closeModal(); go({ channelId: view.channelId }); return 1`);
  const mediaCh = await A.eval(`return view.channelId`);
  const put = async (name, body) => (await fetch(HOST + '/api/files?name=' + encodeURIComponent(name), { method: 'POST', headers: { Authorization: 'Bearer ' + ann.token }, body })).json();
  const odd = await put('Bob’s café tune.mp3', Buffer.from('ID3'));
  const dl = await fetch(odd.url.startsWith('http') ? odd.url : HOST + odd.url);
  ok(dl.status === 200 && /filename\*=UTF-8''Bob%E2%80%99s%20caf%C3%A9/.test(dl.headers.get('content-disposition') || ''), 'a file whose name has a curly quote and an accent downloads (' + dl.status + ')');
  await dl.body?.cancel();
  const xml = await put('printer.xml', Buffer.from('<?xml version="1.0"?>\n<printer name="Ender">\n  <bed x="220"/>\n</printer>\n'));
  await api(ann, 'POST', `/api/channels/${mediaCh}/messages`, { body: 'files without types', files: [{ url: odd.url, name: 'Bob’s café tune.mp3', size: 3, type: '' }, { url: xml.url, name: 'printer.xml', size: xml.size, type: '' }, { url: odd.url, name: 'clip.mp4', size: 3, type: 'application/octet-stream' }] });
  const back = await last(ann, mediaCh);
  ok(back.files[0].type === 'audio/mpeg' && back.files[2].type === 'video/mp4', 'the host fills in a missing type from the name (' + back.files.map((f) => f.type).join(', ') + ')');
  ok(await A.until(`const m = [...document.querySelectorAll('#msgs .msg')].find((m) => m.textContent.includes('files without types')); return m && m.querySelector('.play-file[data-kind=audio] [data-act=play-file]') && m.querySelector('[data-act=view-text]') && m.querySelector('.play-file[data-kind=video]')`), 'a sound file and a video get ▶ and a text file a View button');
  ok(await A.eval(`return fileHtml({ url: '/x', name: 'a.MP4', size: 9, type: '' }, false).includes('data-kind="video"') && fileHtml({ url: '/x', name: 'a.flac', size: 9 }, true).includes('data-kind="audio"') && !fileHtml({ url: '/x', name: 'a.zip', size: 9 }, false).includes('view-text')`), 'video and sound by their names, sound in encrypted chats too; a zip gets no View');
  await A.eval(`[...document.querySelectorAll('#msgs .msg')].find((m) => m.textContent.includes('files without types')).querySelector('[data-act=view-text]').click(); return 1`);
  ok(await A.until(`const b = document.querySelector('.text-view .codeblock'); return b && b.dataset.lang === 'xml' && b.textContent.includes('printer name')`, 10000), 'View shows the XML file, coloured as XML');
  await A.eval(`closeModal(); return 1`);
  // dropping a file on the window sends it at once, wherever it lands
  const drop = (sel) => A.eval(`const dt = new DataTransfer(); dt.items.add(new File([new Uint8Array([1,2,3])], 'dropped.mp3', { type: '' }));
    const el = document.querySelector('${sel}'); const r = el.getBoundingClientRect(), o = { bubbles: true, cancelable: true, dataTransfer: dt, clientX: r.left + 5, clientY: r.top + 5 };
    el.dispatchEvent(new DragEvent('dragover', o)); const hint = document.querySelector('#drop-hint')?.textContent || ''; el.dispatchEvent(new DragEvent('drop', o)); return hint`);
  const hint = await drop('.sidebar, .channels, #msgs');
  ok(/Drop to send to/.test(hint), 'dragging files over the window says where they will go (' + hint + ')');
  ok(await A.until(`return [...document.querySelectorAll('#msgs .msg')].some((m) => m.textContent.includes('dropped.mp3'))`, 15000), 'a dropped file is sent straight away');

  ok(A.errors.length === 0, 'no script errors' + (A.errors.length ? ' — ' + A.errors.join(' | ') : ''));
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
