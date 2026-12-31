//! The comms host: accounts, spaces with nested channels, threads, wiki pages, files,
//! end-to-end encrypted conversations (with federation to other hosts), live events and
//! voice/video signalling over one WebSocket, and a small STUN server for calls.
//!
//! The host never sees conversation text or call media: conversations arrive as sealed
//! envelopes, and calls go straight between the people in them (WebRTC, DTLS-SRTP).
//! Nothing is logged about who talks to whom beyond what is needed to deliver messages.

use crate::db::{self, User};
use crate::features as F;
use axum::body::Body;
use axum::extract::ws::{Message, WebSocket, WebSocketUpgrade};
use axum::extract::{DefaultBodyLimit, Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{delete, get, patch, post, put};
use axum::{Json, Router};
use futures_util::{SinkExt, StreamExt};
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use tokio::io::AsyncWriteExt;
use tokio::sync::mpsc::{unbounded_channel, UnboundedSender};

#[derive(Clone, Debug)]
pub struct Config {
    pub data_dir: PathBuf,
    pub port: u16,
    /// How other hosts and people reach this one, e.g. "comms.example.com" or "192.168.1.5:8740".
    pub host: String,
    pub name: String,
    pub max_upload: u64,
    /// Shown to people next to the file size limit, e.g. why it is small here.
    pub upload_note: Option<String>,
    pub registration: bool,
    pub stun_port: Option<u16>,
    /// Extra ICE servers (JSON array of RTCIceServer), e.g. a TURN server.
    pub extra_ice: Vec<Value>,
    /// Where uploaded files go: the data folder, another folder, or a bucket.
    pub storage: crate::storage::Storage,
    /// Allow game servers on private network addresses.
    pub private_game_servers: bool,
    /// UDP port of the relay for bigger calls (None: no relay; calls stay a mesh).
    pub relay_port: Option<u16>,
    /// The address people outside this network reach the relay at, if not this computer's own.
    pub relay_ip: Option<String>,
    /// From how many people in a call it goes through the relay.
    pub relay_from: usize,
}

#[derive(Clone, serde::Serialize)]
pub(crate) struct VoiceUser {
    pub(crate) user_id: i64,
    pub(crate) conn: u64,
    name: String,
    display: String,
    pub(crate) muted: bool,
    pub(crate) deafened: bool,
    sharing: bool,
    /// On a Podium: whether this person speaks (everyone does in other calls) and has a hand up.
    pub(crate) speaker: bool,
    pub(crate) hand: bool,
    /// Muted or deafened by a moderator, for everyone: they can't undo it themselves.
    pub(crate) mod_muted: bool,
    pub(crate) mod_deafened: bool,
}

pub(crate) struct AppState {
    pub(crate) cfg: Config,
    pub(crate) db: Mutex<Connection>,
    /// user id -> open connections (connection id, sender)
    pub(crate) clients: Mutex<HashMap<i64, Vec<(u64, UnboundedSender<String>)>>>,
    /// room ("ch:<id>" or "conv:<id>") -> people in the call
    pub(crate) voice: Mutex<HashMap<String, Vec<VoiceUser>>>,
    /// room -> what the call is watching together (the shared player's state)
    pub(crate) watch: Mutex<HashMap<String, Value>>,
    /// Things a call does together (whiteboard, 3D model, games, captions): what each keeps for
    /// people who join later, by room and then by name.
    pub(crate) together: Mutex<HashMap<String, HashMap<String, Kept>>>,
    /// game server id -> (when, status), so many people looking don't flood the server
    pub(crate) game_status: Mutex<HashMap<i64, (std::time::Instant, Value)>>,
    pub(crate) fails: Mutex<HashMap<String, (u32, i64)>>,
    pub(crate) next_conn: AtomicU64,
    pub(crate) http: reqwest::Client,
    /// user id -> wakes phones waiting for alerts (see alerts.rs)
    pub(crate) alert_wake: Mutex<HashMap<i64, Arc<tokio::sync::Notify>>>,
    /// When each person last played a sound on a sound pad.
    pub(crate) sound_last: Mutex<HashMap<i64, i64>>,
    /// The relay for bigger calls, the rooms using it, and until when it rests after it
    /// couldn't be reached.
    pub(crate) relay: Option<crate::relay::Relay>,
    pub(crate) relay_rooms: Mutex<std::collections::HashSet<String>>,
    /// People a moderator muted or deafened in a space's voice channels: (space, user) → (muted, deafened).
    /// It stays while the host runs, also when they leave and come back.
    pub(crate) voice_held: Mutex<HashMap<(i64, i64), (bool, bool)>>,
    pub(crate) relay_rest: Mutex<i64>,
}

pub(crate) type S = State<Arc<AppState>>;

pub(crate) struct ApiErr(pub(crate) StatusCode, pub(crate) String);
impl IntoResponse for ApiErr {
    fn into_response(self) -> Response {
        (self.0, Json(json!({"error": self.1}))).into_response()
    }
}
pub(crate) fn bad(msg: &str) -> ApiErr {
    ApiErr(StatusCode::BAD_REQUEST, msg.into())
}
pub(crate) fn forbidden() -> ApiErr {
    ApiErr(StatusCode::FORBIDDEN, "you are not allowed to do that".into())
}
pub(crate) fn not_found() -> ApiErr {
    ApiErr(StatusCode::NOT_FOUND, "not found".into())
}
pub(crate) fn dberr(e: rusqlite::Error) -> ApiErr {
    ApiErr(StatusCode::INTERNAL_SERVER_ERROR, format!("database: {e}"))
}
pub(crate) type R = Result<Json<Value>, ApiErr>;

impl AppState {
    pub(crate) fn auth(&self, headers: &HeaderMap) -> Result<User, ApiErr> {
        let token = headers.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ").or_else(|| v.strip_prefix("Bot "))).unwrap_or("");
        let c = self.db.lock().unwrap();
        db::user_by_token(&c, token).ok_or(ApiErr(StatusCode::UNAUTHORIZED, "please sign in again".into()))
    }
    pub(crate) fn addr(&self, name: &str) -> String {
        format!("{}@{}", name.to_lowercase(), self.cfg.host)
    }
    /// Sends an event to every open connection of these users.
    pub(crate) fn push(&self, users: &[i64], ev: &Value) {
        let text = ev.to_string();
        let clients = self.clients.lock().unwrap();
        for u in users {
            if let Some(list) = clients.get(u) {
                for (_, tx) in list {
                    let _ = tx.send(text.clone());
                }
            }
        }
    }
    pub(crate) fn push_conn(&self, user: i64, conn: u64, ev: &Value) {
        let clients = self.clients.lock().unwrap();
        if let Some((_, tx)) = clients.get(&user).and_then(|l| l.iter().find(|(c, _)| *c == conn)) {
            let _ = tx.send(ev.to_string());
        }
    }
    fn online(&self, id: i64) -> bool {
        self.clients.lock().unwrap().get(&id).map(|l| !l.is_empty()).unwrap_or(false)
    }
    pub(crate) fn status(&self, id: i64) -> (String, String) {
        self.db.lock().unwrap().query_row("SELECT status, status_text FROM users WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).unwrap_or_default()
    }
    /// Online as others see it: connected and not invisible.
    pub(crate) fn visible(&self, id: i64) -> bool {
        self.online(id) && self.status(id).0 != "invisible"
    }
    /// Tells everyone who shares a space with this person how they look now.
    pub fn push_presence(&self, id: i64) {
        let (status, text) = self.status(id);
        let shown = if status == "invisible" { "" } else { status.as_str() };
        let n = self.neighbours(id);
        self.push(&n, &json!({"t": "presence", "user": id, "online": self.visible(id), "status": shown, "status_text": text}));
        // the person's own devices learn their real status too
        self.push(&[id], &json!({"t": "my_status", "status": status, "status_text": text}));
    }
    /// The people who may see a call room's state.
    fn room_audience(&self, room: &str) -> Vec<i64> {
        let c = self.db.lock().unwrap();
        if let Some(ch) = room.strip_prefix("ch:").and_then(|s| s.parse::<i64>().ok()) {
            return db::channel_space(&c, ch).map(|(s, _)| crate::perms::Ctx::load(&c, s).viewers(ch)).unwrap_or_default();
        }
        if let Some(conv) = room.strip_prefix("conv:") {
            let mut st = c.prepare("SELECT user_id FROM conv_local WHERE conv_id=?1").unwrap();
            return st.query_map([conv], |r| r.get(0)).unwrap().flatten().collect();
        }
        vec![]
    }
    pub(crate) fn may_join_room(&self, room: &str, user: i64) -> bool {
        let c = self.db.lock().unwrap();
        if let Some(ch) = room.strip_prefix("ch:").and_then(|s| s.parse::<i64>().ok()) {
            return match db::channel_space(&c, ch) {
                Some((s, k)) if k == "voice" || k == "stage" => {
                    let px = crate::perms::Ctx::load(&c, s);
                    px.sees(user, ch) && px.can_in(user, ch, "connect")
                }
                _ => false,
            };
        }
        if let Some(conv) = room.strip_prefix("conv:") {
            if c.query_row("SELECT 1 FROM conv_local WHERE conv_id=?1 AND user_id=?2", params![conv, user], |_| Ok(())).is_err() {
                return false;
            }
            // no calling someone who blocked you
            let members: Vec<String> = c.query_row("SELECT members FROM convs WHERE id=?1", [conv], |r| r.get::<_, String>(0)).ok().and_then(|m| serde_json::from_str(&m).ok()).unwrap_or_default();
            let name: String = c.query_row("SELECT name FROM users WHERE id=?1", [user], |r| r.get(0)).unwrap_or_default();
            return !crate::social::dm_refused(self, &c, &members, &self.addr(&name));
        }
        false
    }
    /// Whether a call goes through the relay: from relay_from people on, and it stays there
    /// until the call ends (switching back and forth would cut people off each time).
    pub(crate) fn relay_room(&self, room: &str, people: usize) -> bool {
        let mut rooms = self.relay_rooms.lock().unwrap();
        if people == 0 {
            rooms.remove(room);
            return false;
        }
        if rooms.contains(room) {
            return true;
        }
        if self.relay.is_some() && people >= self.cfg.relay_from && db::now() > *self.relay_rest.lock().unwrap() {
            rooms.insert(room.to_string());
            return true;
        }
        false
    }
    fn relay_leave(&self, user: i64, conn: u64) {
        if let Some(r) = &self.relay {
            r.send(crate::relay::Cmd::Leave { key: (user, conn) });
        }
    }
    /// Takes someone out of these call rooms on every device (a time-out, a kick or a ban).
    pub(crate) fn drop_from_rooms(&self, user: i64, rooms: &[String]) {
        let mut left = vec![];
        {
            let mut v = self.voice.lock().unwrap();
            for room in rooms {
                if let Some(list) = v.get_mut(room) {
                    let before = list.len();
                    for u in list.iter().filter(|u| u.user_id == user) {
                        if let Some(r) = &self.relay {
                            r.send(crate::relay::Cmd::Leave { key: (u.user_id, u.conn) });
                        }
                    }
                    list.retain(|u| u.user_id != user);
                    if list.len() != before {
                        left.push(room.clone());
                    }
                }
            }
            v.retain(|_, l| !l.is_empty());
            self.watch.lock().unwrap().retain(|room, _| v.contains_key(room));
            self.together.lock().unwrap().retain(|room, _| v.contains_key(room));
        }
        for room in left {
            self.broadcast_room(&room);
        }
    }
    /// Whether a moderator muted or deafened this person in the space this room belongs to.
    pub(crate) fn held(&self, room: &str, user: i64) -> (bool, bool) {
        let Some(ch) = room.strip_prefix("ch:").and_then(|x| x.parse::<i64>().ok()) else { return (false, false) };
        let Some((space, _)) = db::channel_space(&self.db.lock().unwrap(), ch) else { return (false, false) };
        self.voice_held.lock().unwrap().get(&(space, user)).copied().unwrap_or((false, false))
    }
    /// Tells the relay whose sound it must not pass on.
    fn quiet_listeners(&self, r: &crate::relay::Relay, room: &str) {
        let quiet = self.voice.lock().unwrap().get(room).map(|l| l.iter().filter(|u| !u.speaker).map(|u| (u.user_id, u.conn)).collect()).unwrap_or_default();
        r.send(crate::relay::Cmd::Quiet { room: room.to_string(), quiet });
    }
    pub(crate) fn broadcast_room(&self, room: &str) {
        let users = self.voice.lock().unwrap().get(room).cloned().unwrap_or_default();
        let relayed = self.relay_room(room, users.len());
        if relayed {
            if let Some(r) = &self.relay {
                self.quiet_listeners(r, room);
            }
        }
        let audience = self.room_audience(room);
        self.push(&audience, &json!({"t": "voice", "room": room, "users": users, "relay": relayed}));
    }
    fn leave_voice(&self, user: i64, conn: u64) {
        self.relay_leave(user, conn);
        let mut left = vec![];
        {
            let mut v = self.voice.lock().unwrap();
            for (room, list) in v.iter_mut() {
                let before = list.len();
                list.retain(|u| !(u.user_id == user && u.conn == conn));
                if list.len() != before {
                    left.push(room.clone());
                }
            }
            v.retain(|_, l| !l.is_empty());
            // The shared player, the whiteboard and the rest end with the call.
            self.watch.lock().unwrap().retain(|room, _| v.contains_key(room));
            self.together.lock().unwrap().retain(|room, _| v.contains_key(room));
        }
        for room in left {
            self.broadcast_room(&room);
        }
    }
    /// Users who share a space with this one (for online/offline notices).
    pub(crate) fn neighbours(&self, user: i64) -> Vec<i64> {
        let c = self.db.lock().unwrap();
        // people in a shared space, and friends
        let mut st = c
            .prepare("SELECT DISTINCT b.user_id FROM members a JOIN members b ON a.space_id=b.space_id WHERE a.user_id=?1 UNION SELECT other_id FROM friends WHERE user_id=?1 AND state='yes'")
            .unwrap();
        st.query_map([user], |r| r.get(0)).unwrap().flatten().collect()
    }
}

pub fn ice_servers(cfg: &Config) -> Vec<Value> {
    let mut ice = vec![];
    if let Some(p) = cfg.stun_port {
        let h = cfg.host.rsplit_once(':').filter(|(_, port)| port.parse::<u16>().is_ok()).map(|(h, _)| h).unwrap_or(&cfg.host);
        ice.push(json!({"urls": format!("stun:{h}:{p}")}));
    }
    ice.extend(cfg.extra_ice.iter().cloned());
    ice
}

pub fn router(cfg: Config) -> Result<(Router, Arc<AppState>), String> {
    let files = cfg.storage.dir(&cfg.data_dir);
    std::fs::create_dir_all(&files).map_err(|e| format!("could not create {}: {e}", files.display()))?;
    std::fs::create_dir_all(cfg.data_dir.join("files")).map_err(|e| format!("could not create {}: {e}", cfg.data_dir.display()))?;
    if let Some(s3) = cfg.storage.s3() {
        eprintln!("files go to the bucket \"{}\" at {}", s3.bucket, s3.endpoint);
    } else if cfg.storage.files_dir.is_some() {
        eprintln!("files go to {}", files.display());
    }
    let conn = db::open(&cfg.data_dir).map_err(|e| e.to_string())?;
    let state = Arc::new(AppState {
        db: Mutex::new(conn),
        clients: Mutex::new(HashMap::new()),
        voice: Mutex::new(HashMap::new()),
        watch: Mutex::new(HashMap::new()),
        together: Mutex::new(HashMap::new()),
        game_status: Mutex::new(HashMap::new()),
        fails: Mutex::new(HashMap::new()),
        next_conn: AtomicU64::new(1),
        alert_wake: Mutex::new(HashMap::new()),
        sound_last: Mutex::new(HashMap::new()),
        relay: cfg.relay_port.and_then(|p| {
            let public = cfg.relay_ip.as_deref().and_then(|h| {
                use std::net::ToSocketAddrs;
                h.parse::<std::net::IpAddr>().ok().or_else(|| (h, 0).to_socket_addrs().ok()?.find(|a| a.is_ipv4()).map(|a| a.ip()))
            });
            match crate::relay::Relay::start(p, public) {
                Ok(r) => {
                    eprintln!("call relay on UDP {} (calls of {} or more people)", r.addr, cfg.relay_from);
                    Some(r)
                }
                Err(e) => {
                    eprintln!("{e}; calls stay direct between people");
                    None
                }
            }
        }),
        relay_rooms: Mutex::new(std::collections::HashSet::new()),
        voice_held: Mutex::new(HashMap::new()),
        relay_rest: Mutex::new(0),
        http: reqwest::Client::builder().timeout(std::time::Duration::from_secs(20)).user_agent("comms-host").build().map_err(|e| e.to_string())?,
        cfg,
    });
    let max = state.cfg.max_upload as usize;
    let app = Router::new()
        .route("/", get(crate::ui::index))
        .route("/app.js", get(crate::ui::app_js))
        .route("/keep.js", get(crate::ui::keep_js))
        .route("/crypto.js", get(crate::ui::crypto_js))
        .route("/voice.js", get(crate::ui::voice_js))
        .route("/theme.js", get(crate::ui::theme_js))
        .route("/viewer3d.js", get(crate::ui::viewer3d_js))
        .route("/more.js", get(crate::ui::more_js))
        .route("/social.js", get(crate::ui::social_js))
        .route("/media.js", get(crate::ui::media_js))
        .route("/together.js", get(crate::ui::together_js))
        .route("/party.js", get(crate::ui::party_js))
        .route("/code.js", get(crate::ui::code_js))
        .route("/sandbox.html", get(crate::ui::sandbox))
        .route("/changes.json", get(crate::ui::changes_json))
        .route("/help.json", get(crate::ui::help_json))
        .route("/api/pics", get(crate::social::pics))
        .route("/license.txt", get(crate::ui::license_txt))
        .route("/notices.txt", get(crate::ui::notices_txt))
        .route("/style.css", get(crate::ui::style_css))
        .route("/icon.svg", get(crate::ui::icon))
        .route("/api/info", get(info))
        .route("/api/register", post(register))
        .route("/api/login", post(login))
        .route("/api/logout", post(logout))
        .route("/api/me", get(me).patch(update_me))
        .route("/api/state", get(full_state))
        .route("/api/lookup", get(lookup))
        .route("/api/spaces", post(create_space))
        .route("/api/spaces/join", post(join_space))
        .route("/api/spaces/{id}", get(get_space).patch(rename_space).delete(delete_space))
        .route("/api/spaces/{id}/leave", post(leave_space))
        .route("/api/spaces/{id}/invite", post(new_invite))
        .route("/api/spaces/{id}/members/{uid}", patch(set_role).delete(kick))
        .route("/api/spaces/{id}/bans", get(list_bans).post(ban))
        .route("/api/spaces/{id}/bans/{uid}", delete(unban))
        .route("/api/spaces/{id}/channels", post(create_channel))
        .route("/api/channels/{id}", patch(update_channel).delete(delete_channel))
        .route("/api/channels/{id}/messages", get(list_messages).post(post_message))
        .route("/api/channels/{id}/read", post(read_channel))
        .route("/api/channels/{id}/pins", get(list_pins))
        .route("/api/messages/{id}", get(get_message).patch(edit_message).delete(delete_message))
        .route("/api/messages/{id}/reactions", post(react))
        .route("/api/messages/{id}/pin", post(pin_message))
        .route("/api/search", get(search))
        .route("/api/spaces/{id}/servers", get(list_game_servers).post(add_game_server))
        .route("/api/servers/{id}", patch(edit_game_server).delete(delete_game_server))
        .route("/api/servers/{id}/console", post(game_console))
        .route("/api/channels/{id}/events", post(create_event))
        .route("/api/events/{id}/rsvp", post(rsvp))
        .route("/api/events/{id}/ready", post(ready_check))
        .route("/api/mutes/{target}", put(mute).delete(unmute))
        .route("/api/spaces/{id}/wiki", get(list_wiki))
        .route("/api/spaces/{id}/wiki/{slug}", put(save_wiki).delete(delete_wiki))
        .route("/api/convs", post(create_conv))
        .route("/api/convs/{id}", delete(leave_conv))
        .route("/api/convs/{id}/messages", get(list_dms).post(post_dm))
        .route("/api/convs/{id}/read", post(read_conv))
        .route("/api/files", post(upload).layer(DefaultBodyLimit::max(max + 1024)))
        .route("/files/{id}/{name}", get(download))
        .route("/api/ws", get(ws))
        .route("/api/perms", get(F::catalog))
        .route("/api/spaces/{id}/roles", post(F::create_role))
        .route("/api/roles/{id}", patch(F::edit_role).delete(F::delete_role))
        .route("/api/spaces/{id}/members/{uid}/roles", put(F::set_member_roles))
        .route("/api/channels/{id}/overrides", get(F::get_overrides).put(F::set_overrides))
        .route("/api/channels/{id}/posts", get(F::forum_posts))
        .route("/api/saved", get(F::list_saved))
        .route("/api/saved/{id}", put(F::save).delete(F::unsave))
        .route("/api/channels/{id}/polls", post(F::create_poll))
        .route("/api/polls/{id}/vote", post(F::vote))
        .route("/api/polls/{id}/close", post(F::close_poll))
        .route("/api/spaces/{id}/emojis", post(F::add_emoji))
        .route("/api/emojis/{id}", delete(F::delete_emoji))
        .route("/api/spaces/{id}/integrations", get(F::list_hooks))
        .route("/api/channels/{id}/webhooks", post(F::create_hook))
        .route("/api/webhooks/{id}", patch(F::edit_hook).delete(F::delete_hook))
        .route("/hooks/{id}/{token}", post(F::hook))
        .route("/hooks/{id}/{token}/github", post(F::github_hook))
        .route("/api/bots", get(F::list_bots).post(F::create_bot))
        .route("/api/bots/{id}", patch(F::edit_bot).delete(F::delete_bot))
        .route("/api/bots/{id}/token", post(F::bot_token))
        .route("/api/spaces/{id}/bots", post(F::add_bot))
        .route("/sdk/comms-bot.mjs", get(F::sdk))
        .route("/sdk/{name}", get(F::sdk_file))
        .route("/api/users/{id}/profile", get(crate::social::profile))
        .route("/api/preview", get(crate::preview::preview))
        .route("/api/spaces/{id}/stickers", post(crate::extras::add_sticker))
        .route("/api/stickers/{id}", delete(crate::extras::delete_sticker))
        .route("/api/spaces/{id}/sounds", post(crate::extras::add_sound))
        .route("/api/sounds/{id}", delete(crate::extras::delete_sound))
        .route("/api/alerts", get(crate::alerts::wait))
        .route("/api/preview/img/{key}", get(crate::preview::image))
        .route("/api/me/two-step", post(crate::twostep::start))
        .route("/api/me/two-step/confirm", post(crate::twostep::confirm))
        .route("/api/me/two-step/off", post(crate::twostep::off))
        .route("/api/me/two-step/recovery", post(crate::twostep::new_recovery))
        .route("/api/spaces/{id}/members/{uid}/nick", put(crate::social::set_nick))
        .route("/api/friends", get(crate::social::list_friends).post(crate::social::add_friend))
        .route("/api/friends/{id}", delete(crate::social::remove_friend))
        .route("/api/people/online", get(crate::social::online_people))
        .route("/api/spaces/{id}/members/{uid}/voice", post(crate::moderation::voice_action))
        .route("/api/spaces/{id}/add-person", post(crate::social::add_to_space))
        .route("/api/space-invites", get(crate::social::list_space_invites))
        .route("/api/host/usage", get(crate::usage::report))
        .route("/api/space-invites/{id}", delete(crate::social::decline_space_invite))
        .route("/api/space-invites/{id}/accept", post(crate::social::accept_space_invite))
        .route("/api/blocks", get(crate::social::list_blocks))
        .route("/api/blocks/{addr}", put(crate::social::block).delete(crate::social::unblock))
        .route("/api/spaces/{id}/audit", get(crate::moderation::audit))
        .route("/api/spaces/{id}/members/{uid}/timeout", post(crate::moderation::timeout))
        .route("/api/spaces/{id}/filters", get(crate::moderation::get_filters).put(crate::moderation::set_filters))
        .route("/api/spaces/{id}/invites", get(crate::moderation::list_invites).post(crate::moderation::create_invite))
        .route("/api/invites/{code}", delete(crate::moderation::delete_invite))
        .route("/api/messages/{id}/report", post(crate::moderation::report))
        .route("/api/spaces/{id}/reports", get(crate::moderation::list_reports))
        .route("/api/reports/{id}", post(crate::moderation::close_report))
        .route("/fed/user/{name}", get(fed_user))
        .route("/fed/inbox", post(fed_inbox))
        .route("/fed/verify", get(fed_verify))
        .layer(DefaultBodyLimit::max(4 * 1024 * 1024))
        .layer(tower_http::cors::CorsLayer::permissive())
        .with_state(state.clone());
    Ok((app, state))
}

pub async fn serve(cfg: Config) -> Result<(), String> {
    if let Some(p) = cfg.stun_port {
        tokio::spawn(crate::stun::run(p));
    }
    // this month's traffic, for Settings → Host usage
    tokio::spawn(crate::usage::sample_loop(cfg.data_dir.clone()));
    let port = cfg.port;
    let (app, _) = router(cfg.clone())?;
    let listener = tokio::net::TcpListener::bind(("0.0.0.0", port)).await.map_err(|e| format!("could not listen on port {port}: {e}"))?;
    eprintln!("comms host \"{}\" on port {port} as {} (data in {})", cfg.name, cfg.host, cfg.data_dir.display());
    axum::serve(listener, app).await.map_err(|e| e.to_string())
}

// ---------- accounts ----------

async fn info(State(s): S) -> Json<Value> {
    Json(json!({
        "app": "comms", "name": s.cfg.name, "host": s.cfg.host, "version": env!("CARGO_PKG_VERSION"),
        "max_upload": s.cfg.max_upload, "upload_note": s.cfg.upload_note, "storage": s.cfg.storage.describe(), "registration": s.cfg.registration, "ice": ice_servers(&s.cfg),
    }))
}

pub(crate) fn valid_name(n: &str) -> bool {
    (2..=32).contains(&n.len()) && n.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
}

#[derive(Deserialize)]
struct RegisterReq {
    name: String,
    display: Option<String>,
    auth_key: String,
    identity_pub: String,
    key_backup: String,
}

async fn register(State(s): S, Json(r): Json<RegisterReq>) -> R {
    if !s.cfg.registration {
        return Err(ApiErr(StatusCode::FORBIDDEN, "this host is not taking new accounts".into()));
    }
    let name = r.name.trim().to_lowercase();
    if !valid_name(&name) {
        return Err(bad("the name (your sign-in name) must be 2-32 characters: letters a-z, digits, dots, dashes or underscores, with no spaces or @. Your display name can be anything."));
    }
    if r.auth_key.len() < 32 || r.identity_pub.is_empty() || r.key_backup.is_empty() {
        return Err(bad("incomplete sign-up"));
    }
    let display = r.display.map(|d| d.trim().chars().take(40).collect::<String>()).filter(|d| !d.is_empty()).unwrap_or(name.clone());
    let salt = db::random_token(16);
    let token = db::random_token(32);
    let c = s.db.lock().unwrap();
    if db::user_by_name(&c, &name).is_some() {
        return Err(ApiErr(StatusCode::CONFLICT, "that name is taken".into()));
    }
    c.execute(
        "INSERT INTO users(name, display, auth_salt, auth_hash, identity_pub, key_backup, created) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![name, display, salt, db::hash_auth(&salt, &r.auth_key), r.identity_pub, r.key_backup, db::now()],
    )
    .map_err(dberr)?;
    let id = c.last_insert_rowid();
    c.execute("INSERT INTO sessions(token, user_id, created) VALUES(?1,?2,?3)", params![token, id, db::now()]).map_err(dberr)?;
    Ok(Json(json!({"token": token, "user": {"id": id, "name": name, "display": display}, "addr": s.addr(&name)})))
}

#[derive(Deserialize)]
struct LoginReq {
    name: String,
    auth_key: String,
    /// With two-step sign-in on: the code from the authenticator app, or a recovery code.
    code: Option<String>,
}

async fn login(State(s): S, Json(r): Json<LoginReq>) -> R {
    let name = r.name.trim().to_lowercase();
    {
        let f = s.fails.lock().unwrap();
        if let Some((n, since)) = f.get(&name) {
            if *n >= 10 && db::now() - since < 10 * 60_000 {
                return Err(ApiErr(StatusCode::TOO_MANY_REQUESTS, "too many wrong passwords; try again in 10 minutes".into()));
            }
        }
    }
    let row: Option<(i64, String, String, String, String)> = {
        let c = s.db.lock().unwrap();
        c.query_row("SELECT id, display, auth_salt, auth_hash, key_backup FROM users WHERE name=?1", [&name], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
            .optional()
            .map_err(dberr)?
    };
    match row {
        Some((id, display, salt, hash, backup)) if !hash.is_empty() && db::hash_auth(&salt, &r.auth_key) == hash => {
            // with two-step sign-in, the password alone only asks for the code
            let (two_step, good) = {
                let c = s.db.lock().unwrap();
                let on = crate::twostep::is_on(&c, id);
                (on, !on || r.code.as_deref().map(|code| crate::twostep::verify(&c, id, code)).unwrap_or(false))
            };
            if two_step && r.code.as_deref().unwrap_or("").trim().is_empty() {
                return Ok(Json(json!({"two_step": true})));
            }
            if !good {
                {
                    let mut f = s.fails.lock().unwrap();
                    let e = f.entry(name).or_insert((0, db::now()));
                    e.0 += 1;
                }
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                return Err(ApiErr(StatusCode::UNAUTHORIZED, "that code doesn't match; use the newest code from your authenticator app, or a recovery code".into()));
            }
            s.fails.lock().unwrap().remove(&name);
            let token = db::random_token(32);
            s.db.lock().unwrap().execute("INSERT INTO sessions(token, user_id, created) VALUES(?1,?2,?3)", params![token, id, db::now()]).map_err(dberr)?;
            Ok(Json(json!({"token": token, "user": {"id": id, "name": name, "display": display}, "key_backup": backup, "addr": s.addr(&name)})))
        }
        _ => {
            {
                let mut f = s.fails.lock().unwrap();
                let e = f.entry(name).or_insert((0, db::now()));
                if db::now() - e.1 > 10 * 60_000 {
                    *e = (0, db::now());
                }
                e.0 += 1;
            }
            tokio::time::sleep(std::time::Duration::from_millis(400)).await;
            Err(ApiErr(StatusCode::UNAUTHORIZED, "wrong name or password".into()))
        }
    }
}

async fn logout(State(s): S, h: HeaderMap) -> R {
    let token = h.get(header::AUTHORIZATION).and_then(|v| v.to_str().ok()).and_then(|v| v.strip_prefix("Bearer ")).unwrap_or("").to_string();
    s.db.lock().unwrap().execute("DELETE FROM sessions WHERE token=?1", [token]).map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

async fn me(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    let (pubk, backup, about, banner, totp): (String, String, String, String, String) = c
        .query_row("SELECT identity_pub, key_backup, about, banner, totp FROM users WHERE id=?1", [u.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?)))
        .map_err(dberr)?;
    Ok(Json(json!({"user": u.json(), "addr": s.addr(&u.name), "identity_pub": pubk, "key_backup": backup, "about": about, "banner": banner,
                   "two_step": totp.starts_with("on:"), "recovery_left": crate::twostep::recovery_left(&c, u.id)})))
}

#[derive(Deserialize)]
struct UpdateMe {
    display: Option<String>,
    /// "" (online), "away", "dnd" (do not disturb) or "invisible"
    status: Option<String>,
    status_text: Option<String>,
    /// A few lines about yourself, shown on your profile card.
    about: Option<String>,
    /// Your profile banner: a colour (#rrggbb), a picture uploaded here (/files/...), or "" for none.
    banner: Option<String>,
    /// Your round profile picture: a picture uploaded here (/files/...), or "" for your initials.
    pic: Option<String>,
    /// Whether everyone on this host sees you in Friends → Online.
    listed: Option<bool>,
    /// Changing the password: new auth key and the identity key sealed with the new password.
    old_auth_key: Option<String>,
    auth_key: Option<String>,
    key_backup: Option<String>,
}

async fn update_me(State(s): S, h: HeaderMap, Json(r): Json<UpdateMe>) -> R {
    let u = s.auth(&h)?;
    if r.status.is_some() || r.status_text.is_some() {
        {
            let c = s.db.lock().unwrap();
            if let Some(st) = &r.status {
                if !["", "away", "dnd", "invisible"].contains(&st.as_str()) {
                    return Err(bad("status is online, away, dnd or invisible"));
                }
                c.execute("UPDATE users SET status=?1 WHERE id=?2", params![st, u.id]).map_err(dberr)?;
            }
            if let Some(t) = &r.status_text {
                c.execute("UPDATE users SET status_text=?1 WHERE id=?2", params![t.trim().chars().take(80).collect::<String>(), u.id]).map_err(dberr)?;
            }
        }
        s.push_presence(u.id);
    }
    let c = s.db.lock().unwrap();
    if let Some(d) = r.display.map(|d| d.trim().chars().take(40).collect::<String>()).filter(|d| !d.is_empty()) {
        c.execute("UPDATE users SET display=?1 WHERE id=?2", params![d, u.id]).map_err(dberr)?;
    }
    if let Some(l) = r.listed {
        c.execute("UPDATE users SET listed=?1 WHERE id=?2", params![l as i64, u.id]).map_err(dberr)?;
    }
    let mut new_pic: Option<String> = None;
    if let Some(a) = &r.about {
        c.execute("UPDATE users SET about=?1 WHERE id=?2", params![crate::social::clean_about(a), u.id]).map_err(dberr)?;
    }
    if let Some(b) = &r.banner {
        let b = crate::social::clean_banner(b).ok_or(bad("a banner is a colour like #3366ff or a picture you uploaded"))?;
        c.execute("UPDATE users SET banner=?1 WHERE id=?2", params![b, u.id]).map_err(dberr)?;
    }
    if let Some(p) = &r.pic {
        let p = crate::social::clean_banner(p).filter(|p| p.is_empty() || p.starts_with("/files/")).ok_or(bad("a profile picture is a picture you uploaded"))?;
        c.execute("UPDATE users SET pic=?1 WHERE id=?2", params![p, u.id]).map_err(dberr)?;
        new_pic = Some(p);
    }
    if let (Some(old), Some(new), Some(backup)) = (r.old_auth_key, r.auth_key, r.key_backup) {
        let (salt, hash): (String, String) = c.query_row("SELECT auth_salt, auth_hash FROM users WHERE id=?1", [u.id], |r| Ok((r.get(0)?, r.get(1)?))).map_err(dberr)?;
        if db::hash_auth(&salt, &old) != hash {
            return Err(ApiErr(StatusCode::UNAUTHORIZED, "the current password is wrong".into()));
        }
        let salt = db::random_token(16);
        c.execute("UPDATE users SET auth_salt=?1, auth_hash=?2, key_backup=?3 WHERE id=?4", params![salt, db::hash_auth(&salt, &new), backup, u.id]).map_err(dberr)?;
    }
    drop(c);
    if let Some(p) = new_pic {
        // everyone who shares a space with them, their friends and their own devices see it change
        let mut who = s.neighbours(u.id);
        who.push(u.id);
        s.push(&who, &json!({"t": "pic", "user": u.id, "pic": p}));
    }
    Ok(Json(json!({"ok": true})))
}

async fn full_state(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let (spaces, convs) = {
        let c = s.db.lock().unwrap();
        let mut st = c.prepare("SELECT space_id FROM members WHERE user_id=?1 ORDER BY joined").map_err(dberr)?;
        let ids: Vec<i64> = st.query_map([u.id], |r| r.get(0)).map_err(dberr)?.flatten().collect();
        let spaces: Vec<Value> = ids.iter().filter_map(|id| db::space_json(&c, *id, u.id)).collect();
        let mut st = c.prepare("SELECT conv_id FROM conv_local WHERE user_id=?1").map_err(dberr)?;
        let cids: Vec<String> = st.query_map([u.id], |r| r.get(0)).map_err(dberr)?.flatten().collect();
        let convs: Vec<Value> = cids.iter().filter_map(|id| db::conv_json(&c, id, u.id)).collect();
        (spaces, convs)
    };
    let mut online = vec![];
    for sp in &spaces {
        for m in sp["members"].as_array().into_iter().flatten() {
            let id = m["id"].as_i64().unwrap_or(0);
            if s.visible(id) && !online.contains(&id) {
                online.push(id);
            }
        }
    }
    let voice: HashMap<String, Vec<VoiceUser>> = {
        let v = s.voice.lock().unwrap();
        v.iter()
            .filter(|(room, _)| {
                if let Some(ch) = room.strip_prefix("ch:").and_then(|x| x.parse::<i64>().ok()) {
                    spaces.iter().any(|sp| sp["channels"].as_array().into_iter().flatten().any(|c| c["id"].as_i64() == Some(ch)))
                } else {
                    room.strip_prefix("conv:").map(|cv| convs.iter().any(|c| c["id"].as_str() == Some(cv))).unwrap_or(false)
                }
            })
            .map(|(k, v)| (k.clone(), v.clone()))
            .collect()
    };
    let (mutes, friends, blocks, about, banner, two_step, listed, pic) = {
        let c = s.db.lock().unwrap();
        let mut st = c.prepare("SELECT target FROM mutes WHERE user_id=?1").map_err(dberr)?;
        let m: Vec<String> = st.query_map([u.id], |r| r.get(0)).map_err(dberr)?.flatten().collect();
        drop(st);
        let (about, banner, totp, listed, pic): (String, String, String, i64, String) =
            c.query_row("SELECT about, banner, totp, listed, pic FROM users WHERE id=?1", [u.id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))).map_err(dberr)?;
        (m, crate::social::friends_json(&s, &c, u.id), crate::social::blocks_json(&c, u.id), about, banner, totp.starts_with("on:"), listed != 0, pic)
    };
    // friends who are online, though they share no space
    for f in friends.as_array().into_iter().flatten() {
        let id = f["id"].as_i64().unwrap_or(0);
        if f["state"] == "yes" && s.visible(id) && !online.contains(&id) {
            online.push(id);
        }
    }
    let (status, status_text) = s.status(u.id);
    let space_invites = crate::social::space_invites_json(&s.db.lock().unwrap(), u.id);
    Ok(Json(json!({"user": u.json(), "host_admin": crate::usage::is_admin(&u.name), "space_invites": space_invites, "addr": s.addr(&u.name), "spaces": spaces, "convs": convs, "online": online, "voice": voice,
                   "mutes": mutes, "status": status, "status_text": status_text, "friends": friends, "blocks": blocks,
                   "about": about, "banner": banner, "two_step": two_step, "listed": listed, "pic": pic})))
}

#[derive(Deserialize)]
struct LookupQ {
    addr: String,
}

/// Finds a person's public identity key, on this host or another one.
async fn lookup(State(s): S, h: HeaderMap, Query(q): Query<LookupQ>) -> R {
    s.auth(&h)?;
    let addr = normalize_addr(&q.addr, &s.cfg.host).ok_or(bad("addresses look like name or name@host"))?;
    let (name, host) = addr.split_once('@').unwrap();
    if host == s.cfg.host {
        let c = s.db.lock().unwrap();
        let (display, pubk): (String, String) =
            c.query_row("SELECT display, identity_pub FROM users WHERE name=?1", [name], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or(ApiErr(StatusCode::NOT_FOUND, format!("nobody called {name} here")))?;
        return Ok(Json(json!({"addr": addr, "display": display, "identity_pub": pubk})));
    }
    let url = format!("{}/fed/user/{}", host_url(host), name);
    let v: Value = s.http.get(&url).send().await.map_err(|e| ApiErr(StatusCode::BAD_GATEWAY, format!("could not reach {host}: {e}")))?.json().await.map_err(|_| ApiErr(StatusCode::NOT_FOUND, format!("nobody called {name} on {host}")))?;
    if v["identity_pub"].as_str().unwrap_or("").is_empty() {
        return Err(ApiErr(StatusCode::NOT_FOUND, format!("nobody called {name} on {host}")));
    }
    Ok(Json(json!({"addr": addr, "display": v["display"], "identity_pub": v["identity_pub"]})))
}

// ---------- spaces & channels ----------

#[derive(Deserialize)]
struct NameReq {
    name: String,
}

pub(crate) fn clean_name(n: &str, max: usize) -> Result<String, ApiErr> {
    let n: String = n.trim().chars().take(max).collect();
    if n.is_empty() {
        Err(bad("a name is needed"))
    } else {
        Ok(n)
    }
}

async fn create_space(State(s): S, h: HeaderMap, Json(r): Json<NameReq>) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(ApiErr(StatusCode::FORBIDDEN, "bots join spaces; they don't make them".into()));
    }
    let name = clean_name(&r.name, 60)?;
    let c = s.db.lock().unwrap();
    let now = db::now();
    c.execute("INSERT INTO spaces(name, owner_id, invite, created) VALUES(?1,?2,?3,?4)", params![name, u.id, db::random_token(6), now]).map_err(dberr)?;
    let id = c.last_insert_rowid();
    c.execute("INSERT INTO members(space_id, user_id, role, joined) VALUES(?1,?2,'owner',?3)", params![id, u.id, now]).map_err(dberr)?;
    c.execute("INSERT INTO channels(space_id, name, kind, position) VALUES(?1,'Talk','category',0)", [id]).map_err(dberr)?;
    let cat = c.last_insert_rowid();
    c.execute("INSERT INTO channels(space_id, parent_id, name, kind, position) VALUES(?1,?2,'lobby','text',0)", params![id, cat]).map_err(dberr)?;
    c.execute("INSERT INTO channels(space_id, parent_id, name, kind, position) VALUES(?1,?2,'Hangout','voice',1)", params![id, cat]).map_err(dberr)?;
    c.execute(
        "INSERT INTO wiki(space_id, slug, title, body, position, updated_by, updated) VALUES(?1,'welcome','Welcome',?2,0,?3,?4)",
        params![id, format!("# Welcome to {name}\n\nUse these notes for rules, guides and answers that should not get lost in chat.\n\nTo learn how comms works, open **How to use comms** at the top of this list.\n"), u.id, now],
    )
    .map_err(dberr)?;
    Ok(Json(db::space_json(&c, id, u.id).unwrap_or_default()))
}

#[derive(Deserialize)]
struct JoinReq {
    code: String,
}

async fn join_space(State(s): S, h: HeaderMap, Json(r): Json<JoinReq>) -> R {
    let u = s.auth(&h)?;
    let code = r.code.trim().rsplit('/').next().unwrap_or("").to_string();
    let (space, audience) = {
        let c = s.db.lock().unwrap();
        let id = crate::moderation::use_code(&c, &code)?;
        if c.query_row("SELECT 1 FROM bans WHERE space_id=?1 AND user_id=?2", params![id, u.id], |_| Ok(())).is_ok() {
            return Err(ApiErr(StatusCode::FORBIDDEN, "you are banned from this space".into()));
        }
        let n = c.execute("INSERT OR IGNORE INTO members(space_id, user_id, role, joined) VALUES(?1,?2,'member',?3)", params![id, u.id, db::now()]).map_err(dberr)?;
        if n == 1 {
            crate::moderation::count_use(&c, &code);
            crate::moderation::log_with(&c, id, u.id, "join", Some(u.id), &code);
        }
        (db::space_json(&c, id, u.id).unwrap_or_default(), db::space_members(&c, id))
    };
    s.push(&audience, &json!({"t": "space_changed", "space": space["id"]}));
    // The people already there learn the newcomer is online, and the newcomer learns who is.
    s.push_presence(u.id);
    for m in audience.iter().filter(|m| **m != u.id) {
        if s.visible(*m) {
            let (status, text) = s.status(*m);
            s.push(&[u.id], &json!({"t": "presence", "user": m, "online": true, "status": status, "status_text": text}));
        }
    }
    Ok(Json(space))
}

fn need_role(s: &AppState, space: i64, user: i64, admin: bool) -> Result<String, ApiErr> {
    let c = s.db.lock().unwrap();
    let role = db::role(&c, space, user).ok_or_else(not_found)?;
    if admin && db::rank(&role) < 2 {
        return Err(forbidden());
    }
    Ok(role)
}

/// This person's permissions in a space, if they have this one.
pub(crate) fn need(s: &AppState, space: i64, user: i64, perm: &str) -> Result<crate::perms::Ctx, ApiErr> {
    let px = crate::perms::Ctx::load(&s.db.lock().unwrap(), space);
    if px.base(user).is_none() {
        return Err(not_found());
    }
    if !perm.is_empty() && !px.can(user, perm) {
        return Err(forbidden());
    }
    Ok(px)
}

/// A channel this person sees, with the space's permissions; and this permission there.
pub(crate) fn need_in(s: &AppState, channel: i64, user: i64, perm: &str) -> Result<(i64, String, crate::perms::Ctx), ApiErr> {
    let c = s.db.lock().unwrap();
    let (space, kind) = db::channel_space(&c, channel).ok_or_else(not_found)?;
    let px = crate::perms::Ctx::load(&c, space);
    if !px.sees(user, channel) {
        return Err(not_found());
    }
    if !perm.is_empty() && perm != "view" && !px.can_in(user, channel, perm) {
        return Err(forbidden());
    }
    Ok((space, kind, px))
}

pub(crate) fn space_changed(s: &AppState, space: i64) {
    let members = db::space_members(&s.db.lock().unwrap(), space);
    s.push(&members, &json!({"t": "space_changed", "space": space}));
}

async fn get_space(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    db::space_json(&c, id, u.id).map(Json).ok_or_else(not_found)
}

async fn rename_space(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<NameReq>) -> R {
    let u = s.auth(&h)?;
    need_role(&s, id, u.id, true)?;
    let name = clean_name(&r.name, 60)?;
    s.db.lock().unwrap().execute("UPDATE spaces SET name=?1 WHERE id=?2", params![name, id]).map_err(dberr)?;
    crate::moderation::log(&s, id, u.id, "space_rename", None, &name);
    space_changed(&s, id);
    Ok(Json(json!({"ok": true})))
}

async fn delete_space(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    if need_role(&s, id, u.id, true)? != "owner" {
        return Err(forbidden());
    }
    let members = db::space_members(&s.db.lock().unwrap(), id);
    s.db.lock().unwrap().execute("DELETE FROM spaces WHERE id=?1", [id]).map_err(dberr)?;
    s.push(&members, &json!({"t": "space_removed", "space": id}));
    Ok(Json(json!({"ok": true})))
}

async fn leave_space(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    if need_role(&s, id, u.id, false)? == "owner" {
        return Err(bad("the owner cannot leave; delete the group instead"));
    }
    s.db.lock().unwrap().execute("DELETE FROM members WHERE space_id=?1 AND user_id=?2", params![id, u.id]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "space_removed", "space": id}));
    space_changed(&s, id);
    Ok(Json(json!({"ok": true})))
}

