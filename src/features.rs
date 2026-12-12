//! Roles and channel permissions, forum posts, saved messages, polls, the space's own emojis,
//! webhooks and bot accounts.

use crate::db::{self, User};
use crate::perms;
use crate::server::{bad, dberr, forbidden, need, need_in, not_found, space_changed, valid_name, ApiErr, AppState, PostReq, R, S};
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use std::collections::HashMap;
use std::sync::Mutex;

// ---------- roles ----------

pub async fn catalog() -> Json<Value> {
    Json(json!({"perms": perms::catalog()}))
}

#[derive(Deserialize)]
pub struct RoleReq {
    name: Option<String>,
    color: Option<String>,
    perms: Option<Vec<String>>,
    position: Option<i64>,
}

fn clean_color(c: &str) -> String {
    let c = c.trim();
    if c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit()) {
        c.to_lowercase()
    } else {
        String::new()
    }
}

/// Without being an admin, you can only hand out permissions you have yourself.
fn check_grant(px: &perms::Ctx, user: i64, list: &[String]) -> Result<(), ApiErr> {
    if px.is_admin(user) {
        return Ok(());
    }
    let mine = px.space(user);
    if let Some(p) = list.iter().find(|p| !mine.contains(*p)) {
        return Err(ApiErr(StatusCode::FORBIDDEN, format!("you can't give a permission you don't have ({p})")));
    }
    Ok(())
}

