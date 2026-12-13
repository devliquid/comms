//! The relay for bigger calls. In a small call everyone sends their sound and video straight to
//! everyone else (a mesh), which gets heavy past a handful of people: with ten people each one
//! sends nine copies. Once a call grows, everyone sends one copy to the host instead, and the
//! host passes it on to the others in that call.
//!
//! Media through the relay is encrypted on the way (DTLS-SRTP), but the host itself can read it,
//! so a relayed call is not end-to-end encrypted. The app says so in the call.
//!
//! One UDP port carries every relayed call. str0m does the WebRTC work; it does no I/O itself,
//! so this file reads and writes the socket and hands packets between the people in a call.
//!
//! Signalling: the app sends its first offer over the WebSocket ("relay_offer") and gets the
//! answer back there; later changes (someone's camera, new people) go both ways over a data
//! channel inside the connection, as {"type":"offer"|"answer","sdp"} and {"kinds":{..}}.

use std::collections::{HashMap, HashSet, VecDeque};
use std::io::ErrorKind;
use std::net::{IpAddr, SocketAddr, UdpSocket};
use std::sync::mpsc::{self, Receiver, Sender, TryRecvError};
use std::sync::{Arc, Weak};
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use str0m::change::{SdpAnswer, SdpOffer, SdpPendingOffer};
use str0m::channel::{ChannelData, ChannelId};
use str0m::media::{Direction, KeyframeRequest, MediaData, MediaKind, Mid};
use str0m::net::{Protocol, Receive};
use str0m::{Candidate, Event, IceConnectionState, Input, Output, Rtc};
use tokio::sync::mpsc::UnboundedSender;

fn debug() -> bool {
    static ON: std::sync::OnceLock<bool> = std::sync::OnceLock::new();
    *ON.get_or_init(|| std::env::var("COMMS_RELAY_DEBUG").is_ok())
}
macro_rules! dbg_relay { ($($t:tt)*) => { if debug() { eprintln!("relay: {}", format!($($t)*)); } } }

/// A person's connection: (user id, connection id), as in the call rooms.
pub type Key = (i64, u64);

pub enum Cmd {
    /// Someone in a relayed call connects: their offer, what their streams are, and where to
    /// send the answer (their WebSocket).
    Join { key: Key, room: String, sdp: String, kinds: HashMap<String, String>, to: UnboundedSender<String> },
    Leave { key: Key },
    /// Who can't be heard in a room (listeners on a Podium).
    Quiet { room: String, quiet: HashSet<Key> },
}

pub struct Relay {
    tx: Sender<Cmd>,
    pub addr: SocketAddr,
}

impl Relay {
    /// Opens the UDP port and starts the relay. `public` is the address people outside this
    /// network reach the host at, when it differs from this computer's own.
    pub fn start(port: u16, public: Option<IpAddr>) -> Result<Relay, String> {
        static CRYPTO: std::sync::Once = std::sync::Once::new();
        CRYPTO.call_once(|| str0m::crypto::from_feature_flags().install_process_default());
        let ip: IpAddr = crate::app::lan_ip().and_then(|s| s.parse().ok()).unwrap_or(IpAddr::from([127, 0, 0, 1]));
        let socket = UdpSocket::bind((ip, port)).map_err(|e| format!("could not open UDP port {port} for the call relay: {e}"))?;
        let addr = socket.local_addr().map_err(|e| e.to_string())?;
        let mut cands = vec![Candidate::host(addr, "udp").map_err(|e| e.to_string())?];
        if let Some(p) = public.filter(|p| *p != ip) {
            if let Ok(c) = Candidate::server_reflexive(SocketAddr::new(p, addr.port()), addr, "udp") {
                cands.push(c);
            }
        }
        let (tx, rx) = mpsc::channel();
        thread::Builder::new().name("call relay".into()).spawn(move || run(socket, cands, rx)).map_err(|e| e.to_string())?;
        Ok(Relay { tx, addr })
    }
    pub fn send(&self, c: Cmd) {
        let _ = self.tx.send(c);
    }
}

