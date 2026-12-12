// Voice typing and push to talk in the desktop app: runs a host and the app (headless), opens
// the app's page in headless Chrome with a spoken recording as the microphone, then
//  - checks the local helpers refuse other websites,
//  - downloads the speech model (once; kept in the scratch folder's model cache),
//  - clicks the mic, lets it listen, clicks again, and checks the words land in the message box,
//  - joins a call in push-to-talk mode and checks the mic opens only while the key is held.
// Usage: node tests/dictation.mjs <comms binary> <scratch folder> <speech.wav> [browser exe]
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [bin, scratch, wav, browserArg] = process.argv.slice(2);
const browser = browserArg || 'C:/Program Files/Google/Chrome/Application/chrome.exe';
fs.mkdirSync(scratch, { recursive: true });
for (const d of ['host', 'profile', 'app/host', 'app/ui-store.json']) fs.rmSync(path.join(scratch, d), { recursive: true, force: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const procs = [];
const PORT = 18781, HOST = `127.0.0.1:${PORT}`, APP = 18782;

procs.push(spawn(bin, ['serve', '--port', String(PORT), '--host', HOST, '--data', path.join(scratch, 'host'), '--stun-port', '0'], { stdio: 'ignore' }));
procs.push(spawn(bin, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: path.join(scratch, 'app'), COMMS_APP_PORT: String(APP), COMMS_HEADLESS: '1' } }));
const L = `http://127.0.0.1:${APP}`;