pub async fn create_role(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<RoleReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, space, u.id, "manage_roles")?;
    let name: String = r.name.unwrap_or_default().trim().chars().filter(|c| !c.is_control()).take(32).collect();
    if name.is_empty() {
        return Err(bad("give the role a name"));
    }
    let list = perms::clean(&r.perms.unwrap_or_default(), false);
    check_grant(&px, u.id, &list)?;
    {
        let c = s.db.lock().unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM roles WHERE space_id=?1 AND base IS NULL", [space], |r| r.get(0)).map_err(dberr)?;
        if n >= 50 {
            return Err(bad("a space can have 50 roles"));
        }
        // A new role goes just under the highest role this person may hand out.
        let top: i64 = c.query_row("SELECT COALESCE(MAX(position),0) FROM roles WHERE space_id=?1 AND base IS NULL", [space], |r| r.get(0)).map_err(dberr)?;
        let pos = if px.is_admin(u.id) { top + 1 } else { px.role_ceiling(u.id).max(1) - 1 };
        if !px.is_admin(u.id) {
            c.execute("UPDATE roles SET position=position+1 WHERE space_id=?1 AND base IS NULL AND position>=?2", params![space, pos]).map_err(dberr)?;
        }
        c.execute(
            "INSERT INTO roles(space_id, name, color, perms, position) VALUES(?1,?2,?3,?4,?5)",
            params![space, name, clean_color(r.color.as_deref().unwrap_or("")), serde_json::to_string(&list).unwrap(), pos],
        )
        .map_err(dberr)?;
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

fn role_space(s: &AppState, role: i64) -> Result<(i64, Option<String>, i64), ApiErr> {
    s.db.lock().unwrap().query_row("SELECT space_id, base, position FROM roles WHERE id=?1", [role], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)
}

pub async fn edit_role(State(s): S, h: HeaderMap, Path(role): Path<i64>, Json(r): Json<RoleReq>) -> R {
    let u = s.auth(&h)?;
    let (space, base, pos) = role_space(&s, role)?;
    let px = need(&s, space, u.id, "manage_roles")?;
    // The built-in roles are changed by admins; others only change roles below their own.
    if base.is_some() && !px.is_admin(u.id) || base.is_none() && pos >= px.role_ceiling(u.id) {
        return Err(forbidden());
    }
    {
        let c = s.db.lock().unwrap();
        if let Some(n) = &r.name {
            let n: String = n.trim().chars().filter(|c| !c.is_control()).take(32).collect();
            if !n.is_empty() {
                c.execute("UPDATE roles SET name=?1 WHERE id=?2", params![n, role]).map_err(dberr)?;
            }
        }
        if let Some(col) = &r.color {
            c.execute("UPDATE roles SET color=?1 WHERE id=?2", params![clean_color(col), role]).map_err(dberr)?;
        }
        if let Some(list) = &r.perms {
            let list = perms::clean(list, false);
            check_grant(&px, u.id, &list)?;
            c.execute("UPDATE roles SET perms=?1 WHERE id=?2", params![serde_json::to_string(&list).unwrap(), role]).map_err(dberr)?;
        }
        if let (Some(p), None) = (r.position, &base) {
            let p = p.max(0);
            if p >= px.role_ceiling(u.id) {
                return Err(forbidden());
            }
            c.execute("UPDATE roles SET position=?1 WHERE id=?2", params![p, role]).map_err(dberr)?;
        }
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

pub async fn delete_role(State(s): S, h: HeaderMap, Path(role): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, base, pos) = role_space(&s, role)?;
    let px = need(&s, space, u.id, "manage_roles")?;
    if base.is_some() || pos >= px.role_ceiling(u.id) {
        return Err(forbidden());
    }
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM channel_overrides WHERE target=?1", [format!("role:{role}")]).map_err(dberr)?;
        c.execute("DELETE FROM roles WHERE id=?1", [role]).map_err(dberr)?;
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
pub struct MemberRolesReq {
    roles: Vec<i64>,
}

/// Sets a member's own roles. Roles at or above your highest one stay as they are.
pub async fn set_member_roles(State(s): S, h: HeaderMap, Path((space, uid)): Path<(i64, i64)>, Json(r): Json<MemberRolesReq>) -> R {
    let u = s.auth(&h)?;
    let px = need(&s, space, u.id, "manage_roles")?;
    if px.base(uid).is_none() {
        return Err(not_found());
    }
    if uid != u.id && px.level(uid) >= px.level(u.id) && !px.is_admin(u.id) {
        return Err(forbidden());
    }
    let ceiling = px.role_ceiling(u.id);
    let custom: Vec<&perms::Role> = px.roles.iter().filter(|r| r.base.is_none()).collect();
    let mut keep: Vec<i64> = px.member_roles(uid).into_iter().filter(|id| custom.iter().any(|r| r.id == *id && r.position >= ceiling)).collect();
    for id in &r.roles {
        let Some(role) = custom.iter().find(|x| x.id == *id) else { return Err(bad("that role is gone")) };
        if role.position >= ceiling {
            continue;
        }
        check_grant(&px, u.id, &role.perms)?;
        if !keep.contains(id) {
            keep.push(*id);
        }
    }
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM member_roles WHERE space_id=?1 AND user_id=?2", params![space, uid]).map_err(dberr)?;
        for id in keep {
            c.execute("INSERT OR IGNORE INTO member_roles(space_id, user_id, role_id) VALUES(?1,?2,?3)", params![space, uid, id]).map_err(dberr)?;
        }
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

pub async fn get_overrides(State(s): S, h: HeaderMap, Path(channel): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, _, _) = need_in(&s, channel, u.id, "view")?;
    need(&s, space, u.id, "manage_roles")?;
    Ok(Json(json!({"overrides": perms::overrides_json(&s.db.lock().unwrap(), channel)})))
}

#[derive(Deserialize)]
pub struct Ov {
    target: String,
    #[serde(default)]
    allow: Vec<String>,
    #[serde(default)]
    deny: Vec<String>,
}
#[derive(Deserialize)]
pub struct OverridesReq {
    overrides: Vec<Ov>,
}

/// Replaces a channel's overrides.
pub async fn set_overrides(State(s): S, h: HeaderMap, Path(channel): Path<i64>, Json(r): Json<OverridesReq>) -> R {
    let u = s.auth(&h)?;
    let (space, _, _) = need_in(&s, channel, u.id, "view")?;
    let px = need(&s, space, u.id, "manage_roles")?;
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM channel_overrides WHERE channel_id=?1", [channel]).map_err(dberr)?;
        for o in r.overrides.iter().take(60) {
            let ok = o.target == "member" || o.target == "moderator" || o.target.strip_prefix("role:").and_then(|x| x.parse::<i64>().ok()).map(|id| px.roles.iter().any(|r| r.id == id && r.base.is_none())).unwrap_or(false);
            if !ok {
                continue;
            }
            let allow = perms::clean(&o.allow, true);
            let deny: Vec<String> = perms::clean(&o.deny, true).into_iter().filter(|p| !allow.contains(p)).collect();
            check_grant(&px, u.id, &allow)?;
            if allow.is_empty() && deny.is_empty() {
                continue;
            }
            c.execute(
                "INSERT INTO channel_overrides(channel_id, target, allow, deny) VALUES(?1,?2,?3,?4)",
                params![channel, o.target, serde_json::to_string(&allow).unwrap(), serde_json::to_string(&deny).unwrap()],
            )
            .map_err(dberr)?;
        }
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

// ---------- forum posts ----------

#[derive(Deserialize)]
pub struct PostsQ {
    tag: Option<String>,
    /// "active" (newest reply first, the default) or "new"
    sort: Option<String>,
    offset: Option<i64>,
}

pub async fn forum_posts(State(s): S, h: HeaderMap, Path(channel): Path<i64>, Query(q): Query<PostsQ>) -> R {
    let u = s.auth(&h)?;
    need_in(&s, channel, u.id, "view")?;
    let c = s.db.lock().unwrap();
    let order = if q.sort.as_deref() == Some("new") { "m.id DESC" } else { "COALESCE((SELECT MAX(t.created) FROM messages t WHERE t.thread_root = m.id), m.created) DESC" };
    let mut sql = format!("{} WHERE m.channel_id=?1 AND m.thread_root IS NULL", db::MSG_SELECT);
    let mut args: Vec<rusqlite::types::Value> = vec![channel.into()];
    if let Some(t) = q.tag.as_deref().filter(|t| !t.is_empty()) {
        args.push(serde_json::to_string(t).unwrap().into());
        sql.push_str(&format!(" AND instr(m.tags, ?{}) > 0", args.len()));
    }
    sql.push_str(&format!(" ORDER BY {order} LIMIT 51 OFFSET {}", q.offset.unwrap_or(0).max(0)));
    let mut st = c.prepare(&sql).map_err(dberr)?;
    let mut v: Vec<Value> = st.query_map(rusqlite::params_from_iter(args), db::row_message).map_err(dberr)?.flatten().collect();
    let more = v.len() > 50;
    v.truncate(50);
    db::enrich(&c, &mut v);
    Ok(Json(json!({"posts": v, "more": more})))
}

// ---------- saved messages ----------

pub async fn save(State(s): S, h: HeaderMap, Path(mid): Path<i64>) -> R {
    let u = s.auth(&h)?;
    crate::server::message_place(&s, mid, u.id)?;
    s.db.lock().unwrap().execute("INSERT OR IGNORE INTO saved(user_id, message_id, created) VALUES(?1,?2,?3)", params![u.id, mid, db::now()]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "saved", "id": mid, "saved": true}));
    Ok(Json(json!({"ok": true})))
}

pub async fn unsave(State(s): S, h: HeaderMap, Path(mid): Path<i64>) -> R {
    let u = s.auth(&h)?;
    s.db.lock().unwrap().execute("DELETE FROM saved WHERE user_id=?1 AND message_id=?2", params![u.id, mid]).map_err(dberr)?;
    s.push(&[u.id], &json!({"t": "saved", "id": mid, "saved": false}));
    Ok(Json(json!({"ok": true})))
}

/// Your saved messages, newest saved first, with where they are.
pub async fn list_saved(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    let mut st = c
        .prepare(&format!("{} JOIN saved sv ON sv.message_id=m.id AND sv.user_id=?1 ORDER BY sv.created DESC LIMIT 500", db::MSG_SELECT))
        .map_err(dberr)?;
    let found: Vec<Value> = st.query_map([u.id], db::row_message).map_err(dberr)?.flatten().collect();
    let mut ctx: HashMap<i64, perms::Ctx> = HashMap::new();
    let mut v = vec![];
    for mut m in found {
        let ch = m["channel_id"].as_i64().unwrap_or(0);
        let Some(sp) = perms::space_of_channel(&c, ch) else { continue };
        let px = ctx.entry(sp).or_insert_with(|| perms::Ctx::load(&c, sp));
        if !px.sees(u.id, ch) {
            continue;
        }
        let (chn, spn): (String, String) = c
            .query_row("SELECT ch.name, sp.name FROM channels ch JOIN spaces sp ON sp.id=ch.space_id WHERE ch.id=?1", [ch], |r| Ok((r.get(0)?, r.get(1)?)))
            .unwrap_or_default();
        m["channel_name"] = json!(chn);
        m["space_id"] = json!(sp);
        m["space_name"] = json!(spn);
        v.push(m);
    }
    db::enrich(&c, &mut v);
    let ids: Vec<i64> = v.iter().filter_map(|m| m["id"].as_i64()).collect();
    Ok(Json(json!({"messages": v, "ids": ids})))
}

// ---------- polls ----------

#[derive(Deserialize)]
pub struct PollReq {
    question: String,
    options: Vec<String>,
    #[serde(default)]
    multi: bool,
    /// Closes by itself after this many hours (0 or none: stays open).
    hours: Option<i64>,
    thread_root: Option<i64>,
}

pub async fn create_poll(State(s): S, h: HeaderMap, Path(channel): Path<i64>, Json(r): Json<PollReq>) -> R {
    let u = s.auth(&h)?;
    let question: String = r.question.trim().chars().filter(|c| !c.is_control()).take(200).collect();
    let options: Vec<String> = r.options.iter().map(|o| o.trim().chars().filter(|c| !c.is_control()).take(80).collect::<String>()).filter(|o| !o.is_empty()).take(10).collect();
    if question.is_empty() {
        return Err(bad("ask a question"));
    }
    if options.len() < 2 {
        return Err(bad("a poll needs at least two answers"));
    }
    let (_, kind, _) = need_in(&s, channel, u.id, "send")?;
    if kind != "text" {
        return Err(bad("polls go in text channels"));
    }
    let msg = crate::server::create_message(&s, &u, channel, PostReq { body: format!("📊 {question}"), thread_root: r.thread_root, ..Default::default() }, "")?;
    let mid = msg["id"].as_i64().unwrap_or(0);
    let closes = r.hours.filter(|h| *h > 0).map(|h| db::now() + h.min(24 * 90) * 3_600_000);
    s.db.lock()
        .unwrap()
        .execute(
            "INSERT INTO polls(message_id, question, options, multi, closes, created_by) VALUES(?1,?2,?3,?4,?5,?6)",
            params![mid, question, serde_json::to_string(&options).unwrap(), r.multi, closes, u.id],
        )
        .map_err(dberr)?;
    Ok(Json(changed(&s, mid, channel)))
}

/// Tells everyone who sees the channel that a message changed, and returns it.
fn changed(s: &AppState, mid: i64, channel: i64) -> Value {
    let (msg, audience) = {
        let c = s.db.lock().unwrap();
        let msg = db::message_json(&c, mid).unwrap_or_default();
        let audience = perms::space_of_channel(&c, channel).map(|sp| perms::Ctx::load(&c, sp).viewers(channel)).unwrap_or_default();
        (msg, audience)
    };
    s.push(&audience, &json!({"t": "message_changed", "message": msg}));
    msg
}

#[derive(Deserialize)]
pub struct VoteReq {
    options: Vec<i64>,
}

/// Your answer to a poll (replaces your earlier one; an empty list takes it back).
pub async fn vote(State(s): S, h: HeaderMap, Path(pid): Path<i64>, Json(r): Json<VoteReq>) -> R {
    let u = s.auth(&h)?;
    let (mid, options, multi): (i64, String, bool) =
        s.db.lock().unwrap().query_row("SELECT message_id, options, multi FROM polls WHERE id=?1", [pid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (channel, _) = crate::server::message_place(&s, mid, u.id)?;
    if db::poll_json(&s.db.lock().unwrap(), mid).map(|p| p["closed"] == true).unwrap_or(true) {
        return Err(bad("this poll is closed"));
    }
    let n = serde_json::from_str::<Vec<String>>(&options).map(|o| o.len()).unwrap_or(0) as i64;
    let mut picks: Vec<i64> = r.options.into_iter().filter(|o| (0..n).contains(o)).collect();
    picks.dedup();
    if !multi {
        picks.truncate(1);
    }
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM poll_votes WHERE poll_id=?1 AND user_id=?2", params![pid, u.id]).map_err(dberr)?;
        for o in picks {
            c.execute("INSERT INTO poll_votes(poll_id, user_id, option) VALUES(?1,?2,?3)", params![pid, u.id, o]).map_err(dberr)?;
        }
    }
    Ok(Json(changed(&s, mid, channel)))
}

pub async fn close_poll(State(s): S, h: HeaderMap, Path(pid): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (mid, by): (i64, i64) = s.db.lock().unwrap().query_row("SELECT message_id, created_by FROM polls WHERE id=?1", [pid], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (channel, px) = crate::server::message_place(&s, mid, u.id)?;
    if by != u.id && !px.can_in(u.id, channel, "manage_messages") {
        return Err(forbidden());
    }
    s.db.lock().unwrap().execute("UPDATE polls SET closed=1 WHERE id=?1", [pid]).map_err(dberr)?;
    Ok(Json(changed(&s, mid, channel)))
}

// ---------- the space's own emojis ----------

#[derive(Deserialize)]
pub struct EmojiReq {
    name: String,
    /// The id of an uploaded picture (PNG, GIF, WebP or JPEG, up to 512 KB).
    file: String,
}

pub async fn add_emoji(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<EmojiReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_emojis")?;
    let name = r.name.trim().trim_matches(':').to_lowercase();
    if name.len() < 2 || name.len() > 32 || !name.chars().all(|c| c.is_ascii_alphanumeric() || c == '_') {
        return Err(bad("an emoji name is 2 to 32 letters, digits or _"));
    }
    {
        let c = s.db.lock().unwrap();
        let (fname, size): (String, i64) =
            c.query_row("SELECT name, size FROM files WHERE id=?1 AND owner_id=?2", params![r.file, u.id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
        let ext = fname.rsplit('.').next().unwrap_or("").to_lowercase();
        if !["png", "gif", "webp", "jpg", "jpeg"].contains(&ext.as_str()) {
            return Err(bad("an emoji is a PNG, GIF, WebP or JPEG picture"));
        }
        if size > 512 * 1024 {
            return Err(bad("an emoji picture can be up to 512 KB"));
        }
        let n: i64 = c.query_row("SELECT COUNT(*) FROM emojis WHERE space_id=?1", [space], |r| r.get(0)).map_err(dberr)?;
        if n >= 200 {
            return Err(bad("a space can have 200 emojis"));
        }
        let url = format!("/files/{}/{}", r.file, fname.replace(['/', '\\', '?', '#', '%', ' '], "_"));
        c.execute("INSERT INTO emojis(space_id, name, url, created_by, created) VALUES(?1,?2,?3,?4,?5)", params![space, name, url, u.id, db::now()])
            .map_err(|_| bad("this space already has an emoji with that name"))?;
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

pub async fn delete_emoji(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let space: i64 = s.db.lock().unwrap().query_row("SELECT space_id FROM emojis WHERE id=?1", [id], |r| r.get(0)).optional().map_err(dberr)?.ok_or_else(not_found)?;
    need(&s, space, u.id, "manage_emojis")?;
    s.db.lock().unwrap().execute("DELETE FROM emojis WHERE id=?1", [id]).map_err(dberr)?;
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

// ---------- webhooks ----------

/// A user row that only posts: webhooks and bots have no password.
fn make_account(c: &rusqlite::Connection, name: &str, display: &str, kind: &str, owner: Option<i64>) -> Result<i64, ApiErr> {
    c.execute(
        "INSERT INTO users(name, display, auth_salt, auth_hash, created, kind, owner_id) VALUES(?1,?2,'','',?3,?4,?5)",
        params![name, display, db::now(), kind, owner],
    )
    .map_err(|_| bad("that name is taken"))?;
    Ok(c.last_insert_rowid())
}

fn hook_json(c: &rusqlite::Connection, id: i64) -> Option<Value> {
    c.query_row(
        "SELECT w.id, w.channel_id, w.name, w.token, w.created, u.display, ch.name FROM webhooks w LEFT JOIN users u ON u.id=w.created_by JOIN channels ch ON ch.id=w.channel_id WHERE w.id=?1",
        [id],
        |r| {
            let (id, token): (i64, String) = (r.get(0)?, r.get(3)?);
            Ok(json!({"id": id, "channel_id": r.get::<_, i64>(1)?, "name": r.get::<_, String>(2)?, "path": format!("/hooks/{id}/{token}"),
                      "created": r.get::<_, i64>(4)?, "created_by": r.get::<_, Option<String>>(5)?, "channel_name": r.get::<_, String>(6)?}))
        },
    )
    .optional()
    .ok()
    .flatten()
}

pub async fn list_hooks(State(s): S, h: HeaderMap, Path(space): Path<i64>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_integrations")?;
    let c = s.db.lock().unwrap();
    let mut st = c.prepare("SELECT id FROM webhooks WHERE space_id=?1 ORDER BY id").map_err(dberr)?;
    let ids: Vec<i64> = st.query_map([space], |r| r.get(0)).map_err(dberr)?.flatten().collect();
    let hooks: Vec<Value> = ids.into_iter().filter_map(|id| hook_json(&c, id)).collect();
    let mut st = c
        .prepare("SELECT u.id, u.name, u.display, o.display FROM members m JOIN users u ON u.id=m.user_id LEFT JOIN users o ON o.id=u.owner_id WHERE m.space_id=?1 AND u.kind='bot' ORDER BY u.name")
        .map_err(dberr)?;
    let bots: Vec<Value> = st
        .query_map([space], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "display": r.get::<_, String>(2)?, "owner": r.get::<_, Option<String>>(3)?})))
        .map_err(dberr)?
        .flatten()
        .collect();
    Ok(Json(json!({"webhooks": hooks, "bots": bots})))
}

#[derive(Deserialize)]
pub struct HookReq {
    name: Option<String>,
    channel_id: Option<i64>,
}

pub async fn create_hook(State(s): S, h: HeaderMap, Path(channel): Path<i64>, Json(r): Json<HookReq>) -> R {
    let u = s.auth(&h)?;
    let (space, kind, _) = need_in(&s, channel, u.id, "view")?;
    need(&s, space, u.id, "manage_integrations")?;
    if kind != "text" && kind != "forum" {
        return Err(bad("webhooks post in text channels"));
    }
    let name: String = r.name.unwrap_or_default().trim().chars().filter(|c| !c.is_control()).take(40).collect();
    let name = if name.is_empty() { "Webhook".to_string() } else { name };
    let c = s.db.lock().unwrap();
    let n: i64 = c.query_row("SELECT COUNT(*) FROM webhooks WHERE space_id=?1", [space], |r| r.get(0)).map_err(dberr)?;
    if n >= 50 {
        return Err(bad("a space can have 50 webhooks"));
    }
    let uid = make_account(&c, &format!("hook-{}", db::random_token(6)), &name, "hook", Some(u.id))?;
    c.execute(
        "INSERT INTO webhooks(space_id, channel_id, name, token, user_id, created_by, created) VALUES(?1,?2,?3,?4,?5,?6,?7)",
        params![space, channel, name, db::random_token(24), uid, u.id, db::now()],
    )
    .map_err(dberr)?;
    Ok(Json(hook_json(&c, c.last_insert_rowid()).unwrap_or_default()))
}

fn hook_space(s: &AppState, id: i64) -> Result<(i64, i64), ApiErr> {
    s.db.lock().unwrap().query_row("SELECT space_id, user_id FROM webhooks WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)
}

pub async fn edit_hook(State(s): S, h: HeaderMap, Path(id): Path<i64>, Json(r): Json<HookReq>) -> R {
    let u = s.auth(&h)?;
    let (space, hook_user) = hook_space(&s, id)?;
    need(&s, space, u.id, "manage_integrations")?;
    if let Some(ch) = r.channel_id {
        let (sp2, kind, _) = need_in(&s, ch, u.id, "view")?;
        if sp2 != space || (kind != "text" && kind != "forum") {
            return Err(bad("pick a text channel in this space"));
        }
        s.db.lock().unwrap().execute("UPDATE webhooks SET channel_id=?1 WHERE id=?2", params![ch, id]).map_err(dberr)?;
    }
    if let Some(n) = r.name {
        let n: String = n.trim().chars().filter(|c| !c.is_control()).take(40).collect();
        if !n.is_empty() {
            let c = s.db.lock().unwrap();
            c.execute("UPDATE webhooks SET name=?1 WHERE id=?2", params![n, id]).map_err(dberr)?;
            c.execute("UPDATE users SET display=?1 WHERE id=?2", params![n, hook_user]).map_err(dberr)?;
        }
    }
    Ok(Json(hook_json(&s.db.lock().unwrap(), id).unwrap_or_default()))
}

pub async fn delete_hook(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, _) = hook_space(&s, id)?;
    need(&s, space, u.id, "manage_integrations")?;
    // Its account stays (as "gone"), so what it posted keeps its name.
    let c = s.db.lock().unwrap();
    c.execute("UPDATE users SET kind='gone' WHERE id=(SELECT user_id FROM webhooks WHERE id=?1)", [id]).map_err(dberr)?;
    c.execute("DELETE FROM webhooks WHERE id=?1", [id]).map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

/// 30 posts a minute per webhook.
fn hook_allowed(id: i64) -> bool {
    static HITS: Mutex<Option<HashMap<i64, (i64, u32)>>> = Mutex::new(None);
    let mut g = HITS.lock().unwrap();
    let map = g.get_or_insert_with(HashMap::new);
    let now = db::now();
    let e = map.entry(id).or_insert((now, 0));
    if now - e.0 > 60_000 {
        *e = (now, 0);
    }
    e.1 += 1;
    e.1 <= 30
}

fn find_hook(s: &AppState, id: i64, token: &str) -> Result<(i64, User), ApiErr> {
    let c = s.db.lock().unwrap();
    let (channel, uid, real): (i64, i64, String) =
        c.query_row("SELECT channel_id, user_id, token FROM webhooks WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    // compared in constant time, so the key can't be guessed from how long a wrong one takes
    let (x, y) = (real.as_bytes(), token.as_bytes());
    if x.len() != y.len() || x.iter().zip(y).fold(0u8, |d, (a, b)| d | (a ^ b)) != 0 {
        return Err(not_found());
    }
    let user = c
        .query_row("SELECT id, name, display, kind FROM users WHERE id=?1", [uid], |r| Ok(User { id: r.get(0)?, name: r.get(1)?, display: r.get(2)?, kind: r.get(3)? }))
        .map_err(dberr)?;
    Ok((channel, user))
}

/// Posts as the webhook. It may post wherever it was made, whatever the channel's roles say.
fn hook_post(s: &AppState, channel: i64, user: &User, body: String, as_name: &str) -> R {
    if body.trim().is_empty() {
        return Err(bad("nothing to post: send {\"content\": \"text\"}"));
    }
    let (msg, audience) = {
        let c = s.db.lock().unwrap();
        let kind: String = c.query_row("SELECT kind FROM channels WHERE id=?1", [channel], |r| r.get(0)).map_err(dberr)?;
        // In a forum, each webhook post starts a post of its own, titled by its first line.
        let title: String = if kind == "forum" { body.lines().next().unwrap_or("").trim_start_matches(['#', '*', ' ']).chars().take(120).collect() } else { String::new() };
        c.execute(
            "INSERT INTO messages(channel_id, author_id, body, files, created, title, as_name) VALUES(?1,?2,?3,'[]',?4,?5,?6)",
            params![channel, user.id, body.chars().take(8000).collect::<String>(), db::now(), title, as_name.trim().chars().take(40).collect::<String>()],
        )
        .map_err(dberr)?;
        let mid = c.last_insert_rowid();
        let audience = perms::space_of_channel(&c, channel).map(|sp| perms::Ctx::load(&c, sp).viewers(channel)).unwrap_or_default();
        (db::message_json(&c, mid).unwrap_or_default(), audience)
    };
    s.push(&audience, &json!({"t": "message", "message": msg}));
    Ok(Json(json!({"ok": true, "id": msg["id"]})))
}

/// The text of a generic webhook: {"content"} (or text, body, message), with an optional
/// "username" and Discord-style "embeds" (title, description, url, fields).
pub fn hook_text(v: &Value) -> (String, String) {
    let mut out = String::new();
    for k in ["content", "text", "body", "message"] {
        if let Some(t) = v[k].as_str() {
            out.push_str(t);
            break;
        }
    }
    for e in v["embeds"].as_array().into_iter().flatten().take(5) {
        if !out.is_empty() {
            out.push('\n');
        }
        match (e["title"].as_str(), e["url"].as_str()) {
            (Some(t), Some(u)) => out.push_str(&format!("**[{t}]({u})**")),
            (Some(t), None) => out.push_str(&format!("**{t}**")),
            _ => {}
        }
        if let Some(d) = e["description"].as_str() {
            out.push_str(&format!("\n{d}"));
        }
        for f in e["fields"].as_array().into_iter().flatten().take(10) {
            out.push_str(&format!("\n**{}:** {}", f["name"].as_str().unwrap_or(""), f["value"].as_str().unwrap_or("")));
        }
    }
    (out, v["username"].as_str().unwrap_or("").to_string())
}

pub async fn hook(State(s): S, Path((id, token)): Path<(i64, String)>, body: String) -> R {
    let (channel, user) = find_hook(&s, id, &token)?;
    if !hook_allowed(id) {
        return Err(ApiErr(StatusCode::TOO_MANY_REQUESTS, "slow down: 30 posts a minute".into()));
    }
    let (text, name) = match serde_json::from_str::<Value>(&body) {
        Ok(v) if v.is_object() => hook_text(&v),
        _ => (body, String::new()),
    };
    hook_post(&s, channel, &user, text, &name)
}

/// A GitHub webhook (payload URL .../github, content type application/json).
pub async fn github_hook(State(s): S, Path((id, token)): Path<(i64, String)>, h: HeaderMap, Json(v): Json<Value>) -> R {
    let (channel, user) = find_hook(&s, id, &token)?;
    if !hook_allowed(id) {
        return Err(ApiErr(StatusCode::TOO_MANY_REQUESTS, "slow down: 30 posts a minute".into()));
    }
    let event = h.get("x-github-event").and_then(|x| x.to_str().ok()).unwrap_or("");
    match github_text(event, &v) {
        Some(text) => hook_post(&s, channel, &user, text, "GitHub"),
        None => Ok(Json(json!({"ok": true, "skipped": event}))),
    }
}

/// What a GitHub event says, in a line or a few (None: not worth a message).
pub fn github_text(event: &str, v: &Value) -> Option<String> {
    let st = |p: &str| -> String { v.pointer(p).and_then(|x| x.as_str()).unwrap_or("").to_string() };
    let repo = format!("[{}]({})", st("/repository/full_name"), st("/repository/html_url"));
    let who = || st("/sender/login");
    let first = |t: &str| t.lines().next().unwrap_or("").chars().take(120).collect::<String>();
    Some(match event {
        "ping" => format!("🔗 GitHub is connected to {repo}"),
        "push" => {
            let branch = st("/ref").trim_start_matches("refs/heads/").trim_start_matches("refs/tags/").to_string();
            let commits = v["commits"].as_array().cloned().unwrap_or_default();
            if commits.is_empty() {
                return None;
            }
            let mut t = format!("📦 **{}** pushed {} commit{} to `{branch}` in {repo}", st("/pusher/name"), commits.len(), if commits.len() == 1 { "" } else { "s" });
            for c in commits.iter().take(5) {
                let id: String = c["id"].as_str().unwrap_or("").chars().take(7).collect();
                t.push_str(&format!("\n- [`{id}`]({}) {} — {}", c["url"].as_str().unwrap_or(""), first(c["message"].as_str().unwrap_or("")), c["author"]["name"].as_str().unwrap_or("")));
            }
            if commits.len() > 5 {
                t.push_str(&format!("\n- and {} more", commits.len() - 5));
            }
            t
        }
        "pull_request" => {
            let mut action = st("/action");
            if !["opened", "closed", "reopened", "ready_for_review"].contains(&action.as_str()) {
                return None;
            }
            if action == "closed" && v["pull_request"]["merged"].as_bool() == Some(true) {
                action = "merged".into();
            }
            format!("🔀 **{}** {} pull request [#{} {}]({}) in {repo}", who(), action.replace('_', " "), v["number"], first(&st("/pull_request/title")), st("/pull_request/html_url"))
        }
        "issues" => {
            let action = st("/action");
            if !["opened", "closed", "reopened"].contains(&action.as_str()) {
                return None;
            }
            format!("🐛 **{}** {action} issue [#{} {}]({}) in {repo}", who(), v["issue"]["number"], first(&st("/issue/title")), st("/issue/html_url"))
        }
        "issue_comment" if st("/action") == "created" => {
            let body: String = st("/comment/body").chars().take(300).collect();
            format!("💬 **{}** commented on [#{} {}]({}): {body}", who(), v["issue"]["number"], first(&st("/issue/title")), st("/comment/html_url"))
        }
        "release" if st("/action") == "published" => {
            format!("🚀 {repo} released [{} {}]({})", st("/release/tag_name"), first(&st("/release/name")), st("/release/html_url"))
        }
        "star" if st("/action") == "created" => format!("⭐ **{}** starred {repo}", who()),
        "fork" => format!("🍴 **{}** forked {repo} to [{}]({})", who(), st("/forkee/full_name"), st("/forkee/html_url")),
        "create" => format!("🌱 **{}** created {} `{}` in {repo}", who(), st("/ref_type"), st("/ref")),
        "delete" => format!("🗑 **{}** deleted {} `{}` in {repo}", who(), st("/ref_type"), st("/ref")),
        "workflow_run" if st("/action") == "completed" => {
            let ok = st("/workflow_run/conclusion");
            format!("{} workflow [{}]({}) {ok} on `{}` in {repo}", if ok == "success" { "✅" } else { "❌" }, st("/workflow_run/name"), st("/workflow_run/html_url"), st("/workflow_run/head_branch"))
        }
        "" => return None,
        _ => return None,
    })
}

// ---------- bot accounts ----------

fn bot_json(c: &rusqlite::Connection, id: i64) -> Option<Value> {
    let (name, display, created): (String, String, i64) = c.query_row("SELECT name, display, created FROM users WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    let mut st = c.prepare("SELECT s.id, s.name FROM members m JOIN spaces s ON s.id=m.space_id WHERE m.user_id=?1 ORDER BY s.name").ok()?;
    let spaces: Vec<Value> = st.query_map([id], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?}))).ok()?.flatten().collect();
    Some(json!({"id": id, "name": name, "display": display, "created": created, "spaces": spaces}))
}

pub async fn list_bots(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    let mut st = c.prepare("SELECT id FROM users WHERE owner_id=?1 AND kind='bot' ORDER BY name").map_err(dberr)?;
    let ids: Vec<i64> = st.query_map([u.id], |r| r.get(0)).map_err(dberr)?.flatten().collect();
    Ok(Json(json!({"bots": ids.into_iter().filter_map(|id| bot_json(&c, id)).collect::<Vec<_>>()})))
}

#[derive(Deserialize)]
pub struct BotReq {
    name: Option<String>,
    display: Option<String>,
}

fn new_bot_token(c: &rusqlite::Connection, bot: i64) -> Result<String, ApiErr> {
    c.execute("DELETE FROM sessions WHERE user_id=?1", [bot]).map_err(dberr)?;
    let token = format!("bot.{}", db::random_token(32));
    c.execute("INSERT INTO sessions(token, user_id, created) VALUES(?1,?2,?3)", params![token, bot, db::now()]).map_err(dberr)?;
    Ok(token)
}

pub async fn create_bot(State(s): S, h: HeaderMap, Json(r): Json<BotReq>) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(forbidden());
    }
    let name = r.name.unwrap_or_default().trim().to_lowercase();
    if !valid_name(&name) {
        return Err(bad("a bot's name is 2-32 letters a-z, digits and . - _"));
    }
    let display: String = r.display.unwrap_or_default().trim().chars().filter(|c| !c.is_control()).take(40).collect();
    let c = s.db.lock().unwrap();
    let n: i64 = c.query_row("SELECT COUNT(*) FROM users WHERE owner_id=?1 AND kind='bot'", [u.id], |r| r.get(0)).map_err(dberr)?;
    if n >= 10 {
        return Err(bad("you can have 10 bots"));
    }
    let id = make_account(&c, &name, if display.is_empty() { &name } else { &display }, "bot", Some(u.id))?;
    let token = new_bot_token(&c, id)?;
    let mut v = bot_json(&c, id).unwrap_or_default();
    v["token"] = json!(token);
    Ok(Json(v))
}

fn my_bot(s: &AppState, owner: i64, bot: i64) -> Result<(), ApiErr> {
    s.db.lock().unwrap().query_row("SELECT 1 FROM users WHERE id=?1 AND owner_id=?2 AND kind='bot'", params![bot, owner], |_| Ok(())).optional().map_err(dberr)?.ok_or_else(not_found)
}

pub async fn edit_bot(State(s): S, h: HeaderMap, Path(bot): Path<i64>, Json(r): Json<BotReq>) -> R {
    let u = s.auth(&h)?;
    my_bot(&s, u.id, bot)?;
    if let Some(d) = r.display {
        let d: String = d.trim().chars().filter(|c| !c.is_control()).take(40).collect();
        if !d.is_empty() {
            s.db.lock().unwrap().execute("UPDATE users SET display=?1 WHERE id=?2", params![d, bot]).map_err(dberr)?;
        }
    }
    Ok(Json(bot_json(&s.db.lock().unwrap(), bot).unwrap_or_default()))
}

/// A new key for the bot; the old one stops working at once.
pub async fn bot_token(State(s): S, h: HeaderMap, Path(bot): Path<i64>) -> R {
    let u = s.auth(&h)?;
    my_bot(&s, u.id, bot)?;
    let token = new_bot_token(&s.db.lock().unwrap(), bot)?;
    Ok(Json(json!({"token": token})))
}

pub async fn delete_bot(State(s): S, h: HeaderMap, Path(bot): Path<i64>) -> R {
    let u = s.auth(&h)?;
    my_bot(&s, u.id, bot)?;
    let spaces: Vec<i64> = {
        let c = s.db.lock().unwrap();
        let mut st = c.prepare("SELECT space_id FROM members WHERE user_id=?1").map_err(dberr)?;
        let v: Vec<i64> = st.query_map([bot], |r| r.get(0)).map_err(dberr)?.flatten().collect();
        drop(st);
        c.execute("DELETE FROM sessions WHERE user_id=?1", [bot]).map_err(dberr)?;
        c.execute("DELETE FROM members WHERE user_id=?1", [bot]).map_err(dberr)?;
        // The account stays (as "gone") so what it posted keeps its name.
        c.execute("UPDATE users SET kind='gone' WHERE id=?1", [bot]).map_err(dberr)?;
        v
    };
    for sp in spaces {
        space_changed(&s, sp);
    }
    Ok(Json(json!({"ok": true})))
}

#[derive(Deserialize)]
pub struct AddBotReq {
    name: String,
}

/// Puts a bot (by its name on this host) into a space.
pub async fn add_bot(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<AddBotReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_integrations")?;
    let name = r.name.trim().trim_start_matches('@').split('@').next().unwrap_or("").to_lowercase();
    {
        let c = s.db.lock().unwrap();
        let bot = db::user_by_name(&c, &name).filter(|b| b.kind == "bot").ok_or_else(|| ApiErr(StatusCode::NOT_FOUND, format!("there is no bot called \"{name}\" on this host")))?;
        if c.query_row("SELECT 1 FROM bans WHERE space_id=?1 AND user_id=?2", params![space, bot.id], |_| Ok(())).is_ok() {
            return Err(bad("that bot is banned from this space"));
        }
        c.execute("INSERT OR IGNORE INTO members(space_id, user_id, role, joined) VALUES(?1,?2,'member',?3)", params![space, bot.id, db::now()]).map_err(dberr)?;
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

/// The bot kit, so bot makers can fetch it from their own host.
pub async fn sdk() -> impl axum::response::IntoResponse {
    ([(axum::http::header::CONTENT_TYPE, "text/javascript; charset=utf-8")], include_str!("../sdk/comms-bot.mjs"))
}

/// The bot guide and the example bots, so people who write bots don't need the code repository.
pub async fn sdk_file(axum::extract::Path(name): axum::extract::Path<String>) -> axum::response::Response {
    use axum::response::IntoResponse;
    let (kind, body) = match name.as_str() {
        "bot-api.md" => ("text/plain; charset=utf-8", include_str!("../docs/bot-api.md")),
        "dice-and-trivia.mjs" => ("text/javascript; charset=utf-8", include_str!("../sdk/dice-and-trivia.mjs")),
        "word-filter.mjs" => ("text/javascript; charset=utf-8", include_str!("../sdk/word-filter.mjs")),
        _ => return axum::http::StatusCode::NOT_FOUND.into_response(),
    };
    ([(axum::http::header::CONTENT_TYPE, kind)], body).into_response()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn webhook_text() {
        let (t, n) = hook_text(&json!({"content": "Print done", "username": "Printer", "embeds": [{"title": "Benchy", "url": "https://x", "fields": [{"name": "Time", "value": "42 min"}]}]}));
        assert_eq!(n, "Printer");
        assert_eq!(t, "Print done\n**[Benchy](https://x)**\n**Time:** 42 min");
        let push = json!({"ref": "refs/heads/main", "pusher": {"name": "ann"}, "repository": {"full_name": "a/b", "html_url": "https://g/a/b"},
                          "commits": [{"id": "abcdef1234", "url": "https://g/c", "message": "Fix it\n\nmore", "author": {"name": "Ann"}}]});
        assert_eq!(github_text("push", &push).unwrap(), "📦 **ann** pushed 1 commit to `main` in [a/b](https://g/a/b)\n- [`abcdef1`](https://g/c) Fix it — Ann");
        let pr = json!({"action": "closed", "number": 7, "pull_request": {"merged": true, "title": "Nice", "html_url": "https://g/p/7"}, "sender": {"login": "bob"}, "repository": {"full_name": "a/b", "html_url": "https://g/a/b"}});
        assert_eq!(github_text("pull_request", &pr).unwrap(), "🔀 **bob** merged pull request [#7 Nice](https://g/p/7) in [a/b](https://g/a/b)");
        assert!(github_text("pull_request", &json!({"action": "labeled"})).is_none());
    }

    #[test]
    fn dice() {
        let r = crate::server::roll("/roll 2d6+1 for luck").unwrap();
        assert!(r.starts_with("🎲 rolled 2d6+1: ") && r.ends_with(" — for luck"), "{r}");
        let total: i64 = r.split("**").nth(1).unwrap().parse().unwrap();
        assert!((3..=13).contains(&total));
        assert!(crate::server::roll("/roll").unwrap().starts_with("🎲 rolled 1d20: **"));
        assert!(crate::server::roll("/roll 0d6").unwrap().contains("couldn't"));
        assert!(crate::server::roll("/rolling").is_none() && crate::server::roll("hello").is_none());
    }
}