fn run(socket: UdpSocket, cands: Vec<Candidate>, rx: Receiver<Cmd>) {
    let mut clients: Vec<Client> = vec![];
    let mut quiet: HashMap<String, HashSet<Key>> = HashMap::new();
    let mut queue: VecDeque<Propagated> = VecDeque::new();
    let mut buf = vec![0; 2000];
    let mut next_id = 0u64;
    loop {
        // people who left, or never got connected
        clients.retain(|c| c.rtc.is_alive() && (c.connected || c.started.elapsed() < Duration::from_secs(30)));
        let rooms: HashSet<&String> = clients.iter().map(|c| &c.room).collect();
        quiet.retain(|r, _| rooms.contains(r));

        loop {
            match rx.try_recv() {
                Ok(Cmd::Join { key, room, sdp, kinds, to }) => {
                    for c in clients.iter_mut().filter(|c| c.key == key) {
                        c.rtc.disconnect();
                    }
                    next_id += 1;
                    match Client::new(next_id, key, room.clone(), &sdp, kinds, &cands) {
                        Ok((mut client, answer)) => {
                            for t in clients.iter().filter(|c| c.room == room && c.rtc.is_alive()).flat_map(|c| c.tracks_in.iter()) {
                                client.track_open(Arc::downgrade(&t.id));
                            }
                            let _ = to.send(json!({"t": "relay_answer", "room": room, "sdp": answer}).to_string());
                            clients.push(client);
                        }
                        Err(e) => {
                            let _ = to.send(json!({"t": "relay_error", "room": room, "error": e}).to_string());
                        }
                    }
                }
                Ok(Cmd::Leave { key }) => {
                    for c in clients.iter_mut().filter(|c| c.key == key) {
                        c.rtc.disconnect();
                    }
                }
                Ok(Cmd::Quiet { room, quiet: q }) => {
                    quiet.insert(room, q);
                }
                Err(TryRecvError::Empty) => break,
                Err(TryRecvError::Disconnected) => return,
            }
        }

        let mut timeout = Instant::now() + Duration::from_millis(100);
        for c in clients.iter_mut() {
            timeout = timeout.min(c.poll(&socket, &mut queue));
        }
        if let Some(p) = queue.pop_front() {
            propagate(p, &mut clients, &quiet);
            continue;
        }

        let wait = timeout.saturating_duration_since(Instant::now()).max(Duration::from_millis(1));
        let _ = socket.set_read_timeout(Some(wait));
        buf.resize(2000, 0);
        match socket.recv_from(&mut buf) {
            Ok((n, source)) => {
                buf.truncate(n);
                if let Ok(contents) = buf.as_slice().try_into() {
                    let input = Input::Receive(Instant::now(), Receive { proto: Protocol::Udp, source, destination: socket.local_addr().unwrap(), contents });
                    if let Some(c) = clients.iter_mut().find(|c| c.rtc.accepts(&input)) {
                        c.input(input);
                    }
                }
            }
            Err(e) if matches!(e.kind(), ErrorKind::WouldBlock | ErrorKind::TimedOut | ErrorKind::ConnectionReset) => {}
            Err(e) => {
                eprintln!("call relay: {e}");
                thread::sleep(Duration::from_millis(50));
            }
        }
        let now = Instant::now();
        for c in clients.iter_mut() {
            c.input(Input::Timeout(now));
        }
    }
}

fn propagate(p: Propagated, clients: &mut [Client], quiet: &HashMap<String, HashSet<Key>>) {
    match p {
        Propagated::TrackOpen(origin, room, t) => {
            for c in clients.iter_mut().filter(|c| c.id != origin && c.room == room) {
                c.track_open(t.clone());
            }
        }
        Propagated::Media(origin, key, room, data, is_audio) => {
            // a listener on a Podium is not passed on
            if is_audio && quiet.get(&room).map(|q| q.contains(&key)).unwrap_or(false) {
                return;
            }
            for c in clients.iter_mut().filter(|c| c.id != origin && c.room == room) {
                c.media_out(origin, &data);
            }
        }
        Propagated::Keyframe(req, origin, mid_in) => {
            if let Some(c) = clients.iter_mut().find(|c| c.id == origin) {
                if let Some(mut w) = c.rtc.writer(mid_in) {
                    let _ = w.request_keyframe(req.rid, req.kind);
                }
            }
        }
    }
}

enum Propagated {
    TrackOpen(u64, String, Weak<TrackIn>),
    Media(u64, Key, String, MediaData, bool),
    Keyframe(KeyframeRequest, u64, Mid),
}

struct TrackIn {
    origin: u64,
    mid: Mid,
    kind: MediaKind,
    /// what the others see as the stream: "user|conn|voice|<the sender's stream id>" (no colons:
    /// they don't survive in a stream id)
    stream: String,
}

struct TrackInEntry {
    id: Arc<TrackIn>,
    last_keyframe: Option<Instant>,
}

#[derive(Clone, Copy, PartialEq)]
enum OutState {
    ToOpen,
    Negotiating(Mid),
    Open(Mid),
    ToStop(Mid),
    Stopping(Mid),
}

struct TrackOut {
    from: Weak<TrackIn>,
    state: OutState,
}

impl TrackOut {
    fn mid(&self) -> Option<Mid> {
        match self.state {
            OutState::ToOpen => None,
            OutState::Negotiating(m) | OutState::Open(m) | OutState::ToStop(m) | OutState::Stopping(m) => Some(m),
        }
    }
}

