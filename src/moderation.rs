//! Moderation: the activity log, time-outs, slow mode, automatic filters, invite codes that
//! expire or run out, and reported messages.

use crate::db::{self, User};
use crate::server::{bad, dberr, forbidden, need, need_in, not_found, space_changed, ApiErr, AppState, R, S};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

// ---------- the activity log ----------

/// Notes a moderator's or admin's action in the space's activity log.
pub fn log(s: &AppState, space: i64, by: i64, action: &str, target: Option<i64>, detail: &str) {
    let c = s.db.lock().unwrap();
    log_with(&c, space, by, action, target, detail);
}

pub fn log_with(c: &Connection, space: i64, by: i64, action: &str, target: Option<i64>, detail: &str) {
    let detail: String = detail.chars().take(500).collect();
    let _ = c.execute("INSERT INTO audit(space_id, by_id, action, target_id, detail, created) VALUES(?1,?2,?3,?4,?5,?6)", params![space, by, action, target, detail, db::now()]);
    // the log keeps the newest 5000 entries of each space
    let _ = c.execute("DELETE FROM audit WHERE space_id=?1 AND id <= (SELECT id FROM audit WHERE space_id=?1 ORDER BY id DESC LIMIT 1 OFFSET 5000)", [space]);
}

#[derive(Deserialize)]
pub struct AuditQ {
    before: Option<i64>,
    action: Option<String>,
}

pub async fn audit(State(s): S, h: HeaderMap, Path(space): Path<i64>, Query(q): Query<AuditQ>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "view_audit")?;
    let c = s.db.lock().unwrap();
    let mut st = c
        .prepare(
            "SELECT a.id, a.action, a.by_id, bu.display, a.target_id, tu.display, a.detail, a.created FROM audit a LEFT JOIN users bu ON bu.id=a.by_id LEFT JOIN users tu ON tu.id=a.target_id
             WHERE a.space_id=?1 AND a.id < ?2 AND (?3 = '' OR a.action = ?3) ORDER BY a.id DESC LIMIT 100",
        )
        .map_err(dberr)?;
    let list: Vec<Value> = st
        .query_map(params![space, q.before.unwrap_or(i64::MAX), q.action.unwrap_or_default()], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "action": r.get::<_, String>(1)?, "by_id": r.get::<_, i64>(2)?, "by": r.get::<_, Option<String>>(3)?,
                      "target_id": r.get::<_, Option<i64>>(4)?, "target": r.get::<_, Option<String>>(5)?, "detail": r.get::<_, String>(6)?, "created": r.get::<_, i64>(7)?}))
        })
        .map_err(dberr)?
        .flatten()
        .collect();
    Ok(Json(json!({"entries": list})))
}

// ---------- time-outs ----------

#[derive(Deserialize)]
pub struct TimeoutReq {
    /// how long; 0 ends a time-out
    minutes: i64,
    reason: Option<String>,
}

/// A time-out: for a while the person can read but not write, react, attach files or talk.
pub async fn timeout(State(s): S, h: HeaderMap, Path((space, uid)): Path<(i64, i64)>, Json(r): Json<TimeoutReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, space, u.id, "timeout")?;
    if px.base(uid).is_none() {
        return Err(not_found());
    }
    if uid == u.id || px.level(uid) >= px.level(u.id) || px.is_admin(uid) {
        return Err(forbidden());
    }
    let minutes = r.minutes.clamp(0, 28 * 24 * 60);
    let until = (minutes > 0).then(|| db::now() + minutes * 60_000);
    let reason: String = r.reason.unwrap_or_default().trim().chars().take(200).collect();
    s.db.lock().unwrap().execute("UPDATE members SET quiet_until=?1 WHERE space_id=?2 AND user_id=?3", params![until, space, uid]).map_err(dberr)?;
    let what = if minutes == 0 { "ended".to_string() } else { human_minutes(minutes) };
    log(&s, space, u.id, if minutes == 0 { "untimeout" } else { "timeout" }, Some(uid), &if reason.is_empty() { what } else { format!("{what} · {reason}") });
    // out of any call in this space
    if minutes > 0 {
        kick_from_calls(&s, space, uid);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true, "until": until})))
}

