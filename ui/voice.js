// comms calls: WebRTC straight between the people in a call (a mesh). Media is encrypted
// end to end by WebRTC itself (DTLS-SRTP); the host only passes the connection set-up.
// Bigger calls go through the host's relay instead (the host says when): one connection to
// the host, which passes everyone's sound and video on. That is encrypted on the way, but the
// host can read it, so the call says so.
//
// Audio for each person runs through its own chain, so it can be turned up to 400%,
// filtered for noise, and sent to its own output device:
//   remote track → [noise filter] → gain → per-person <audio> (setSinkId)
// Your microphone runs through: input gain → noise gate → peers.
'use strict';
const AudioPrefs = (() => {
  const KEY = 'comms.audio';
  const defaults = { input: 'default', output: 'default', noiseSuppression: true, echoCancellation: true, autoGain: true, gate: -55, gateOn: true, inputGain: 1, quality: '1080p60', shareAudio: true, users: {},
    // 'voice': the noise gate opens the mic when you speak. 'ptt': only while the key is held.
    // The key is kept as KeyboardEvent.code (or Mouse4/Mouse5) plus its Windows key code.
    mode: 'voice', ptt: { code: 'Backquote', label: '`', vk: 192 } };
  let p = Object.assign({}, defaults, JSON.parse(localStorage.getItem(KEY) || '{}'));
  return {
    get: () => p,
    set(patch) { p = Object.assign({}, p, patch); localStorage.setItem(KEY, JSON.stringify(p)); },
    user(k) { return Object.assign({ volume: 1, streamVolume: 1, filter: false, output: '', muted: false }, p.users[k] || {}); },
    setUser(k, patch) { p.users[k] = Object.assign(this.user(k), patch); localStorage.setItem(KEY, JSON.stringify(p)); },
  };
})();

const QUALITY = {
  '720p30': { w: 1280, h: 720, fps: 30, kbps: 3000 },
  '1080p30': { w: 1920, h: 1080, fps: 30, kbps: 5000 },
  '1080p60': { w: 1920, h: 1080, fps: 60, kbps: 8000 },
  '1440p60': { w: 2560, h: 1440, fps: 60, kbps: 14000 },
  '4k30': { w: 3840, h: 2160, fps: 30, kbps: 20000 },
  '4k60': { w: 3840, h: 2160, fps: 60, kbps: 30000 },
};

// Ask peers to send us Opus at a high bitrate in stereo, without dropping quiet sounds.
function richOpus(sdp) {
  const m = sdp.match(/a=rtpmap:(\d+) opus\/48000/i);
  if (!m) return sdp;
  const pt = m[1];
  const extra = 'stereo=1;sprop-stereo=1;maxaveragebitrate=128000;maxplaybackrate=48000;usedtx=0';
  const re = new RegExp('a=fmtp:' + pt + ' ([^\\r\\n]*)');
  if (re.test(sdp)) return sdp.replace(re, (all, params) => 'a=fmtp:' + pt + ' ' + params.split(';').filter((x) => !/^(stereo|sprop-stereo|maxaveragebitrate|maxplaybackrate|usedtx)=/.test(x)).concat(extra).join(';'));
  return sdp.replace('a=rtpmap:' + pt + ' opus/48000/2', 'a=rtpmap:' + pt + ' opus/48000/2\r\na=fmtp:' + pt + ' ' + extra);
}

class Call {
  constructor(account, room, label, onChange) {
    this.acc = account; this.room = room; this.label = label; this.onChange = onChange;
    this.peers = new Map(); // key -> peer
    this.muted = false; this.deafened = false; this.pttDown = false;
    this.screen = null; this.camera = null;
    this.speaking = new Set();
    this.ctx = new AudioContext({ latencyHint: 'interactive', sampleRate: 48000 });
    this.closed = false;
  }
  get myKey() { return this.acc.state.user.id + ':' + this.acc.conn; }

  async start() {
    await this.openMic();
    this.acc.send({ t: 'voice_join', room: this.room, muted: this.muted });
    this.meter = setInterval(() => this.tick(), 60);
    const o = AudioPrefs.get().output;
    if (o && o !== 'default' && this.ctx.setSinkId) this.ctx.setSinkId(o).catch(() => {});
  }

