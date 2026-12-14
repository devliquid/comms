//! People: profiles (about me, banner), nicknames in a space, friends and blocking.

use crate::db;
use crate::server::{bad, dberr, forbidden, need, not_found, space_changed, ApiErr, AppState, R, S};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use rusqlite::{params, Connection, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

/// A banner is a colour (#rrggbb) or a picture uploaded to this host (/files/...).
pub fn clean_banner(b: &str) -> Option<String> {
    let b = b.trim();
    if b.is_empty() {
        return Some(String::new());
    }
    if b.len() == 7 && b.starts_with('#') && b[1..].chars().all(|c| c.is_ascii_hexdigit()) {
        return Some(b.to_lowercase());
    }
    if b.starts_with("/files/") && b.len() < 300 && !b.contains("..") && !b.chars().any(|c| c.is_control() || c == '"' || c == '\'') {
        return Some(b.to_string());
    }
    None
}

pub fn clean_about(a: &str) -> String {
    a.trim().chars().filter(|c| !c.is_control() || *c == '\n').take(400).collect()
}

// ---------- friends ----------

/// 'yes', 'out' (I asked), 'in' (they asked) or ''.
fn friend_state(c: &Connection, me: i64, other: i64) -> String {
    c.query_row("SELECT state FROM friends WHERE user_id=?1 AND other_id=?2", params![me, other], |r| r.get(0)).unwrap_or_default()
}

/// Whether `user` has blocked this address.
pub fn blocked(c: &Connection, user: i64, addr: &str) -> bool {
    c.query_row("SELECT 1 FROM blocks WHERE user_id=?1 AND target=?2", params![user, addr.to_lowercase()], |_| Ok(())).is_ok()
}

pub fn friends_json(s: &AppState, c: &Connection, me: i64) -> Value {
    let Ok(mut st) = c.prepare(
        "SELECT f.other_id, u.name, u.display, f.state, u.status, u.status_text, u.banner FROM friends f JOIN users u ON u.id=f.other_id WHERE f.user_id=?1 ORDER BY lower(u.display)",
    ) else {
        return json!([]);
    };
    let list: Vec<Value> = st
        .query_map([me], |r| {
            let id: i64 = r.get(0)?;
            let status: String = r.get(4)?;
            Ok(json!({"id": id, "name": r.get::<_, String>(1)?, "display": r.get::<_, String>(2)?, "state": r.get::<_, String>(3)?,
                      "status": if status == "invisible" { String::new() } else { status }, "status_text": r.get::<_, String>(5)?, "banner": r.get::<_, String>(6)?}))
        })
        .map(|r| r.flatten().collect())
        .unwrap_or_default();
    let _ = s;
    json!(list)
}

pub fn blocks_json(c: &Connection, me: i64) -> Value {
    let Ok(mut st) = c.prepare("SELECT target, created FROM blocks WHERE user_id=?1 ORDER BY created DESC") else { return json!([]) };
    json!(st.query_map([me], |r| Ok(json!({"addr": r.get::<_, String>(0)?, "created": r.get::<_, i64>(1)?}))).map(|r| r.flatten().collect::<Vec<_>>()).unwrap_or_default())
}

pub async fn list_friends(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    Ok(Json(json!({"friends": friends_json(&s, &c, u.id)})))
}

#[derive(Deserialize)]
pub struct FriendReq {
    name: String,
}

/// Asks someone on this host to be friends, or says yes to their request.
pub async fn add_friend(State(s): S, h: HeaderMap, Json(r): Json<FriendReq>) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(forbidden());
    }
    let name = r.name.trim().trim_start_matches('@').to_lowercase();
    let name = name.strip_suffix(&format!("@{}", s.cfg.host)).unwrap_or(&name).to_string();
    if name.contains('@') {
        return Err(bad("friends are people on this host for now; you can still message people on other hosts privately"));
    }
    let state = {
        let c = s.db.lock().unwrap();
        let other = db::user_by_name(&c, &name).filter(|o| !o.is_bot()).ok_or_else(|| ApiErr(StatusCode::NOT_FOUND, format!("nobody called {name} here")))?;
        if other.id == u.id {
            return Err(bad("that's you"));
        }
        // someone who blocked you can't get requests from you (and you can't befriend someone you blocked)
        if blocked(&c, other.id, &s.addr(&u.name)) || blocked(&c, u.id, &s.addr(&other.name)) {
            return Err(ApiErr(StatusCode::FORBIDDEN, "you can't add this person".into()));
        }
        let now = db::now();
        let state = match friend_state(&c, u.id, other.id).as_str() {
            "yes" => "yes",
            "in" => {
                c.execute("UPDATE friends SET state='yes' WHERE (user_id=?1 AND other_id=?2) OR (user_id=?2 AND other_id=?1)", params![u.id, other.id]).map_err(dberr)?;
                "yes"
            }
            _ => {
                c.execute("INSERT OR REPLACE INTO friends(user_id, other_id, state, created) VALUES(?1,?2,'out',?3)", params![u.id, other.id, now]).map_err(dberr)?;
                c.execute("INSERT OR REPLACE INTO friends(user_id, other_id, state, created) VALUES(?2,?1,'in',?3)", params![u.id, other.id, now]).map_err(dberr)?;
                "out"
            }
        };
        if state == "out" {
            crate::alerts::add(&s, &c, other.id, &format!("{} wants to be your friend", u.display), "Open comms to answer", "friends");
        }
        (state, other)
    };
    let (state, other) = state;
    s.push(&[u.id], &json!({"t": "friends"}));
    s.push(&[other.id], &json!({"t": "friends", "request": if state == "out" { json!(u.json()) } else { Value::Null }, "accepted": if state == "yes" { json!(u.json()) } else { Value::Null }}));
    if state == "yes" {
        // friends see each other come and go
        s.push_presence(u.id);
        s.push_presence(other.id);
    }
    Ok(Json(json!({"state": state})))
}

