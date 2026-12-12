// A small game bot: dice, a coin, and a trivia round with a poll.
// Save it next to comms-bot.mjs (both are at https://<host>/sdk/).
// Run: COMMS_HOST=chat.example.com COMMS_BOT_TOKEN=bot.… node dice-and-trivia.mjs
import { Bot } from './comms-bot.mjs';

const bot = new Bot({ host: process.env.COMMS_HOST, token: process.env.COMMS_BOT_TOKEN });

const QUESTIONS = [
  ['Which planet is known as the red planet?', ['Mars', 'Venus', 'Jupiter', 'Mercury'], 0],
  ['How many legs does a spider have?', ['6', '8', '10', '12'], 1],
  ['What is frozen water called?', ['Steam', 'Ice', 'Fog', 'Dew'], 1],
  ['Which is the largest ocean?', ['Atlantic', 'Indian', 'Arctic', 'Pacific'], 3],
];

bot.command('help', (msg) => msg.reply('I know **!roll 2d6**, **!coin** and **!trivia**.'));

// The host rolls /roll itself, so nobody can fake the result.
bot.command('roll', (msg, args) => bot.send(msg.channel_id, '/roll ' + (args[0] || '1d20'), { replyTo: msg.id }));

bot.command('coin', (msg) => msg.reply(Math.random() < 0.5 ? '🪙 Heads' : '🪙 Tails'));

bot.command('trivia', async (msg) => {
  const [q, answers, right] = QUESTIONS[Math.floor(Math.random() * QUESTIONS.length)];
  const pm = await bot.poll(msg.channel_id, q, answers, { hours: 1 }); // the poll's message
  await msg.reply(`Vote within ${+process.env.TRIVIA_SECONDS || 30} seconds!`);
  setTimeout(async () => {
    const now = (await bot.history(msg.channel_id, { limit: 100 })).find((m) => m.id === pm.id);
    if (!now) return; // deleted meanwhile
    await bot.api('POST', `/api/polls/${now.poll.id}/close`);
    const people = bot.members(now.space.id);
    const winners = now.poll.votes[right].map((id) => people.get(id)?.display || 'someone');
    await bot.send(msg.channel_id, `The answer was **${answers[right]}**. ${winners.length ? '🎉 ' + winners.join(', ') : 'Nobody got it!'}`);
  }, (+process.env.TRIVIA_SECONDS || 30) * 1000);
});

await bot.start();