pub fn human_minutes(m: i64) -> String {
    match m {
        m if m % (24 * 60) == 0 => format!("{} day{}", m / (24 * 60), if m == 24 * 60 { "" } else { "s" }),
        m if m % 60 == 0 => format!("{} hour{}", m / 60, if m == 60 { "" } else { "s" }),
        m => format!("{m} minute{}", if m == 1 { "" } else { "s" }),
    }
}

/// Takes someone out of the space's voice channels (they are told, and their app hangs up).
pub fn kick_from_calls(s: &AppState, space: i64, uid: i64) {
    let rooms: Vec<String> = {
        let c = s.db.lock().unwrap();
        let mut st = match c.prepare("SELECT id FROM channels WHERE space_id=?1") {
            Ok(st) => st,
            Err(_) => return,
        };
        st.query_map([space], |r| r.get::<_, i64>(0)).map(|r| r.flatten().map(|id| format!("ch:{id}")).collect()).unwrap_or_default()
    };
    s.push(&[uid], &json!({"t": "voice_kicked", "rooms": rooms}));
    s.drop_from_rooms(uid, &rooms);
}

// ---------- slow mode and filters (checked as a message is posted) ----------

#[derive(Default, Clone)]
pub struct Filters {
    pub words: Vec<String>,
    pub links: bool,
    pub invites: bool,
    pub caps: bool,
    pub flood: bool,
    /// the most people one message may mention (0 = no limit)
    pub mentions: i64,
    /// 'block', or 'timeout' (block and a 10 minute time-out)
    pub action: String,
    /// role ids the filters leave alone
    pub exempt: Vec<i64>,
}

pub fn load_filters(c: &Connection, space: i64) -> Option<Filters> {
    c.query_row("SELECT words, links, invites, caps, flood, mentions, action, exempt FROM filters WHERE space_id=?1", [space], |r| {
        Ok(Filters {
            words: serde_json::from_str(&r.get::<_, String>(0)?).unwrap_or_default(),
            links: r.get(1)?,
            invites: r.get(2)?,
            caps: r.get(3)?,
            flood: r.get(4)?,
            mentions: r.get(5)?,
            action: r.get(6)?,
            exempt: serde_json::from_str(&r.get::<_, String>(7)?).unwrap_or_default(),
        })
    })
    .optional()
    .ok()
    .flatten()
}

fn filters_json(f: &Filters) -> Value {
    json!({"words": f.words, "links": f.links, "invites": f.invites, "caps": f.caps, "flood": f.flood, "mentions": f.mentions, "action": if f.action.is_empty() { "block" } else { f.action.as_str() }, "exempt": f.exempt})
}

/// A filter word matches whole words; * stands for any letters ("bad*" catches "badly").
fn word_hit(text: &str, word: &str) -> bool {
    let w = word.trim().to_lowercase();
    if w.is_empty() {
        return false;
    }
    let words: Vec<&str> = text.split(|c: char| !c.is_alphanumeric() && c != '*' && c != '\'').filter(|x| !x.is_empty()).collect();
    let (pre, suf) = (w.ends_with('*'), w.starts_with('*'));
    let core = w.trim_matches('*');
    if core.is_empty() {
        return false;
    }
    // a phrase of several words is looked for as it is
    if core.contains(' ') {
        return text.contains(core);
    }
    words.iter().any(|t| match (suf, pre) {
        (true, true) => t.contains(core),
        (false, true) => t.starts_with(core),
        (true, false) => t.ends_with(core),
        _ => *t == core,
    })
}

fn has_link(text: &str) -> bool {
    let t = text.to_lowercase();
    t.contains("http://") || t.contains("https://") || t.contains("www.")
}

/// Text that looks like an invite to another chat service or another comms host.
fn has_invite(text: &str) -> bool {
    let t = text.to_lowercase();
    ["discord.gg/", "discord.com/invite", "t.me/", "chat.whatsapp.com", "join.slack.com", "guilded.gg/"].iter().any(|p| t.contains(p))
}

fn shouting(text: &str) -> bool {
    let letters: Vec<char> = text.chars().filter(|c| c.is_alphabetic()).collect();
    letters.len() >= 12 && letters.iter().filter(|c| c.is_uppercase()).count() * 10 >= letters.len() * 8
}

