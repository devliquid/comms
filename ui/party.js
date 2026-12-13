// comms: party games in a call. The person who starts a game runs it on their device: it picks the
// secret words and answers, keeps the score and tells everyone what to show. The others send their
// guesses and answers only to them, so nobody can peek. The host passes it all on (see together.js).

const PARTY = {
  sketch: ['✏️ Sketch It', 'One person draws a secret word, the others guess it. Points for guessing fast, and for drawing well.', 2],
  quiz: ['❓ Quick Quiz', 'Eight questions with four answers each. Right answers score, fast right answers score more.', 1],
  dice: ['🎲 Dice Table', 'Roll dice and draw cards from a shared deck, where everyone can see.', 1],
};
const SKETCH_WORDS = ['apple', 'banana', 'house', 'tree', 'bicycle', 'rocket', 'castle', 'guitar', 'snowman', 'umbrella', 'pizza', 'dragon', 'robot', 'island', 'volcano', 'lighthouse', 'spider', 'rainbow', 'camera', 'anchor', 'airplane', 'butterfly', 'cactus', 'candle', 'clock', 'cloud', 'crown', 'diamond', 'dolphin', 'drum', 'elephant', 'feather', 'fire', 'fish', 'flower', 'frog', 'ghost', 'giraffe', 'glasses', 'hammer', 'hat', 'helicopter', 'igloo', 'jellyfish', 'kite', 'ladder', 'lamp', 'leaf', 'lemon', 'lion', 'lock', 'moon', 'mountain', 'mushroom', 'octopus', 'owl', 'paintbrush', 'penguin', 'piano', 'pineapple', 'pirate', 'planet', 'pumpkin', 'rabbit', 'river', 'sailboat', 'sandwich', 'scissors', 'shark', 'shoe', 'skateboard', 'snail', 'snake', 'sock', 'spoon', 'star', 'sun', 'sunflower', 'sword', 'telescope', 'tent', 'toothbrush', 'tractor', 'train', 'treasure', 'turtle', 'unicorn', 'violin', 'waterfall', 'whale', 'windmill', 'wizard', 'zebra', 'bridge', 'cookie', 'donut', 'envelope', 'fence', 'hot air balloon', 'ice cream', 'key', 'map', 'mermaid', 'nest', 'parrot', 'popcorn', 'rain', 'saw', 'submarine', 'teapot', 'tornado', 'trophy', 'wheel'];
// [question, right answer, three wrong ones]
const QUIZ = [
  ['Which planet is known as the Red Planet?', 'Mars', 'Venus', 'Jupiter', 'Mercury'],
  ['How many legs does a spider have?', '8', '6', '10', '12'],
  ['What is the largest ocean on Earth?', 'The Pacific', 'The Atlantic', 'The Indian', 'The Arctic'],
  ['What gas do plants take in from the air to make food?', 'Carbon dioxide', 'Oxygen', 'Nitrogen', 'Helium'],
  ['How many continents are there?', '7', '5', '6', '8'],
  ['What is the freezing point of water in degrees Celsius?', '0', '10', '-10', '32'],
  ['Which is the largest planet in our solar system?', 'Jupiter', 'Saturn', 'Neptune', 'Earth'],
  ['What is the capital of Japan?', 'Tokyo', 'Kyoto', 'Osaka', 'Seoul'],
  ['How many minutes are in an hour?', '60', '100', '30', '90'],
  ['Which animal is the tallest in the world?', 'The giraffe', 'The elephant', 'The camel', 'The moose'],
  ['What do bees make?', 'Honey', 'Milk', 'Silk', 'Wax only'],
  ['Which shape has three sides?', 'A triangle', 'A square', 'A pentagon', 'A circle'],
  ['What is the capital of France?', 'Paris', 'Lyon', 'Marseille', 'Nice'],
  ['How many days are in a leap year?', '366', '365', '364', '360'],
  ['Which is the closest star to Earth?', 'The Sun', 'Sirius', 'Polaris', 'Alpha Centauri A'],
  ['What is the hardest natural material?', 'Diamond', 'Gold', 'Iron', 'Quartz'],
  ['Which instrument has 88 keys?', 'The piano', 'The organ', 'The accordion', 'The harp'],
  ['What colour do you get by mixing blue and yellow?', 'Green', 'Purple', 'Orange', 'Brown'],
  ['How many players does a football (soccer) team have on the field?', '11', '9', '10', '12'],
  ['Which is the longest river in South America?', 'The Amazon', 'The Paraná', 'The Orinoco', 'The Magdalena'],
  ['What is the chemical symbol for gold?', 'Au', 'Ag', 'Gd', 'Go'],
  ['Which country is home to the kangaroo?', 'Australia', 'New Zealand', 'South Africa', 'Brazil'],
  ['What is 9 × 7?', '63', '56', '72', '64'],
  ['Which organ pumps blood around the body?', 'The heart', 'The lungs', 'The liver', 'The kidneys'],
  ['How many sides does a hexagon have?', '6', '5', '7', '8'],
  ['Which planet has the most famous rings?', 'Saturn', 'Uranus', 'Mars', 'Mercury'],
  ['What is the capital of Canada?', 'Ottawa', 'Toronto', 'Vancouver', 'Montreal'],
  ['How many hours are in a day?', '24', '12', '36', '48'],
  ['What is the largest mammal?', 'The blue whale', 'The elephant', 'The giraffe', 'The hippo'],
  ['Which language has the most native speakers?', 'Mandarin Chinese', 'English', 'Spanish', 'Hindi'],
  ['What do caterpillars turn into?', 'Butterflies or moths', 'Beetles', 'Bees', 'Dragonflies'],
  ['Which metal is liquid at room temperature?', 'Mercury', 'Lead', 'Tin', 'Aluminium'],
  ['What is the boiling point of water at sea level in °C?', '100', '90', '120', '80'],
  ['Which is the smallest prime number?', '2', '1', '3', '0'],
  ['In which continent is Egypt?', 'Africa', 'Asia', 'Europe', 'South America'],
  ['How many strings does a standard guitar have?', '6', '4', '5', '8'],
  ['Which part of the plant takes in water from the soil?', 'The roots', 'The leaves', 'The flowers', 'The stem tip'],
  ['What is the main language spoken in Brazil?', 'Portuguese', 'Spanish', 'French', 'English'],
  ['How many weeks are in a year?', '52', '48', '50', '56'],
  ['What is frozen water called?', 'Ice', 'Steam', 'Dew', 'Fog'],
];