/// Everyone on this host who is on right now and lets themselves be found (Friends → Online), so
/// you can ask them to be friends. Invisible people, bots, people who turned it off in Settings →
/// Privacy, and anyone who blocked you or whom you blocked are left out.
pub async fn online_people(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let ids: Vec<i64> = s.clients.lock().unwrap().iter().filter(|(id, l)| **id != u.id && !l.is_empty()).map(|(id, _)| *id).collect();
    let ids: Vec<i64> = ids.into_iter().filter(|id| s.visible(*id)).collect();
    let c = s.db.lock().unwrap();
    let me = s.addr(&u.name);
    let mut people = vec![];
    for id in ids {
        let row = c
            .query_row("SELECT name, display, kind, status, status_text, listed FROM users WHERE id=?1", [id], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?, r.get::<_, String>(4)?, r.get::<_, i64>(5)?))
            })
            .optional()
            .map_err(dberr)?;
        let Some((name, display, kind, status, status_text, listed)) = row else { continue };
        if !kind.is_empty() || listed == 0 || blocked(&c, id, &me) || blocked(&c, u.id, &s.addr(&name)) {
            continue;
        }
        people.push(json!({"id": id, "name": name, "display": display, "status": status, "status_text": status_text, "friend": friend_state(&c, u.id, id)}));
    }
    people.sort_by_key(|p| p["display"].as_str().unwrap_or("").to_lowercase());
    people.truncate(300);
    Ok(Json(json!({"people": people})))
}

// ---------- adding people to a space ----------