async fn new_invite(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "invite")?;
    let code = db::random_token(6);
    s.db.lock().unwrap().execute("UPDATE spaces SET invite=?1 WHERE id=?2", params![code, id]).map_err(dberr)?;
    crate::moderation::log(&s, id, u.id, "invite_reset", None, "");
    Ok(Json(json!({"invite": code})))
}

#[derive(Deserialize)]
struct RoleReq {
    role: String,
}

/// The owner names admins and moderators; admins name moderators. Nobody changes their own role
/// or the role of someone at their level or above.
async fn set_role(State(s): S, h: HeaderMap, Path((id, uid)): Path<(i64, i64)>, Json(r): Json<RoleReq>) -> R {
    let u = s.auth(&h)?;
    let mine = db::rank(&need_role(&s, id, u.id, true)?);
    let theirs = db::rank(&need_role(&s, id, uid, false)?);
    let new = db::rank(&r.role);
    if uid == u.id || !["admin", "moderator", "member"].contains(&r.role.as_str()) || theirs >= mine || new >= mine {
        return Err(forbidden());
    }
    s.db.lock().unwrap().execute("UPDATE members SET role=?1 WHERE space_id=?2 AND user_id=?3 AND role!='owner'", params![r.role, id, uid]).map_err(dberr)?;
    crate::moderation::log(&s, id, u.id, "role", Some(uid), &r.role);
    space_changed(&s, id);
    Ok(Json(json!({"ok": true})))
}

