// comms-bot.mjs: a small kit for writing comms bots.
//
// Works in Node 22 or newer (it uses the built-in fetch and WebSocket) and in browsers. One file,
// nothing to install: copy it next to your bot, or fetch it from your host at /sdk/comms-bot.mjs.
//
//   import { Bot } from './comms-bot.mjs';
//   const bot = new Bot({ host: 'chat.example.com', token: process.env.COMMS_BOT_TOKEN });
//   bot.command('ping', (msg) => msg.reply('pong'));
//   bot.on('message', (msg) => { if (msg.text.includes('hello')) msg.react('👋'); });
//   await bot.start();
//
// Make the bot in comms (Settings → Bots), copy its key, and add it to a space (space menu →
// Webhooks & bots → Add a bot). What the bot may do there is set by its roles, like anyone's.
// The full API is in docs/bot-api.md.

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function hostUrl(host) {
  if (/^https?:\/\//i.test(host)) return host.replace(/\/+$/, '');
  const bare = host.replace(/:\d+$/, '');
  const local = bare === 'localhost' || /^[\d.]+$/.test(bare) || bare.includes(':') || bare.endsWith('.local');
  return (local ? 'http://' : 'https://') + host.replace(/\/+$/, '');
}

export class Bot {
  /**
   * @param {object} o
   * @param {string} o.host     the host's address, e.g. "chat.example.com" or "http://192.168.1.5:8740"
   * @param {string} o.token    the bot's key from Settings → Bots
   * @param {string} [o.prefix] what commands start with (default "!")
   * @param {(...a: any[]) => void} [o.log] where to write what happens (default console.log; null for quiet)
   */
  constructor({ host, token, prefix = '!', log = console.log }) {
    if (!host || !token) throw new Error('a bot needs a host and a token');
    this.url = hostUrl(host);
    this.token = token;
    this.prefix = prefix;
    this.log = log || (() => {});
    this.handlers = new Map();
    this.commands = new Map();
    this.user = null;
    this.spaces = new Map();
    this.ws = null;
    this.waiting = new Map();
    this.nonce = 0;
    this.stopped = false;
  }

  /** Listens for an event: ready, message, message_changed, message_deleted, space_changed,
   *  space_removed, presence, typing, saved, error, close, or raw (every event as it comes). */
  on(event, fn) {
    if (!this.handlers.has(event)) this.handlers.set(event, []);
    this.handlers.get(event).push(fn);
    return this;
  }
  emit(event, ...args) {
    for (const fn of this.handlers.get(event) || []) {
      try {
        const r = fn(...args);
        if (r && r.catch) r.catch((e) => this.log('comms-bot:', event, 'handler failed:', e.message));
      } catch (e) { this.log('comms-bot:', event, 'handler failed:', e.message); }
    }
  }

  /** Runs fn(msg, args) when someone writes "!name args". Bots' messages never trigger commands. */
  command(name, fn) { this.commands.set(name.toLowerCase(), fn); return this; }

  /** Calls the REST API: bot.api('GET', '/api/state'). Throws with the host's message on errors. */
  async api(method, path, body) {
    for (let tries = 0; ; tries++) {
      const r = await fetch(this.url + path, {
        method,
        headers: { Authorization: 'Bot ' + this.token, ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      if (r.status === 429 && tries < 3) { await sleep(2000 * (tries + 1)); continue; }
      const v = await r.json().catch(() => ({}));
      if (!r.ok) { const e = new Error(v.error || `${method} ${path}: ${r.status}`); e.status = r.status; throw e; }
      return v;
    }
  }

  /** Connects, and keeps reconnecting until stop(). Resolves once the bot is ready. */
  async start() {
    this.stopped = false;
    await this.refresh();
    await new Promise((resolve) => this.connect(resolve, 0));
    return this;
  }

  /** Reloads who the bot is and the spaces it is in. */
  async refresh() {
    const st = await this.api('GET', '/api/state');
    this.user = st.user;
    this.spaces = new Map(st.spaces.map((s) => [s.id, s]));
    return st;
  }

  connect(ready, attempt) {
    const ws = new WebSocket(this.url.replace(/^http/, 'ws') + '/api/ws?token=' + encodeURIComponent(this.token));
    this.ws = ws;
    ws.onmessage = (e) => this.onEvent(JSON.parse(e.data), ready);
    ws.onclose = async () => {
      for (const [, w] of this.waiting) w.reject(new Error('connection lost'));
      this.waiting.clear();
      if (this.stopped) { this.emit('close'); return; }
      const wait = Math.min(30000, 1000 * 2 ** attempt);
      this.log(`comms-bot: connection lost, trying again in ${wait / 1000} s`);
      await sleep(wait);
      try { await this.refresh(); } catch (e) { this.emit('error', e); }
      if (!this.stopped) this.connect(ready, attempt + 1);
    };
    ws.onerror = () => {};
  }

  stop() { this.stopped = true; if (this.ws) this.ws.close(); }

  onEvent(ev, ready) {
    this.emit('raw', ev);
    switch (ev.t) {
      case 'hello':
        this.log(`comms-bot: ${this.user.display} is online in ${this.spaces.size} space${this.spaces.size === 1 ? '' : 's'}`);
        if (ready) ready();
        this.emit('ready', this);
        break;
      case 'sent': case 'error': {
        const w = this.waiting.get(String(ev.nonce));
        if (w) { this.waiting.delete(String(ev.nonce)); if (ev.t === 'sent') w.resolve(this.wrap(ev.message)); else w.reject(new Error(ev.error)); }
        break;
      }
      case 'message': {
        const msg = this.wrap(ev.message);
        this.emit('message', msg);
        if (!msg.mine && !msg.bot && msg.text.startsWith(this.prefix)) {
          const [name, ...rest] = msg.text.slice(this.prefix.length).trim().split(/\s+/);
          const fn = this.commands.get((name || '').toLowerCase());
          if (fn) {
            Promise.resolve()
              .then(() => fn(msg, rest, rest.join(' ')))
              .catch((e) => { this.log('comms-bot: !' + name + ' failed:', e.message); msg.reply('⚠️ ' + e.message).catch(() => {}); });
          }
        }
        break;
      }
      case 'message_changed': this.emit('message_changed', this.wrap(ev.message)); break;
      case 'message_deleted': this.emit('message_deleted', ev); break;
      case 'space_changed':
        this.api('GET', '/api/spaces/' + ev.space).then((sp) => { this.spaces.set(sp.id, sp); this.emit('space_changed', sp); }).catch(() => {});
        break;
      case 'space_removed': this.spaces.delete(ev.space); this.emit('space_removed', ev.space); break;
      default: this.emit(ev.t, ev);
    }
  }

  /** The channel and space of a channel id. */
  where(channelId) {
    for (const sp of this.spaces.values()) {
      const ch = sp.channels.find((c) => c.id === channelId);
      if (ch) return { space: sp, channel: ch };
    }
    return { space: null, channel: null };
  }

  /** A message with handy methods: reply, react, edit, delete, pin. */
  wrap(m) {
    const bot = this;
    const { space, channel } = this.where(m.channel_id);
    return Object.assign(Object.create(null), m, {
      text: m.body || '',
      mine: !!this.user && m.author.id === this.user.id,
      space, channel,
      reply(text, o = {}) { return bot.send(m.channel_id, text, { replyTo: m.id, thread: m.thread_root || undefined, ...o }); },
      react(emoji) { return bot.react(m.id, emoji); },
      edit(text) { return bot.edit(m.id, text); },
      delete() { return bot.delete(m.id); },
      pin(on = true) { return bot.pin(m.id, on); },
    });
  }

  /** Sends a message. o: { replyTo, thread, title, tags, files }. Resolves to the message. */
  send(channelId, text, o = {}) {
    const body = { t: 'send', channel: channelId, body: String(text), reply_to: o.replyTo, thread_root: o.thread, title: o.title, tags: o.tags, files: o.files };
    if (!this.ws || this.ws.readyState !== 1) {
      return this.api('POST', `/api/channels/${channelId}/messages`, { body: body.body, reply_to: o.replyTo, thread_root: o.thread, title: o.title, tags: o.tags, files: o.files || [] }).then((m) => this.wrap(m));
    }
    const nonce = String(++this.nonce);
    return new Promise((resolve, reject) => {
      this.waiting.set(nonce, { resolve, reject });
      this.ws.send(JSON.stringify({ ...body, nonce }));
      setTimeout(() => { if (this.waiting.delete(nonce)) reject(new Error('no answer from the host')); }, 15000);
    });
  }

  react(id, emoji) { return this.api('POST', `/api/messages/${id}/reactions`, { emoji }); }
  edit(id, text) { return this.api('PATCH', `/api/messages/${id}`, { body: String(text) }); }
  delete(id) { return this.api('DELETE', `/api/messages/${id}`); }
  pin(id, on = true) { return this.api('POST', `/api/messages/${id}/pin`, { pinned: on }); }
  /** Older messages of a channel (newest last). */
  history(channelId, { before, limit = 60 } = {}) {
    return this.api('GET', `/api/channels/${channelId}/messages?limit=${limit}${before ? '&before=' + before : ''}`).then((v) => v.messages.map((m) => this.wrap(m)));
  }
  /** A poll: options are 2 to 10 answers; o: { multi, hours }. */
  poll(channelId, question, options, o = {}) { return this.api('POST', `/api/channels/${channelId}/polls`, { question, options, multi: !!o.multi, hours: o.hours || 0 }); }
  kick(spaceId, userId) { return this.api('DELETE', `/api/spaces/${spaceId}/members/${userId}`); }
  ban(spaceId, userId, reason = '') { return this.api('POST', `/api/spaces/${spaceId}/bans`, { user_id: userId, reason }); }
  /** Shows "<bot> is typing…" in a channel for a few seconds. */
  typing(channelId) { if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify({ t: 'typing', channel: channelId })); }
  /** The space's members, by id. */
  members(spaceId) { return new Map((this.spaces.get(spaceId)?.members || []).map((m) => [m.id, m])); }
}