fn mention_count(text: &str) -> i64 {
    text.split_whitespace().filter(|w| w.starts_with('@') && w.len() > 2).count() as i64
}

/// Checks slow mode and the space's filters before a message is posted (or edited). Moderators
/// (who may manage messages) and exempt roles pass.
pub fn check_post(s: &AppState, user: &User, channel: i64, space: i64, body: &str, px: &crate::perms::Ctx, editing: bool) -> Result<(), ApiErr> {
    let staff = px.can_in(user.id, channel, "manage_messages");
    let c = s.db.lock().unwrap();
    if !editing && !staff {
        let slow: i64 = c.query_row("SELECT slow FROM channels WHERE id=?1", [channel], |r| r.get(0)).unwrap_or(0);
        if slow > 0 {
            let last: Option<i64> = c.query_row("SELECT MAX(created) FROM messages WHERE channel_id=?1 AND author_id=?2", params![channel, user.id], |r| r.get(0)).unwrap_or(None);
            if let Some(last) = last {
                let wait = slow * 1000 - (db::now() - last);
                if wait > 0 {
                    return Err(ApiErr(StatusCode::TOO_MANY_REQUESTS, format!("slow mode is on here: you can write again in {}", human_seconds((wait + 999) / 1000))));
                }
            }
        }
    }
    let Some(f) = load_filters(&c, space) else { return Ok(()) };
    if staff || user.is_bot() || px.is_admin(user.id) {
        return Ok(());
    }
    if px.members.get(&user.id).map(|m| m.1.iter().any(|r| f.exempt.contains(r))).unwrap_or(false) {
        return Ok(());
    }
    let lower = body.to_lowercase();
    let mut why: Option<String> = None;
    if let Some(w) = f.words.iter().find(|w| word_hit(&lower, w)) {
        let _ = w;
        why = Some("it has a word this space doesn't allow".into());
    } else if f.links && has_link(body) {
        why = Some("links aren't allowed here".into());
    } else if f.invites && has_invite(body) {
        why = Some("invites to other places aren't allowed here".into());
    } else if f.caps && shouting(body) {
        why = Some("it's mostly capital letters".into());
    } else if f.mentions > 0 && mention_count(body) > f.mentions {
        why = Some(format!("it mentions more than {} people", f.mentions));
    } else if f.flood && !editing {
        let since = db::now() - 10_000;
        let recent: Vec<String> = {
            let mut st = c.prepare("SELECT m.body FROM messages m JOIN channels ch ON ch.id=m.channel_id WHERE ch.space_id=?1 AND m.author_id=?2 AND m.created > ?3").map_err(dberr)?;
            let v = st.query_map(params![space, user.id, since], |r| r.get(0)).map_err(dberr)?.flatten().collect();
            v
        };
        if recent.len() >= 5 || (recent.iter().filter(|b| b.trim() == body.trim()).count() >= 2 && !body.trim().is_empty()) {
            why = Some("too many messages too quickly".into());
        }
    }
    let Some(why) = why else { return Ok(()) };
    let excerpt: String = body.chars().take(120).collect();
    log_with(&c, space, user.id, "filter", Some(user.id), &format!("{why}: {excerpt}"));
    if f.action == "timeout" {
        let until = db::now() + 10 * 60_000;
        let _ = c.execute("UPDATE members SET quiet_until=?1 WHERE space_id=?2 AND user_id=?3 AND role NOT IN ('owner','admin')", params![until, space, user.id]);
        drop(c);
        space_changed(s, space);
        return Err(ApiErr(StatusCode::FORBIDDEN, format!("not sent: {why}. You're in a 10-minute time-out.")));
    }
    Err(ApiErr(StatusCode::FORBIDDEN, format!("not sent: {why}")))
}

pub fn human_seconds(s: i64) -> String {
    if s >= 3600 {
        format!("{} h {} min", s / 3600, (s % 3600) / 60)
    } else if s >= 60 {
        format!("{} min {} s", s / 60, s % 60)
    } else {
        format!("{s} s")
    }
}

pub async fn get_filters(State(s): S, h: HeaderMap, Path(space): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_filters")?;
    let f = load_filters(&s.db.lock().unwrap(), space).unwrap_or_default();
    Ok(Json(filters_json(&f)))
}