async fn kick(State(s): S, h: HeaderMap, Path((id, uid)): Path<(i64, i64)>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, id, u.id, "kick")?;
    if px.base(uid).is_none() {
        return Err(not_found());
    }
    if uid == u.id || px.level(uid) >= px.level(u.id) {
        return Err(forbidden());
    }
    s.db.lock().unwrap().execute("DELETE FROM members WHERE space_id=?1 AND user_id=?2", params![id, uid]).map_err(dberr)?;
    crate::moderation::log(&s, id, u.id, "kick", Some(uid), "");
    crate::moderation::kick_from_calls(&s, id, uid);
    s.push(&[uid], &json!({"t": "space_removed", "space": id}));
    space_changed(&s, id);
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct BanReq {
    user_id: i64,
    reason: Option<String>,
}

/// Moderators and up can ban people below them: they leave the space and can't rejoin with a code.
async fn ban(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<BanReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, id, u.id, "ban")?;
    if r.user_id == u.id || (px.base(r.user_id).is_some() && px.level(r.user_id) >= px.level(u.id)) {
        return Err(forbidden());
    }
    {
        let c = s.db.lock().unwrap();
        c.query_row("SELECT 1 FROM users WHERE id=?1", [r.user_id], |_| Ok(())).map_err(|_| not_found())?;
        c.execute(
            "INSERT OR REPLACE INTO bans(space_id, user_id, by_id, reason, created) VALUES(?1,?2,?3,?4,?5)",
            params![id, r.user_id, u.id, r.reason.unwrap_or_default().trim().chars().take(200).collect::<String>(), db::now()],
        )
        .map_err(dberr)?;
        c.execute("DELETE FROM members WHERE space_id=?1 AND user_id=?2", params![id, r.user_id]).map_err(dberr)?;
        let reason: String = c.query_row("SELECT reason FROM bans WHERE space_id=?1 AND user_id=?2", params![id, r.user_id], |r| r.get(0)).unwrap_or_default();
        crate::moderation::log_with(&c, id, u.id, "ban", Some(r.user_id), &reason);
    }
    crate::moderation::kick_from_calls(&s, id, r.user_id);
    s.push(&[r.user_id], &json!({"t": "space_removed", "space": id}));
    space_changed(&s, id);
    Ok(Json(json!({"ok": true})))
}

async fn unban(State(s): S, h: HeaderMap, Path((id, uid)): Path<(i64, i64)>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "ban")?;
    s.db.lock().unwrap().execute("DELETE FROM bans WHERE space_id=?1 AND user_id=?2", params![id, uid]).map_err(dberr)?;
    crate::moderation::log(&s, id, u.id, "unban", Some(uid), "");
    Ok(Json(json!({"ok": true})))
}

async fn list_bans(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "ban")?;
    let c = s.db.lock().unwrap();
    let mut st = c
        .prepare("SELECT b.user_id, u.name, u.display, b.reason, b.created, bu.display FROM bans b JOIN users u ON u.id=b.user_id LEFT JOIN users bu ON bu.id=b.by_id WHERE b.space_id=?1 ORDER BY b.created DESC")
        .map_err(dberr)?;
    let bans: Vec<Value> = st
        .query_map([id], |r| {
            Ok(json!({"user_id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "display": r.get::<_, String>(2)?, "reason": r.get::<_, String>(3)?,
                      "created": r.get::<_, i64>(4)?, "by": r.get::<_, Option<String>>(5)?}))
        })
        .map_err(dberr)?
        .flatten()
        .collect();
    Ok(Json(json!({"bans": bans})))
}

#[derive(Deserialize)]
struct ChannelReq {
    name: Option<String>,
    kind: Option<String>,
    topic: Option<String>,
    parent_id: Option<i64>,
    position: Option<i64>,
    /// PATCH: set true to move the channel to the top level.
    top_level: Option<bool>,
    /// A forum's tags.
    tags: Option<Vec<String>>,
    /// Slow mode: seconds between two messages of one person (0 = off).
    slow: Option<i64>,
    /// The most people a voice or stage channel takes (0 = no limit).
    user_limit: Option<i64>,
}

/// A forum's tags: short, unique, at most 20.
fn clean_tags(list: &[String]) -> Vec<String> {
    let mut out: Vec<String> = vec![];
    for t in list {
        let t: String = t.trim().chars().filter(|c| !c.is_control()).take(24).collect();
        if !t.is_empty() && !out.iter().any(|x| x.eq_ignore_ascii_case(&t)) {
            out.push(t);
        }
    }
    out.truncate(20);
    out
}

fn check_parent(c: &Connection, space: i64, parent: Option<i64>, me: Option<i64>) -> Result<(), ApiErr> {
    let mut p = parent;
    let mut depth = 0;
    while let Some(id) = p {
        if Some(id) == me {
            return Err(bad("a room cannot go inside itself"));
        }
        let (sp, next): (i64, Option<i64>) = c.query_row("SELECT space_id, parent_id FROM channels WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
        if sp != space {
            return Err(bad("that room is in another group"));
        }
        depth += 1;
        if depth > 6 {
            return Err(bad("rooms nest at most 6 deep"));
        }
        p = next;
    }
    Ok(())
}

async fn create_channel(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<ChannelReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "manage_channels")?;
    let kind = r.kind.clone().unwrap_or("text".into());
    if !["text", "voice", "category", "forum", "stage"].contains(&kind.as_str()) {
        return Err(bad("rooms are text, forum, voice, stage or category"));
    }
    let tags = clean_tags(r.tags.as_deref().unwrap_or(&[]));
    let name = clean_name(&r.name.unwrap_or_default(), 60)?;
    let new_id = {
        let c = s.db.lock().unwrap();
        check_parent(&c, id, r.parent_id, None)?;
        let pos: i64 = c.query_row("SELECT COALESCE(MAX(position),-1)+1 FROM channels WHERE space_id=?1 AND parent_id IS ?2", params![id, r.parent_id], |r| r.get(0)).map_err(dberr)?;
        c.execute("INSERT INTO channels(space_id, parent_id, name, kind, topic, position, tags) VALUES(?1,?2,?3,?4,?5,?6,?7)", params![id, r.parent_id, name, kind, r.topic.unwrap_or_default(), pos, serde_json::to_string(&tags).unwrap()]).map_err(dberr)?;
        let nid = c.last_insert_rowid();
        if let Some(sl) = r.slow {
            c.execute("UPDATE channels SET slow=?1 WHERE id=?2", params![sl.clamp(0, 6 * 3600), nid]).map_err(dberr)?;
        }
        if let Some(l) = r.user_limit {
            c.execute("UPDATE channels SET user_limit=?1 WHERE id=?2", params![l.clamp(0, 99), nid]).map_err(dberr)?;
        }
        crate::moderation::log_with(&c, id, u.id, "channel_create", None, &format!("{kind} {name}"));
        nid
    };
    space_changed(&s, id);
    Ok(Json(json!({"ok": true, "id": new_id})))
}