const Party = { hd: null, secret: '', tick: 0, ui: '' };
window.commsParty = Party;
const partyMe = () => Voice.call ? Voice.call.acc.state.user : { id: 0, display: '' };
const partyState = () => tgKept('game').state;
const shuffle = (a) => { a = a.slice(); for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [a[i], a[j]] = [a[j], a[i]]; } return a; };
const norm = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

function gamesDialog() {
  const c = Voice.call; if (!c) return;
  const n = new Set((c.users || []).map((u) => u.user_id)).size;
  const m = modal(`<h3>🎲 Party games</h3><p class="small dim">Everyone in the call plays. The game runs on your device while you're in the call.</p>
    <div class="party-pick">${Object.entries(PARTY).map(([k, [name, about, min]]) => `<button data-g="${k}" ${n < min ? 'disabled title="Needs at least ' + min + ' people in the call"' : ''}><b>${name}</b><span class="small dim">${about}</span></button>`).join('')}</div>
    <div class="actions"><button data-x="c">Cancel</button></div>`);
  m.querySelector('[data-x=c]').onclick = closeModal;
  m.querySelectorAll('[data-g]').forEach((b) => (b.onclick = () => { closeModal(); partyStart(b.dataset.g); }));
}
function partyPlayers() {
  const seen = new Map();
  for (const u of (Voice.call && Voice.call.users) || []) if (!seen.has(u.user_id)) seen.set(u.user_id, { id: u.user_id, name: u.display });
  return [...seen.values()];
}
function partyStart(game) {
  const me = partyMe(), players = partyPlayers();
  if (players.length < PARTY[game][2]) { toast(`${PARTY[game][0]} needs at least ${PARTY[game][2]} people in the call`, true); return; }
  Party.picked = '';
  Party.hd = { game, players, scores: Object.fromEntries(players.map((p) => [p.id, { name: p.name, pts: 0 }])) };
  tgSetActivity({ kind: 'game', game, host: me.id, hostName: me.display });
  if (game === 'sketch') sketchInit();
  else if (game === 'quiz') quizInit();
  else diceInit();
  clearInterval(Party.tick);
  Party.tick = setInterval(partyHostTick, 400);
}
function partyPublish(st) {
  const hd = Party.hd;
  st.game = hd.game; st.host = partyMe().id; st.hostName = partyMe().display;
  st.scores = Object.values(hd.scores).sort((a, b) => b.pts - a.pts);
  tgSend('game', st, { keep: 'set' });
}
// what a player does goes to whoever runs the game (or straight in, when that's this person)
function partyInput(data) {
  const st = partyState(); if (!st) return;
  const me = partyMe();
  if (st.host === me.id) partyHandle(me.id, me.display, data);
  else tgSend('game_in', data, { to: st.host });
}
Together.handlers.game_in = (data, ev) => { if (!ev.mine && Party.hd) partyHandle(ev.from, ev.by, data); };
Together.handlers.game_secret = (data, ev) => { if (!ev.mine) { Party.secret = data.word || ''; partyRender(); } };
Together.handlers.game = () => partyRender();
Together.handlers.gboard = (data, ev) => { const cv = $('.together-host canvas.pg-board'); if (!cv) return; if (ev.keep === 'add' && !ev.mine) boardStroke(cv.getContext('2d'), data); else if (ev.keep !== 'add') boardDraw(cv, 'gboard'); };
function partyHandle(from, name, data) {
  const hd = Party.hd; if (!hd) return;
  if (!hd.scores[from]) hd.scores[from] = { name, pts: 0 };
  if (data.again) { partyStart(hd.game); return; }
  if (hd.game === 'sketch') sketchHandle(from, name, data);
  else if (hd.game === 'quiz') quizHandle(from, name, data);
  else diceHandle(from, name, data);
}
function partyHostTick() {
  const hd = Party.hd, act = Together.act;
  // the game ended (closed, another one, or this person left the call)
  if (!hd || !act || act.kind !== 'game' || act.host !== partyMe().id || !Voice.call) { clearInterval(Party.tick); Party.hd = null; return; }
  if (hd.game === 'sketch') sketchTick(); else if (hd.game === 'quiz') quizTick();
}