#[derive(Deserialize)]
pub struct FiltersReq {
    words: Vec<String>,
    links: bool,
    invites: bool,
    caps: bool,
    flood: bool,
    mentions: i64,
    action: String,
    exempt: Vec<i64>,
}

pub async fn set_filters(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<FiltersReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, space, u.id, "manage_filters")?;
    let mut words: Vec<String> = r.words.iter().map(|w| w.trim().to_lowercase().chars().filter(|c| !c.is_control()).take(60).collect::<String>()).filter(|w| !w.trim_matches('*').is_empty()).collect();
    words.sort();
    words.dedup();
    words.truncate(500);
    let exempt: Vec<i64> = r.exempt.into_iter().filter(|id| px.roles.iter().any(|ro| ro.id == *id)).collect();
    let action = if r.action == "timeout" { "timeout" } else { "block" };
    let c = s.db.lock().unwrap();
    c.execute(
        "INSERT INTO filters(space_id, words, links, invites, caps, flood, mentions, action, exempt) VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)
         ON CONFLICT(space_id) DO UPDATE SET words=excluded.words, links=excluded.links, invites=excluded.invites, caps=excluded.caps, flood=excluded.flood,
            mentions=excluded.mentions, action=excluded.action, exempt=excluded.exempt",
        params![space, serde_json::to_string(&words).unwrap(), r.links, r.invites, r.caps, r.flood, r.mentions.clamp(0, 50), action, serde_json::to_string(&exempt).unwrap()],
    )
    .map_err(dberr)?;
    log_with(&c, space, u.id, "filters", None, &format!("{} words{}{}{}{}", words.len(), if r.links { ", no links" } else { "" }, if r.caps { ", no shouting" } else { "" }, if r.flood { ", no flooding" } else { "" }, if r.invites { ", no invites" } else { "" }));
    Ok(Json(json!({"ok": true})))
}

// ---------- invites ----------

pub fn invites_json(c: &Connection, space: i64) -> Vec<Value> {
    let Ok(mut st) = c.prepare("SELECT i.code, i.created_by, u.display, i.created, i.expires, i.max_uses, i.uses, i.note FROM invites i LEFT JOIN users u ON u.id=i.created_by WHERE i.space_id=?1 ORDER BY i.created DESC") else {
        return vec![];
    };
    let now = db::now();
    st.query_map([space], |r| {
        let expires: Option<i64> = r.get(4)?;
        let (max, uses): (i64, i64) = (r.get(5)?, r.get(6)?);
        Ok(json!({"code": r.get::<_, String>(0)?, "by_id": r.get::<_, i64>(1)?, "by": r.get::<_, Option<String>>(2)?, "created": r.get::<_, i64>(3)?, "expires": expires,
                  "max_uses": max, "uses": uses, "note": r.get::<_, String>(7)?, "spent": expires.map(|e| e <= now).unwrap_or(false) || (max > 0 && uses >= max)}))
    })
    .map(|r| r.flatten().collect())
    .unwrap_or_default()
}

pub async fn list_invites(State(s): S, h: HeaderMap, Path(space): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "invite")?;
    let c = s.db.lock().unwrap();
    let main: String = c.query_row("SELECT invite FROM spaces WHERE id=?1", [space], |r| r.get(0)).map_err(dberr)?;
    Ok(Json(json!({"main": main, "invites": invites_json(&c, space)})))
}

#[derive(Deserialize)]
pub struct InviteReq {
    /// hours until the code stops working (0 = never)
    hours: i64,
    /// how many people can join with it (0 = no limit)
    max_uses: i64,
    note: Option<String>,
}