  async openMic() {
    const p = AudioPrefs.get();
    if (this.micRaw) this.micRaw.getTracks().forEach((t) => t.stop());
    try {
      this.micRaw = await navigator.mediaDevices.getUserMedia({ audio: {
        deviceId: p.input && p.input !== 'default' ? { exact: p.input } : undefined,
        noiseSuppression: p.noiseSuppression, echoCancellation: p.echoCancellation, autoGainControl: p.autoGain,
        channelCount: 1, sampleRate: 48000 } });
    } catch (e) {
      this.micError = 'No microphone: ' + e.message;
      this.micRaw = new MediaStream();
    }
    if (!this.micOut) {
      this.inGain = this.ctx.createGain();
      this.gate = this.ctx.createGain();
      this.micAnalyser = this.ctx.createAnalyser(); this.micAnalyser.fftSize = 512;
      this.micDest = this.ctx.createMediaStreamDestination();
      this.inGain.connect(this.micAnalyser); this.inGain.connect(this.gate); this.gate.connect(this.micDest);
      this.micOut = this.micDest.stream.getAudioTracks()[0];
    }
    if (this.micSrc) this.micSrc.disconnect();
    if (this.micRaw.getAudioTracks().length) {
      this.micSrc = this.ctx.createMediaStreamSource(this.micRaw);
      this.micSrc.connect(this.inGain);
    }
    this.inGain.gain.value = p.inputGain;
    this.micOut.enabled = !this.muted;
  }

  level(analyser) {
    const buf = new Float32Array(analyser.fftSize);
    analyser.getFloatTimeDomainData(buf);
    let s = 0; for (const v of buf) s += v * v;
    return 20 * Math.log10(Math.sqrt(s / buf.length) + 1e-9);
  }

  tick() {
    const p = AudioPrefs.get();
    const before = [...this.speaking].join();
    this.speaking.clear();
    if (this.micAnalyser) {
      const db = this.level(this.micAnalyser);
      this.micLevel = db;
      if (p.mode === 'ptt') {
        // Push to talk: the mic is open only while the key is held (setPtt opens it at once).
        this.gate.gain.setTargetAtTime(this.pttDown ? 1 : 0, this.ctx.currentTime, 0.005);
        if (this.pttDown && !this.muted && db > -60) this.speaking.add(this.myKey);
      } else {
        // Noise gate: open above the threshold, close softly 300 ms after the voice stops.
        const open = !p.gateOn || db > p.gate;
        if (open) this.gateHold = performance.now();
        const on = open || performance.now() - (this.gateHold || 0) < 300;
        this.gate.gain.setTargetAtTime(on ? 1 : 0, this.ctx.currentTime, on ? 0.01 : 0.08);
        if (on && !this.muted && db > p.gate) this.speaking.add(this.myKey);
      }
    }
    for (const [k, peer] of this.peers) if (peer.analyser && this.level(peer.analyser) > -50) this.speaking.add(k);
    if ([...this.speaking].join() !== before) this.onChange();
  }

  setPtt(down) {
    if (this.pttDown === down) return;
    this.pttDown = down;
    if (this.gate && AudioPrefs.get().mode === 'ptt') this.gate.gain.setTargetAtTime(down ? 1 : 0, this.ctx.currentTime, 0.005);
    this.onChange();
  }
  // A moderator's mute or deafen (for everyone) holds until they lift it.
  me() { return (this.users || []).find((u) => u.user_id + ':' + u.conn === this.myKey); }
  get held() { const me = this.me(); return { muted: !!(me && me.mod_muted), deafened: !!(me && me.mod_deafened) }; }
  setMute(m) { if (!m && (!this.maySpeak() || this.held.muted || this.held.deafened)) return; this.muted = m; if (this.micOut) this.micOut.enabled = !m; this.sendState(); this.onChange(); }
  // On a Podium only speakers talk; everywhere else everyone does.
  get podium() { return /^ch:/.test(this.room) && !!this.acc.state.spaces.some((s) => s.channels.some((c) => 'ch:' + c.id === this.room && c.kind === 'stage')); }
  maySpeak() { if (!this.podium) return true; const me = (this.users || []).find((u) => u.user_id + ':' + u.conn === this.myKey); return !!(me && me.speaker); }
  speaks(p) { return !this.podium || !p.info || p.info.speaker !== false; }
  setDeafen(d) {
    if (!d && this.held.deafened) return;
    this.deafened = d;
    if (d) this.setMute(true);
    for (const peer of this.peers.values()) this.applyUser(peer);
    this.sendState(); this.onChange();
  }
  sendState() { this.acc.send({ t: 'voice_state', muted: this.muted, deafened: this.deafened, sharing: !!this.screen }); }