// ---------- Sketch It ----------
function sketchInit() {
  const hd = Party.hd;
  hd.order = shuffle(hd.players);
  hd.rounds = Math.min(8, hd.order.length <= 3 ? hd.order.length * 2 : hd.order.length);
  hd.round = 0; hd.used = new Set(); hd.feed = [];
  sketchNext();
}
function sketchNext() {
  const hd = Party.hd;
  if (hd.round >= hd.rounds) { hd.phase = 'over'; partyPublish({ phase: 'over' }); return; }
  const drawer = hd.order[hd.round % hd.order.length];
  let word; do { word = SKETCH_WORDS[Math.floor(Math.random() * SKETCH_WORDS.length)]; } while (hd.used.has(word) && hd.used.size < SKETCH_WORDS.length);
  hd.used.add(word);
  Object.assign(hd, { phase: 'draw', drawer, word, guessed: [], ends: Date.now() + (Party.roundMs || 75000), feed: [] });
  hd.round++;
  tgSend('gboard', { clear: 1 }, { keep: 'clear' });
  if (drawer.id === partyMe().id) Party.secret = word; else tgSend('game_secret', { word }, { to: drawer.id });
  sketchPublish();
}
function sketchPublish() {
  const hd = Party.hd;
  partyPublish({ phase: hd.phase, round: hd.round, rounds: hd.rounds, drawer: hd.drawer.id, drawerName: hd.drawer.name, hint: hd.phase === 'draw' ? hd.word.replace(/[^ ]/g, '_') : hd.word, ends: hd.ends, guessed: hd.guessed.map((g) => g.name), feed: hd.feed.slice(-8), word: hd.phase === 'reveal' ? hd.word : '' });
}
function sketchHandle(from, name, data) {
  const hd = Party.hd;
  if (data.guess == null || hd.phase !== 'draw' || from === hd.drawer.id || hd.guessed.some((g) => g.id === from)) return;
  const guess = String(data.guess).slice(0, 60);
  if (norm(guess) === norm(hd.word)) {
    const left = Math.max(0, hd.ends - Date.now()) / (Party.roundMs || 75000);
    hd.scores[from].pts += 50 + Math.round(left * 50);
    hd.scores[hd.drawer.id] = hd.scores[hd.drawer.id] || { name: hd.drawer.name, pts: 0 };
    hd.scores[hd.drawer.id].pts += 20;
    hd.guessed.push({ id: from, name });
    hd.feed.push({ name, text: 'guessed it! 🎉', ok: 1 });
    const others = partyPlayers().filter((p) => p.id !== hd.drawer.id);
    if (others.every((p) => hd.guessed.some((g) => g.id === p.id))) { sketchReveal(); return; }
  } else hd.feed.push({ name, text: guess });
  sketchPublish();
}
function sketchReveal() { const hd = Party.hd; hd.phase = 'reveal'; hd.ends = Date.now() + 5000; sketchPublish(); }
function sketchTick() {
  const hd = Party.hd;
  if (hd.phase === 'draw' && Date.now() > hd.ends) sketchReveal();
  else if (hd.phase === 'reveal' && Date.now() > hd.ends) sketchNext();
}