struct Client {
    id: u64,
    key: Key,
    room: String,
    rtc: Rtc,
    started: Instant,
    connected: bool,
    pending: Option<SdpPendingOffer>,
    channel: Option<ChannelId>,
    kinds: HashMap<String, String>,
    tracks_in: Vec<TrackInEntry>,
    tracks_out: Vec<TrackOut>,
}

fn clean_kinds(v: &Value) -> HashMap<String, String> {
    v.as_object()
        .map(|o| {
            o.iter()
                .take(16)
                .filter_map(|(k, v)| {
                    let kind = v.as_str()?;
                    (["voice", "screen", "camera"].contains(&kind) && k.len() <= 100 && !k.contains('|')).then(|| (k.clone(), kind.to_string()))
                })
                .collect()
        })
        .unwrap_or_default()
}

pub fn kinds_from(v: &Value) -> HashMap<String, String> {
    clean_kinds(v)
}

impl Client {
    fn new(id: u64, key: Key, room: String, sdp: &str, kinds: HashMap<String, String>, cands: &[Candidate]) -> Result<(Client, String), String> {
        let offer = SdpOffer::from_sdp_string(sdp).map_err(|e| format!("bad offer: {e}"))?;
        let mut rtc = Rtc::builder().build(Instant::now());
        for c in cands {
            rtc.add_local_candidate(c.clone());
        }
        let answer = rtc.sdp_api().accept_offer(offer).map_err(|e| format!("offer not accepted: {e}"))?;
        let client = Client { id, key, room, rtc, started: Instant::now(), connected: false, pending: None, channel: None, kinds, tracks_in: vec![], tracks_out: vec![] };
        Ok((client, answer.to_sdp_string()))
    }

    fn input(&mut self, input: Input) {
        if self.rtc.is_alive() && self.rtc.handle_input(input).is_err() {
            self.rtc.disconnect();
        }
    }

    /// Runs this connection until it has nothing more to do now; returns when to come back.
    fn poll(&mut self, socket: &UdpSocket, queue: &mut VecDeque<Propagated>) -> Instant {
        loop {
            if !self.rtc.is_alive() {
                return Instant::now();
            }
            self.negotiate();
            match self.rtc.poll_output() {
                Ok(Output::Transmit(t)) => {
                    let _ = socket.send_to(&t.contents, t.destination);
                }
                Ok(Output::Timeout(t)) => return t,
                Ok(Output::Event(e)) => {
                    if let Some(p) = self.event(e) {
                        queue.push_back(p);
                    }
                }
                Err(_) => {
                    self.rtc.disconnect();
                    return Instant::now();
                }
            }
        }
    }

    fn event(&mut self, e: Event) -> Option<Propagated> {
        match e {
            Event::IceConnectionStateChange(IceConnectionState::Disconnected) => {
                self.rtc.disconnect();
                None
            }
            Event::Connected => {
                self.connected = true;
                None
            }
            Event::MediaAdded(m) => {
                if m.direction == Direction::Inactive || m.direction == Direction::SendOnly {
                    return None; // a line we send on, not one they send
                }
                let sid = self.rtc.media(m.mid).map(|x| x.stream_id().to_string()).unwrap_or_default();
                let kind = self.kinds.get(&sid).cloned().unwrap_or_else(|| if m.kind == MediaKind::Audio { "voice".into() } else { "screen".into() });
                dbg_relay!("{:?} sends {:?} {:?} as {kind} (stream {sid})", self.key, m.mid, m.kind);
                let t = Arc::new(TrackIn { origin: self.id, mid: m.mid, kind: m.kind, stream: format!("{}|{}|{}|{}", self.key.0, self.key.1, kind, sid.replace('|', "")) });
                let weak = Arc::downgrade(&t);
                self.tracks_in.push(TrackInEntry { id: t, last_keyframe: None });
                Some(Propagated::TrackOpen(self.id, self.room.clone(), weak))
            }
            Event::MediaData(data) => {
                if !data.contiguous {
                    self.ask_keyframe(data.mid);
                }
                let audio = self.tracks_in.iter().find(|t| t.id.mid == data.mid).map(|t| t.id.kind == MediaKind::Audio).unwrap_or(true);
                Some(Propagated::Media(self.id, self.key, self.room.clone(), data, audio))
            }
            Event::KeyframeRequest(req) => {
                let t = self.tracks_out.iter().find(|t| t.mid() == Some(req.mid))?.from.upgrade()?;
                Some(Propagated::Keyframe(req, t.origin, t.mid))
            }
            Event::ChannelOpen(cid, _) => {
                self.channel = Some(cid);
                None
            }
            Event::ChannelData(d) => {
                self.channel_data(d);
                None
            }
            _ => None,
        }
    }