async fn update_channel(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<ChannelReq>) -> R {
    let u = s.auth(&h)?;
    let (space, _) = db::channel_space(&s.db.lock().unwrap(), id).ok_or_else(not_found)?;
    need(&s, space, u.id, "manage_channels")?;
    let edited = r.name.is_some() || r.topic.is_some() || r.tags.is_some();
    {
        let c = s.db.lock().unwrap();
        if let Some(t) = &r.tags {
            c.execute("UPDATE channels SET tags=?1 WHERE id=?2", params![serde_json::to_string(&clean_tags(t)).unwrap(), id]).map_err(dberr)?;
        }
        if let Some(n) = r.name {
            c.execute("UPDATE channels SET name=?1 WHERE id=?2", params![clean_name(&n, 60)?, id]).map_err(dberr)?;
        }
        if let Some(t) = r.topic {
            c.execute("UPDATE channels SET topic=?1 WHERE id=?2", params![t.chars().take(300).collect::<String>(), id]).map_err(dberr)?;
        }
        if r.top_level == Some(true) {
            c.execute("UPDATE channels SET parent_id=NULL WHERE id=?1", [id]).map_err(dberr)?;
        } else if let Some(p) = r.parent_id {
            check_parent(&c, space, Some(p), Some(id))?;
            c.execute("UPDATE channels SET parent_id=?1 WHERE id=?2", params![p, id]).map_err(dberr)?;
        }
        if let Some(p) = r.position {
            c.execute("UPDATE channels SET position=?1 WHERE id=?2", params![p, id]).map_err(dberr)?;
        }
        let name: String = c.query_row("SELECT name FROM channels WHERE id=?1", [id], |r| r.get(0)).unwrap_or_default();
        if let Some(sl) = r.slow {
            let sl = sl.clamp(0, 6 * 3600);
            c.execute("UPDATE channels SET slow=?1 WHERE id=?2", params![sl, id]).map_err(dberr)?;
            crate::moderation::log_with(&c, space, u.id, "slow_mode", None, &format!("#{name}: {}", if sl == 0 { "off".to_string() } else { crate::moderation::human_seconds(sl) }));
        }
        if let Some(l) = r.user_limit {
            c.execute("UPDATE channels SET user_limit=?1 WHERE id=?2", params![l.clamp(0, 99), id]).map_err(dberr)?;
        }
        if edited {
            crate::moderation::log_with(&c, space, u.id, "channel_edit", None, &format!("#{name}"));
        }
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

async fn delete_channel(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, _) = db::channel_space(&s.db.lock().unwrap(), id).ok_or_else(not_found)?;
    need(&s, space, u.id, "manage_channels")?;
    {
        let c = s.db.lock().unwrap();
        let name: String = c.query_row("SELECT name FROM channels WHERE id=?1", [id], |r| r.get(0)).unwrap_or_default();
        crate::moderation::log_with(&c, space, u.id, "channel_delete", None, &format!("#{name}"));
        c.execute("DELETE FROM channels WHERE id=?1", [id]).map_err(dberr)?;
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

// ---------- messages & threads ----------

#[derive(Deserialize)]
struct ListQ {
    before: Option<i64>,
    /// Messages around this one (for jumping to a search result or a pin).
    around: Option<i64>,
    thread: Option<i64>,
    limit: Option<i64>,
    /// Only messages with files, threads included (the Shelf).
    files: Option<bool>,
}

async fn list_messages(State(s): S, h: HeaderMap, Path(id): Path<i64>, Query(q): Query<ListQ>) -> R {
    let u = s.auth(&h)?;
    need_in(&s, id, u.id, "view")?;
    let c = s.db.lock().unwrap();
    let limit = q.limit.unwrap_or(60).clamp(1, 200);
    let base = db::MSG_SELECT;
    if let Some(at) = q.around {
        let mut st = c.prepare(&format!("{base} WHERE m.channel_id=?1 AND m.thread_root IS NULL AND m.id < ?2 ORDER BY m.id DESC LIMIT 30")).map_err(dberr)?;
        let mut before: Vec<Value> = st.query_map(params![id, at], db::row_message).map_err(dberr)?.flatten().collect();
        before.reverse();
        let mut st = c.prepare(&format!("{base} WHERE m.channel_id=?1 AND m.thread_root IS NULL AND m.id >= ?2 ORDER BY m.id LIMIT 301")).map_err(dberr)?;
        let mut after: Vec<Value> = st.query_map(params![id, at], db::row_message).map_err(dberr)?.flatten().collect();
        let more_after = after.len() > 300;
        after.truncate(300);
        let more_before = before.len() == 30;
        before.extend(after);
        db::enrich(&c, &mut before);
        return Ok(Json(json!({"messages": before, "more_after": more_after, "more_before": more_before})));
    }
    if q.files == Some(true) {
        let mut st = c.prepare(&format!("{base} WHERE m.channel_id=?1 AND m.files != '[]' AND m.id < ?2 ORDER BY m.id DESC LIMIT ?3")).map_err(dberr)?;
        let mut out: Vec<Value> = st.query_map(params![id, q.before.unwrap_or(i64::MAX), limit], db::row_message).map_err(dberr)?.flatten().collect();
        let more_before = out.len() as i64 == limit;
        db::enrich(&c, &mut out);
        return Ok(Json(json!({"messages": out, "more_before": more_before})));
    }
    let mut out: Vec<Value> = if let Some(root) = q.thread {
        let mut st = c.prepare(&format!("{base} WHERE m.channel_id=?1 AND (m.id=?2 OR m.thread_root=?2) ORDER BY m.id")).map_err(dberr)?;
        let v = st.query_map(params![id, root], db::row_message).map_err(dberr)?.flatten().collect();
        v
    } else {
        let mut st = c.prepare(&format!("{base} WHERE m.channel_id=?1 AND m.thread_root IS NULL AND m.id < ?2 ORDER BY m.id DESC LIMIT ?3")).map_err(dberr)?;
        let v: Vec<Value> = st.query_map(params![id, q.before.unwrap_or(i64::MAX), limit], db::row_message).map_err(dberr)?.flatten().collect();
        v
    };
    let more_before = q.thread.is_none() && out.len() as i64 == limit;
    if q.thread.is_none() {
        out.reverse();
    }
    db::enrich(&c, &mut out);
    Ok(Json(json!({"messages": out, "more_before": more_before})))
}

#[derive(Deserialize, Default)]
pub(crate) struct PostReq {
    #[serde(default)]
    pub body: String,
    pub thread_root: Option<i64>,
    pub reply_to: Option<i64>,
    #[serde(default)]
    pub files: Vec<Value>,
    /// A forum post's title and tags.
    pub title: Option<String>,
    pub tags: Option<Vec<String>>,
    /// A forwarded message: where it came from ({"from": name, "where": "#channel · space", "created": ms}).
    pub fwd: Option<Value>,
    /// A sticker of the space, sent as a message of its own.
    pub sticker: Option<i64>,
}

/// What a forwarded message says about where it came from: three short fields, nothing else.
fn clean_fwd(v: &Value) -> Option<String> {
    let t = |k: &str, n: usize| v[k].as_str().map(|x| x.chars().filter(|c| !c.is_control()).take(n).collect::<String>()).unwrap_or_default();
    let from = t("from", 60);
    if from.is_empty() {
        return None;
    }
    Some(json!({"from": from, "where": t("where", 120), "created": v["created"].as_i64().unwrap_or(0)}).to_string())
}

async fn post_message(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<PostReq>) -> R {
    let u = s.auth(&h)?;
    Ok(Json(create_message(&s, &u, id, r, "")?))
}

/// "/roll 2d6+1 for initiative" -> "🎲 rolled 2d6+1: 3 + 5 + 1 = 9 — for initiative"
pub(crate) fn roll(body: &str) -> Option<String> {
    use rand::Rng;
    let rest = body.strip_prefix("/roll")?;
    if !(rest.is_empty() || rest.starts_with(' ')) {
        return None;
    }
    let rest = rest.trim();
    let (dice, note) = match rest.split_once(char::is_whitespace) {
        Some((d, n)) => (d.to_lowercase(), n.trim().to_string()),
        None => (rest.to_lowercase(), String::new()),
    };
    let dice = if dice.is_empty() { "1d20".to_string() } else { dice };
    let re = |d: &str| -> Option<(u32, u32, i64)> {
        let (n, rest) = d.split_once('d')?;
        let n: u32 = if n.is_empty() { 1 } else { n.parse().ok()? };
        let (m, k) = match rest.find(['+', '-']) {
            Some(i) => (&rest[..i], rest[i..].parse::<i64>().ok()?),
            None => (rest, 0),
        };
        let m: u32 = m.parse().ok()?;
        ((1..=50).contains(&n) && (2..=1000).contains(&m) && k.abs() <= 1000).then_some((n, m, k))
    };
    let Some((n, m, k)) = re(&dice) else {
        return Some(format!("🎲 couldn't roll \"{}\": write it like 1d20, 2d6 or 3d8+2", dice.chars().take(20).collect::<String>()));
    };
    let mut rng = rand::thread_rng();
    let rolls: Vec<i64> = (0..n).map(|_| rng.gen_range(1..=m) as i64).collect();
    let total: i64 = rolls.iter().sum::<i64>() + k;
    let shown = format!("{n}d{m}{}", if k > 0 { format!("+{k}") } else if k < 0 { k.to_string() } else { String::new() });
    let mut parts: Vec<String> = rolls.iter().map(|r| r.to_string()).collect();
    if k != 0 {
        parts.push(if k > 0 { k.to_string() } else { format!("({k})") });
    }
    let sum = if parts.len() > 1 { format!("{} = **{total}**", parts.join(" + ")) } else { format!("**{total}**") };
    Some(format!("🎲 rolled {shown}: {sum}{}", if note.is_empty() { String::new() } else { format!(" — {}", note.chars().take(200).collect::<String>()) }))
}

/// Posts a message for a person, a bot or a webhook (as_name: the name a webhook posts under).
pub(crate) fn create_message(s: &AppState, u: &User, id: i64, r: PostReq, as_name: &str) -> Result<Value, ApiErr> {
    // a sticker becomes the message's one picture
    if let Some(st) = r.sticker {
        let (space_id, _, _) = need_in(s, id, u.id, "send")?;
        let f = crate::extras::sticker_file(s, space_id, st)?;
        return create_message(s, u, id, PostReq { files: vec![f], sticker: None, ..r }, as_name);
    }
    let mut body: String = r.body.chars().take(8000).collect();
    if body.trim().is_empty() && r.files.is_empty() && r.sticker.is_none() {
        return Err(bad("empty message"));
    }
    if let Some(rolled) = roll(body.trim()) {
        body = rolled;
    }
    let (space_id, kind, px) = need_in(s, id, u.id, "send")?;
    crate::moderation::check_post(s, u, id, space_id, &body, &px, false)?;
    if !r.files.is_empty() && !px.can_in(u.id, id, "attach") {
        return Err(ApiErr(StatusCode::FORBIDDEN, "you can't attach files here".into()));
    }
    let lower = body.to_lowercase();
    if (lower.contains("@everyone") || lower.contains("@here")) && !px.can_in(u.id, id, "mention_everyone") {
        return Err(ApiErr(StatusCode::FORBIDDEN, "you can't mention @everyone here".into()));
    }
    if kind != "text" && kind != "forum" {
        return Err(bad("messages go in chat rooms"));
    }
    let (msg, audience) = {
        let c = s.db.lock().unwrap();
        let (mut title, mut tags) = (String::new(), vec![]);
        if kind == "forum" && r.thread_root.is_none() {
            title = r.title.as_deref().unwrap_or("").trim().chars().filter(|c| !c.is_control()).take(120).collect();
            if title.is_empty() {
                return Err(bad("a forum post needs a title"));
            }
            let allowed: Vec<String> = c.query_row("SELECT tags FROM channels WHERE id=?1", [id], |r| r.get::<_, String>(0)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
            tags = r.tags.unwrap_or_default().into_iter().filter(|t| allowed.contains(t)).collect();
            tags.dedup();
            tags.truncate(5);
        }
        if let Some(root) = r.thread_root {
            let ok: bool = c.query_row("SELECT 1 FROM messages WHERE id=?1 AND channel_id=?2 AND thread_root IS NULL", params![root, id], |_| Ok(true)).optional().map_err(dberr)?.unwrap_or(false);
            if !ok {
                return Err(bad("that thread is gone"));
            }
        }
        let reply_to = match r.reply_to {
            Some(rid) => c.query_row("SELECT id FROM messages WHERE id=?1 AND channel_id=?2", params![rid, id], |r| r.get::<_, i64>(0)).optional().map_err(dberr)?,
            None => None,
        };
        // A file's type tells the app to show a player or a picture. Some apps send none (files dropped
        // into the desktop app arrive without one), so the host fills it in from the name.
        let files: Vec<Value> = r
            .files
            .iter()
            .take(10)
            .map(|f| {
                let mut f = f.clone();
                let blank = f["type"].as_str().map(|t| t.is_empty() || t == "application/octet-stream").unwrap_or(true);
                if blank && f.is_object() {
                    if let Some(name) = f["name"].as_str() {
                        if let Some(m) = mime_guess::from_path(name).first() {
                            f["type"] = json!(m.essence_str());
                        }
                    }
                }
                f
            })
            .collect();
        let files = serde_json::to_string(&files).unwrap();
        let as_name: String = as_name.trim().chars().filter(|c| !c.is_control()).take(40).collect();
        let fwd = r.fwd.as_ref().and_then(clean_fwd).unwrap_or_default();
        c.execute(
            "INSERT INTO messages(channel_id, thread_root, author_id, body, files, created, reply_to, title, tags, as_name, fwd) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11)",
            params![id, r.thread_root, u.id, body, files, db::now(), reply_to, title, serde_json::to_string(&tags).unwrap(), as_name, fwd],
        )
        .map_err(dberr)?;
        let mid = c.last_insert_rowid();
        // Writing in a channel means you have read it.
        if r.thread_root.is_none() {
            c.execute("INSERT INTO channel_read(user_id, channel_id, last_read) VALUES(?1,?2,?3) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read=MAX(last_read, excluded.last_read)", params![u.id, id, mid]).map_err(dberr)?;
        }
        (db::message_json(&c, mid).unwrap_or_default(), px.viewers(id))
    };
    s.push(&audience, &json!({"t": "message", "message": msg}));
    crate::alerts::for_message(s, &msg, &audience);
    if let Some(root) = r.thread_root {
        let rm = db::message_json(&s.db.lock().unwrap(), root);
        if let Some(rm) = rm {
            s.push(&audience, &json!({"t": "message_changed", "message": rm}));
        }
    }
    Ok(msg)
}

#[derive(Deserialize)]
struct EditReq {
    body: Option<String>,
    title: Option<String>,
    tags: Option<Vec<String>>,
}

async fn edit_message(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<EditReq>) -> R {
    let u = s.auth(&h)?;
    let (author, channel): (i64, i64) = s.db.lock().unwrap().query_row("SELECT author_id, channel_id FROM messages WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (space_id, kind, px) = need_in(&s, channel, u.id, "view")?;
    if author != u.id {
        return Err(forbidden());
    }
    if let Some(b) = &r.body {
        crate::moderation::check_post(&s, &u, channel, space_id, b, &px, true)?;
    }
    let msg = {
        let c = s.db.lock().unwrap();
        if let Some(b) = &r.body {
            c.execute("UPDATE messages SET body=?1, edited=?2 WHERE id=?3", params![b.chars().take(8000).collect::<String>(), db::now(), id]).map_err(dberr)?;
        }
        if kind == "forum" {
            if let Some(t) = &r.title {
                let t: String = t.trim().chars().filter(|c| !c.is_control()).take(120).collect();
                if !t.is_empty() {
                    c.execute("UPDATE messages SET title=?1, edited=?2 WHERE id=?3 AND thread_root IS NULL", params![t, db::now(), id]).map_err(dberr)?;
                }
            }
            if let Some(tags) = &r.tags {
                let allowed: Vec<String> = c.query_row("SELECT tags FROM channels WHERE id=?1", [channel], |r| r.get::<_, String>(0)).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default();
                let mut t: Vec<String> = tags.iter().filter(|t| allowed.contains(t)).cloned().collect();
                t.dedup();
                t.truncate(5);
                c.execute("UPDATE messages SET tags=?1 WHERE id=?2 AND thread_root IS NULL", params![serde_json::to_string(&t).unwrap(), id]).map_err(dberr)?;
            }
        }
        db::message_json(&c, id).unwrap_or_default()
    };
    s.push(&px.viewers(channel), &json!({"t": "message_changed", "message": msg}));
    Ok(Json(msg))
}

async fn delete_message(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (author, channel, root): (i64, i64, Option<i64>) =
        s.db.lock().unwrap().query_row("SELECT author_id, channel_id, thread_root FROM messages WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (_, _, px) = need_in(&s, channel, u.id, "view")?;
    if author != u.id && !px.can_in(u.id, channel, "manage_messages") {
        return Err(forbidden());
    }
    let members = px.viewers(channel);
    if author != u.id {
        let c = s.db.lock().unwrap();
        let body: String = c.query_row("SELECT body FROM messages WHERE id=?1", [id], |r| r.get(0)).unwrap_or_default();
        crate::moderation::log_with(&c, px.space, u.id, "delete_message", Some(author), &body.chars().take(200).collect::<String>());
    }
    s.db.lock().unwrap().execute("DELETE FROM messages WHERE id=?1", [id]).map_err(dberr)?;
    s.push(&members, &json!({"t": "message_deleted", "id": id, "channel_id": channel, "thread_root": root}));
    if let Some(root) = root {
        if let Some(rm) = db::message_json(&s.db.lock().unwrap(), root) {
            s.push(&members, &json!({"t": "message_changed", "message": rm}));
        }
    }
    Ok(Json(json!({"ok": true})))
}

/// The channel of a message this person may see there, with the space's permissions.
pub(crate) fn message_place(s: &AppState, msg: i64, user: i64) -> Result<(i64, crate::perms::Ctx), ApiErr> {
    let channel: i64 = s.db.lock().unwrap().query_row("SELECT channel_id FROM messages WHERE id=?1", [msg], |r| r.get(0)).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (_, _, px) = need_in(s, channel, user, "view")?;
    Ok((channel, px))
}

async fn get_message(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    message_place(&s, id, u.id)?;
    Ok(Json(db::message_json(&s.db.lock().unwrap(), id).ok_or_else(not_found)?))
}

#[derive(Deserialize)]
struct ReactReq {
    emoji: String,
}

/// Adds the reaction, or takes it away if this person already gave it. A reaction is one emoji,
/// or one of the space's own emojis written as :name:.
async fn react(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<ReactReq>) -> R {
    let u = s.auth(&h)?;
    let emoji = r.emoji.trim().to_string();
    let (channel, px) = message_place(&s, id, u.id)?;
    if !px.can_in(u.id, channel, "react") {
        return Err(forbidden());
    }
    let custom = emoji.len() > 2 && emoji.starts_with(':') && emoji.ends_with(':') && {
        let name = &emoji[1..emoji.len() - 1];
        s.db.lock().unwrap().query_row("SELECT 1 FROM emojis WHERE space_id=?1 AND name=?2", params![px.space, name], |_| Ok(())).is_ok()
    };
    if !custom && (emoji.is_empty() || emoji.chars().count() > 8 || emoji.chars().any(|c| c.is_control() || c.is_ascii_alphanumeric() || c == ' ')) {
        return Err(bad("a reaction is one emoji"));
    }
    let msg = {
        let c = s.db.lock().unwrap();
        let removed = c.execute("DELETE FROM reactions WHERE message_id=?1 AND user_id=?2 AND emoji=?3", params![id, u.id, emoji]).map_err(dberr)?;
        if removed == 0 {
            let kinds: i64 = c.query_row("SELECT COUNT(DISTINCT emoji) FROM reactions WHERE message_id=?1", [id], |r| r.get(0)).map_err(dberr)?;
            let have: bool = c.query_row("SELECT 1 FROM reactions WHERE message_id=?1 AND emoji=?2", params![id, emoji], |_| Ok(true)).optional().map_err(dberr)?.unwrap_or(false);
            if kinds >= 20 && !have {
                return Err(bad("this message has 20 kinds of reactions already"));
            }
            c.execute("INSERT INTO reactions(message_id, user_id, emoji, created) VALUES(?1,?2,?3,?4)", params![id, u.id, emoji, db::now()]).map_err(dberr)?;
        }
        db::message_json(&c, id).unwrap_or_default()
    };
    s.push(&px.viewers(channel), &json!({"t": "message_changed", "message": msg}));
    Ok(Json(msg))
}

#[derive(Deserialize)]
struct PinReq {
    pinned: bool,
}

/// People who may pin (moderators and up, unless the roles say otherwise) pin messages to the top of a channel.
async fn pin_message(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<PinReq>) -> R {
    let u = s.auth(&h)?;
    let (channel, px) = message_place(&s, id, u.id)?;
    if !px.can_in(u.id, channel, "pin") {
        return Err(forbidden());
    }
    let msg = {
        let c = s.db.lock().unwrap();
        if r.pinned {
            let n: i64 = c.query_row("SELECT COUNT(*) FROM messages WHERE channel_id=?1 AND pinned_at IS NOT NULL", [channel], |r| r.get(0)).map_err(dberr)?;
            if n >= 50 {
                return Err(bad("a room can have 50 pinned messages; unpin one first"));
            }
            c.execute("UPDATE messages SET pinned_at=?1, pinned_by=?2 WHERE id=?3", params![db::now(), u.id, id]).map_err(dberr)?;
        } else {
            c.execute("UPDATE messages SET pinned_at=NULL, pinned_by=NULL WHERE id=?1", [id]).map_err(dberr)?;
        }
        db::message_json(&c, id).unwrap_or_default()
    };
    let members = px.viewers(channel);
    s.push(&members, &json!({"t": "message_changed", "message": msg}));
    s.push(&members, &json!({"t": "pins_changed", "channel_id": channel}));
    Ok(Json(msg))
}

async fn list_pins(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need_in(&s, id, u.id, "view")?;
    let c = s.db.lock().unwrap();
    let mut st = c.prepare(&format!("{} WHERE m.channel_id=?1 AND m.pinned_at IS NOT NULL ORDER BY m.pinned_at DESC", db::MSG_SELECT)).map_err(dberr)?;
    let mut v: Vec<Value> = st.query_map([id], db::row_message).map_err(dberr)?.flatten().collect();
    db::enrich(&c, &mut v);
    Ok(Json(json!({"messages": v})))
}

#[derive(Deserialize)]
struct ReadChReq {
    /// Read up to this message; left out means everything.
    id: Option<i64>,
}

async fn read_channel(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<ReadChReq>) -> R {
    let u = s.auth(&h)?;
    need_in(&s, id, u.id, "view")?;
    let c = s.db.lock().unwrap();
    let upto = match r.id {
        Some(x) => x,
        None => c.query_row("SELECT COALESCE(MAX(id),0) FROM messages WHERE channel_id=?1", [id], |r| r.get(0)).map_err(dberr)?,
    };
    c.execute(
        "INSERT INTO channel_read(user_id, channel_id, last_read) VALUES(?1,?2,?3) ON CONFLICT(user_id, channel_id) DO UPDATE SET last_read=MAX(last_read, excluded.last_read)",
        params![u.id, id, upto],
    )
    .map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct SearchQ {
    #[serde(default)]
    q: String,
    space: Option<i64>,
    channel: Option<i64>,
    /// Only messages by this person (user id).
    from: Option<i64>,
    /// file, image, video, link, code, model or poll
    has: Option<String>,
    /// Only pinned messages.
    pinned: Option<bool>,
    /// Sent after / before these times (ms).
    after: Option<i64>,
    before: Option<i64>,
}

/// Finds messages (and file names) in the channels of your spaces you can see, newest first.
/// Words are optional when a filter is given.
async fn search(State(s): S, h: HeaderMap, Query(q): Query<SearchQ>) -> R {
    let u = s.auth(&h)?;
    let words: Vec<String> = q.q.split_whitespace().take(8).map(|w| w.to_lowercase()).filter(|w| !w.is_empty()).collect();
    let filtered = q.from.is_some() || q.has.is_some() || q.pinned == Some(true) || q.after.is_some() || q.before.is_some();
    if words.is_empty() && !filtered {
        return Ok(Json(json!({"messages": []})));
    }
    let c = s.db.lock().unwrap();
    let mut sql = format!(
        "{} JOIN channels ch ON ch.id=m.channel_id JOIN members mb ON mb.space_id=ch.space_id AND mb.user_id=?1 WHERE 1=1",
        db::MSG_SELECT
    );
    let mut args: Vec<rusqlite::types::Value> = vec![u.id.into()];
    for w in &words {
        let pat = format!("%{}%", w.replace('\\', "\\\\").replace('%', "\\%").replace('_', "\\_"));
        args.push(pat.into());
        let n = args.len();
        sql.push_str(&format!(" AND (lower(m.body) LIKE ?{n} ESCAPE '\\' OR lower(m.title) LIKE ?{n} ESCAPE '\\' OR lower(m.files) LIKE ?{n} ESCAPE '\\' OR lower(u.display) LIKE ?{n} ESCAPE '\\')"));
    }
    if let Some(sp) = q.space {
        args.push(sp.into());
        sql.push_str(&format!(" AND ch.space_id=?{}", args.len()));
    }
    if let Some(ch) = q.channel {
        args.push(ch.into());
        sql.push_str(&format!(" AND m.channel_id=?{}", args.len()));
    }
    if let Some(f) = q.from {
        args.push(f.into());
        sql.push_str(&format!(" AND m.author_id=?{}", args.len()));
    }
    if let Some(t) = q.after {
        args.push(t.into());
        sql.push_str(&format!(" AND m.created>=?{}", args.len()));
    }
    if let Some(t) = q.before {
        args.push(t.into());
        sql.push_str(&format!(" AND m.created<?{}", args.len()));
    }
    if q.pinned == Some(true) {
        sql.push_str(" AND m.pinned_at IS NOT NULL");
    }
    match q.has.as_deref() {
        Some("file") => sql.push_str(" AND m.files != '[]'"),
        Some("image") => sql.push_str(" AND m.files LIKE '%\"type\":\"image/%'"),
        Some("video") => sql.push_str(" AND m.files LIKE '%\"type\":\"video/%'"),
        Some("link") => sql.push_str(" AND (m.body LIKE '%http://%' OR m.body LIKE '%https://%')"),
        Some("code") => sql.push_str(" AND m.body LIKE '%`%'"),
        Some("model") => sql.push_str(" AND (lower(m.files) LIKE '%.stl\"%' OR lower(m.files) LIKE '%.obj\"%' OR lower(m.files) LIKE '%.3mf\"%')"),
        Some("poll") => sql.push_str(" AND EXISTS(SELECT 1 FROM polls p WHERE p.message_id=m.id)"),
        Some("event") => sql.push_str(" AND EXISTS(SELECT 1 FROM events e WHERE e.message_id=m.id)"),
        _ => {}
    }
    sql.push_str(" ORDER BY m.id DESC LIMIT 400");
    let mut st = c.prepare(&sql).map_err(dberr)?;
    let found: Vec<Value> = st.query_map(rusqlite::params_from_iter(args), db::row_message).map_err(dberr)?.flatten().collect();
    // Leave out channels this person can't see.
    let mut ctx: HashMap<i64, crate::perms::Ctx> = HashMap::new();
    let mut v: Vec<Value> = vec![];
    for m in found {
        let ch = m["channel_id"].as_i64().unwrap_or(0);
        let Some(sp) = crate::perms::space_of_channel(&c, ch) else { continue };
        let px = ctx.entry(sp).or_insert_with(|| crate::perms::Ctx::load(&c, sp));
        if px.sees(u.id, ch) {
            v.push(m);
            if v.len() >= 50 {
                break;
            }
        }
    }
    db::enrich(&c, &mut v);
    for m in v.iter_mut() {
        let name: Option<String> = c.query_row("SELECT name FROM channels WHERE id=?1", [m["channel_id"].as_i64().unwrap_or(0)], |r| r.get(0)).optional().map_err(dberr)?;
        m["channel_name"] = json!(name);
    }
    Ok(Json(json!({"messages": v})))
}

/// Muting a channel ("ch:5"), a space ("sp:2") or a conversation ("conv:<id>") stops its
/// notifications and unread dots for you (mentions still count).
async fn mute(State(s): S, h: HeaderMap, Path(target): Path<String>) -> R {
    let u = s.auth(&h)?;
    let ok = target.split_once(':').map(|(k, v)| ["ch", "sp", "conv"].contains(&k) && !v.is_empty() && v.len() <= 64 && v.chars().all(|c| c.is_ascii_alphanumeric())).unwrap_or(false);
    if !ok {
        return Err(bad("unknown thing to mute"));
    }
    s.db.lock().unwrap().execute("INSERT OR IGNORE INTO mutes(user_id, target) VALUES(?1,?2)", params![u.id, target]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "mutes", "target": target, "muted": true}));
    Ok(Json(json!({"ok": true})))
}

async fn unmute(State(s): S, h: HeaderMap, Path(target): Path<String>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("DELETE FROM mutes WHERE user_id=?1 AND target=?2", params![u.id, target]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "mutes", "target": target, "muted": false}));
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct EventReq {
    title: String,
    #[serde(default)]
    game: String,
    #[serde(default)]
    about: String,
    /// Start time in milliseconds since 1970 (UTC); each person sees it in their own time zone.
    starts: i64,
    #[serde(default)]
    minutes: Option<i64>,
    /// How many people can say Going; 0 means no limit.
    #[serde(default)]
    max: i64,
    /// The organiser's time zone name, shown next to their time.
    #[serde(default)]
    tz: String,
}

/// A message with an event card (game night, raid, meetup) that people answer Going, Maybe or Can't.
async fn create_event(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<EventReq>) -> R {
    let u = s.auth(&h)?;
    let title = r.title.trim().chars().take(120).collect::<String>();
    if title.is_empty() {
        return Err(bad("give the event a name"));
    }
    if r.starts < 946684800000 || r.starts > 32503680000000 {
        return Err(bad("that start time doesn't look right"));
    }
    let (_, kind, px) = need_in(&s, id, u.id, "send")?;
    if kind != "text" {
        return Err(bad("events go in chat rooms"));
    }
    let (msg, members) = {
        let c = s.db.lock().unwrap();
        c.execute("INSERT INTO messages(channel_id, author_id, body, files, created) VALUES(?1,?2,?3,'[]',?4)", params![id, u.id, format!("📅 {title}"), db::now()]).map_err(dberr)?;
        let mid = c.last_insert_rowid();
        c.execute(
            "INSERT INTO events(message_id, title, game, about, starts, minutes, max_going, tz, created_by) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
            params![mid, title, r.game.trim().chars().take(80).collect::<String>(), r.about.trim().chars().take(2000).collect::<String>(), r.starts,
                    r.minutes.unwrap_or(60).clamp(0, 7 * 24 * 60), r.max.clamp(0, 1000), r.tz.chars().take(64).collect::<String>(), u.id],
        )
        .map_err(dberr)?;
        let eid = c.last_insert_rowid();
        c.execute("INSERT INTO rsvps(event_id, user_id, answer, at) VALUES(?1,?2,'going',?3)", params![eid, u.id, db::now()]).map_err(dberr)?;
        (db::message_json(&c, mid).unwrap_or_default(), px.viewers(id))
    };
    s.push(&members, &json!({"t": "message", "message": msg}));
    Ok(Json(msg))
}

#[derive(Deserialize)]
struct RsvpReq {
    /// "going", "maybe", "no", or "" to take the answer back
    answer: String,
}

async fn rsvp(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<RsvpReq>) -> R {
    let u = s.auth(&h)?;
    if !["going", "maybe", "no", ""].contains(&r.answer.as_str()) {
        return Err(bad("answer going, maybe or no"));
    }
    let (mid, max): (i64, i64) = s.db.lock().unwrap().query_row("SELECT message_id, max_going FROM events WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (channel, px) = message_place(&s, mid, u.id)?;
    let (msg, members) = {
        let c = s.db.lock().unwrap();
        if r.answer.is_empty() {
            c.execute("DELETE FROM rsvps WHERE event_id=?1 AND user_id=?2", params![id, u.id]).map_err(dberr)?;
        } else {
            if r.answer == "going" && max > 0 {
                let n: i64 = c.query_row("SELECT COUNT(*) FROM rsvps WHERE event_id=?1 AND answer='going' AND user_id<>?2", params![id, u.id], |r| r.get(0)).map_err(dberr)?;
                if n >= max {
                    return Err(bad("this event is full; answer Maybe to be next in line"));
                }
            }
            c.execute(
                "INSERT INTO rsvps(event_id, user_id, answer, at) VALUES(?1,?2,?3,?4) ON CONFLICT(event_id, user_id) DO UPDATE SET answer=excluded.answer, at=excluded.at",
                params![id, u.id, r.answer, db::now()],
            )
            .map_err(dberr)?;
        }
        (db::message_json(&c, mid).unwrap_or_default(), px.viewers(channel))
    };
    s.push(&members, &json!({"t": "message_changed", "message": msg}));
    Ok(Json(msg))
}

#[derive(Deserialize)]
struct ReadyReq {
    /// "start" (a new check), "answer" (ready, wait or no), "ping" (ask the ones not ready again) or "stop"
    op: String,
    #[serde(default)]
    answer: String,
}
/// A ready check before an event starts: the people who said Going or Maybe are asked whether they're
/// ready; the card shows who is. The one who made the event, anyone going, and moderators may start it.
async fn ready_check(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<ReadyReq>) -> R {
    let u = s.auth(&h)?;
    let (mid, title, creator): (i64, String, i64) = s.db.lock().unwrap().query_row("SELECT message_id, title, created_by FROM events WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (channel, px) = message_place(&s, mid, u.id)?;
    let now = db::now();
    let (msg, members, ask) = {
        let c = s.db.lock().unwrap();
        let mine: Option<String> = c.query_row("SELECT answer FROM rsvps WHERE event_id=?1 AND user_id=?2", params![id, u.id], |r| r.get(0)).optional().map_err(dberr)?;
        let may_run = u.id == creator || mine.as_deref() == Some("going") || px.can(u.id, "manage_messages");
        let live: Option<i64> = c.query_row("SELECT pinged FROM ready_checks WHERE event_id=?1 AND started > ?2", params![id, now - 3 * 3600 * 1000], |r| r.get(0)).optional().map_err(dberr)?;
        // who is asked: everyone going or maybe, but not the one asking
        let invited = |c: &rusqlite::Connection, only_unready: bool| -> Result<Vec<i64>, ApiErr> {
            let sql = if only_unready {
                "SELECT user_id FROM rsvps WHERE event_id=?1 AND answer IN ('going','maybe') AND user_id<>?2 AND user_id NOT IN (SELECT user_id FROM ready_answers WHERE event_id=?1 AND answer='ready')"
            } else {
                "SELECT user_id FROM rsvps WHERE event_id=?1 AND answer IN ('going','maybe') AND user_id<>?2"
            };
            let mut st = c.prepare(sql).map_err(dberr)?;
            let v: Vec<i64> = st.query_map(params![id, u.id], |r| r.get(0)).map_err(dberr)?.flatten().collect();
            Ok(v)
        };
        let ask: Vec<i64> = match r.op.as_str() {
            "start" => {
                if !may_run {
                    return Err(ApiErr(StatusCode::FORBIDDEN, "only people going (or the one who planned it) can start a ready check".into()));
                }
                c.execute("INSERT INTO ready_checks(event_id, started, by_user, pinged) VALUES(?1,?2,?3,?2) ON CONFLICT(event_id) DO UPDATE SET started=excluded.started, by_user=excluded.by_user, pinged=excluded.pinged", params![id, now, u.id]).map_err(dberr)?;
                c.execute("DELETE FROM ready_answers WHERE event_id=?1", [id]).map_err(dberr)?;
                c.execute("INSERT INTO ready_answers(event_id, user_id, answer, at) VALUES(?1,?2,'ready',?3)", params![id, u.id, now]).map_err(dberr)?;
                invited(&c, false)?
            }
            "answer" => {
                if live.is_none() {
                    return Err(bad("there is no ready check right now"));
                }
                if !["ready", "wait", "no"].contains(&r.answer.as_str()) {
                    return Err(bad("answer ready, wait or no"));
                }
                c.execute("INSERT INTO ready_answers(event_id, user_id, answer, at) VALUES(?1,?2,?3,?4) ON CONFLICT(event_id, user_id) DO UPDATE SET answer=excluded.answer, at=excluded.at", params![id, u.id, r.answer, now]).map_err(dberr)?;
                vec![]
            }
            "ping" => {
                let Some(pinged) = live else { return Err(bad("there is no ready check right now")) };
                if !may_run {
                    return Err(ApiErr(StatusCode::FORBIDDEN, "only people going can ask again".into()));
                }
                if now - pinged < 20_000 {
                    return Err(bad("wait a few seconds before asking again"));
                }
                c.execute("UPDATE ready_checks SET pinged=?2 WHERE event_id=?1", params![id, now]).map_err(dberr)?;
                invited(&c, true)?
            }
            "stop" => {
                if !may_run {
                    return Err(ApiErr(StatusCode::FORBIDDEN, "only people going can end the ready check".into()));
                }
                c.execute("DELETE FROM ready_checks WHERE event_id=?1", [id]).map_err(dberr)?;
                c.execute("DELETE FROM ready_answers WHERE event_id=?1", [id]).map_err(dberr)?;
                vec![]
            }
            _ => return Err(bad("op start, answer, ping or stop")),
        };
        (db::message_json(&c, mid).unwrap_or_default(), px.viewers(channel), ask)
    };
    s.push(&members, &json!({"t": "message_changed", "message": msg}));
    if !ask.is_empty() {
        s.push(&ask, &json!({"t": "ready_check", "event": id, "title": title, "by": u.display, "message": msg}));
    }
    Ok(Json(msg))
}

// ---------- game servers ----------

#[derive(Deserialize)]
struct GameReq {
    name: Option<String>,
    /// "game" or "other" (a server that isn't a game: a website, a file or voice server)
    kind: Option<String>,
    game: Option<String>,
    /// "minecraft", "steam", "tcp" (is the port open) or "none" (not checked)
    query: Option<String>,
    address: Option<String>,
    port: Option<u16>,
    query_port: Option<u16>,
    /// "none", "rcon" or "telnet"
    console: Option<String>,
    console_port: Option<u16>,
    /// Kept on the host, never sent to anyone; empty keeps the saved one.
    console_password: Option<String>,
}

fn game_row(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    Ok(json!({"id": r.get::<_, i64>(0)?, "space_id": r.get::<_, i64>(1)?, "name": r.get::<_, String>(2)?, "game": r.get::<_, String>(3)?, "query": r.get::<_, String>(4)?,
              "address": r.get::<_, String>(5)?, "port": r.get::<_, i64>(6)?, "query_port": r.get::<_, i64>(7)?, "console": r.get::<_, String>(8)?,
              "console_port": r.get::<_, i64>(9)?, "console_set": !r.get::<_, String>(10)?.is_empty(), "kind": r.get::<_, String>(11)?}))
}
const GAME_SELECT: &str = "SELECT id, space_id, name, game, query, address, port, query_port, console, console_port, console_password, kind FROM game_servers";

async fn game_status(s: &AppState, g: &Value) -> Value {
    let id = g["id"].as_i64().unwrap_or(0);
    if let Some((t, v)) = s.game_status.lock().unwrap().get(&id) {
        if t.elapsed() < std::time::Duration::from_secs(20) {
            return v.clone();
        }
    }
    let addr = g["address"].as_str().unwrap_or("");
    if g["query"] == "none" {
        return json!({"online": null});
    }
    let port = g["query_port"].as_u64().filter(|p| *p > 0).unwrap_or(g["port"].as_u64().unwrap_or(0)) as u16;
    let v = match crate::games::resolve(addr, port, s.cfg.private_game_servers).await {
        Err(e) => json!({"online": false, "error": e}),
        Ok(a) => {
            let r = match g["query"].as_str() {
                Some("minecraft") => crate::games::minecraft(a, addr).await,
                Some("tcp") => crate::games::tcp(a).await,
                _ => crate::games::steam(a).await,
            };
            r.unwrap_or_else(|e| json!({"online": false, "error": e}))
        }
    };
    s.game_status.lock().unwrap().insert(id, (std::time::Instant::now(), v.clone()));
    v
}

async fn list_game_servers(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need_role(&s, id, u.id, false)?;
    let list: Vec<Value> = {
        let c = s.db.lock().unwrap();
        let mut st = c.prepare(&format!("{GAME_SELECT} WHERE space_id=?1 ORDER BY position, id")).map_err(dberr)?;
        let v = st.query_map([id], game_row).map_err(dberr)?.flatten().collect();
        v
    };
    let statuses = futures_util::future::join_all(list.iter().map(|g| game_status(&s, g))).await;
    let out: Vec<Value> = list.into_iter().zip(statuses).map(|(mut g, st)| { g["status"] = st; g }).collect();
    Ok(Json(json!({"servers": out})))
}

#[allow(clippy::type_complexity)]
fn clean_game(r: &GameReq, old: Option<&Value>) -> Result<(String, String, String, String, i64, i64, String, i64, String), ApiErr> {
    let pick = |v: &Option<String>, k: &str, n: usize| v.clone().map(|x| x.trim().chars().take(n).collect::<String>()).unwrap_or_else(|| old.and_then(|o| o[k].as_str()).unwrap_or("").to_string());
    let num = |v: Option<u16>, k: &str| v.map(|x| x as i64).unwrap_or_else(|| old.and_then(|o| o[k].as_i64()).unwrap_or(0));
    let name = pick(&r.name, "name", 80);
    let address = pick(&r.address, "address", 253);
    let query = pick(&r.query, "query", 20);
    let console = pick(&r.console, "console", 20);
    let port = num(r.port, "port");
    if name.is_empty() || address.is_empty() || port == 0 {
        return Err(bad("a server needs a name, an address and a port"));
    }
    if query == "none" && console != "none" {
        return Err(bad("a console needs a game server"));
    }
    if !address.chars().all(|c| c.is_ascii_alphanumeric() || ".-:[]".contains(c)) {
        return Err(bad("the address is a name like play.example.com or an IP address"));
    }
    if !["minecraft", "steam", "tcp", "none"].contains(&query.as_str()) || !["none", "rcon", "telnet"].contains(&console.as_str()) {
        return Err(bad("unknown kind of server"));
    }
    let kind = pick(&r.kind, "kind", 10);
    let kind = if kind == "other" { kind } else { "game".to_string() };
    if kind == "other" && (query == "steam" || query == "minecraft" || console != "none") {
        return Err(bad("a server that isn't a game is checked by its port, or not at all, and has no console"));
    }
    Ok((name, pick(&r.game, "game", 60), query, address, port, num(r.query_port, "query_port"), console, num(r.console_port, "console_port"), kind))
}

async fn add_game_server(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<GameReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "manage_servers")?;
    let (name, game, query, address, port, qport, console, cport, kind) = clean_game(&r, None)?;
    let v = {
        let c = s.db.lock().unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM game_servers WHERE space_id=?1", [id], |r| r.get(0)).map_err(dberr)?;
        if n >= 25 {
            return Err(bad("a group can list 25 servers"));
        }
        c.execute(
            "INSERT INTO game_servers(space_id, name, game, query, address, port, query_port, console, console_port, console_password, position, created, kind) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?10,?11,?12,?13)",
            params![id, name, game, query, address, port, qport, console, cport, r.console_password.clone().unwrap_or_default(), n, db::now(), kind],
        )
        .map_err(dberr)?;
        let gid = c.last_insert_rowid();
        c.query_row(&format!("{GAME_SELECT} WHERE id=?1"), [gid], game_row).map_err(dberr)?
    };
    let members = db::space_members(&s.db.lock().unwrap(), id);
    s.push(&members, &json!({"t": "servers_changed", "space": id}));
    Ok(Json(v))
}

fn game_space(s: &AppState, gid: i64) -> Result<Value, ApiErr> {
    let c = s.db.lock().unwrap();
    c.query_row(&format!("{GAME_SELECT} WHERE id=?1"), [gid], game_row).optional().map_err(dberr)?.ok_or_else(not_found)
}

async fn edit_game_server(State(s): S, h: HeaderMap, Path(gid): Path<i64>, Json(r): Json<GameReq>) -> R {
    let u = s.auth(&h)?;
    let old = game_space(&s, gid)?;
    let space = old["space_id"].as_i64().unwrap_or(0);
    need(&s, space, u.id, "manage_servers")?;
    let (name, game, query, address, port, qport, console, cport, kind) = clean_game(&r, Some(&old))?;
    {
        let c = s.db.lock().unwrap();
        c.execute(
            "UPDATE game_servers SET name=?1, game=?2, query=?3, address=?4, port=?5, query_port=?6, console=?7, console_port=?8, kind=?10 WHERE id=?9",
            params![name, game, query, address, port, qport, console, cport, gid, kind],
        )
        .map_err(dberr)?;
        if let Some(pw) = r.console_password.as_ref().filter(|p| !p.is_empty()) {
            c.execute("UPDATE game_servers SET console_password=?1 WHERE id=?2", params![pw, gid]).map_err(dberr)?;
        }
    }
    s.game_status.lock().unwrap().remove(&gid);
    let members = db::space_members(&s.db.lock().unwrap(), space);
    s.push(&members, &json!({"t": "servers_changed", "space": space}));
    Ok(Json(game_space(&s, gid)?))
}

async fn delete_game_server(State(s): S, h: HeaderMap, Path(gid): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let old = game_space(&s, gid)?;
    let space = old["space_id"].as_i64().unwrap_or(0);
    need(&s, space, u.id, "manage_servers")?;
    s.db.lock().unwrap().execute("DELETE FROM game_servers WHERE id=?1", [gid]).map_err(dberr)?;
    let members = db::space_members(&s.db.lock().unwrap(), space);
    s.push(&members, &json!({"t": "servers_changed", "space": space}));
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
struct ConsoleReq {
    command: String,
}

/// Runs a console command on the game server (admins and the owner only).
async fn game_console(State(s): S, h: HeaderMap, Path(gid): Path<i64>, Json(r): Json<ConsoleReq>) -> R {
    let u = s.auth(&h)?;
    let g = game_space(&s, gid)?;
    let space = g["space_id"].as_i64().unwrap_or(0);
    need(&s, space, u.id, "manage_servers")?;
    let command = r.command.trim().to_string();
    if command.is_empty() || command.len() > 1000 || command.contains('\n') || command.contains('\r') {
        return Err(bad("one command at a time"));
    }
    let password: String = s.db.lock().unwrap().query_row("SELECT console_password FROM game_servers WHERE id=?1", [gid], |r| r.get(0)).map_err(dberr)?;
    let kind = g["console"].as_str().unwrap_or("none");
    if kind == "none" {
        return Err(bad("this server has no console set up"));
    }
    let port = g["console_port"].as_u64().unwrap_or(0) as u16;
    let addr = crate::games::resolve(g["address"].as_str().unwrap_or(""), port, s.cfg.private_game_servers).await.map_err(|e| bad(&e))?;
    eprintln!("game console: {} ran \"{}\" on {}", u.name, command.chars().take(80).collect::<String>(), g["name"].as_str().unwrap_or(""));
    let out = if kind == "telnet" { crate::games::telnet(addr, &password, &command).await } else { crate::games::rcon(addr, &password, &command).await };
    s.game_status.lock().unwrap().remove(&gid);
    match out {
        Ok(text) => Ok(Json(json!({"ok": true, "output": text.chars().take(20000).collect::<String>()}))),
        Err(e) => Err(ApiErr(StatusCode::BAD_GATEWAY, e)),
    }
}

// ---------- wiki ----------

async fn list_wiki(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need_role(&s, id, u.id, false)?;
    let c = s.db.lock().unwrap();
    let mut st = c.prepare("SELECT w.slug, w.title, w.body, w.position, u.display, w.updated FROM wiki w LEFT JOIN users u ON u.id=w.updated_by WHERE w.space_id=?1 ORDER BY w.position, w.title").map_err(dberr)?;
    let pages: Vec<Value> = st
        .query_map([id], |r| {
            Ok(json!({"slug": r.get::<_, String>(0)?, "title": r.get::<_, String>(1)?, "body": r.get::<_, String>(2)?, "position": r.get::<_, i64>(3)?,
                      "updated_by": r.get::<_, Option<String>>(4)?, "updated": r.get::<_, i64>(5)?}))
        })
        .map_err(dberr)?
        .flatten()
        .collect();
    Ok(Json(json!({"pages": pages})))
}

#[derive(Deserialize)]
struct WikiReq {
    title: String,
    body: String,
    position: Option<i64>,
}

async fn save_wiki(State(s): S, h: HeaderMap, Path((id, slug)): Path<(i64, String)>, Json(r): Json<WikiReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "manage_wiki")?;
    let slug: String = slug.to_lowercase().chars().filter(|c| c.is_ascii_alphanumeric() || *c == '-').take(60).collect();
    if slug.is_empty() {
        return Err(bad("the page needs a short name"));
    }
    let title = clean_name(&r.title, 100)?;
    s.db.lock()
        .unwrap()
        .execute(
            "INSERT INTO wiki(space_id, slug, title, body, position, updated_by, updated) VALUES(?1,?2,?3,?4,?5,?6,?7)
             ON CONFLICT(space_id, slug) DO UPDATE SET title=excluded.title, body=excluded.body, position=COALESCE(?5, position), updated_by=excluded.updated_by, updated=excluded.updated",
            params![id, slug, title, r.body.chars().take(200_000).collect::<String>(), r.position.unwrap_or(99), u.id, db::now()],
        )
        .map_err(dberr)?;
    let members = db::space_members(&s.db.lock().unwrap(), id);
    s.push(&members, &json!({"t": "wiki_changed", "space": id, "slug": slug}));
    Ok(Json(json!({"ok": true, "slug": slug})))
}

async fn delete_wiki(State(s): S, h: HeaderMap, Path((id, slug)): Path<(i64, String)>) -> R {
    let u = s.auth(&h)?;
    need(&s, id, u.id, "manage_wiki")?;
    s.db.lock().unwrap().execute("DELETE FROM wiki WHERE space_id=?1 AND slug=?2", params![id, slug]).map_err(dberr)?;
    let members = db::space_members(&s.db.lock().unwrap(), id);
    s.push(&members, &json!({"t": "wiki_changed", "space": id, "slug": slug}));
    Ok(Json(json!({"ok": true})))
}

// ---------- end-to-end encrypted conversations ----------

/// "Name", "name@host" -> "name@host" (lower case), or None.
pub fn normalize_addr(a: &str, my_host: &str) -> Option<String> {
    let a = a.trim().trim_start_matches('@').to_lowercase();
    let (name, host) = match a.split_once('@') {
        Some((n, h)) => (n.to_string(), h.trim_end_matches('/').trim_start_matches("https://").trim_start_matches("http://").to_string()),
        None => (a.clone(), my_host.to_string()),
    };
    if !valid_name(&name) || host.is_empty() || host.contains('/') || host.contains(' ') {
        return None;
    }
    Some(format!("{name}@{host}"))
}

/// How to reach another host: https, except for local test hosts (or COMMS_FED_HTTP=1).
pub fn host_url(host: &str) -> String {
    let bare = host.rsplit_once(':').map(|(h, _)| h).unwrap_or(host);
    let local = bare == "localhost" || bare.parse::<std::net::IpAddr>().is_ok() || bare.ends_with(".local");
    if local || std::env::var_os("COMMS_FED_HTTP").is_some() {
        format!("http://{host}")
    } else {
        format!("https://{host}")
    }
}

fn local_name<'a>(addr: &'a str, host: &str) -> Option<&'a str> {
    addr.strip_suffix(&format!("@{host}"))
}

#[derive(Deserialize)]
struct ConvReq {
    members: Vec<String>,
    title: Option<String>,
}

async fn create_conv(State(s): S, h: HeaderMap, Json(r): Json<ConvReq>) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(ApiErr(StatusCode::FORBIDDEN, "bots can't read private conversations: they are end-to-end encrypted".into()));
    }
    let me = s.addr(&u.name);
    let mut members = vec![me.clone()];
    for m in &r.members {
        let a = normalize_addr(m, &s.cfg.host).ok_or_else(|| bad(&format!("\"{m}\" is not an address")))?;
        if !members.contains(&a) {
            members.push(a);
        }
    }
    if members.len() < 2 || members.len() > 50 {
        return Err(bad("a conversation has 2 to 50 people"));
    }
    members.sort();
    if crate::social::dm_refused(&s, &s.db.lock().unwrap(), &members, &me) {
        return Err(ApiErr(StatusCode::FORBIDDEN, "this person isn't taking messages from you".into()));
    }
    let title: String = r.title.unwrap_or_default().trim().chars().take(60).collect();
    let (conv, locals) = {
        let c = s.db.lock().unwrap();
        // A two-person conversation that already exists is reused.
        let existing: Option<String> = if members.len() == 2 && title.is_empty() {
            c.query_row("SELECT id FROM convs WHERE members=?1 AND title=''", [serde_json::to_string(&members).unwrap()], |r| r.get(0)).optional().map_err(dberr)?
        } else {
            None
        };
        let id = existing.unwrap_or_else(|| db::random_token(16));
        c.execute("INSERT OR IGNORE INTO convs(id, title, members, created) VALUES(?1,?2,?3,?4)", params![id, title, serde_json::to_string(&members).unwrap(), db::now()]).map_err(dberr)?;
        let mut locals = vec![];
        for m in &members {
            if let Some(n) = local_name(m, &s.cfg.host) {
                let lu = db::user_by_name(&c, n).ok_or_else(|| bad(&format!("nobody called {n} here")))?;
                c.execute("INSERT OR IGNORE INTO conv_local(conv_id, user_id) VALUES(?1,?2)", params![id, lu.id]).map_err(dberr)?;
                locals.push(lu.id);
            }
        }
        (db::conv_json(&c, &id, u.id).unwrap_or_default(), locals)
    };
    s.push(&locals, &json!({"t": "conv", "conv": conv}));
    Ok(Json(conv))
}

async fn leave_conv(State(s): S, h: HeaderMap, Path(id): Path<String>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("DELETE FROM conv_local WHERE conv_id=?1 AND user_id=?2", params![id, u.id]).map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

fn conv_member(c: &Connection, conv: &str, user: i64) -> bool {
    c.query_row("SELECT 1 FROM conv_local WHERE conv_id=?1 AND user_id=?2", params![conv, user], |_| Ok(())).is_ok()
}

#[derive(Deserialize)]
struct DmListQ {
    before: Option<i64>,
}

async fn list_dms(State(s): S, h: HeaderMap, Path(id): Path<String>, Query(q): Query<DmListQ>) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    if !conv_member(&c, &id, u.id) {
        return Err(not_found());
    }
    let mut st = c.prepare("SELECT id, seq, sender, envelope, created, quiet FROM dms WHERE conv_id=?1 AND seq < ?2 ORDER BY seq DESC LIMIT 200").map_err(dberr)?;
    let mut v: Vec<Value> = st
        .query_map(params![id, q.before.unwrap_or(i64::MAX)], |r| {
            Ok(json!({"id": r.get::<_, String>(0)?, "seq": r.get::<_, i64>(1)?, "sender": r.get::<_, String>(2)?,
                      "envelope": serde_json::from_str::<Value>(&r.get::<_, String>(3)?).unwrap_or_default(), "created": r.get::<_, i64>(4)?,
                      "quiet": r.get::<_, i64>(5)? != 0}))
        })
        .map_err(dberr)?
        .flatten()
        .collect();
    v.reverse();
    Ok(Json(json!({"messages": v})))
}

/// Stores a sealed message and tells the local members. Returns the stored message.
fn store_dm(s: &AppState, conv: &str, id: &str, sender: &str, envelope: &Value, created: i64, quiet: bool) -> Result<Value, ApiErr> {
    let c = s.db.lock().unwrap();
    let seq: i64 = c.query_row("SELECT COALESCE(MAX(seq),0)+1 FROM dms WHERE conv_id=?1", [conv], |r| r.get(0)).map_err(dberr)?;
    let n = c.execute("INSERT OR IGNORE INTO dms(id, conv_id, seq, sender, envelope, created, quiet) VALUES(?1,?2,?3,?4,?5,?6,?7)", params![id, conv, seq, sender, envelope.to_string(), created, quiet as i64]).map_err(dberr)?;
    let msg = json!({"id": id, "conv": conv, "seq": seq, "sender": sender, "envelope": envelope, "created": created, "quiet": quiet});
    if n == 1 {
        let mut st = c.prepare("SELECT user_id FROM conv_local WHERE conv_id=?1").map_err(dberr)?;
        let locals: Vec<i64> = st.query_map([conv], |r| r.get(0)).map_err(dberr)?.flatten().collect();
        drop(st);
        let conv_v = db::conv_json(&c, conv, 0);
        if !quiet {
            crate::alerts::for_dm(s, &c, conv, sender, &locals);
        }
        drop(c);
        s.push(&locals, &json!({"t": "dm", "message": msg, "conv": conv_v}));
    }
    Ok(msg)
}

#[derive(Deserialize)]
struct DmReq {
    id: String,
    envelope: Value,
    /// A reaction, edit, removal or pin: delivered like any message, but not counted as new.
    #[serde(default)]
    quiet: bool,
}

async fn post_dm(State(s): S, h: HeaderMap, Path(conv): Path<String>, Json(r): Json<DmReq>) -> R {
    let u = s.auth(&h)?;
    if r.id.len() < 16 || r.id.len() > 64 || !r.id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(bad("bad message id"));
    }
    let (title, members) = {
        let c = s.db.lock().unwrap();
        if !conv_member(&c, &conv, u.id) {
            return Err(not_found());
        }
        let (t, m): (String, String) = c.query_row("SELECT title, members FROM convs WHERE id=?1", [&conv], |r| Ok((r.get(0)?, r.get(1)?))).map_err(dberr)?;
        let m = serde_json::from_str::<Vec<String>>(&m).unwrap_or_default();
        if crate::social::dm_refused(&s, &c, &m, &s.addr(&u.name)) {
            return Err(ApiErr(StatusCode::FORBIDDEN, "this person isn't taking messages from you".into()));
        }
        (t, m)
    };
    let me = s.addr(&u.name);
    let created = db::now();
    let msg = store_dm(&s, &conv, &r.id, &me, &r.envelope, created, r.quiet)?;
    // Hand it to every other host with people in this conversation.
    let mut hosts: Vec<String> = members.iter().filter_map(|m| m.split_once('@').map(|x| x.1.to_string())).filter(|h| *h != s.cfg.host).collect();
    hosts.sort();
    hosts.dedup();
    if !hosts.is_empty() {
        let payload = json!({"origin": s.cfg.host, "id": r.id, "conv": {"id": conv, "title": title, "members": members}, "sender": me, "envelope": r.envelope, "created": created, "quiet": r.quiet});
        let digest = {
            use sha2::{Digest, Sha256};
            hex::encode(Sha256::digest(payload.to_string().as_bytes()))
        };
        s.db.lock().unwrap().execute("INSERT OR REPLACE INTO outbox(id, digest, created) VALUES(?1,?2,?3)", params![r.id, digest, created]).map_err(dberr)?;
        for host in hosts {
            let (s2, body) = (s.clone(), payload.to_string());
            tokio::spawn(async move {
                let url = format!("{}/fed/inbox", host_url(&host));
                for attempt in 0..6u32 {
                    let res = s2.http.post(&url).header(header::CONTENT_TYPE, "application/json").body(body.clone()).send().await;
                    match res {
                        Ok(r) if r.status().is_success() => return,
                        Ok(r) if r.status().is_client_error() => {
                            eprintln!("federation: {host} refused a message: {}", r.status());
                            return;
                        }
                        _ => tokio::time::sleep(std::time::Duration::from_secs(5u64 << attempt)).await,
                    }
                }
                eprintln!("federation: could not deliver to {host}");
            });
        }
    }
    Ok(Json(msg))
}