/// Invitations to spaces waiting for this person (shown on their left bar until they join or say no).
pub fn space_invites_json(c: &Connection, me: i64) -> Value {
    let mut st = c
        .prepare("SELECT i.space_id, s.name, u.name, u.display FROM space_invites i JOIN spaces s ON s.id=i.space_id JOIN users u ON u.id=i.from_id WHERE i.user_id=?1 ORDER BY i.created")
        .unwrap();
    let rows = st.query_map([me], |r| Ok(json!({"space_id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "from": {"name": r.get::<_, String>(2)?, "display": r.get::<_, String>(3)?}})));
    Value::Array(rows.map(|r| r.flatten().collect()).unwrap_or_default())
}

/// Makes this person a member and tells everyone: the space shows up on their left bar and stays.
fn put_in_space(s: &AppState, space: i64, user: i64, by: i64) -> Result<(), ApiErr> {
    let audience = {
        let c = s.db.lock().unwrap();
        if c.query_row("SELECT 1 FROM bans WHERE space_id=?1 AND user_id=?2", params![space, user], |_| Ok(())).is_ok() {
            return Err(ApiErr(StatusCode::FORBIDDEN, "they are banned from this space".into()));
        }
        let n = c.execute("INSERT OR IGNORE INTO members(space_id, user_id, role, joined) VALUES(?1,?2,'member',?3)", params![space, user, db::now()]).map_err(dberr)?;
        c.execute("DELETE FROM space_invites WHERE user_id=?1 AND space_id=?2", params![user, space]).map_err(dberr)?;
        if n == 1 {
            crate::moderation::log_with(&c, space, by, "join", Some(user), if by == user { "invited" } else { "added" });
        }
        db::space_members(&c, space)
    };
    s.push(&audience, &json!({"t": "space_changed", "space": space}));
    s.push(&[user], &json!({"t": "space_invites"}));
    s.push_presence(user);
    for m in audience.iter().filter(|m| **m != user) {
        if s.visible(*m) {
            let (status, text) = s.status(*m);
            s.push(&[user], &json!({"t": "presence", "user": m, "online": true, "status": status, "status_text": text}));
        }
    }
    Ok(())
}

#[derive(Deserialize)]
pub struct AddPerson {
    user_id: i64,
}

/// Adds someone to a space from Invite people: a friend goes straight in, anyone else gets the
/// space on their left bar as an invitation they can join with one click (or turn down).
pub async fn add_to_space(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<AddPerson>) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(forbidden());
    }
    crate::server::need(&s, space, u.id, "invite")?;
    let (friend, other, space_name) = {
        let c = s.db.lock().unwrap();
        let other: Option<(String, String, String)> =
            c.query_row("SELECT name, display, kind FROM users WHERE id=?1", [r.user_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?;
        let (name, display, kind) = other.ok_or_else(not_found)?;
        if !kind.is_empty() || r.user_id == u.id {
            return Err(bad("you can't add them"));
        }
        if blocked(&c, r.user_id, &s.addr(&u.name)) || blocked(&c, u.id, &s.addr(&name)) {
            return Err(ApiErr(StatusCode::FORBIDDEN, "you can't add this person".into()));
        }
        if c.query_row("SELECT 1 FROM members WHERE space_id=?1 AND user_id=?2", params![space, r.user_id], |_| Ok(())).is_ok() {
            return Err(bad(&format!("{display} is already in this space")));
        }
        if c.query_row("SELECT 1 FROM bans WHERE space_id=?1 AND user_id=?2", params![space, r.user_id], |_| Ok(())).is_ok() {
            return Err(ApiErr(StatusCode::FORBIDDEN, format!("{display} is banned from this space")));
        }
        let space_name: String = c.query_row("SELECT name FROM spaces WHERE id=?1", [space], |r| r.get(0)).map_err(dberr)?;
        (friend_state(&c, u.id, r.user_id) == "yes", display, space_name)
    };
    if friend {
        put_in_space(&s, space, r.user_id, u.id)?;
        let c = s.db.lock().unwrap();
        crate::alerts::add(&s, &c, r.user_id, &format!("{} added you to {}", u.display, space_name), "It's on your left bar now", "space");
        return Ok(Json(json!({"added": true, "display": other})));
    }
    {
        let c = s.db.lock().unwrap();
        c.execute("INSERT OR REPLACE INTO space_invites(user_id, space_id, from_id, created) VALUES(?1,?2,?3,?4)", params![r.user_id, space, u.id, db::now()]).map_err(dberr)?;
        crate::alerts::add(&s, &c, r.user_id, &format!("{} invited you to {}", u.display, space_name), "Open comms to join", "space");
    }
    s.push(&[r.user_id], &json!({"t": "space_invites", "from": u.display, "space": space_name, "space_id": space}));
    Ok(Json(json!({"invited": true, "display": other})))
}

pub async fn list_space_invites(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    Ok(Json(json!({"invites": space_invites_json(&s.db.lock().unwrap(), u.id)})))
}

/// Joins a space someone invited you to.
pub async fn accept_space_invite(State(s): S, h: HeaderMap, Path(space): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let ok = s.db.lock().unwrap().query_row("SELECT 1 FROM space_invites WHERE user_id=?1 AND space_id=?2", params![u.id, space], |_| Ok(())).is_ok();
    if !ok {
        return Err(not_found());
    }
    put_in_space(&s, space, u.id, u.id)?;
    let c = s.db.lock().unwrap();
    db::space_json(&c, space, u.id).map(Json).ok_or_else(not_found)
}

/// Says no to an invitation (it leaves the left bar).
pub async fn decline_space_invite(State(s): S, h: HeaderMap, Path(space): Path<i64>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("DELETE FROM space_invites WHERE user_id=?1 AND space_id=?2", params![u.id, space]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "space_invites"}));
    Ok(Json(json!({"ok": true})))
}

/// Removes a friend, cancels your request or turns theirs down.
pub async fn remove_friend(State(s): S, h: HeaderMap, Path(other): Path<i64>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("DELETE FROM friends WHERE (user_id=?1 AND other_id=?2) OR (user_id=?2 AND other_id=?1)", params![u.id, other]).map_err(dberr)?;
    s.push(&[u.id, other], &json!({"t": "friends"}));
    Ok(Json(json!({"ok": true})))
}

// ---------- blocking ----------

pub async fn list_blocks(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    Ok(Json(json!({"blocks": blocks_json(&s.db.lock().unwrap(), u.id)})))
}

/// Blocks someone (by their address, name@host, so people on other hosts can be blocked too):
/// their messages are hidden, they can't start a private conversation with you, call you or ask
/// to be friends, and any friendship ends.
pub async fn block(State(s): S, h: HeaderMap, Path(addr): Path<String>) -> R {
    let u = s.auth(&h)?;
    let addr = crate::server::normalize_addr(&addr, &s.cfg.host).ok_or(bad("addresses look like name or name@host"))?;
    if addr == s.addr(&u.name) {
        return Err(bad("you can't block yourself"));
    }
    let other = {
        let c = s.db.lock().unwrap();
        c.execute("INSERT OR IGNORE INTO blocks(user_id, target, created) VALUES(?1,?2,?3)", params![u.id, addr, db::now()]).map_err(dberr)?;
        let other = addr.strip_suffix(&format!("@{}", s.cfg.host)).and_then(|n| db::user_by_name(&c, n)).map(|o| o.id);
        if let Some(o) = other {
            c.execute("DELETE FROM friends WHERE (user_id=?1 AND other_id=?2) OR (user_id=?2 AND other_id=?1)", params![u.id, o]).map_err(dberr)?;
        }
        other
    };
    s.push(&[u.id], &json!({"t": "blocks"}));
    if let Some(o) = other {
        s.push(&[u.id, o], &json!({"t": "friends"}));
    }
    Ok(Json(json!({"ok": true, "addr": addr})))
}

pub async fn unblock(State(s): S, h: HeaderMap, Path(addr): Path<String>) -> R {
    let u = s.auth(&h)?;
    let addr = crate::server::normalize_addr(&addr, &s.cfg.host).ok_or(bad("addresses look like name or name@host"))?;
    s.db.lock().unwrap().execute("DELETE FROM blocks WHERE user_id=?1 AND target=?2", params![u.id, addr]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "blocks"}));
    Ok(Json(json!({"ok": true})))
}