pub async fn create_invite(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<InviteReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "invite")?;
    let code = db::random_token(6);
    let hours = r.hours.clamp(0, 24 * 365);
    let expires = (hours > 0).then(|| db::now() + hours * 3_600_000);
    let note: String = r.note.unwrap_or_default().trim().chars().filter(|c| !c.is_control()).take(60).collect();
    let c = s.db.lock().unwrap();
    let n: i64 = c.query_row("SELECT COUNT(*) FROM invites WHERE space_id=?1", [space], |r| r.get(0)).map_err(dberr)?;
    if n >= 200 {
        return Err(bad("this space has 200 invite codes; remove some first"));
    }
    c.execute(
        "INSERT INTO invites(code, space_id, created_by, created, expires, max_uses, note) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![code, space, u.id, db::now(), expires, r.max_uses.clamp(0, 10_000), note],
    )
    .map_err(dberr)?;
    log_with(&c, space, u.id, "invite_create", None, &format!("{code}{}{}", if hours > 0 { format!(", {hours} h") } else { String::new() }, if r.max_uses > 0 { format!(", {} uses", r.max_uses) } else { String::new() }));
    Ok(Json(json!({"code": code, "invites": invites_json(&c, space)})))
}

pub async fn delete_invite(State(s): S, h: HeaderMap, Path(code): Path<String>) -> R {
    let u = s.auth(&h)?;
    let space: i64 = s.db.lock().unwrap().query_row("SELECT space_id FROM invites WHERE code=?1", [&code], |r| r.get(0)).optional().map_err(dberr)?.ok_or_else(not_found)?;
    need(&s, space, u.id, "invite")?;
    let c = s.db.lock().unwrap();
    c.execute("DELETE FROM invites WHERE code=?1", [&code]).map_err(dberr)?;
    log_with(&c, space, u.id, "invite_delete", None, &code);
    Ok(Json(json!({"ok": true})))
}

/// The space an invite code lets you into, if it still works; uses one use of it.
pub fn use_code(c: &Connection, code: &str) -> Result<i64, ApiErr> {
    if let Some(id) = c.query_row("SELECT id FROM spaces WHERE invite=?1", [code], |r| r.get::<_, i64>(0)).optional().map_err(dberr)? {
        return Ok(id);
    }
    let row: Option<(i64, Option<i64>, i64, i64)> =
        c.query_row("SELECT space_id, expires, max_uses, uses FROM invites WHERE code=?1", [code], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).optional().map_err(dberr)?;
    let Some((space, expires, max, uses)) = row else {
        return Err(ApiErr(StatusCode::NOT_FOUND, "that invite code does not work".into()));
    };
    if expires.map(|e| e <= db::now()).unwrap_or(false) {
        return Err(ApiErr(StatusCode::GONE, "that invite code has expired; ask for a new one".into()));
    }
    if max > 0 && uses >= max {
        return Err(ApiErr(StatusCode::GONE, "that invite code has been used up; ask for a new one".into()));
    }
    Ok(space)
}

pub fn count_use(c: &Connection, code: &str) {
    let _ = c.execute("UPDATE invites SET uses=uses+1 WHERE code=?1", [code]);
}

// ---------- reports ----------

#[derive(Deserialize)]
pub struct ReportReq {
    reason: Option<String>,
}