#[derive(Deserialize)]
struct ReadReq {
    seq: i64,
}

async fn read_conv(State(s): S, h: HeaderMap, Path(conv): Path<String>, Json(r): Json<ReadReq>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("UPDATE conv_local SET last_read=MAX(last_read, ?1) WHERE conv_id=?2 AND user_id=?3", params![r.seq, conv, u.id]).map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

// ---------- federation ----------

async fn fed_user(State(s): S, Path(name): Path<String>) -> Result<Json<Value>, ApiErr> {
    let c = s.db.lock().unwrap();
    let (display, pubk): (String, String) = c.query_row("SELECT display, identity_pub FROM users WHERE name=?1", [&name], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    Ok(Json(json!({"name": name.to_lowercase(), "addr": s.addr(&name), "display": display, "identity_pub": pubk})))
}

#[derive(Deserialize)]
struct VerifyQ {
    id: String,
    digest: String,
}

/// Another host asks: "did you really send message <id> with this digest?"
async fn fed_verify(State(s): S, Query(q): Query<VerifyQ>) -> Result<Json<Value>, ApiErr> {
    let c = s.db.lock().unwrap();
    let d: Option<String> = c.query_row("SELECT digest FROM outbox WHERE id=?1", [&q.id], |r| r.get(0)).optional().map_err(dberr)?;
    if d.as_deref() == Some(q.digest.as_str()) {
        Ok(Json(json!({"ok": true})))
    } else {
        Err(not_found())
    }
}

/// A sealed message from another host. Before taking it, this host asks the sender's host
/// (by its own address, never by anything in the request) to confirm it sent exactly this.
async fn fed_inbox(State(s): S, body: String) -> R {
    let v: Value = serde_json::from_str(&body).map_err(|_| bad("not JSON"))?;
    let origin = v["origin"].as_str().unwrap_or("").to_lowercase();
    let sender = v["sender"].as_str().unwrap_or("").to_lowercase();
    let id = v["id"].as_str().unwrap_or("").to_string();
    let conv = v["conv"]["id"].as_str().unwrap_or("").to_string();
    let members: Vec<String> = v["conv"]["members"].as_array().into_iter().flatten().filter_map(|m| m.as_str()).map(|m| m.to_lowercase()).collect();
    if origin.is_empty() || origin == s.cfg.host || !sender.ends_with(&format!("@{origin}")) || !members.contains(&sender) || conv.len() != 32 || id.len() < 16 || members.len() > 50 {
        return Err(bad("malformed federated message"));
    }
    let digest = {
        use sha2::{Digest, Sha256};
        hex::encode(Sha256::digest(body.as_bytes()))
    };
    let check = format!("{}/fed/verify?id={}&digest={}", host_url(&origin), id, digest);
    let ok = s.http.get(&check).send().await.map(|r| r.status().is_success()).unwrap_or(false);
    if !ok {
        return Err(ApiErr(StatusCode::FORBIDDEN, "the sending host did not confirm this message".into()));
    }
    let locals: Vec<i64> = {
        let c = s.db.lock().unwrap();
        // The conversation's member list is fixed by whoever created it; a known one keeps its list.
        let known: Option<String> = c.query_row("SELECT members FROM convs WHERE id=?1", [&conv], |r| r.get(0)).optional().map_err(dberr)?;
        let members = match known {
            Some(m) => serde_json::from_str::<Vec<String>>(&m).unwrap_or_default(),
            None => {
                let mut m = members.clone();
                m.sort();
                m.dedup();
                c.execute("INSERT INTO convs(id, title, members, created) VALUES(?1,?2,?3,?4)", params![conv, v["conv"]["title"].as_str().unwrap_or("").chars().take(60).collect::<String>(), serde_json::to_string(&m).unwrap(), db::now()]).map_err(dberr)?;
                m
            }
        };
        if !members.contains(&sender) {
            return Err(forbidden());
        }
        if crate::social::dm_refused(&s, &c, &members, &sender) {
            return Err(forbidden());
        }
        let mut ids = vec![];
        for m in &members {
            if let Some(n) = local_name(m, &s.cfg.host) {
                if let Some(lu) = db::user_by_name(&c, n) {
                    c.execute("INSERT OR IGNORE INTO conv_local(conv_id, user_id) VALUES(?1,?2)", params![conv, lu.id]).map_err(dberr)?;
                    ids.push(lu.id);
                }
            }
        }
        ids
    };
    if locals.is_empty() {
        return Err(not_found());
    }
    store_dm(&s, &conv, &id, &sender, &v["envelope"], db::now(), v["quiet"].as_bool().unwrap_or(false))?;
    Ok(Json(json!({"ok": true})))
}

// ---------- files ----------

#[derive(Deserialize)]
struct UploadQ {
    name: String,
}

async fn upload(State(s): S, h: HeaderMap, Query(q): Query<UploadQ>, body: Body) -> R {
    let u = s.auth(&h)?;
    let name: String = q.name.chars().filter(|c| !"/\\:*?\"<>|".contains(*c) && !c.is_control()).take(120).collect();
    let name = if name.trim().is_empty() { "file".to_string() } else { name };
    let id = db::random_token(16);
    // With a bucket the file waits in the data folder until it is sent on.
    let s3 = s.cfg.storage.s3();
    let path = if s3.is_some() { s.cfg.data_dir.join("files") } else { s.cfg.storage.dir(&s.cfg.data_dir) }.join(&id);
    let mut f = tokio::fs::File::create(&path).await.map_err(|e| ApiErr(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let mut size: u64 = 0;
    let mut stream = body.into_data_stream();
    while let Some(chunk) = stream.next().await {
        let chunk = match chunk {
            Ok(c) => c,
            Err(e) => {
                drop(f);
                let _ = tokio::fs::remove_file(&path).await;
                return Err(bad(&format!("upload interrupted: {e}")));
            }
        };
        size += chunk.len() as u64;
        if size > s.cfg.max_upload {
            drop(f);
            let _ = tokio::fs::remove_file(&path).await;
            let note = s.cfg.upload_note.as_deref().map(|n| format!(". {n}")).unwrap_or_default();
            return Err(ApiErr(StatusCode::PAYLOAD_TOO_LARGE, format!("files on this host can be up to {} MB{note}", s.cfg.max_upload / 1_048_576)));
        }
        f.write_all(&chunk).await.map_err(|e| ApiErr(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    }
    f.flush().await.ok();
    drop(f);
    let mut store = "";
    if let Some(s3) = &s3 {
        let mime = mime_guess::from_path(&name).first_or_octet_stream().to_string();
        match s3.put_file(&format!("comms/{id}"), &path, size, &mime).await {
            Ok(()) => {
                store = "s3";
                let _ = tokio::fs::remove_file(&path).await;
            }
            // The file still works from the host's own folder.
            Err(e) => eprintln!("could not send {id} to the bucket, keeping it here: {e}"),
        }
    }
    s.db.lock().unwrap().execute("INSERT INTO files(id, owner_id, name, size, created, store) VALUES(?1,?2,?3,?4,?5,?6)", params![id, u.id, name, size as i64, db::now(), store]).map_err(dberr)?;
    let url = format!("{}/files/{}/{}", host_url(&s.cfg.host), id, urlencode(&name));
    Ok(Json(json!({"id": id, "name": name, "size": size, "url": url, "path": format!("/files/{id}/{}", urlencode(&name))})))
}

fn urlencode(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-_.~".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

/// Files are reached by their unguessable 128-bit link (and end-to-end encrypted ones are
/// useless without the key in the sealed message). Supports byte ranges for video seeking.
/// The Content-Disposition for a file. A header holds only plain ASCII, so a name with other letters
/// (an accent, a curly quote, an emoji) goes in the filename* form, with a plain fallback; putting it in
/// as it was made the response fail and the connection drop, so such files never opened.
fn content_disposition(name: &str) -> String {
    let plain: String = name.chars().map(|c| if c.is_ascii_graphic() && c != '"' && c != '\\' || c == ' ' { c } else { '_' }).collect();
    if plain == name {
        return format!("inline; filename=\"{plain}\"");
    }
    let mut enc = String::new();
    for b in name.bytes() {
        if b.is_ascii_alphanumeric() || b"-._~".contains(&b) {
            enc.push(b as char);
        } else {
            enc.push_str(&format!("%{b:02X}"));
        }
    }
    format!("inline; filename=\"{plain}\"; filename*=UTF-8''{enc}")
}

async fn download(State(s): S, Path((id, _name)): Path<(String, String)>, h: HeaderMap) -> Result<Response, ApiErr> {
    if id.len() != 32 || !id.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(not_found());
    }
    let (name, size, store): (String, i64, String) =
        s.db.lock().unwrap().query_row("SELECT name, size, store FROM files WHERE id=?1", [&id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let mime = mime_guess::from_path(&name).first_or_octet_stream().to_string();
    if store == "s3" {
        // Straight from the bucket, through a link that works for an hour.
        let s3 = s.cfg.storage.s3().ok_or(ApiErr(StatusCode::GONE, "this file is in a bucket the host no longer uses".into()))?;
        let link = s3.presign_get(&format!("comms/{id}"), 3600, db::now() / 1000, &[("response-content-type", mime.clone()), ("response-content-disposition", content_disposition(&name))]);
        return Ok(Response::builder().status(StatusCode::FOUND).header(header::LOCATION, link).header("Cache-Control", "private, max-age=3000").body(Body::empty()).unwrap());
    }
    // Files from before a folder change stay where they were.
    let mut path = s.cfg.storage.dir(&s.cfg.data_dir).join(&id);
    if !path.exists() {
        path = s.cfg.data_dir.join("files").join(&id);
    }
    let mut file = tokio::fs::File::open(&path).await.map_err(|_| not_found())?;
    let size = size as u64;
    let range = h.get(header::RANGE).and_then(|v| v.to_str().ok()).and_then(|r| r.strip_prefix("bytes=")).and_then(|r| {
        let (a, b) = r.split_once('-')?;
        let start: u64 = a.parse().ok()?;
        let end: u64 = if b.is_empty() { size.saturating_sub(1) } else { b.parse().ok()? };
        (start <= end && end < size).then_some((start, end))
    });
    let disp = content_disposition(&name);
    if let Some((start, end)) = range {
        use tokio::io::{AsyncReadExt, AsyncSeekExt};
        file.seek(std::io::SeekFrom::Start(start)).await.map_err(|_| not_found())?;
        let len = end - start + 1;
        let stream = tokio_util::io::ReaderStream::new(file.take(len));
        return Ok(Response::builder()
            .status(StatusCode::PARTIAL_CONTENT)
            .header(header::CONTENT_TYPE, mime)
            .header(header::CONTENT_LENGTH, len)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_DISPOSITION, disp)
            .body(Body::from_stream(stream))
            .unwrap());
    }
    let stream = tokio_util::io::ReaderStream::new(file);
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, mime)
        .header(header::CONTENT_LENGTH, size)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_DISPOSITION, disp)
        .header("Cache-Control", "private, max-age=31536000, immutable")
        .body(Body::from_stream(stream))
        .unwrap())
}

// ---------- live events, voice and signalling ----------

#[derive(Deserialize)]
struct WsQ {
    token: String,
}

async fn ws(State(s): S, Query(q): Query<WsQ>, up: WebSocketUpgrade) -> Result<Response, ApiErr> {
    let user = db::user_by_token(&s.db.lock().unwrap(), &q.token).ok_or(ApiErr(StatusCode::UNAUTHORIZED, "please sign in again".into()))?;
    Ok(up.max_message_size(256 * 1024).on_upgrade(move |socket| client(s, user, socket)))
}

async fn client(s: Arc<AppState>, user: User, socket: WebSocket) {
    let conn = s.next_conn.fetch_add(1, Ordering::Relaxed);
    let (tx, mut rx) = unbounded_channel::<String>();
    let was_online = s.online(user.id);
    s.clients.lock().unwrap().entry(user.id).or_default().push((conn, tx.clone()));
    if !was_online {
        s.push_presence(user.id);
    }
    let _ = tx.send(json!({"t": "hello", "conn": conn, "user": user.json()}).to_string());
    let (mut sink, mut stream) = socket.split();
    let writer = tokio::spawn(async move {
        let mut ping = tokio::time::interval(std::time::Duration::from_secs(25));
        loop {
            tokio::select! {
                m = rx.recv() => match m {
                    Some(m) => if sink.send(Message::Text(m.into())).await.is_err() { break },
                    None => break,
                },
                _ = ping.tick() => if sink.send(Message::Ping(Vec::new().into())).await.is_err() { break },
            }
        }
    });
    while let Some(Ok(msg)) = stream.next().await {
        let Message::Text(text) = msg else { continue };
        let Ok(v) = serde_json::from_str::<Value>(&text) else { continue };
        handle_client_event(&s, &user, conn, v);
    }
    writer.abort();
    s.leave_voice(user.id, conn);
    {
        let mut clients = s.clients.lock().unwrap();
        if let Some(l) = clients.get_mut(&user.id) {
            l.retain(|(c, _)| *c != conn);
            if l.is_empty() {
                clients.remove(&user.id);
            }
        }
    }
    if !s.online(user.id) {
        s.push_presence(user.id);
    }
}

fn handle_client_event(s: &AppState, user: &User, conn: u64, v: Value) {
    match v["t"].as_str().unwrap_or("") {
        "voice_join" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            if user.is_bot() || !s.may_join_room(&room, user.id) {
                return;
            }
            let speaker = match crate::extras::may_enter(s, &room, user.id) {
                Ok(sp) => sp,
                Err(why) => {
                    s.push_conn(user.id, conn, &json!({"t": "voice_full", "room": room, "error": why}));
                    return;
                }
            };
            s.leave_voice(user.id, conn);
            let (held_mute, held_deaf) = s.held(&room, user.id);
            let others: Vec<VoiceUser> = s.voice.lock().unwrap().get(&room).cloned().unwrap_or_default();
            s.voice.lock().unwrap().entry(room.clone()).or_default().push(VoiceUser {
                user_id: user.id,
                conn,
                name: user.name.clone(),
                display: user.display.clone(),
                muted: !speaker || held_mute || v["muted"].as_bool().unwrap_or(false),
                deafened: held_deaf || v["deafened"].as_bool().unwrap_or(false),
                sharing: false,
                speaker,
                hand: false,
                mod_muted: held_mute,
                mod_deafened: held_deaf,
            });
            // The newcomer calls everyone already there.
            let relayed = s.relay_room(&room, others.len() + 1);
            s.push_conn(user.id, conn, &json!({"t": "voice_joined", "room": room, "peers": others, "relay": relayed}));
            if let Some(w) = s.watch.lock().unwrap().get(&room).cloned() {
                s.push_conn(user.id, conn, &json!({"t": "watch", "room": room, "state": w, "now": db::now()}));
            }
            if let Some(t) = s.together.lock().unwrap().get(&room) {
                let apps: serde_json::Map<String, Value> = t.iter().map(|(k, x)| (k.clone(), json!({"state": x.state, "list": x.list}))).collect();
                s.push_conn(user.id, conn, &json!({"t": "together_sync", "room": room, "apps": apps}));
            }
            s.broadcast_room(&room);
            if let Some(conv) = room.strip_prefix("conv:") {
                if others.is_empty() {
                    let audience: Vec<i64> = s.room_audience(&room).into_iter().filter(|u| *u != user.id).collect();
                    s.push(&audience, &json!({"t": "ring", "conv": conv, "from": user.json()}));
                    let c = s.db.lock().unwrap();
                    for a in &audience {
                        if !c.query_row("SELECT 1 FROM mutes WHERE user_id=?1 AND target=?2", params![a, format!("conv:{conv}")], |_| Ok(())).is_ok() {
                            crate::alerts::add(s, &c, *a, &format!("📞 {} is calling you", user.display), "Open comms to answer", &format!("call:{conv}"));
                        }
                    }
                }
            }
        }
        "voice_leave" => s.leave_voice(user.id, conn),
        // A relayed call: the app's offer to the relay (the answer comes back on this socket).
        "relay_offer" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let here = s.voice.lock().unwrap().get(&room).map(|l| l.iter().any(|u| u.user_id == user.id && u.conn == conn)).unwrap_or(false);
            let to = s.clients.lock().unwrap().get(&user.id).and_then(|l| l.iter().find(|(c, _)| *c == conn).map(|(_, tx)| tx.clone()));
            let sdp = v["sdp"].as_str().unwrap_or("");
            if let (true, Some(r), Some(to)) = (here && s.relay_rooms.lock().unwrap().contains(&room) && sdp.len() < 100_000, &s.relay, to) {
                r.send(crate::relay::Cmd::Join { key: (user.id, conn), room: room.clone(), sdp: sdp.to_string(), kinds: crate::relay::kinds_from(&v["kinds"]), to });
                // who may only listen: again with each person, as the relay forgets it for a room nobody has reached yet
                s.quiet_listeners(r, &room);
            }
        }
        // Two people in a small call can't reach each other directly (routers that allow no
        // direct connection between homes): the call moves to the relay, where it then stays.
        "direct_failed" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let people = s.voice.lock().unwrap().get(&room).map(|l| l.len()).unwrap_or(0);
            let here = s.voice.lock().unwrap().get(&room).map(|l| l.iter().any(|u| u.user_id == user.id && u.conn == conn)).unwrap_or(false);
            if here && people >= 2 && s.relay.is_some() && db::now() > *s.relay_rest.lock().unwrap() && s.relay_rooms.lock().unwrap().insert(room.clone()) {
                eprintln!("call relay: {} couldn't connect directly in a call of {people}; the call goes through the relay", user.name);
                s.broadcast_room(&room);
            }
        }
        // The app couldn't reach the relay: the call goes back to direct connections, and the
        // relay rests for ten minutes (it may not be reachable from outside this network).
        "relay_failed" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let here = s.voice.lock().unwrap().get(&room).map(|l| l.iter().any(|u| u.user_id == user.id && u.conn == conn)).unwrap_or(false);
            if here && s.relay_rooms.lock().unwrap().remove(&room) {
                *s.relay_rest.lock().unwrap() = db::now() + 10 * 60 * 1000;
                eprintln!("call relay: {} couldn't reach it; calls stay direct for ten minutes", user.name);
                let keys: Vec<(i64, u64)> = s.voice.lock().unwrap().get(&room).map(|l| l.iter().map(|u| (u.user_id, u.conn)).collect()).unwrap_or_default();
                for (u, c) in keys {
                    s.relay_leave(u, c);
                }
                s.broadcast_room(&room);
            }
        }
        "stage_hand" => {
            let room = v["room"].as_str().unwrap_or("");
            if crate::extras::stage_hand(s, user.id, conn, room, v["up"].as_bool().unwrap_or(false)) {
                s.broadcast_room(room);
            }
        }
        "stage_speaker" => {
            let room = v["room"].as_str().unwrap_or("");
            if crate::extras::stage_speaker(s, user.id, conn, room, v["user"].as_i64().unwrap_or(0), v["speaker"].as_bool().unwrap_or(false)) {
                s.broadcast_room(room);
            }
        }
        "sound" => {
            let room = v["room"].as_str().unwrap_or("");
            if let Some((here, ev)) = crate::extras::play_sound(s, user.id, conn, &user.display, room, v["id"].as_i64().unwrap_or(0)) {
                for (u, c) in here {
                    s.push_conn(u, c, &ev);
                }
            }
        }
        // Bots (and anyone) can post over the socket: {"t":"send","channel":5,"body":"hi","nonce":"1"}.
        // The answer is {"t":"sent","nonce","message"} or {"t":"error","nonce","error"}.
        "send" => {
            let nonce = v["nonce"].clone();
            let r = PostReq {
                body: v["body"].as_str().unwrap_or("").to_string(),
                thread_root: v["thread_root"].as_i64(),
                reply_to: v["reply_to"].as_i64(),
                files: v["files"].as_array().cloned().unwrap_or_default(),
                title: v["title"].as_str().map(String::from),
                tags: v["tags"].as_array().map(|a| a.iter().filter_map(|t| t.as_str().map(String::from)).collect()),
                fwd: None,
                sticker: v["sticker"].as_i64(),
            };
            let ev = match create_message(s, user, v["channel"].as_i64().unwrap_or(0), r, "") {
                Ok(m) => json!({"t": "sent", "nonce": nonce, "message": m}),
                Err(e) => json!({"t": "error", "nonce": nonce, "error": e.1}),
            };
            s.push_conn(user.id, conn, &ev);
        }
        // Watch together: anyone in the call starts, pauses, seeks or stops the shared player.
        // The host stamps the time so everyone can line up with the same clock.
        "watch" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let Some(audience) = watch_audience(&s, &room, user.id, conn) else { return };
            let st = &v["state"];
            let state = if st.is_null() {
                None
            } else {
                let Some(src) = clean_watch_src(&st["src"]) else { return };
                let old = s.watch.lock().unwrap().get(&room).cloned();
                // the Up next list stays unless this change brings its own (older apps send none)
                let queue = if st["queue"].is_array() { clean_watch_queue(&st["queue"]) } else { old.as_ref().map(|o| o["queue"].clone()).unwrap_or(json!([])) };
                let same = old.as_ref().map(|o| o["src"] == src).unwrap_or(false);
                let n = old.as_ref().and_then(|o| o["n"].as_i64()).unwrap_or(0) + if same { 0 } else { 1 };
                Some(json!({
                    "src": src,
                    "playing": st["playing"].as_bool().unwrap_or(false),
                    "pos": st["pos"].as_f64().unwrap_or(0.0).max(0.0),
                    "rate": st["rate"].as_f64().unwrap_or(1.0).clamp(0.25, 4.0),
                    "at": db::now(),
                    "by": user.display,
                    "queue": queue,
                    "n": n,
                }))
            };
            watch_publish(&s, &room, state, &audience);
        }
        // Something the people in a call do together: passed on to the others in the call (or to one
        // of them with "to"), and with "keep" also kept for people who join later: "set" replaces
        // what's kept, "add" adds to its list, "remove" takes list items with the same id off, and
        // "clear" empties it.
        "together" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let Some(audience) = watch_audience(&s, &room, user.id, conn) else { return };
            let app = v["app"].as_str().unwrap_or("");
            if app.is_empty() || app.len() > 20 || !app.bytes().all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'_') {
                return;
            }
            let data = v["data"].clone();
            let size = data.to_string().len();
            if size > 256 * 1024 {
                return;
            }
            let keep = v["keep"].as_str().unwrap_or("");
            if !keep.is_empty() {
                let mut all = s.together.lock().unwrap();
                let k = all.entry(room.clone()).or_default().entry(app.to_string()).or_default();
                match keep {
                    "set" => k.state = data.clone(),
                    "add" => {
                        k.bytes += size;
                        k.list.push(json!({"data": data, "from": user.id, "by": user.display}));
                        // at most about 8 MB a room: the oldest go first
                        while k.bytes > 8 * 1024 * 1024 || k.list.len() > 6000 {
                            let x = k.list.remove(0);
                            k.bytes = k.bytes.saturating_sub(x["data"].to_string().len());
                        }
                    }
                    "remove" => {
                        let id = &data["id"];
                        if !id.is_null() {
                            k.list.retain(|x| &x["data"]["id"] != id);
                            k.bytes = k.list.iter().map(|x| x["data"].to_string().len()).sum();
                        }
                    }
                    "clear" => {
                        k.list.clear();
                        k.state = Value::Null;
                        k.bytes = 0;
                    }
                    _ => return,
                }
            }
            let out = json!({"t": "together", "room": room, "app": app, "data": data, "keep": keep, "from": user.id, "by": user.display});
            let to = v["to"].as_i64();
            for u in audience {
                if (u.user_id == user.id && u.conn == conn) || to.is_some_and(|t| t != u.user_id) {
                    continue;
                }
                s.push_conn(u.user_id, u.conn, &out);
            }
        }
        // The Up next list: add, remove, or go on to the next one. "next" with the number of what's
        // playing only goes on if that's still playing, so when every player reaches the end at
        // once, only one of them moves the call on.
        "watch_queue" => {
            let room = v["room"].as_str().unwrap_or("").to_string();
            let Some(audience) = watch_audience(&s, &room, user.id, conn) else { return };
            let old = s.watch.lock().unwrap().get(&room).cloned();
            let mut st = match old {
                Some(o) => o,
                None => {
                    // adding with nothing on starts it
                    if v["op"].as_str() != Some("add") {
                        return;
                    }
                    let Some(src) = clean_watch_src(&v["src"]) else { return };
                    let state = json!({"src": src, "playing": true, "pos": 0.0, "rate": 1.0, "at": db::now(), "by": user.display, "queue": [], "n": 1});
                    watch_publish(&s, &room, Some(state), &audience);
                    return;
                }
            };
            let mut queue: Vec<Value> = st["queue"].as_array().cloned().unwrap_or_default();
            match v["op"].as_str().unwrap_or("") {
                "add" => {
                    let Some(mut src) = clean_watch_src(&v["src"]) else { return };
                    if queue.len() >= 30 {
                        return;
                    }
                    src["added_by"] = json!(user.display);
                    queue.push(src);
                }
                "remove" => {
                    let k = v["k"].as_u64().unwrap_or(u64::MAX) as usize;
                    if k >= queue.len() {
                        return;
                    }
                    queue.remove(k);
                }
                "move" => {
                    let (k, to) = (v["k"].as_u64().unwrap_or(u64::MAX) as usize, v["to"].as_u64().unwrap_or(u64::MAX) as usize);
                    if k >= queue.len() || to >= queue.len() {
                        return;
                    }
                    let x = queue.remove(k);
                    queue.insert(to, x);
                }
                "next" => {
                    if v["n"].as_i64().is_some_and(|n| Some(n) != st["n"].as_i64()) || queue.is_empty() {
                        return;
                    }
                    let mut src = queue.remove(0);
                    if let Some(o) = src.as_object_mut() {
                        o.remove("added_by");
                    }
                    st["src"] = src;
                    st["playing"] = json!(true);
                    st["pos"] = json!(0.0);
                    st["at"] = json!(db::now());
                    st["by"] = json!(user.display);
                    st["n"] = json!(st["n"].as_i64().unwrap_or(0) + 1);
                }
                _ => return,
            }
            st["queue"] = json!(queue);
            watch_publish(&s, &room, Some(st), &audience);
        }
        "voice_state" => {
            let mut rooms = vec![];
            {
                let mut voice = s.voice.lock().unwrap();
                for (room, list) in voice.iter_mut() {
                    for u in list.iter_mut().filter(|u| u.user_id == user.id && u.conn == conn) {
                        // a listener on a Podium stays muted
                        u.muted = !u.speaker || u.mod_muted || v["muted"].as_bool().unwrap_or(u.muted);
                        u.deafened = u.mod_deafened || v["deafened"].as_bool().unwrap_or(u.deafened);
                        u.sharing = v["sharing"].as_bool().unwrap_or(u.sharing);
                        rooms.push(room.clone());
                    }
                }
            }
            for r in rooms {
                s.broadcast_room(&r);
            }
        }
        // WebRTC offers/answers/candidates, passed between two people in the same call.
        "rtc" => {
            let (to, to_conn) = (v["to"].as_i64().unwrap_or(0), v["to_conn"].as_u64().unwrap_or(0));
            let together = {
                let voice = s.voice.lock().unwrap();
                voice.values().any(|l| l.iter().any(|u| u.user_id == user.id && u.conn == conn) && l.iter().any(|u| u.user_id == to && u.conn == to_conn))
            };
            if together {
                s.push_conn(to, to_conn, &json!({"t": "rtc", "from": user.id, "from_conn": conn, "data": v["data"]}));
            }
        }
        "typing" => {
            if let Some(ch) = v["channel"].as_i64() {
                let members = {
                    let c = s.db.lock().unwrap();
                    match db::channel_space(&c, ch) {
                        Some((sp, _)) => {
                            let px = crate::perms::Ctx::load(&c, sp);
                            if px.sees(user.id, ch) { px.viewers(ch) } else { vec![] }
                        }
                        _ => vec![],
                    }
                };
                let others: Vec<i64> = members.into_iter().filter(|m| *m != user.id).collect();
                s.push(&others, &json!({"t": "typing", "channel": ch, "user": user.json()}));
            }
        }
        _ => {}
    }
}