  // ----- peers -----
  // The person who joins calls everyone already there (initiator); the others answer, and
  // only add their own sound once the first offer is in, so both sides never offer at once.
  peer(user, conn, info, initiator) {
    const key = user + ':' + conn;
    let p = this.peers.get(key);
    if (p) { if (info) p.info = info; return p; }
    if (this.relayMode) {
      // a person in a relayed call: their sound arrives on the relay's connection
      const call = this;
      const pc = { get connectionState() { return call.relay ? call.relay.pc.connectionState : 'new'; }, close() {}, getSenders: () => [], addTrack() {}, removeTrack() {} };
      p = { key, user, conn, pc, info: info || {}, videos: new Map(), audios: new Map(), kinds: {}, virtual: true, log: [], note() {} };
      this.peers.set(key, p);
      return p;
    }
    const pc = new RTCPeerConnection({ iceServers: this.acc.info.ice || [], bundlePolicy: 'max-bundle' });
    p = { key, user, conn, pc, info: info || {}, polite: this.acc.conn < conn, making: false, ignore: false, videos: new Map(), audios: new Map(), pending: [], queue: Promise.resolve(), ready: false, log: [] };
    this.peers.set(key, p);
    const note = (s) => { p.log.push(Math.round(performance.now()) + ' ' + s); if (p.log.length > 200) p.log.shift(); };
    p.note = note;
    pc.onicecandidate = (e) => { if (e.candidate) this.signal(p, { cand: e.candidate.toJSON() }); };
    pc.onicegatheringstatechange = () => note('gathering ' + pc.iceGatheringState);
    pc.oniceconnectionstatechange = () => note('ice ' + pc.iceConnectionState);
    pc.onnegotiationneeded = () => {
      if (!p.ready) return;
      p.queue = p.queue.then(async () => {
        try { p.making = true; note('offer'); await pc.setLocalDescription(); this.signal(p, { desc: pc.localDescription }); }
        catch (e) { note('offer failed ' + e.message); } finally { p.making = false; }
      });
    };
    pc.ontrack = (e) => this.gotTrack(p, e);
    pc.onconnectionstatechange = () => {
      note('connection ' + pc.connectionState);
      if (pc.connectionState === 'connected') clearTimeout(p.directTimer);
      if (pc.connectionState === 'failed') this.directFailed(p);
      if (pc.connectionState === 'failed' && p.ready && this.acc.conn > conn) pc.restartIce();
      this.onChange();
    };
    // still not connected after a while: the two networks don't allow a direct connection
    p.directTimer = setTimeout(() => { if (this.peers.get(key) === p && pc.connectionState !== 'connected') this.directFailed(p); }, 10000);
    if (initiator) this.attach(p);
    return p;
  }

  attach(p) {
    if (p.ready || p.virtual) return;
    p.ready = true;
    const pc = p.pc;
    if (!this.micStream) this.micStream = new MediaStream([this.micOut]);
    this.signal(p, { kinds: this.kindMap() });
    this.tuneSender(pc.addTrack(this.micOut, this.micStream), 'mic');
    if (this.screen) this.addScreenTo(p);
    if (this.camera) this.camera.getTracks().forEach((t) => this.tuneSender(pc.addTrack(t, this.camera), 'camera'));
    // addTrack fires negotiationneeded; the first offer goes out from there.
  }

