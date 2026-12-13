// What 0.1.9 added: profiles, nicknames, friends, blocking, time-outs, slow mode, the activity log,
// automatic filters, invite codes, reports (and, further down, the rest of 0.1.9). The host over its
// API, then the app in headless Chrome/Edge.
// Usage: node tests/people.mjs <comms binary> <scratch folder> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

const [bin, scratch, browserArg] = process.argv.slice(2);
if (!bin || !scratch) { console.error('usage: node tests/people.mjs <comms binary> <scratch folder> [browser exe]'); process.exit(2); }
const browser = browserArg || ['C:/Program Files/Google/Chrome/Application/chrome.exe', 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'].find((p) => fs.existsSync(p));
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18781, HOST = `http://127.0.0.1:${PORT}`;
procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', `127.0.0.1:${PORT}`, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: ['ignore', 'ignore', process.env.VERBOSE ? 'inherit' : 'ignore'] }));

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
const status = async (f) => { try { await f(); return 200; } catch (e) { return e.status; } };
const errOf = async (f) => { try { await f(); return ''; } catch (e) { return e.message; } };
async function apiUser(name) {
  const keys = await CX.passwordKeys('pass ' + name, name);
  const id = await CX.newIdentity();
  const v = await api({}, 'POST', '/api/register', { name, display: name[0].toUpperCase() + name.slice(1), auth_key: keys.authKey, identity_pub: id.pub, key_backup: await CX.sealBackup(keys.sealKey, id.priv) });
  const u = { name, token: v.token, id: v.user.id, addr: v.addr, events: [] };
  u.ws = new WebSocket(HOST.replace('http', 'ws') + '/api/ws?token=' + v.token);
  u.ws.onmessage = (e) => u.events.push(JSON.parse(e.data));
  await new Promise((r) => (u.ws.onopen = r));
  return u;
}
const waitEvent = async (u, pred, ms = 4000) => { const t = Date.now(); while (Date.now() - t < ms) { const e = u.events.find(pred); if (e) return e; await sleep(40); } return null; };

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
async function signIn(p, name) {
  await p.go(HOST + '/');
  await p.until(`return !!document.querySelector('#au-name')`);
  await p.eval(`${set('#au-name', name)} ${set('#au-pw', 'pass ' + name)} ${click('#au-go')}`);
  return p.until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000);
}