/// For a two-person conversation: whether the other person here has blocked the sender.
pub fn dm_refused(s: &AppState, c: &Connection, members: &[String], sender: &str) -> bool {
    if members.len() != 2 {
        return false;
    }
    members.iter().filter(|m| m.as_str() != sender).any(|m| {
        m.strip_suffix(&format!("@{}", s.cfg.host)).and_then(|n| db::user_by_name(c, n)).map(|o| blocked(c, o.id, sender)).unwrap_or(false)
    })
}

// ---------- profiles ----------

#[derive(Deserialize)]
pub struct ProfileQ {
    space: Option<i64>,
}

/// Someone's profile card: about me, banner, when they joined, spaces you share, friendship.
pub async fn profile(State(s): S, h: HeaderMap, Path(id): Path<i64>, Query(q): Query<ProfileQ>) -> R {
    let u = s.auth(&h)?;
    // on now and not invisible (worked out before taking the database lock, which this needs too)
    let on_now = s.visible(id);
    let c = s.db.lock().unwrap();
    // you can see people you share a space or conversation with, your friends and requests, and yourself
    let shares: bool = id == u.id
        || c.query_row("SELECT 1 FROM members a JOIN members b ON a.space_id=b.space_id WHERE a.user_id=?1 AND b.user_id=?2", params![u.id, id], |_| Ok(())).is_ok()
        || c.query_row("SELECT 1 FROM friends WHERE user_id=?1 AND other_id=?2", params![u.id, id], |_| Ok(())).is_ok()
        || c.query_row("SELECT 1 FROM conv_local a JOIN conv_local b ON a.conv_id=b.conv_id WHERE a.user_id=?1 AND b.user_id=?2", params![u.id, id], |_| Ok(())).is_ok()
        // people in Friends → Online right now (on, and letting everyone here find them), so you can look before asking
        || (on_now && c.query_row("SELECT 1 FROM users WHERE id=?1 AND listed=1 AND kind=''", [id], |_| Ok(())).is_ok() && !blocked(&c, id, &s.addr(&u.name)));
    if !shares {
        return Err(not_found());
    }
    let (name, display, about, banner, created, kind, status, status_text): (String, String, String, String, i64, String, String, String) = c
        .query_row("SELECT name, display, about, banner, created, kind, status, status_text FROM users WHERE id=?1", [id], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?, r.get(7)?))
        })
        .optional()
        .map_err(dberr)?
        .ok_or_else(not_found)?;
    let mut st = c.prepare("SELECT s.id, s.name FROM spaces s JOIN members a ON a.space_id=s.id JOIN members b ON b.space_id=s.id WHERE a.user_id=?1 AND b.user_id=?2 ORDER BY s.name").map_err(dberr)?;
    let mutual: Vec<Value> = st.query_map(params![u.id, id], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?}))).map_err(dberr)?.flatten().collect();
    let here = q.space.and_then(|sp| {
        c.query_row("SELECT nick, joined, quiet_until FROM members WHERE space_id=?1 AND user_id=?2", params![sp, id], |r| {
            Ok(json!({"nick": r.get::<_, String>(0)?, "joined": r.get::<_, i64>(1)?, "quiet_until": r.get::<_, Option<i64>>(2)?.filter(|t| *t > db::now())}))
        })
        .ok()
    });
    let addr = s.addr(&name);
    Ok(Json(json!({
        "id": id, "name": name, "addr": addr, "display": display, "about": about, "banner": banner, "created": created, "bot": kind,
        "status": if status == "invisible" && id != u.id { String::new() } else { status }, "status_text": status_text,
        "friend": friend_state(&c, u.id, id), "blocked": blocked(&c, u.id, &addr), "mutual": mutual, "here": here,
    })))
}