/// The people in a call, if this connection is one of them (only they may change what it watches).
fn watch_audience(s: &AppState, room: &str, user: i64, conn: u64) -> Option<Vec<VoiceUser>> {
    let voice = s.voice.lock().unwrap();
    let list = voice.get(room).cloned().unwrap_or_default();
    list.iter().any(|u| u.user_id == user && u.conn == conn).then_some(list)
}
/// What to watch: a link, a file in a message, or everyone's own copy.
fn clean_watch_src(src: &Value) -> Option<Value> {
    let kind = src["kind"].as_str().unwrap_or("");
    let ok = match kind {
        "url" => src["url"].as_str().map(|u| (u.starts_with("https://") || u.starts_with("http://")) && u.len() < 2000).unwrap_or(false),
        "msg" => src["mid"].is_string() || src["mid"].is_i64(),
        "own" => true,
        _ => false,
    };
    if !ok {
        return None;
    }
    let txt = |k: &str, n: usize| src[k].as_str().unwrap_or("").chars().take(n).collect::<String>();
    let mid = if src["mid"].is_string() { json!(txt("mid", 80)) } else { src["mid"].clone() };
    Some(json!({"kind": kind, "url": txt("url", 2000), "mid": mid, "i": src["i"].as_u64().unwrap_or(0).min(64), "name": txt("name", 200), "duration": src["duration"].as_f64().unwrap_or(0.0)}))
}
fn clean_watch_queue(q: &Value) -> Value {
    let list: Vec<Value> = q.as_array().map(|a| a.iter().take(30).filter_map(|x| {
        let mut c = clean_watch_src(x)?;
        c["added_by"] = json!(x["added_by"].as_str().unwrap_or("").chars().take(60).collect::<String>());
        Some(c)
    }).collect()).unwrap_or_default();
    json!(list)
}
fn watch_publish(s: &AppState, room: &str, state: Option<Value>, audience: &[VoiceUser]) {
    match &state {
        Some(x) => s.watch.lock().unwrap().insert(room.to_string(), x.clone()),
        None => s.watch.lock().unwrap().remove(room),
    };
    for u in audience {
        s.push_conn(u.user_id, u.conn, &json!({"t": "watch", "room": room, "state": state, "now": db::now()}));
    }
}

/// What a call keeps of one thing it does together.
#[derive(Default)]
pub(crate) struct Kept {
    state: Value,
    list: Vec<Value>,
    bytes: usize,
}
