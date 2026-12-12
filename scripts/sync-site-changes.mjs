// Copies ui/changes.json to the Free Apps page (H:\AppProjects\games-site\apps\comms\changes.json),
// which lists what each released version changed. The page shows only versions with a date, so
// set the date in ui/changes.json when releasing, then run: node scripts/sync-site-changes.mjs
import fs from 'node:fs';
const to = process.argv[2] || 'H:/AppProjects/games-site/apps/comms/changes.json';
const list = JSON.parse(fs.readFileSync(new URL('../ui/changes.json', import.meta.url), 'utf8'));
const out = list.filter((v) => v.date);
fs.writeFileSync(to, JSON.stringify(out, null, 2) + '\n');
console.log(`${to}: ${out.length} released versions, newest ${out[0].version}`);
