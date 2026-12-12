// A moderator bot: removes messages with words from a list and says why.
// Give the bot a role with "Delete other people's messages" in the space.
// Save it next to comms-bot.mjs (both are at https://<host>/sdk/).
// Run: COMMS_HOST=chat.example.com COMMS_BOT_TOKEN=bot.… node word-filter.mjs
import { Bot } from './comms-bot.mjs';

const BLOCKED = ['badword', 'another-badword'];
const bot = new Bot({ host: process.env.COMMS_HOST, token: process.env.COMMS_BOT_TOKEN });
const warned = new Map(); // user id -> how many times

bot.on('message', async (msg) => {
  if (msg.mine || msg.bot) return;
  const text = msg.text.toLowerCase();
  if (!BLOCKED.some((w) => new RegExp(`\\b${w}\\b`).test(text))) return;
  try {
    await msg.delete();
  } catch (e) {
    console.log("I can't delete messages here: give me a role with that permission.");
    return;
  }
  const n = (warned.get(msg.author.id) || 0) + 1;
  warned.set(msg.author.id, n);
  const note = await bot.send(msg.channel_id, `@${msg.author.name}, please keep it friendly (warning ${n}).`);
  setTimeout(() => note.delete().catch(() => {}), 15000);
});

await bot.start();