  tuneSender(sender, kind, left = 40) {
    const params = sender.getParameters();
    // Macs take this only once the two sides have agreed on the connection
    const later = () => { if (left && !this.closed && sender.track) setTimeout(() => this.tuneSender(sender, kind, left - 1), 250); };
    if (!params.encodings || !params.encodings.length) { if (/AppleWebKit(?!.*Chrom)/.test(navigator.userAgent)) return later(); params.encodings = [{}]; }
    if (kind === 'mic') params.encodings[0].maxBitrate = 128000;
    else if (kind === 'camera') params.encodings[0].maxBitrate = 2500000;
    else {
      const q = QUALITY[AudioPrefs.get().quality] || QUALITY['1080p60'];
      params.encodings[0].maxBitrate = q.kbps * 1000;
      params.encodings[0].maxFramerate = q.fps;
      params.degradationPreference = this.screenMotion ? 'maintain-framerate' : 'balanced';
      if (kind === 'screen-audio') params.encodings[0].maxBitrate = 192000;
    }
    sender.setParameters(params).catch(later);
  }

  kindMap() {
    const k = {};
    if (this.micStream) k[this.micStream.id] = 'voice';
    if (this.screen) k[this.screen.id] = 'screen';
    if (this.camera) k[this.camera.id] = 'camera';
    return k;
  }
  sendKinds() {
    if (this.relayMode) { this.relaySend({ kinds: this.kindMap() }); return; }
    for (const p of this.peers.values()) this.signal(p, { kinds: this.kindMap() });
  }
  // Adds one of our tracks. On the relay it always gets a line of its own: the browser would
  // otherwise reuse a line we only receive on (someone's screen), and the relay would never
  // see it as a new track.
  addOut(p, track, stream) {
    if (p === this.relay) return p.pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] }).sender;
    return p.pc.addTrack(track, stream);
  }
  // Where our own sound and video go: each person, or the one relay connection.
  outs() { return this.relayMode ? (this.relay ? [this.relay] : []) : [...this.peers.values()]; }

  signal(p, data) { this.acc.send({ t: 'rtc', to: p.user, to_conn: p.conn, data }); }

  onSignal(from, fromConn, data) {
    if (this.relayMode && !data.kinds) return; // a leftover from before the call was relayed
    const p = this.peer(from, fromConn);
    if (data.kinds) { p.kinds = data.kinds; return; }
    // Handle each person's messages strictly in order.
    p.queue = p.queue.then(() => this.handleSignal(p, data));
  }

  async handleSignal(p, data) {
    const pc = p.pc;
    try {
      if (data.desc) {
        const desc = { type: data.desc.type, sdp: richOpus(data.desc.sdp) };
        const collision = desc.type === 'offer' && (p.making || pc.signalingState !== 'stable');
        p.ignore = !p.polite && collision;
        p.note('got ' + desc.type + (p.ignore ? ' (ignored, collision)' : ''));
        if (p.ignore) return;
        await pc.setRemoteDescription(desc);
        for (const c of p.pending.splice(0)) await pc.addIceCandidate(c).catch(() => {});
        if (desc.type === 'offer') {
          if (!p.ready) { p.ready = true; this.attachAnswering(p); }
          await pc.setLocalDescription();
          this.signal(p, { desc: pc.localDescription });
          p.note('sent answer');
          // Bitrate limits only stick once the sender's encodings exist.
          for (const snd of pc.getSenders()) if (snd.track === this.micOut) this.tuneSender(snd, 'mic');
        }
      } else if (data.cand) {
        if (!pc.remoteDescription) p.pending.push(data.cand);
        else await pc.addIceCandidate(data.cand).catch((e) => { if (!p.ignore) p.note('candidate failed ' + e.message); });
      }
    } catch (e) { p.note('signal failed ' + e.message); console.warn('rtc', e); }
  }

  // Answering side: put our sound on the transceivers the offer created (no extra round).
  attachAnswering(p) {
    const pc = p.pc;
    if (!this.micStream) this.micStream = new MediaStream([this.micOut]);
    this.signal(p, { kinds: this.kindMap() });
    const free = pc.getTransceivers().find((t) => t.receiver.track.kind === 'audio' && !t.sender.track);
    if (free) { free.direction = 'sendrecv'; free.sender.replaceTrack(this.micOut); free.sender.setStreams && free.sender.setStreams(this.micStream); this.tuneSender(free.sender, 'mic'); }
    else this.tuneSender(pc.addTrack(this.micOut, this.micStream), 'mic');
    // Screen and camera need new transceivers: they follow in a second round.
    if (this.screen) setTimeout(() => this.addScreenTo(p), 0);
    if (this.camera) setTimeout(() => this.camera.getTracks().forEach((t) => this.tuneSender(pc.addTrack(t, this.camera), 'camera')), 0);
  }

  gotTrack(p, e) {
    const track = e.track, stream = e.streams[0] || new MediaStream([track]);
    const sent = (p.kinds || {})[stream.id];
    if (track.kind === 'video') {
      const vk = sent || 'screen';
      p.videos.set(stream.id, { stream, kind: vk });
      track.onended = track.onmute = () => { if (track.readyState === 'ended' || track.muted) { p.videos.delete(stream.id); this.onChange(); } };
      track.onunmute = () => { p.videos.set(stream.id, { stream, kind: vk }); this.onChange(); };
      this.onChange();
      return;
    }
    // Audio: the person's voice, or the sound of what they are streaming.
    const kind = sent === 'screen' ? 'stream' : 'voice';
    const keep = document.createElement('audio'); keep.muted = true; keep.srcObject = stream; keep.play().catch(() => {});
    const src = this.ctx.createMediaStreamSource(new MediaStream([track]));
    const hp = this.ctx.createBiquadFilter(); hp.type = 'highpass'; hp.frequency.value = 90;
    const lp = this.ctx.createBiquadFilter(); lp.type = 'lowpass'; lp.frequency.value = 9000;
    const gate = this.ctx.createDynamicsCompressor();
    gate.threshold.value = -45; gate.ratio.value = 1; gate.knee.value = 10;
    const gain = this.ctx.createGain();
    const analyser = this.ctx.createAnalyser(); analyser.fftSize = 512;
    const dest = this.ctx.createMediaStreamDestination();
    const out = document.createElement('audio'); out.autoplay = true; out.srcObject = dest.stream;
    document.body.appendChild(out); out.style.display = 'none';
    const chain = { kind, src, hp, lp, gate, gain, analyser, dest, out, keep, stream };
    p.audios.set(stream.id, chain);
    if (kind === 'voice') p.analyser = analyser;
    this.wire(p, chain);
    track.onended = () => { out.remove(); keep.srcObject = null; p.audios.delete(stream.id); };
    this.onChange();
  }

  wire(p, ch) {
    const u = AudioPrefs.user(this.userKey(p));
    try { ch.src.disconnect(); ch.hp.disconnect(); ch.lp.disconnect(); } catch (e) {}
    if (u.filter && ch.kind === 'voice') { ch.src.connect(ch.hp); ch.hp.connect(ch.lp); ch.lp.connect(ch.gain); }
    else ch.src.connect(ch.gain);
    ch.src.connect(ch.analyser);
    ch.gain.connect(ch.dest);
    this.applyUser(p);
  }

  userKey(p) { return this.acc.host + '/' + (p.info.name || p.user); }

  applyUser(p) {
    const u = AudioPrefs.user(this.userKey(p));
    const out = u.output || AudioPrefs.get().output;
    for (const ch of p.audios.values()) {
      const vol = ch.kind === 'voice' ? u.volume : u.streamVolume;
      ch.gain.gain.value = (this.deafened || u.muted || (ch.kind === 'voice' && !this.speaks(p))) ? 0 : vol;
      if (ch.out.setSinkId && (ch.out.sinkId || 'default') !== (out || 'default')) ch.out.setSinkId(out === 'default' ? '' : out).catch(() => {});
      ch.out.play().catch(() => {});
    }
  }

  refilter(p) { for (const ch of p.audios.values()) this.wire(p, ch); }

  // ----- room updates from the host -----
  onJoined(peers, relay) {
    if (relay) { this.users = this.users || peers; this.useRelay(); for (const u of peers) this.peer(u.user_id, u.conn, u); return; }
    for (const u of peers) this.peer(u.user_id, u.conn, u, true);
  }

  // ----- the relay -----
  async useRelay() {
    if (this.relayMode || this.closed) return;
    this.relayMode = true;
    for (const p of [...this.peers.values()]) this.dropPeer(p);
    if (!this.micStream) this.micStream = new MediaStream([this.micOut]);
    const pc = new RTCPeerConnection({ iceServers: this.acc.info.ice || [], bundlePolicy: 'max-bundle' });
    const dc = pc.createDataChannel('relay');
    const R = this.relay = { key: 'relay', pc, dc, started: false, queue: Promise.resolve() };
    dc.onmessage = (e) => { let m; try { m = JSON.parse(e.data); } catch (err) { return; } R.queue = R.queue.then(() => this.relayMessage(m)).catch((err) => console.warn('relay', err)); };
    dc.onopen = () => { this.relaySend({ kinds: this.kindMap() }); if (R.again) { R.again = false; this.relayOffer(); } };
    pc.ontrack = (e) => this.relayTrack(e);
    pc.onconnectionstatechange = () => { if (pc.connectionState === 'failed') this.relayFailed(); this.onChange(); };
    pc.onnegotiationneeded = () => { if (R.started) this.relayOffer(); };
    this.tuneSender(pc.addTrack(this.micOut, this.micStream), 'mic');
    if (this.screen) this.addScreenTo(R);
    if (this.camera) this.camera.getTracks().forEach((t) => this.tuneSender(this.addOut(R, t, this.camera), 'camera'));
    await pc.setLocalDescription(await pc.createOffer());
    R.started = true;
    this.acc.send({ t: 'relay_offer', room: this.room, sdp: pc.localDescription.sdp, kinds: this.kindMap() });
    // no connection in 12 seconds: the relay can't be reached from here
    R.timer = setTimeout(() => { if (this.relay === R && pc.connectionState !== 'connected') this.relayFailed(); }, 12000);
    this.onChange();
  }
  relaySend(m) { const R = this.relay; if (R && R.dc.readyState === 'open') R.dc.send(JSON.stringify(m)); }
  async onRelayAnswer(sdp) {
    const R = this.relay; if (!R) return;
    R.queue = R.queue.then(() => R.pc.setRemoteDescription({ type: 'answer', sdp: richOpus(sdp) })).then(() => { for (const s of R.pc.getSenders()) if (s.track === this.micOut) this.tuneSender(s, 'mic'); }).catch((e) => console.warn('relay answer', e));
  }
  // our own changes (a camera, a stream) after the first offer: over the data channel
  relayOffer() {
    const R = this.relay; if (!R) return;
    if (R.dc.readyState !== 'open') { R.again = true; return; }
    R.queue = R.queue.then(async () => {
      if (R.pc.signalingState !== 'stable') { R.again = true; return; }
      this.relaySend({ kinds: this.kindMap() });
      await R.pc.setLocalDescription(await R.pc.createOffer());
      this.relaySend({ type: 'offer', sdp: R.pc.localDescription.sdp });
    }).catch((e) => console.warn('relay offer', e));
  }
  async relayMessage(m) {
    const R = this.relay; if (!R) return;
    if (m.type === 'offer') {
      // the relay's offer wins: a waiting one of ours is rolled back and made again after
      if (R.pc.signalingState !== 'stable') { await R.pc.setLocalDescription({ type: 'rollback' }).catch(() => {}); R.again = true; }
      await R.pc.setRemoteDescription({ type: 'offer', sdp: richOpus(m.sdp) });
      await R.pc.setLocalDescription(await R.pc.createAnswer());
      this.relaySend({ type: 'answer', sdp: R.pc.localDescription.sdp });
      if (R.again) { R.again = false; setTimeout(() => this.relayOffer(), 0); }
    } else if (m.type === 'answer' && R.pc.signalingState === 'have-local-offer') {
      await R.pc.setRemoteDescription({ type: 'answer', sdp: m.sdp });
      if (R.again) { R.again = false; setTimeout(() => this.relayOffer(), 0); }
    }
  }
  // the relay names each stream "user|conn|kind|their stream id"
  relayTrack(e) {
    const stream = e.streams[0]; if (!stream) return;
    const [u, cn, kind] = stream.id.split('|');
    const user = Number(u), conn = Number(cn);
    if (!user) return;
    const p = this.peer(user, conn, (this.users || []).find((u) => u.user_id === user && u.conn === conn));
    p.kinds[stream.id] = kind;
    this.gotTrack(p, e);
  }
  // a direct connection that can't be made: ask the host to carry the call on its relay
  // (hosts without a relay, or before 0.1.21, ignore it and the call keeps trying directly)
  directFailed(p) {
    if (this.relayMode || this.closed || p.virtual || this.askedRelay) return;
    this.askedRelay = true;
    p.note && p.note('direct connection failed: asking for the relay');
    this.acc.send({ t: 'direct_failed', room: this.room });
  }
  relayFailed() {
    const R = this.relay; if (!R || R.failed) return;
    R.failed = true;
    this.acc.send({ t: 'relay_failed', room: this.room });
  }
  useMesh() {
    if (!this.relayMode) return;
    const R = this.relay;
    this.relay = null; this.relayMode = false;
    if (R) { clearTimeout(R.timer); try { R.pc.close(); } catch (e) {} }
    for (const p of [...this.peers.values()]) this.dropPeer(p);
    // back to a connection with each person: the one with the higher connection id calls
    for (const u of this.users || []) {
      const k = u.user_id + ':' + u.conn; if (k === this.myKey) continue;
      this.peer(u.user_id, u.conn, u, this.acc.conn > u.conn);
    }
    this.onChange();
  }
  get relayed() { return !!this.relayMode; }

  onRoom(users, relay) {
    if (relay && !this.relayMode) { this.users = users; this.useRelay(); }
    else if (relay === false && this.relayMode) { this.users = users; this.useMesh(); }
    const before = this.users ? new Set(this.users.map((u) => u.user_id + ':' + u.conn)) : null;
    const was = this.held;
    this.users = users;
    const now = this.held;
    // a moderator muted or deafened me: follow it; when they lift it, I'm back as I was
    if (now.deafened && !this.deafened) { this._beforeHeld = this._beforeHeld || { muted: this.muted, deafened: false }; this.setDeafen(true); }
    else if (now.muted && !this.muted) { this._beforeHeld = this._beforeHeld || { muted: false, deafened: this.deafened }; this.setMute(true); }
    if ((was.muted || was.deafened) && !now.muted && !now.deafened && this._beforeHeld) { const b = this._beforeHeld; this._beforeHeld = null; this.setDeafen(b.deafened); if (!b.deafened) this.setMute(b.muted); }
    const here = new Set(users.map((u) => u.user_id + ':' + u.conn));
    if (before && this.onPeople) {
      const me = this.acc.state.user.id + ':' + this.acc.conn;
      const joined = [...here].filter((k) => !before.has(k) && k !== me).length, left = [...before].filter((k) => !here.has(k) && k !== me).length;
      if (joined || left) this.onPeople(joined, left);
    }
    for (const u of users) { const p = this.peers.get(u.user_id + ':' + u.conn); if (p) { const was = p.info && p.info.speaker; p.info = u; if (was !== u.speaker) this.applyUser(p); } }
    // a listener's microphone stays off (and a new speaker starts muted)
    if (this.podium) { const may = this.maySpeak(); if (!may && !this.muted) { this.muted = true; if (this.micOut) this.micOut.enabled = false; } if (may !== this._spoke) { this._spoke = may; if (may) { this.muted = true; if (this.micOut) this.micOut.enabled = false; this.sendState(); } } }
    for (const [k, p] of this.peers) if (!here.has(k)) this.dropPeer(p);
    this.onChange();
  }

  dropPeer(p) {
    clearTimeout(p.directTimer);
    try { p.pc.close(); } catch (e) {}
    for (const ch of p.audios.values()) { ch.out.remove(); ch.keep.srcObject = null; }
    this.peers.delete(p.key);
  }

  // ----- screen and camera -----
  async shareScreen(quality, withAudio, motion) {
    const q = QUALITY[quality] || QUALITY['1080p60'];
    AudioPrefs.set({ quality, shareAudio: withAudio });
    this.screenMotion = motion;
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: { width: { ideal: q.w, max: q.w }, height: { ideal: q.h, max: q.h }, frameRate: { ideal: q.fps, max: q.fps } },
      audio: withAudio ? { echoCancellation: false, noiseSuppression: false, autoGainControl: false, sampleRate: 48000, channelCount: 2 } : false,
      systemAudio: withAudio ? 'include' : 'exclude', selfBrowserSurface: 'exclude', surfaceSwitching: 'include',
    });
    const v = s.getVideoTracks()[0];
    if (v) { v.contentHint = motion ? 'motion' : 'detail'; v.onended = () => this.stopScreen(); }
    if (this.screen) this.stopScreen(true);
    this.screen = s;
    this.screenSenders = new Map();
    this.sendState();
    this.sendKinds();
    for (const p of this.outs()) this.addScreenTo(p);
    this.onChange();
  }

  addScreenTo(p) {
    const list = [];
    for (const t of this.screen.getTracks()) {
      const snd = this.addOut(p, t, this.screen);
      this.tuneSender(snd, t.kind === 'audio' ? 'screen-audio' : 'screen');
      list.push(snd);
    }
    this.screenSenders.set(p.key, list);
  }

  stopScreen(quiet) {
    if (!this.screen) return;
    this.screen.getTracks().forEach((t) => t.stop());
    for (const p of this.outs()) for (const snd of this.screenSenders.get(p.key) || []) { try { p.pc.removeTrack(snd); } catch (e) {} }
    this.screen = null;
    if (!quiet) { this.sendState(); this.onChange(); }
  }

  async toggleCamera() {
    if (this.camera) {
      this.camera.getTracks().forEach((t) => t.stop());
      for (const p of this.outs()) for (const snd of p.pc.getSenders()) if (snd.track && this.camera.getTracks().includes(snd.track)) { try { p.pc.removeTrack(snd); } catch (e) {} }
      this.camera = null;
    } else {
      this.camera = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 30 } } });
      this.sendKinds();
      for (const p of this.outs()) this.camera.getTracks().forEach((t) => this.tuneSender(this.addOut(p, t, this.camera), 'camera'));
    }
    this.onChange();
  }

  leave() {
    if (this.closed) return;
    this.closed = true;
    clearInterval(this.meter);
    this.acc.send({ t: 'voice_leave' });
    for (const p of this.peers.values()) this.dropPeer(p);
    if (this.relay) { clearTimeout(this.relay.timer); try { this.relay.pc.close(); } catch (e) {} this.relay = null; }
    this.stopScreen(true);
    if (this.camera) this.camera.getTracks().forEach((t) => t.stop());
    if (this.micRaw) this.micRaw.getTracks().forEach((t) => t.stop());
    this.ctx.close();
  }
}

