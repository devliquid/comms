// Desktop and Start menu shortcuts (Windows): made on the first start, a deleted desktop shortcut
// stays deleted, and both follow the program when it is moved. Uses COMMS_SHORTCUT_DIR so the real
// desktop is never touched. Usage: node tests/shortcut.mjs <comms.exe> <scratch folder>
import { spawn, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const [bin, scratch] = process.argv.slice(2);
fs.rmSync(scratch, { recursive: true, force: true });
fs.mkdirSync(scratch, { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let failed = 0;
const ok = (c, what) => { console.log((c ? '  ok   ' : '  FAIL ') + what); if (!c) failed++; };
const home = path.join(scratch, 'home'), places = path.join(scratch, 'places');
const desk = path.join(places, 'Desktop', 'comms.lnk'), menu = path.join(places, 'Start Menu', 'comms.lnk');
const target = (lnk) => execFileSync('powershell', ['-NoProfile', '-Command', `$s=(New-Object -ComObject WScript.Shell).CreateShortcut('${lnk}'); $s.TargetPath + '|' + $s.IconLocation`], { encoding: 'utf8' }).trim();

async function start(exe) {
  const p = spawn(exe, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: home, COMMS_HEADLESS: '1', COMMS_APP_PORT: '', COMMS_SHORTCUT_DIR: places } });
  // Shortcuts are made in the background: wait until comms has noted this program as their target.
  const noted = () => { try { return (JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).shortcut_target || '').toLowerCase() === exe.toLowerCase(); } catch (e) { return false; } };
  for (let i = 0; i < 80 && !noted(); i++) await sleep(250);
  await sleep(300);
  p.kill();
  await sleep(500);
}

const exe1 = path.join(scratch, 'first', 'comms.exe');
fs.mkdirSync(path.dirname(exe1), { recursive: true });
fs.copyFileSync(bin, exe1);
await start(exe1);
ok(fs.existsSync(desk), 'the first start puts a comms shortcut on the desktop');
ok(fs.existsSync(menu), 'and in the Start menu');
const t1 = target(desk);
ok(t1.toLowerCase().startsWith(exe1.toLowerCase() + '|') && t1.toLowerCase().endsWith(exe1.toLowerCase() + ',0'), 'it opens this comms and uses its icon');
ok(JSON.parse(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')).shortcuts_made === true, 'comms remembers it made them');

fs.rmSync(desk);
await start(exe1);
ok(!fs.existsSync(desk), 'a desktop shortcut the person deleted is not put back');
ok(fs.existsSync(menu), 'the Start menu one stays');

fs.writeFileSync(desk, '');   // the person makes one again (any file) and then moves comms
const exe2 = path.join(scratch, 'moved here', 'comms.exe');
fs.mkdirSync(path.dirname(exe2), { recursive: true });
fs.copyFileSync(bin, exe2);
await start(exe2);
ok(target(desk).toLowerCase().startsWith(exe2.toLowerCase() + '|'), 'after comms is moved (even to a folder with a space), the desktop shortcut follows it');
ok(target(menu).toLowerCase().startsWith(exe2.toLowerCase() + '|'), 'and so does the Start menu one');

const homeOnly = path.join(scratch, 'home2');
const p = spawn(bin, [], { stdio: 'ignore', env: { ...process.env, COMMS_HOME: homeOnly, COMMS_HEADLESS: '1', COMMS_APP_PORT: '', COMMS_SHORTCUT_DIR: '' } });
for (let i = 0; i < 60 && !fs.existsSync(path.join(homeOnly, 'app.port')); i++) await sleep(250);
await sleep(3000); p.kill(); await sleep(500);
ok(!fs.existsSync(path.join(process.cwd(), 'Desktop')) && !fs.existsSync(path.join(scratch, 'Desktop')) && !JSON.parse(fs.readFileSync(path.join(homeOnly, 'settings.json'), 'utf8')).shortcuts_made, 'tests (headless) never touch the real desktop');

console.log(failed ? `\n${failed} FAILED` : '\nall passed');
process.exit(failed ? 1 : 0);