// ---------- Quick Quiz ----------
function quizInit() {
  const hd = Party.hd;
  hd.qs = shuffle(QUIZ).slice(0, Party.quizCount || 8);
  hd.n = 0;
  quizNext();
}
function quizNext() {
  const hd = Party.hd;
  if (hd.n >= hd.qs.length) { hd.phase = 'over'; partyPublish({ phase: 'over' }); return; }
  const [q, right, ...wrong] = hd.qs[hd.n];
  hd.options = shuffle([right, ...wrong]); hd.right = hd.options.indexOf(right);
  Object.assign(hd, { phase: 'q', q, answers: new Map(), ends: Date.now() + (Party.questionMs || 15000), started: Date.now() });
  hd.n++;
  quizPublish();
}
function quizPublish() {
  const hd = Party.hd, reveal = hd.phase === 'reveal';
  const counts = hd.options.map((_, k) => [...hd.answers.values()].filter((a) => a.pick === k).length);
  partyPublish({ phase: hd.phase, n: hd.n, total: hd.qs.length, q: hd.q, options: hd.options, ends: hd.ends, answered: [...hd.answers.values()].map((a) => a.name), right: reveal ? hd.right : -1, counts: reveal ? counts : null, gained: reveal ? [...hd.answers.values()].filter((a) => a.got).map((a) => ({ name: a.name, got: a.got })) : null });
}
function quizHandle(from, name, data) {
  const hd = Party.hd;
  if (data.pick == null || hd.phase !== 'q' || hd.answers.has(from)) return;
  const pick = +data.pick; if (!(pick >= 0 && pick < hd.options.length)) return;
  const total = Party.questionMs || 15000, left = Math.max(0, hd.ends - Date.now()) / total;
  const got = pick === hd.right ? 100 + Math.round(left * 50) : 0;
  hd.answers.set(from, { name, pick, got });
  hd.scores[from].pts += got;
  if (partyPlayers().every((p) => hd.answers.has(p.id))) { hd.phase = 'reveal'; hd.ends = Date.now() + 4000; }
  quizPublish();
}
function quizTick() {
  const hd = Party.hd;
  if (hd.phase === 'q' && Date.now() > hd.ends) { hd.phase = 'reveal'; hd.ends = Date.now() + 4000; quizPublish(); }
  else if (hd.phase === 'reveal' && Date.now() > hd.ends) quizNext();
}