try {
  for (let i = 0; i < 100; i++) { try { if ((await fetch(HOST + '/api/info')).ok) break; } catch (e) {} await sleep(100); }
  const ann = await apiUser('ann'), bob = await apiUser('bob'), cat = await apiUser('cat'), dan = await apiUser('dan');
  const sp = await api(ann, 'POST', '/api/spaces', { name: 'Club' });
  for (const u of [bob, cat]) await api(u, 'POST', '/api/spaces/join', { code: sp.invite });
  const lobby = sp.channels.find((c) => c.kind === 'text');
  await api(ann, 'PATCH', `/api/spaces/${sp.id}/members/${bob.id}`, { role: 'moderator' });

  console.log('profiles and nicknames');
  await api(cat, 'PATCH', '/api/me', { about: 'I like **boats**.\nAnd cats.', banner: '#3366FF' });
  let prof = await api(ann, 'GET', `/api/users/${cat.id}/profile?space=${sp.id}`);
  ok(prof.about === 'I like **boats**.\nAnd cats.' && prof.banner === '#3366ff', 'about me and a banner colour are saved and shown');
  ok(prof.mutual.length === 1 && prof.here && prof.here.joined > 0, 'the profile lists shared spaces and when they joined this one');
  ok(await status(() => api(cat, 'PATCH', '/api/me', { banner: 'https://evil.example/x.png' })) === 400, 'a banner from another site is refused');
  ok(await status(() => api(dan, 'GET', `/api/users/${cat.id}/profile`)) === 404, 'strangers can\'t see a profile');
  await api(cat, 'PUT', `/api/spaces/${sp.id}/members/${cat.id}/nick`, { nick: 'Captain Cat' });
  let s = await api(ann, 'GET', '/api/spaces/' + sp.id);
  const cm = s.members.find((m) => m.id === cat.id);
  ok(cm.display === 'Captain Cat' && cm.account_display === 'Cat' && cm.nick === 'Captain Cat', 'a nickname shows in the space in place of the name');
  const msg = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'ahoy' });
  ok(msg.author.display === 'Captain Cat', 'messages show the nickname');
  ok(await status(() => api(cat, 'PUT', `/api/spaces/${sp.id}/members/${ann.id}/nick`, { nick: 'x' })) === 403, 'members can\'t change other people\'s nicknames');
  await api(bob, 'PUT', `/api/spaces/${sp.id}/members/${cat.id}/nick`, { nick: '' });
  s = await api(ann, 'GET', '/api/spaces/' + sp.id);
  ok(s.members.find((m) => m.id === cat.id).display === 'Cat', 'a moderator can clear a nickname');

  console.log('friends');
  await api(ann, 'POST', '/api/friends', { name: 'dan' });
  ok(!!(await waitEvent(dan, (e) => e.t === 'friends' && e.request)), 'the other person hears about the request');
  let fl = (await api(dan, 'GET', '/api/friends')).friends;
  ok(fl.length === 1 && fl[0].state === 'in', 'it shows as a request for them');
  const r2 = await api(dan, 'POST', '/api/friends', { name: 'ann' });
  ok(r2.state === 'yes', 'asking back accepts');
  fl = (await api(ann, 'GET', '/api/friends')).friends;
  ok(fl[0].state === 'yes' && fl[0].name === 'dan', 'they are friends both ways');
  ok((await api(dan, 'GET', `/api/users/${ann.id}/profile`)).friend === 'yes', 'friends can see each other\'s profile without a shared space');
  const full = await api(ann, 'GET', '/api/state');
  ok(full.online.includes(dan.id), 'a friend who shares no space shows as online');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'nobody' })) === 404, 'nobody by that name');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'ann' })) === 400, 'not yourself');

  console.log('blocking');
  await api(dan, 'PUT', '/api/blocks/ann', null);
  ok((await api(dan, 'GET', '/api/blocks')).blocks[0].addr === ann.addr, 'a block is kept by address');
  ok((await api(ann, 'GET', '/api/friends')).friends.length === 0, 'blocking ends the friendship');
  ok(await status(() => api(ann, 'POST', '/api/friends', { name: 'dan' })) === 403, 'a blocked person can\'t send a friend request');
  ok(await status(() => api(ann, 'POST', '/api/convs', { members: ['dan'] })) === 403, 'a blocked person can\'t start a private conversation');
  await api(dan, 'DELETE', '/api/blocks/ann');
  const conv = await api(ann, 'POST', '/api/convs', { members: ['dan'] });
  await api(dan, 'PUT', '/api/blocks/ann', null);
  ok(await status(() => api(ann, 'POST', `/api/convs/${conv.id}/messages`, { id: 'ab'.repeat(12), envelope: {} })) === 403, 'nor write in an old one');
  await api(dan, 'DELETE', '/api/blocks/ann');
  ok((await api(ann, 'POST', `/api/convs/${conv.id}/messages`, { id: 'cd'.repeat(12), envelope: {} })).seq > 0, 'after unblocking it works again');

  console.log('time-outs');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/members/${bob.id}/timeout`, { minutes: 10 })) === 403, 'members can\'t give time-outs');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 10, reason: 'calm down' });
  ok(!!(await waitEvent(cat, (e) => e.t === 'voice_kicked')), 'the person is taken out of calls');
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.members.find((m) => m.id === cat.id).quiet_until > Date.now() && !s.perms.includes('send') && s.perms.includes('view'), 'in a time-out they can read but not write');
  ok(await status(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hey' })) === 403, 'their messages are refused');
  ok(await status(() => api(bob, 'POST', `/api/spaces/${sp.id}/members/${ann.id}/timeout`, { minutes: 10 })) === 403, 'nobody can time-out someone above them');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  ok((await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'sorry' })).id > 0, 'ending the time-out lets them write again');

  console.log('slow mode');
  await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 30 });
  s = await api(cat, 'GET', '/api/spaces/' + sp.id);
  ok(s.channels.find((c) => c.id === lobby.id).slow === 30, 'the channel shows its slow mode');
  await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'one' }).catch(() => {});
  const slowErr = await errOf(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'two' }));
  ok(/slow mode/.test(slowErr) && /\d+ s/.test(slowErr), 'a second message too soon is refused with the wait: ' + slowErr);
  await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'mod 1' });
  ok((await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'mod 2' })).id > 0, 'moderators don\'t wait');
  await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 0 });

  console.log('automatic filters');
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/filters`)) === 403, 'only people allowed can see the filters');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn', 'heck*', 'free money'], links: true, invites: true, caps: true, flood: false, mentions: 2, action: 'block', exempt: [] });
  const ferr = (b) => errOf(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: b }));
  ok(/word/.test(await ferr('well DARN it')), 'a filtered word is stopped, whatever its case');
  ok(/word/.test(await ferr('what the heckity')), 'a word with * catches longer words');
  ok(/word/.test(await ferr('get free money now')), 'a phrase is caught');
  ok((await ferr('darned socks')) === '', 'a word without * only matches whole words');
  ok(/links/.test(await ferr('see https://example.com')), 'links are stopped');
  ok(/invites/.test(await ferr('join discord.gg/abc')), 'invites to other apps are stopped');
  ok(/capital/.test(await ferr('WHY IS NOBODY ANSWERING ME')), 'shouting is stopped');
  ok(/mentions/.test(await ferr('@ann @bob @dan look')), 'too many mentions are stopped');
  ok((await api(bob, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'darn, says the moderator' })).id > 0, 'moderators are not filtered');
  const editable = await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'fine words' });
  ok(await status(() => api(cat, 'PATCH', `/api/messages/${editable.id}`, { body: 'darn' })) === 403, 'edits are filtered too');
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn'], links: false, invites: false, caps: false, flood: true, mentions: 0, action: 'timeout', exempt: [] });
  ok(/time-out/.test(await ferr('darn')), 'the filter can give a 10-minute time-out');
  ok(await status(() => api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'nice words' })) === 403, 'and the time-out holds');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: [], links: false, invites: false, caps: false, flood: true, mentions: 0, action: 'block', exempt: [] });
  for (let i = 0; i < 6; i++) await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'flood ' + i }).catch(() => {});
  ok(/quickly/.test(await ferr('flood again')), 'flooding is stopped');
  await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
  await api(ann, 'PUT', `/api/spaces/${sp.id}/filters`, { words: ['darn'], links: false, invites: false, caps: false, flood: false, mentions: 0, action: 'block', exempt: [] });

  console.log('invite codes');
  const inv = await api(ann, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 1, max_uses: 1, note: 'for dan' });
  ok(/^[0-9a-f]{12}$/.test(inv.code) && inv.invites[0].note === 'for dan', 'a code with a limit and a note');
  await api(dan, 'POST', '/api/spaces/join', { code: inv.code });
  const eve = await apiUser('eve');
  ok(await status(() => api(eve, 'POST', '/api/spaces/join', { code: inv.code })) === 410, 'a used-up code stops working');
  const listInv = await api(ann, 'GET', `/api/spaces/${sp.id}/invites`);
  ok(listInv.invites[0].uses === 1 && listInv.invites[0].spent && listInv.main === sp.invite, 'the list counts uses and keeps the main code');
  ok((await api(eve, 'POST', '/api/spaces/join', { code: sp.invite })).id === sp.id, 'the main code still works');
  const inv2 = await api(ann, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 0, max_uses: 0 });
  await api(ann, 'DELETE', '/api/invites/' + inv2.code);
  const fay = await apiUser('fay');
  ok(await status(() => api(fay, 'POST', '/api/spaces/join', { code: inv2.code })) === 404, 'a removed code stops working');
  ok(await status(() => api(cat, 'POST', `/api/spaces/${sp.id}/invites`, { hours: 1, max_uses: 0 })) === 403, 'people without the invite permission can\'t make codes');

  console.log('reports');
  const bad = await api(dan, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'something nasty' });
  ok(await status(() => api(dan, 'POST', `/api/messages/${bad.id}/report`, { reason: 'x' })) === 400, 'you can\'t report yourself');
  await api(cat, 'POST', `/api/messages/${bad.id}/report`, { reason: 'rude' });
  ok(!!(await waitEvent(bob, (e) => e.t === 'report')), 'moderators hear about a report');
  ok(await status(() => api(cat, 'POST', `/api/messages/${bad.id}/report`, {})) === 409, 'the same person can\'t report it twice');
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/reports`)) === 403, 'members can\'t see reports');
  s = await api(bob, 'GET', '/api/spaces/' + sp.id);
  ok(s.open_reports === 1, 'the space shows moderators how many reports are open');
  await api(dan, 'PATCH', `/api/messages/${bad.id}`, { body: 'something nice' });
  let reps = (await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports;
  ok(reps.length === 1 && reps[0].message.body === 'something nasty' && reps[0].reason === 'rude' && reps[0].by === 'Cat', 'the report keeps the message as it was');
  await api(bob, 'POST', '/api/reports/' + reps[0].id, { outcome: 'deleted the message' });
  ok((await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports.length === 0 && (await api(bob, 'GET', `/api/spaces/${sp.id}/reports?closed=true`)).reports[0].outcome === 'deleted the message', 'closing moves it to the handled list');

  console.log('activity log');
  await api(bob, 'DELETE', `/api/messages/${bad.id}`);
  await api(ann, 'POST', `/api/spaces/${sp.id}/bans`, { user_id: fay.id, reason: 'test' }).catch(() => {});
  await api(ann, 'POST', `/api/spaces/${sp.id}/bans`, { user_id: eve.id, reason: 'spam' });
  ok(await status(() => api(cat, 'GET', `/api/spaces/${sp.id}/audit`)) === 403, 'members can\'t see the log');
  const log = (await api(bob, 'GET', `/api/spaces/${sp.id}/audit`)).entries;
  const acts = log.map((e) => e.action);
  for (const a of ['ban', 'delete_message', 'report_closed', 'filter', 'timeout', 'untimeout', 'nick', 'slow_mode', 'invite_create', 'invite_delete', 'join', 'role', 'filters'])
    ok(acts.includes(a), 'the log has ' + a);
  const ban = log.find((e) => e.action === 'ban');
  ok(ban.by === 'Ann' && ban.target === 'Eve' && ban.detail === 'spam', 'entries say who did what to whom');
  ok((await api(bob, 'GET', `/api/spaces/${sp.id}/audit?action=ban`)).entries.every((e) => e.action === 'ban'), 'the log can show one kind');

  // ---------- the app ----------
  if (!browser) { console.log('  (no Chrome or Edge found: skipping the app checks)'); }
  else {
    console.log('in the app');
    const P = await openBrowser('ann', 9391);
    ok(await signIn(P, 'ann'), 'Ann signs in');
    await api(cat, 'POST', `/api/channels/${lobby.id}/messages`, { body: 'hello from cat' });
    await P.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.msg .author')].some((a) => a.textContent === 'Cat')`), 'the channel shows messages');
    await P.eval(`[...document.querySelectorAll('.msg .author')].find((a) => a.textContent === 'Cat').click(); return true;`);
    ok(await P.until(`return document.querySelector('.profile .pf-about')?.textContent.includes('boats') && getComputedStyle(document.querySelector('.profile .pf-banner')).backgroundColor === 'rgb(51, 102, 255)'`), 'clicking a name opens the profile card with about me and banner');
    await P.shot('profile.png');
    await P.eval(`closeModal(); return true;`);
    // blocking hides messages
    await api(ann, 'PUT', '/api/blocks/cat', null);
    ok(await P.until(`return document.querySelectorAll('.blocked-msg').length > 0 && ![...document.querySelectorAll('.msg .body')].some((b) => b.textContent.includes('hello from cat'))`), 'a blocked person\'s messages are hidden');
    await P.eval(`[...document.querySelectorAll('[data-act=blocked-show]')].pop().click(); return true;`);
    ok(await P.until(`return [...document.querySelectorAll('.msg .body')].some((b) => b.textContent.includes('hello from cat'))`), 'Show shows one anyway');
    await api(ann, 'DELETE', '/api/blocks/cat');
    // space menu items
    await P.eval(`spaceMenu(300, 100); return true;`);
    const labels = await P.eval(`return [...document.querySelectorAll('.menu button, .menu .item, .menu > *')].map((b) => b.textContent).join('|')`);
    ok(/Reports/.test(labels) && /Activity log/.test(labels) && /Automatic filters/.test(labels) && /Invite people/.test(labels), 'the space menu has reports, the log, filters and invites');
    await P.eval(`closeMenu(); invitesDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelectorAll('.inv').length === 1 && !!document.querySelector('.inv.spent')`), 'the invite dialog lists the codes, used-up ones greyed');
    await P.eval(`document.querySelector('.modal [data-x=new]').click(); return true;`);
    ok(await P.until(`return document.querySelectorAll('.inv').length === 2`), 'a code can be made from the dialog');
    await P.eval(`closeModal(); auditDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelectorAll('.audit').length > 10 && document.querySelector('.audit-list').textContent.includes('banned')`), 'the activity log reads well');
    await P.shot('audit.png');
    await P.eval(`closeModal(); filtersDialog(curAcc(), curAcc().space(${sp.id})); return true;`);
    ok(await P.until(`return document.querySelector('#fl-w')?.value === 'darn'`), 'the filter dialog shows the words');
    await P.eval(`closeModal(); return true;`);
    // friends page
    await api(cat, 'POST', '/api/friends', { name: 'ann' });
    await P.eval(`document.querySelector('.rail [data-act=home], [data-act=home]')?.click(); return true;`);
    ok(await P.until(`return document.querySelector('[data-act=friends] .badge')?.textContent === '1'`), 'a friend request shows a badge on Friends');
    await P.eval(`document.querySelector('[data-act=friends]').click(); return true;`);
    await P.eval(`document.querySelector('[data-act=friends-tab][data-tab=requests]').click(); return true;`);
    ok(await P.until(`return !!document.querySelector('[data-act=friend-accept]')`), 'the request is listed with Accept');
    await P.eval(`document.querySelector('[data-act=friend-accept]').click(); return true;`);
    ok(await P.until(`return curAcc().state.friends.some((f) => f.name === 'cat' && f.state === 'yes')`), 'accepting makes them friends');
    await P.eval(`document.querySelector('[data-act=friends-tab][data-tab=all]').click(); return true;`);
    await P.shot('friends.png');
    // time-out note
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${ann.id}/timeout`, { minutes: 5 }).catch(() => {});
    const C = await openBrowser('cat', 9392);
    ok(await signIn(C, 'cat'), 'Cat signs in');
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 5 });
    await C.eval(`go({ kind: 'space', spaceId: ${sp.id}, channelId: ${lobby.id}, tab: 'channels' }); return true;`);
    ok(await C.until(`return !!document.querySelector('.quiet-note') && !document.querySelector('textarea[data-draft=main]')`), 'someone in a time-out sees why they can\'t write');
    await api(bob, 'POST', `/api/spaces/${sp.id}/members/${cat.id}/timeout`, { minutes: 0 });
    ok(await C.until(`return !document.querySelector('.quiet-note') && !!document.querySelector('textarea[data-draft=main]')`), 'and can write again when it ends');
    await api(ann, 'PATCH', '/api/channels/' + lobby.id, { slow: 60 });
    ok(await C.until(`return document.querySelector('.slow-tag')?.textContent.includes('1 min')`), 'slow mode shows in the channel head');
    // report from the app
    await C.eval(`window.ask = async () => ({ r: 'spam' }); document.querySelector('.msg [data-act=report-msg]').click(); return true;`);
    ok(await waitEvent(bob, (e) => e.t === 'report' && Date.now()) && (await api(bob, 'GET', `/api/spaces/${sp.id}/reports`)).reports.some((r) => r.reason === 'spam'), 'a message can be reported from the app');
    // profile settings
    await C.eval(`settingsDialog('profile'); return true;`);
    ok(await C.until(`return !!document.querySelector('#pf-about')`), 'Settings has a Profile tab');
    await C.eval(`${set('#pf-about', 'Changed in the app')} document.querySelector('#pf-save').click(); return true;`);
    await sleep(500);
    ok((await api(ann, 'GET', `/api/users/${cat.id}/profile`)).about === 'Changed in the app', 'about me saves from the app');
    await C.eval(`closeModal(); return true;`);
    ok(!P.errors.length && !C.errors.length, 'no script errors' + (P.errors.length + C.errors.length ? ': ' + [...P.errors, ...C.errors].join(' / ') : ''));
  }
} catch (e) {
  console.error(e); failed++;
} finally {
  for (const p of procs) p.kill();
}
console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