#[derive(Deserialize)]
pub struct NickReq {
    nick: String,
}

/// Your nickname in a space, or (with "manage_nicks") someone else's below you.
pub async fn set_nick(State(s): S, h: HeaderMap, Path((space, uid)): Path<(i64, i64)>, Json(r): Json<NickReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, space, u.id, "")?;
    if px.base(uid).is_none() {
        return Err(not_found());
    }
    if uid != u.id && (!px.can(u.id, "manage_nicks") || px.level(uid) >= px.level(u.id)) {
        return Err(forbidden());
    }
    let nick: String = r.nick.trim().chars().filter(|c| !c.is_control()).take(32).collect();
    let old: String = {
        let c = s.db.lock().unwrap();
        let old = c.query_row("SELECT nick FROM members WHERE space_id=?1 AND user_id=?2", params![space, uid], |r| r.get(0)).unwrap_or_default();
        c.execute("UPDATE members SET nick=?1 WHERE space_id=?2 AND user_id=?3", params![nick, space, uid]).map_err(dberr)?;
        old
    };
    if uid != u.id {
        crate::moderation::log(&s, space, u.id, "nick", Some(uid), &format!("{old} → {nick}"));
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true, "nick": nick})))
}

#[derive(Deserialize)]
pub struct PicsQ {
    /// user ids, separated by commas
    ids: String,
}

/// The profile pictures of these people ("" for those who have none), so the app can draw them.
pub async fn pics(State(s): S, h: HeaderMap, Query(q): Query<PicsQ>) -> R {
    s.auth(&h)?;
    let ids: Vec<i64> = q.ids.split(',').filter_map(|x| x.trim().parse().ok()).take(200).collect();
    let c = s.db.lock().unwrap();
    let mut out = serde_json::Map::new();
    for id in ids {
        let p: String = c.query_row("SELECT pic FROM users WHERE id=?1", [id], |r| r.get(0)).unwrap_or_default();
        out.insert(id.to_string(), json!(p));
    }
    Ok(Json(json!({"pics": out})))
}
