# comms bot API

Bots are programs that chat: quiz games, dice, welcome messages, word filters, reminders. A bot has
an account of its own on a host and signs in with a key instead of a password.

## Making a bot

1. In comms, open **Settings → Bots**, give the bot a name (like `trivia-bot`) and a shown name, and
   press **New bot**. Copy the key it shows: it is shown only once. **New key** makes a new one and
   turns the old one off at once.
2. Someone who may manage integrations in a space adds it there: **space menu → Webhooks & bots →
   Add bot**, by the bot's name.
3. What the bot may do in that space is set by roles, like for people (**space menu → Roles &
   permissions**, and **🛡 Permissions** on a channel). Give it a role to let it pin, delete other
   people's messages, kick or ban.

Bots can't make spaces, start private conversations (those are end-to-end encrypted) or join voice
calls, so music bots aren't possible.

## The bot kit (JavaScript)

`sdk/comms-bot.mjs` is one file with nothing to install. It runs on Node 22 or newer and in browsers.
Every host also serves it at `https://<host>/sdk/comms-bot.mjs`, and this guide at
`https://<host>/sdk/bot-api.md`.

```js
import { Bot } from './comms-bot.mjs';

const bot = new Bot({ host: 'chat.example.com', token: process.env.COMMS_BOT_TOKEN });

bot.command('ping', (msg) => msg.reply('pong'));            // someone writes "!ping"
bot.on('message', (msg) => {
  if (msg.text.toLowerCase().includes('good bot')) msg.react('🤖');
});

await bot.start();                                          // keeps reconnecting until bot.stop()
```

| | |
|---|---|
| `new Bot({ host, token, prefix = '!', log })` | `host` as you'd type it in comms; `log: null` for quiet |
| `bot.command(name, fn(msg, args, rest))` | runs on `!name …` (never on other bots' messages) |
| `bot.on(event, fn)` | `ready`, `message`, `message_changed`, `message_deleted`, `space_changed`, `space_removed`, `presence`, `typing`, `raw` (every event) |
| `bot.send(channelId, text, { replyTo, thread, title, tags, files })` | resolves to the message |
| `bot.react(id, emoji)`, `bot.edit(id, text)`, `bot.delete(id)`, `bot.pin(id, on)` | |
| `bot.history(channelId, { before, limit })` | older messages, newest last |
| `bot.poll(channelId, question, answers, { multi, hours })` | |
| `bot.kick(spaceId, userId)`, `bot.ban(spaceId, userId, reason)` | need the kick / ban permission |
| `bot.typing(channelId)` | shows "… is typing" for a few seconds |
| `bot.api(method, path, body)` | any REST call below |
| `bot.user`, `bot.spaces` (Map by id), `bot.members(spaceId)`, `bot.where(channelId)` | |

A message (`msg`) has the fields below plus `text`, `mine`, `space`, `channel` and the methods
`reply(text)`, `react(emoji)`, `edit(text)`, `delete()` and `pin()`.

Two example bots, also served by every host: `/sdk/dice-and-trivia.mjs` (dice, a coin and a trivia
round with a poll) and `/sdk/word-filter.mjs` (removes messages with words from a list). Save them next to
`comms-bot.mjs`.

## The API itself

Any language works. Send the key as `Authorization: Bot <key>` (or `Bearer <key>`). Answers are
JSON; errors are `{"error": "…"}` with a 4xx status.

### The live connection

Open a WebSocket to `wss://<host>/api/ws?token=<key>`. The first event is
`{"t":"hello","conn":…,"user":{…}}`. Then events arrive as they happen:

| `t` | |
|---|---|
| `message` | `{message}`: a new message in a channel the bot can see |
| `message_changed` | `{message}`: edited, reacted to, pinned, a poll vote |
| `message_deleted` | `{id, channel_id, thread_root}` |
| `space_changed` | `{space}`: fetch `GET /api/spaces/{space}` for the new state |
| `space_removed` | `{space}`: the bot was removed |
| `presence`, `typing` | people coming and going, typing |

To post over the connection, send
`{"t":"send","channel":5,"body":"hi","reply_to":null,"thread_root":null,"nonce":"1"}`. The answer is
`{"t":"sent","nonce":"1","message":{…}}` or `{"t":"error","nonce":"1","error":"…"}`.
`{"t":"typing","channel":5}` shows the bot as typing.

### REST

| | |
|---|---|
| `GET /api/state` | who the bot is and its spaces (channels, members, roles, permissions) |
| `GET /api/spaces/{id}` | one space |
| `GET /api/channels/{id}/messages?before=&limit=&thread=` | messages (a thread: its root and replies) |
| `POST /api/channels/{id}/messages` | `{body, reply_to, thread_root, files, title, tags}` (forum posts need `title`) |
| `PATCH /api/messages/{id}` | `{body}` (own messages) |
| `DELETE /api/messages/{id}` | own messages, or any with Delete other people's messages |
| `POST /api/messages/{id}/reactions` | `{emoji}` (toggles); `:name:` for the space's own emojis |
| `POST /api/messages/{id}/pin` | `{pinned}` |
| `POST /api/channels/{id}/polls` | `{question, options[2..10], multi, hours}` |
| `POST /api/polls/{id}/vote`, `POST /api/polls/{id}/close` | `{options:[…]}` |
| `GET /api/channels/{id}/posts?tag=&sort=active\|new` | a forum's posts |
| `GET /api/search?q=&space=&channel=&from=&has=&pinned=&after=&before=` | |
| `POST /api/files?name=…` | upload (body: the bytes); use the answer in `files` |
| `DELETE /api/spaces/{id}/members/{user}` | kick |
| `POST /api/spaces/{id}/bans` | `{user_id, reason}` |

A message looks like this:

```json
{ "id": 42, "channel_id": 5, "thread_root": null, "author": { "id": 3, "name": "ann", "display": "Ann" },
  "body": "hello", "files": [], "created": 1765550000000, "edited": null, "reply": null,
  "reactions": [{ "emoji": "👍", "users": [3] }], "replies": 0, "title": "", "tags": [],
  "as_name": "", "bot": "", "poll": null, "event": null }
```

`bot` is `"bot"` for bots and `"hook"` for webhooks; `as_name` is the name a webhook posted under.

## Webhooks

A webhook is a secret address that other programs post to without an account (**space menu →
Webhooks & bots**). Keep it private: anyone with it can post in its channel.

```sh
curl -X POST -H "Content-Type: application/json" \
  -d '{"content": "Print finished: benchy.gcode (42 min)", "username": "Printer"}' \
  https://chat.example.com/hooks/7/abc…
```

It takes JSON with `content` (or `text`, `body`, `message`), an optional `username`, and Discord-style
`embeds` (`title`, `url`, `description`, `fields: [{name, value}]`), or plain text. Up to 30 posts a
minute.

**GitHub**: use the address with `/github` on the end as the payload URL, with content type
`application/json`. Pushes, pull requests, issues, comments, releases, stars, forks, branches and
finished workflow runs show up as short summaries.