try {
  for (let i = 0; i < 80; i++) { try { if ((await fetch(L + '/local/info')).ok) break; } catch (e) {} await sleep(150); }
  const info = await (await fetch(L + '/local/info')).json();
  ok(info.dictation === true, 'the app offers voice typing');

  // other websites can't use the local helpers
  const evil = await fetch(L + '/local/info', { headers: { Origin: 'https://example.com' } });
  ok(evil.status === 403, 'a request from another website is refused (' + evil.status + ')');
  const own = await fetch(L + '/local/info', { headers: { Origin: L } });
  ok(own.status === 200, 'a request from the app\u2019s own page is answered');

  // speech model
  let st = await (await fetch(L + '/local/dictation')).json();
  if (!st.ready) {
    console.log('       downloading the speech model…');
    await fetch(L + '/local/dictation/download', { method: 'POST' });
    for (let i = 0; i < 1200 && !st.ready && !st.error; i++) { await sleep(500); st = await (await fetch(L + '/local/dictation')).json(); }
  }
  ok(st.ready, 'the speech model is downloaded and checked' + (st.error ? ': ' + st.error : ''));

  // straight to the helper: the spoken file as 16 kHz float samples
  const raw = fs.readFileSync(wav);
  const dataAt = raw.indexOf('data') + 8;
  const pcm = new Int16Array(raw.buffer.slice(raw.byteOffset + dataAt, raw.byteOffset + raw.length - ((raw.length - dataAt) % 2)));
  const f = new Float32Array(pcm.length); for (let i = 0; i < pcm.length; i++) f[i] = pcm[i] / 32768;
  let t0 = Date.now();
  const direct = await (await fetch(L + '/local/dictate?lang=en', { method: 'POST', body: Buffer.from(f.buffer) })).json();
  console.log(`       heard: "${direct.text}" (${Date.now() - t0} ms)`);
  ok(/pizza/i.test(direct.text || '') && /seven|7/i.test(direct.text || ''), 'the recording is turned into the right words');

  // the app's page, with the spoken file as the microphone
  const p = spawn(browser, ['--headless=new', '--remote-debugging-port=9311', `--user-data-dir=${path.join(scratch, 'profile')}`, '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream',
    `--use-file-for-fake-audio-capture=${wav}`, '--autoplay-policy=no-user-gesture-required', '--window-size=1300,860', '--no-first-run', '--no-default-browser-check', 'about:blank'], { stdio: 'ignore' });
  procs.push(p);
  let target;
  for (let i = 0; i < 100 && !target; i++) { try { target = (await (await fetch('http://127.0.0.1:9311/json/list')).json()).find((t) => t.type === 'page' && !t.url.startsWith('chrome')); } catch (e) {} if (!target) await sleep(150); }
  const ws = new WebSocket(target.webSocketDebuggerUrl);
  await new Promise((r) => (ws.onopen = r));
  let id = 0; const waiting = new Map(); const errors = [];
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.id && waiting.has(m.id)) { waiting.get(m.id)(m); waiting.delete(m.id); }
    if (m.method === 'Runtime.exceptionThrown') errors.push(m.params.exceptionDetails.exception?.description || m.params.exceptionDetails.text);
  };
  const cmd = (method, params = {}) => new Promise((r) => { const i = ++id; waiting.set(i, r); ws.send(JSON.stringify({ id: i, method, params })); });
  const ev = async (expr) => { const r = await cmd('Runtime.evaluate', { expression: `(async () => { ${expr} })()`, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.result?.exceptionDetails) throw new Error(r.result.exceptionDetails.exception?.description); return r.result?.result?.value; };
  const until = async (expr, ms = 15000) => { const t = Date.now(); while (Date.now() - t < ms) { try { const v = await ev(expr); if (v) return v; } catch (e) {} await sleep(150); } return null; };
  const shot = async (file) => { const r = await cmd('Page.captureScreenshot', { format: 'png' }); fs.writeFileSync(path.join(scratch, file), Buffer.from(r.result.data, 'base64')); };
  const set = (sel, v) => `{ const el = document.querySelector(${JSON.stringify(sel)}); el.value = ${JSON.stringify(v)}; el.dispatchEvent(new Event('input', {bubbles:true})); }`;
  await cmd('Runtime.enable'); await cmd('Page.enable');
  await cmd('Page.navigate', { url: L + '/' });
  await until(`return !!document.querySelector('[data-mode=up]')`);
  await ev(`document.querySelector('[data-mode=up]').click();`);
  await ev(`${set('#au-host', HOST)} ${set('#au-name', 'dee')} ${set('#au-display', 'Dee')} ${set('#au-pw', 'password one')} ${set('#au-pw2', 'password one')} document.querySelector('#au-go').click();`);
  ok(await until(`return !!document.querySelector('.app .rail') && accounts[0] && accounts[0].conn`, 20000), 'signed in through the app');
  await ev(`document.querySelector('[data-act=new-space]').click();`);
  await ev(`${set('#ns-name', 'Talk')} document.querySelector('#ns-create').click();`);
  ok(await until(`return !!document.querySelector('textarea[data-draft=main]') && !!document.querySelector('[data-act=dictate][data-c=main]')`), 'the mic button sits next to the message box');
  await ev(`${set('textarea[data-draft=main]', 'Quick question:')}`);

  // click, talk, click
  await ev(`document.querySelector('[data-act=dictate]').click();`);
  ok(await until(`return document.querySelector('[data-act=dictate]').classList.contains('rec')`, 5000), 'the mic turns red while it listens');
  await shot('dict-1-listening.png');
  await sleep(5200);
  await ev(`document.querySelector('[data-act=dictate]').click();`);
  t0 = Date.now();
  const typed = await until(`const t = document.querySelector('textarea[data-draft=main]').value; return /pizza/i.test(t) && !document.querySelector('[data-act=dictate]').classList.contains('rec') && Dict.state === '' ? t : null`, 30000);
  console.log(`       message box: "${typed}" (${Date.now() - t0} ms after the second click)`);
  ok(typed && typed.startsWith('Quick question: '), 'the words are added after what was already typed');
  await shot('dict-2-typed.png');
  await ev(`document.querySelector('[data-act=send]').click();`);
  ok(await until(`return [...document.querySelectorAll('.msg .body')].some(e => /pizza/i.test(e.textContent))`), 'the dictated message sends like a typed one');

  // push to talk
  await ev(`AudioPrefs.set({ mode: 'ptt', ptt: { code: 'KeyV', label: 'V', vk: 86 } });`);
  await until(`return !!document.querySelector('.ch[data-act=voice]')`);
  await ev(`document.activeElement.blur(); document.querySelector('.ch[data-act=voice]').click();`);
  ok(await until(`return !!(Voice.call && Voice.call.gate)`), 'joined a voice channel');
  ok(await until(`return !!document.querySelector('#ptt-btn')`), 'the call bar has a Hold to talk button');
  const gain = `return Voice.call.gate.gain.value`;
  await sleep(400);
  ok((await ev(gain)) < 0.05, 'push to talk: the mic is closed while the key is up');
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', bubbles: true }));`);
  ok(await until(`return Voice.call.gate.gain.value > 0.9`, 2000), 'holding the key opens the mic');
  ok(await ev(`return document.querySelector('#ptt-btn').classList.contains('on')`), 'the button shows Talking while the key is held');
  await shot('dict-3-ptt.png');
  await ev(`document.dispatchEvent(new KeyboardEvent('keyup', { code: 'KeyV', key: 'v', bubbles: true }));`);
  ok(await until(`return Voice.call.gate.gain.value < 0.05`, 2000), 'letting go closes it');
  await ev(`const b = document.querySelector('#ptt-btn'); b.dispatchEvent(new PointerEvent('pointerdown', { bubbles: true }));`);
  ok(await until(`return Voice.call.gate.gain.value > 0.9`, 2000), 'holding the on-screen button opens the mic');
  await ev(`document.dispatchEvent(new PointerEvent('pointerup', { bubbles: true }));`);
  ok(await until(`return Voice.call.gate.gain.value < 0.05`, 2000), 'releasing the button closes it');
  ok(await ev(`return !!(Ptt.es && Ptt.es.readyState !== 2)`), 'the app watches the key even when another window is in front (Windows)');
  await ev(`const tb = document.createElement('textarea'); tb.id = 'tmp-box'; document.body.append(tb); tb.focus(); document.dispatchEvent(new KeyboardEvent('keydown', { code: 'KeyV', key: 'v', bubbles: true }));`);
  await sleep(200);
  ok((await ev(gain)) < 0.05, 'a letter key still types in the message box instead of talking');
  await ev(`document.querySelector('#tmp-box').remove();`);
  await ev(`AudioPrefs.set({ mode: 'voice' }); Voice.call.setPtt(false); syncPtt();`);
  await sleep(300);
  ok(await ev(`return Ptt.es === null`), 'voice-activity mode stops watching the key');

  // the settings page
  await ev(`AudioPrefs.set({ mode: 'ptt' }); document.querySelector('[data-act=settings]').click();`);
  await until(`return !!document.querySelector('[data-sec=audio]')`);
  await ev(`document.querySelector('[data-sec=audio]').click();`);
  ok(await until(`return document.querySelector('#a-mode')?.value === 'ptt' && document.querySelector('#a-pttkey').textContent === 'V'`), 'Voice & audio shows push to talk and its key');
  await ev(`document.querySelector('#a-pttset').click();`);
  await ev(`document.dispatchEvent(new KeyboardEvent('keydown', { code: 'F8', key: 'F8', keyCode: 119, bubbles: true }));`);
  ok(await until(`return document.querySelector('#a-pttkey').textContent === 'F8' && AudioPrefs.get().ptt.vk === 119`), 'a new key can be chosen by pressing it');
  await shot('dict-4-settings.png');

  // the microphone test: settings take effect straight away, and hearing yourself has no echo cancellation
  await ev(`document.querySelector('#a-hear').checked = true; document.querySelector('#a-test').click();`);
  ok(await until(`return micTest && micTest.settings && micTest.settings.echoCancellation === false`), 'Hear myself tests without echo cancellation (it would cut your voice out)');
  ok(await ev(`return micTest.settings.noiseSuppression === true`), 'noise suppression starts on');
  const first = await ev(`window._t = micTest; return true`);
  await ev(`const c = document.querySelector('#a-ns'); c.checked = false; c.dispatchEvent(new Event('change'));`);
  ok(await until(`return micTest && micTest !== window._t && micTest.settings && micTest.settings.noiseSuppression === false`), 'turning noise suppression off restarts the test without it');
  ok(await until(`return /noise suppression off, echo cancellation off/.test(document.querySelector('#a-testinfo').textContent)`), 'the page says which processing is on: ' + await ev(`return document.querySelector('#a-testinfo').textContent`));
  ok(await until(`return Voice.call.micRaw.getAudioTracks()[0].getSettings().noiseSuppression === false`), 'the call\u2019s microphone follows the new setting too');
  // Hear myself can be switched on and off while the test runs
  await ev(`window._t = micTest; const h = document.querySelector('#a-hear'); h.checked = false; h.dispatchEvent(new Event('change'));`);
  ok(await until(`return micTest && micTest !== window._t && micTest.settings && !/hear yourself/.test(document.querySelector('#a-testinfo').textContent)`), 'unticking Hear myself during the test takes effect at once');
  await ev(`window._t = micTest; const h = document.querySelector('#a-hear'); h.checked = true; h.dispatchEvent(new Event('change'));`);
  ok(await until(`return micTest && micTest !== window._t && micTest.settings && /hear yourself/.test(document.querySelector('#a-testinfo').textContent)`), 'ticking it again during the test takes effect at once');
  await ev(`if (Voice.call) leaveCall();`);
  await sleep(500);
  await ev(`window._t = micTest; const c = document.querySelector('#a-ns'); c.checked = true; c.dispatchEvent(new Event('change'));`);
  ok(await until(`return micTest && micTest !== window._t && micTest.settings && micTest.settings.noiseSuppression === true`), 'outside a call, noise suppression switches back on during the test');
  await ev(`document.querySelector('#a-test').click();`);
  ok(await until(`return micTest === null && document.querySelector('#a-test').textContent === 'Test microphone'`), 'Stop test stops it');
  ok(errors.length === 0, 'no script errors' + (errors.length ? ': ' + errors.join(' | ') : ''));
} catch (e) {
  console.log('  FAIL ' + e.stack); failed++;
} finally {
  for (const p of procs) try { p.kill(); } catch (e) {}
}
console.log(failed ? `${failed} failed` : 'all passed');
process.exit(failed ? 1 : 0);