/// Flags a message to the space's moderators. The report keeps a copy of the message, so it
/// still makes sense if the message is edited or deleted.
pub async fn report(State(s): S, h: HeaderMap, Path(mid): Path<i64>, Json(r): Json<ReportReq>) -> R {
    let u = s.auth(&h)?;
    let (channel, _px) = crate::server::message_place(&s, mid, u.id)?;
    let (space, _, _) = need_in(&s, channel, u.id, "view")?;
    let reason: String = r.reason.unwrap_or_default().trim().chars().filter(|c| !c.is_control() || *c == '\n').take(500).collect();
    let handlers = {
        let c = s.db.lock().unwrap();
        let m = db::message_json(&c, mid).ok_or_else(not_found)?;
        let author = m["author"]["id"].as_i64().unwrap_or(0);
        if author == u.id {
            return Err(bad("you can't report your own message"));
        }
        let dup = c.query_row("SELECT 1 FROM reports WHERE message_id=?1 AND by_id=?2 AND closed IS NULL", params![mid, u.id], |_| Ok(())).is_ok();
        if dup {
            return Err(ApiErr(StatusCode::CONFLICT, "you've already reported this message".into()));
        }
        let snap = json!({"body": m["body"], "files": m["files"], "author": m["author"], "created": m["created"]});
        c.execute(
            "INSERT INTO reports(space_id, message_id, channel_id, author_id, snapshot, by_id, reason, created) VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
            params![space, mid, channel, author, snap.to_string(), u.id, reason, db::now()],
        )
        .map_err(dberr)?;
        let px = crate::perms::Ctx::load(&c, space);
        db::space_members(&c, space).into_iter().filter(|m| px.can(*m, "handle_reports")).collect::<Vec<_>>()
    };
    s.push(&handlers, &json!({"t": "report", "space": space}));
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
pub struct ReportsQ {
    closed: Option<bool>,
}

pub async fn list_reports(State(s): S, h: HeaderMap, Path(space): Path<i64>, Query(q): Query<ReportsQ>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "handle_reports")?;
    let c = s.db.lock().unwrap();
    let mut st = c
        .prepare(
            "SELECT r.id, r.message_id, r.channel_id, ch.name, r.author_id, r.snapshot, r.by_id, bu.display, r.reason, r.created, r.closed, cu.display, r.outcome,
                (SELECT 1 FROM messages m WHERE m.id=r.message_id)
             FROM reports r LEFT JOIN users bu ON bu.id=r.by_id LEFT JOIN users cu ON cu.id=r.closed_by LEFT JOIN channels ch ON ch.id=r.channel_id
             WHERE r.space_id=?1 AND (r.closed IS NULL) = ?2 ORDER BY r.id DESC LIMIT 200",
        )
        .map_err(dberr)?;
    let list: Vec<Value> = st
        .query_map(params![space, !q.closed.unwrap_or(false)], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "message_id": r.get::<_, Option<i64>>(1)?, "channel_id": r.get::<_, Option<i64>>(2)?, "channel": r.get::<_, Option<String>>(3)?,
                      "author_id": r.get::<_, Option<i64>>(4)?, "message": serde_json::from_str::<Value>(&r.get::<_, String>(5)?).unwrap_or_default(),
                      "by_id": r.get::<_, i64>(6)?, "by": r.get::<_, Option<String>>(7)?, "reason": r.get::<_, String>(8)?, "created": r.get::<_, i64>(9)?,
                      "closed": r.get::<_, Option<i64>>(10)?, "closed_by": r.get::<_, Option<String>>(11)?, "outcome": r.get::<_, String>(12)?,
                      "still_there": r.get::<_, Option<i64>>(13)?.is_some()}))
        })
        .map_err(dberr)?
        .flatten()
        .collect();
    Ok(Json(json!({"reports": list})))
}

#[derive(Deserialize)]
pub struct CloseReq {
    /// what was done, in a few words ("dismissed", "deleted the message", "time-out", "banned")
    outcome: String,
}