// A microphone test for the settings page: shows the level and lets you hear yourself.
class MicTest {
  async start(onLevel, hear) {
    const p = AudioPrefs.get();
    // While you hear yourself, echo cancellation would treat your own voice coming out of the
    // speakers as an echo and keep cutting it out, so it stays off for this test.
    this.stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: p.input && p.input !== 'default' ? { exact: p.input } : undefined,
      noiseSuppression: p.noiseSuppression, echoCancellation: hear ? false : p.echoCancellation, autoGainControl: p.autoGain, channelCount: 1 } });
    this.ctx = new AudioContext({ latencyHint: 'interactive' });
    if (this.ctx.state === 'suspended') await this.ctx.resume().catch(() => {});
    const src = this.ctx.createMediaStreamSource(this.stream);
    this.gain = this.ctx.createGain(); this.gain.gain.value = p.inputGain;
    const an = this.ctx.createAnalyser(); an.fftSize = 512;
    src.connect(this.gain); this.gain.connect(an);
    if (hear) { this.gain.connect(this.ctx.destination); if (p.output !== 'default' && this.ctx.setSinkId) this.ctx.setSinkId(p.output).catch(() => {}); }
    const buf = new Float32Array(512);
    this.timer = setInterval(() => { an.getFloatTimeDomainData(buf); let s = 0; for (const v of buf) s += v * v; onLevel(20 * Math.log10(Math.sqrt(s / 512) + 1e-9)); }, 60);
    const t = this.stream.getAudioTracks()[0];
    this.settings = t && t.getSettings ? t.getSettings() : {};
  }
  stop() { clearInterval(this.timer); if (this.stream) this.stream.getTracks().forEach((t) => t.stop()); if (this.ctx) this.ctx.close(); }
}