// ---------- Dice Table ----------
const SUITS = ['♠', '♥', '♦', '♣'], CARD_RANKS = ['A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
function diceInit() { const hd = Party.hd; hd.deck = shuffle(SUITS.flatMap((s) => CARD_RANKS.map((r) => r + s))); hd.log = []; hd.phase = 'table'; dicePublish(); }
function dicePublish() { const hd = Party.hd; partyPublish({ phase: 'table', log: hd.log.slice(-14), left: hd.deck.length }); }
function diceHandle(from, name, data) {
  const hd = Party.hd, roll = (n) => 1 + Math.floor(Math.random() * n);
  if (data.roll) {
    const m = /^(\d)d(\d+)$/.exec(String(data.roll)); if (!m) return;
    const k = Math.min(5, +m[1]), sides = [6, 20].includes(+m[2]) ? +m[2] : 6;
    const r = Array.from({ length: k }, () => roll(sides));
    hd.log.push({ name, text: `rolled ${k > 1 ? k + 'd' + sides : 'a d' + sides}: ${r.join(' + ')}${k > 1 ? ' = ' + r.reduce((a, b) => a + b, 0) : ''}`, dice: r });
  } else if (data.card) {
    if (!hd.deck.length) { hd.log.push({ name, text: 'tried to draw, but the deck is empty' }); }
    else hd.log.push({ name, text: 'drew', card: hd.deck.pop() });
  } else if (data.shuffle) { hd.deck = shuffle(SUITS.flatMap((s) => CARD_RANKS.map((r) => r + s))); hd.log.push({ name, text: 'shuffled all 52 cards back into the deck' }); }
  else return;
  dicePublish();
}

// ---------- drawing it ----------
Together.draws.game = {
  reset() { Party.secret = ''; Party.ui = ''; },
  render(host, act) {
    const st = partyState();
    const key = act.game + ':' + (act.host || '');
    if (Party.ui !== key || !host.querySelector('.party')) {
      Party.ui = key;
      host.innerHTML = `<div class="party pg-${act.game}"><div class="board-tools row"><span class="small dim">${PARTY[act.game] ? PARTY[act.game][0] : 'Game'} <span class="faint">run by ${esc(act.hostName || act.by || '?')}</span></span><span class="grow"></span><span class="pg-timer"></span></div>
        <div class="pg-main">${act.game === 'sketch' ? '<div class="pg-left"><div class="pg-drawtools row"></div><canvas class="board pg-board" width="1600" height="900"></canvas></div>' : ''}<div class="pg-side"><div class="pg-status"></div>${act.game === 'sketch' ? '<form class="pg-guess row"><input placeholder="Your guess" maxlength="60" autocomplete="off"><button class="primary">Guess</button></form>' : ''}<div class="pg-body"></div><div class="pg-scores"></div></div></div></div>`;
      if (act.game === 'sketch') {
        const cv = host.querySelector('canvas.pg-board');
        boardWire(cv, 'gboard', () => { const s = partyState(); return s && s.phase === 'draw' && s.drawer === partyMe().id; });
        boardDraw(cv, 'gboard');
        host.querySelector('.pg-guess').onsubmit = (e) => { e.preventDefault(); const i = e.target.querySelector('input'); if (i.value.trim()) partyInput({ guess: i.value.trim() }); i.value = ''; };
      }
      clearInterval(Party.timerT);
      Party.timerT = setInterval(() => { const t = $('.together-host .pg-timer'), s = partyState(); if (!t) { clearInterval(Party.timerT); return; } const left = s && s.ends && (s.phase === 'draw' || s.phase === 'q') ? Math.max(0, Math.ceil((s.ends - Date.now()) / 1000)) : null; t.textContent = left == null ? '' : '⏱ ' + left + ' s'; t.classList.toggle('low', left != null && left <= 5); }, 250);
    }
    partyRender();
  },
};
function partyRender() {
  const host = $('.together-host .party'); if (!host) return;
  const act = Together.act, me = partyMe();
  let st = partyState();
  // what's kept may still be the game before this one, until this one's first news comes
  if (st && (!act || st.game !== act.game || st.host !== act.host)) st = null;
  const status = host.querySelector('.pg-status'), body = host.querySelector('.pg-body');
  host.querySelector('.pg-scores').innerHTML = st && st.scores && st.game !== 'dice' ? `<div class="small dim">Scores</div>${st.scores.map((s, k) => `<div class="pg-score"><span>${st.phase === 'over' ? ['🥇', '🥈', '🥉'][k] || '' : ''} ${esc(s.name)}</span><b>${s.pts}</b></div>`).join('')}` : '';
  if (!st) { status.innerHTML = '<span class="dim">Starting…</span>'; body.innerHTML = ''; return; }
  const runner = st.host === me.id;
  if (st.phase === 'over') {
    status.innerHTML = `<b>🏁 Game over!</b> ${st.scores && st.scores[0] ? esc(st.scores[0].name) + ' wins.' : ''}`;
    body.innerHTML = runner ? '<button class="primary pg-again">Play again</button>' : '<span class="small dim">The one who started it can play again.</span>';
    const a = body.querySelector('.pg-again'); if (a) a.onclick = () => partyInput({ again: 1 });
    const g = host.querySelector('.pg-guess'); if (g) g.hidden = true;
    return;
  }
  if (st.game === 'sketch') {
    const drawing = st.drawer === me.id, guessed = (st.guessed || []).includes(me.display);
    const tools = host.querySelector('.pg-drawtools');
    tools.innerHTML = drawing && st.phase === 'draw' ? `${BOARD_COLORS.map((c) => `<button class="swatch ${Board.color === c ? 'on' : ''}" data-bc="${c}" style="background:${c}"></button>`).join('')}<button data-bx="clear">🗑 Start over</button>` : '';
    tools.querySelectorAll('[data-bc]').forEach((b) => (b.onclick = () => { Board.color = b.dataset.bc; partyRender(); }));
    const cl = tools.querySelector('[data-bx=clear]'); if (cl) cl.onclick = () => tgSend('gboard', { clear: 1 }, { keep: 'clear' });
    host.querySelector('canvas.pg-board').classList.toggle('mine', drawing && st.phase === 'draw');
    status.innerHTML = `<div class="small dim">Round ${st.round} of ${st.rounds}</div>` + (st.phase === 'reveal' ? `<div>The word was <b class="pg-word">${esc(st.word)}</b></div>` : drawing ? `<div>✏️ Draw this: <b class="pg-word">${esc(Party.secret || '…')}</b></div><div class="small dim">No letters or numbers!</div>` : `<div>${esc(st.drawerName)} is drawing</div><div class="pg-hint">${esc(st.hint).split('').join(' ')}</div>`);
    const g = host.querySelector('.pg-guess'); g.hidden = drawing || guessed || st.phase !== 'draw';
    body.innerHTML = `${guessed && st.phase === 'draw' ? '<div class="ok-t small">You got it! 🎉</div>' : ''}<div class="pg-feed">${(st.feed || []).map((f) => `<div class="${f.ok ? 'ok-t' : ''}"><b>${esc(f.name)}</b> ${esc(f.text)}</div>`).join('')}</div>`;
  } else if (st.game === 'quiz') {
    const reveal = st.phase === 'reveal', answered = (st.answered || []).includes(me.display);
    status.innerHTML = `<div class="small dim">Question ${st.n} of ${st.total}</div><div class="pg-q">${esc(st.q)}</div>`;
    body.innerHTML = `<div class="pg-options">${st.options.map((o, k) => `<button data-pick="${k}" class="${reveal ? (k === st.right ? 'right' : 'wrong') : ''} ${Party.picked === st.n + ':' + k ? 'picked' : ''}" ${reveal || answered ? 'disabled' : ''}>${esc(o)}${reveal && st.counts ? ` <span class="faint">(${st.counts[k]})</span>` : ''}</button>`).join('')}</div>
      <div class="small dim">${reveal ? (st.gained || []).map((g) => `${esc(g.name)} +${g.got}`).join(' · ') || 'Nobody got it' : `${(st.answered || []).length} answered${answered ? ' · waiting for the others' : ''}`}</div>`;
    body.querySelectorAll('[data-pick]').forEach((b) => (b.onclick = () => { Party.picked = st.n + ':' + b.dataset.pick; partyInput({ pick: +b.dataset.pick }); }));
  } else {
    status.innerHTML = `<div class="row wrap" style="gap:6px"><button data-roll="1d6">🎲 1 die</button><button data-roll="2d6">🎲🎲 2 dice</button><button data-roll="1d20">d20</button><button data-card="1">🃏 Draw a card <span class="faint">(${st.left} left)</span></button><button data-shuffle="1">🔀 Shuffle</button></div>`;
    status.querySelectorAll('[data-roll]').forEach((b) => (b.onclick = () => partyInput({ roll: b.dataset.roll })));
    status.querySelector('[data-card]').onclick = () => partyInput({ card: 1 });
    status.querySelector('[data-shuffle]').onclick = () => partyInput({ shuffle: 1 });
    body.innerHTML = `<div class="pg-log">${(st.log || []).slice().reverse().map((l) => `<div><b>${esc(l.name)}</b> ${esc(l.text)}${l.card ? ` <span class="pg-card ${/[♥♦]/.test(l.card) ? 'red' : ''}">${esc(l.card)}</span>` : ''}</div>`).join('') || '<div class="dim small">Roll a die or draw a card.</div>'}</div>`;
  }
}

// the one running the game left the call: it can't go on, so the first one left closes it for all
setInterval(() => {
  const c = Voice.call, act = Together.act;
  if (!c || !act || act.kind !== 'game') return;
  const ids = [...new Set((c.users || []).map((u) => u.user_id))];
  if (!ids.length || ids.includes(act.host)) return;
  if (Math.min(...ids) === partyMe().id && !Party.ending) {
    Party.ending = true; setTimeout(() => (Party.ending = false), 3000);
    tgSetActivity(null);
    toast(`${act.hostName || 'The one running the game'} left the call, so the game ended`);
  }
}, 1000);