    fn ask_keyframe(&mut self, mid: Mid) {
        let Some(t) = self.tracks_in.iter_mut().find(|t| t.id.mid == mid) else { return };
        if t.last_keyframe.map(|x| x.elapsed() < Duration::from_secs(1)).unwrap_or(false) {
            return;
        }
        t.last_keyframe = Some(Instant::now());
        if let Some(mut w) = self.rtc.writer(mid) {
            let _ = w.request_keyframe(None, str0m::media::KeyframeRequestKind::Pli);
        }
    }

    fn write(&mut self, v: &Value) {
        if let Some(mut ch) = self.channel.and_then(|id| self.rtc.channel(id)) {
            let _ = ch.write(false, v.to_string().as_bytes());
        }
    }

    /// New people's tracks (or ones that ended) need a new offer to this person.
    fn negotiate(&mut self) {
        if self.channel.is_none() || self.pending.is_some() {
            return;
        }
        for t in &mut self.tracks_out {
            if let OutState::Open(m) = t.state {
                if t.from.upgrade().is_none() {
                    t.state = OutState::ToStop(m);
                }
            }
        }
        let mut change = self.rtc.sdp_api();
        for t in &mut self.tracks_out {
            match t.state {
                OutState::ToOpen => {
                    if let Some(from) = t.from.upgrade() {
                        let mid = change.add_media(from.kind, Direction::SendOnly, Some(from.stream.clone()), Some(format!("t{}-{}", from.origin, from.mid)), None);
                        t.state = OutState::Negotiating(mid);
                    }
                }
                OutState::ToStop(m) => {
                    change.stop_media(m);
                    t.state = OutState::Stopping(m);
                }
                _ => {}
            }
        }
        if !change.has_changes() {
            return;
        }
        let Some((offer, pending)) = change.apply() else { return };
        dbg_relay!("offer to {:?}", self.key);
        self.pending = Some(pending);
        self.write(&json!({"type": "offer", "sdp": offer.to_sdp_string()}));
    }

    fn channel_data(&mut self, d: ChannelData) {
        let Ok(v) = serde_json::from_slice::<Value>(&d.data) else { return };
        if v.get("kinds").is_some() {
            self.kinds = clean_kinds(&v["kinds"]);
            return;
        }
        let sdp = v["sdp"].as_str().unwrap_or("");
        match v["type"].as_str() {
            Some("offer") => {
                dbg_relay!("offer from {:?} (ours waiting: {})", self.key, self.pending.is_some());
                let Ok(offer) = SdpOffer::from_sdp_string(sdp) else { return };
                // their offer wins over one of ours still waiting: ours is made again after
                if let Some(p) = self.pending.take() {
                    drop(p);
                }
                let answer = match self.rtc.sdp_api().accept_offer(offer) {
                    Ok(a) => a,
                    Err(e) => {
                        dbg_relay!("offer from {:?} not accepted: {e}", self.key);
                        return;
                    }
                };
                for t in &mut self.tracks_out {
                    match t.state {
                        OutState::Negotiating(_) => t.state = OutState::ToOpen,
                        OutState::Stopping(m) => t.state = OutState::ToStop(m),
                        _ => {}
                    }
                }
                self.write(&json!({"type": "answer", "sdp": answer.to_sdp_string()}));
            }
            Some("answer") => {
                dbg_relay!("answer from {:?} (waiting: {})", self.key, self.pending.is_some());
                let (Some(p), Ok(answer)) = (self.pending.take(), SdpAnswer::from_sdp_string(sdp)) else { return };
                if let Err(e) = self.rtc.sdp_api().accept_answer(p, answer) {
                    dbg_relay!("answer from {:?} not accepted: {e}", self.key);
                    return;
                }
                for t in &mut self.tracks_out {
                    if let OutState::Negotiating(m) = t.state {
                        t.state = OutState::Open(m);
                    }
                }
                self.tracks_out.retain(|t| !matches!(t.state, OutState::Stopping(_)));
            }
            _ => {}
        }
    }

    fn track_open(&mut self, from: Weak<TrackIn>) {
        self.tracks_out.push(TrackOut { from, state: OutState::ToOpen });
    }

    fn media_out(&mut self, origin: u64, data: &MediaData) {
        let Some(mid) = self.tracks_out.iter().find(|o| o.from.upgrade().map(|i| i.origin == origin && i.mid == data.mid).unwrap_or(false)).and_then(|o| match o.state {
            OutState::Open(m) => Some(m),
            _ => None,
        }) else {
            return;
        };
        if data.rid.is_some() {
            return; // no simulcast layers
        }
        let Some(w) = self.rtc.writer(mid) else { return };
        let Some(pt) = w.match_params(data.params) else { return };
        if w.write(pt, data.network_time, data.time, data.data.clone()).is_err() {
            self.rtc.disconnect();
        }
    }
}