pub async fn close_report(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<CloseReq>) -> R {
    let u = s.auth(&h)?;
    let (space, author): (i64, Option<i64>) = s.db.lock().unwrap().query_row("SELECT space_id, author_id FROM reports WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    need(&s, space, u.id, "handle_reports")?;
    let outcome: String = r.outcome.trim().chars().filter(|c| !c.is_control()).take(80).collect();
    {
        let c = s.db.lock().unwrap();
        c.execute("UPDATE reports SET closed=?1, closed_by=?2, outcome=?3 WHERE id=?4 AND closed IS NULL", params![db::now(), u.id, outcome, id]).map_err(dberr)?;
        log_with(&c, space, u.id, "report_closed", author, &outcome);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

// ---------- moderating people in voice channels ----------

#[derive(Deserialize)]
pub struct VoiceAction {
    /// mute or unmute them for everyone
    mute: Option<bool>,
    /// deafen or undeafen them (they hear nobody, and can't talk either)
    deafen: Option<bool>,
    /// a voice channel of this space to move them to
    move_to: Option<i64>,
    /// take them out of the call
    #[serde(default)]
    disconnect: bool,
}

/// Mutes, deafens, moves or disconnects someone in this space's voice channels (moderators).
pub async fn voice_action(State(s): S, h: HeaderMap, Path((space, uid)): Path<(i64, i64)>, Json(r): Json<VoiceAction>) -> R {
    let u = s.auth(&h)?;
    if r.mute.is_some() || r.deafen.is_some() {
        need(&s, space, u.id, "mute_members")?;
    }
    if r.move_to.is_some() || r.disconnect {
        need(&s, space, u.id, "move_members")?;
    }
    let (display, target_room) = {
        let c = s.db.lock().unwrap();
        let theirs = db::role(&c, space, uid).ok_or_else(not_found)?;
        let mine = db::role(&c, space, u.id).ok_or_else(not_found)?;
        if uid != u.id && db::rank(&theirs) >= db::rank(&mine) && db::rank(&mine) < 3 {
            return Err(forbidden());
        }
        let display: String = c.query_row("SELECT display FROM users WHERE id=?1", [uid], |r| r.get(0)).map_err(dberr)?;
        let target = match r.move_to {
            Some(ch) => match db::channel_space(&c, ch) {
                Some((sp, kind)) if sp == space && (kind == "voice" || kind == "stage") => Some(format!("ch:{ch}")),
                _ => return Err(bad("that isn't a voice channel of this space")),
            },
            None => None,
        };
        (display, target)
    };
    // the space's voice rooms they are in now
    let rooms: Vec<String> = {
        let c = s.db.lock().unwrap();
        let ids: Vec<i64> = c.prepare("SELECT id FROM channels WHERE space_id=?1").and_then(|mut st| st.query_map([space], |r| r.get(0)).map(|r| r.flatten().collect())).unwrap_or_default();
        drop(c);
        let voice = s.voice.lock().unwrap();
        ids.iter().map(|id| format!("ch:{id}")).filter(|room| voice.get(room).is_some_and(|l| l.iter().any(|v| v.user_id == uid))).collect()
    };
    if r.mute.is_some() || r.deafen.is_some() {
        let held = {
            let mut held = s.voice_held.lock().unwrap();
            let e = held.entry((space, uid)).or_insert((false, false));
            if let Some(m) = r.mute {
                e.0 = m;
            }
            if let Some(d) = r.deafen {
                e.1 = d;
            }
            let v = *e;
            if v == (false, false) {
                held.remove(&(space, uid));
            }
            v
        };
        {
            let mut voice = s.voice.lock().unwrap();
            for room in &rooms {
                for v in voice.get_mut(room).into_iter().flatten().filter(|v| v.user_id == uid) {
                    v.mod_muted = held.0;
                    v.mod_deafened = held.1;
                    if held.0 {
                        v.muted = true;
                    }
                    if held.1 {
                        v.deafened = true;
                    }
                }
            }
        }
        s.push(&[uid], &json!({"t": "voice_held", "space": space, "muted": held.0, "deafened": held.1, "by": u.display}));
        for room in &rooms {
            s.broadcast_room(room);
        }
        let what = match (r.mute, r.deafen) {
            (Some(true), _) => "voice_mute",
            (Some(false), _) => "voice_unmute",
            (_, Some(true)) => "voice_deafen",
            _ => "voice_undeafen",
        };
        log(&s, space, u.id, what, Some(uid), "");
    }
    if let Some(to) = &target_room {
        if rooms.is_empty() {
            return Err(bad(&format!("{display} isn't in a voice channel")));
        }
        if !s.may_join_room(to, uid) {
            return Err(bad(&format!("{display} can't join that channel")));
        }
        // their app leaves and joins the new channel by itself
        let label = {
            let c = s.db.lock().unwrap();
            let ch: i64 = to[3..].parse().unwrap_or(0);
            let (sp, name): (String, String) = c
                .query_row("SELECT s.name, c.name FROM channels c JOIN spaces s ON s.id=c.space_id WHERE c.id=?1", [ch], |r| Ok((r.get(0)?, r.get(1)?)))
                .unwrap_or_default();
            format!("{sp} / {name}")
        };
        s.push(&[uid], &json!({"t": "voice_move", "room": to, "label": label, "by": u.display}));
        log(&s, space, u.id, "voice_move", Some(uid), &label);
    } else if r.disconnect {
        if rooms.is_empty() {
            return Err(bad(&format!("{display} isn't in a voice channel")));
        }
        s.push(&[uid], &json!({"t": "voice_kicked", "rooms": rooms, "by": u.display, "why": "disconnect"}));
        s.drop_from_rooms(uid, &rooms);
        log(&s, space, u.id, "voice_disconnect", Some(uid), "");
    }
    Ok(Json(json!({"ok": true})))
}
