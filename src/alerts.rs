//! Alerts for phones while comms is closed, without Google's push service: the Android app keeps a
//! small background connection that waits here (a long poll) and shows a notification for each
//! alert. Alerts are mentions of you, replies to you, @everyone, private messages, calls and friend
//! requests. Do not disturb, muted channels, spaces and conversations, and blocked people are left out
//! (a mention by name still comes through a mute, as in the app).

use crate::db;
use crate::server::{dberr, ApiErr, AppState, R, S};
use axum::extract::{Query, State};
use axum::http::HeaderMap;
use axum::Json;
use rusqlite::{params, Connection};
use serde::Deserialize;
use serde_json::{json, Value};
use std::sync::Arc;
use std::time::Duration;

const KEEP_MS: i64 = 3 * 24 * 3600 * 1000;

fn dnd(c: &Connection, user: i64) -> bool {
    c.query_row("SELECT status FROM users WHERE id=?1", [user], |r| r.get::<_, String>(0)).map(|s| s == "dnd").unwrap_or(false)
}

fn muted(c: &Connection, user: i64, targets: &[String]) -> bool {
    targets.iter().any(|t| c.query_row("SELECT 1 FROM mutes WHERE user_id=?1 AND target=?2", params![user, t], |_| Ok(())).is_ok())
}

/// Adds an alert for one person (unless they are on Do not disturb) and wakes their phone.
pub fn add(s: &AppState, c: &Connection, user: i64, title: &str, body: &str, tag: &str) {
    if dnd(c, user) {
        return;
    }
    let title: String = title.chars().take(100).collect();
    let body: String = body.chars().take(240).collect();
    let _ = c.execute("INSERT INTO alerts(user_id, title, body, tag, created) VALUES(?1,?2,?3,?4,?5)", params![user, title, body, tag, db::now()]);
    let _ = c.execute("DELETE FROM alerts WHERE created < ?1", [db::now() - KEEP_MS]);
    wake(s, user);
}

fn wake(s: &AppState, user: i64) {
    if let Some(n) = s.alert_wake.lock().unwrap().get(&user) {
        n.notify_waiters();
    }
}

fn is_mention(body_lower: &str, name: &str) -> bool {
    let pat = format!("@{name}");
    let mut from = 0;
    while let Some(i) = body_lower[from..].find(&pat) {
        let at = from + i;
        let before = body_lower[..at].chars().last();
        let after = body_lower[at + pat.len()..].chars().next();
        let name_char = |c: char| c.is_ascii_alphanumeric() || c == '_' || c == '.' || c == '-';
        if before.map(|c| !name_char(c)).unwrap_or(true) && after.map(|c| !name_char(c) || c == '.').unwrap_or(true) {
            return true;
        }
        from = at + pat.len();
    }
    false
}

/// After a channel message: alerts for the people it mentions or replies to.
pub fn for_message(s: &AppState, msg: &Value, audience: &[i64]) {
    let author = msg["author"]["id"].as_i64().unwrap_or(0);
    let channel = msg["channel_id"].as_i64().unwrap_or(0);
    let body = msg["body"].as_str().unwrap_or("");
    let lower = body.to_lowercase();
    let everyone = lower.contains("@everyone") || lower.contains("@here");
    let c = s.db.lock().unwrap();
    let Some((space, _)) = db::channel_space(&c, channel) else { return };
    let (space_name, ch_name): (String, String) = c
        .query_row("SELECT s.name, ch.name FROM channels ch JOIN spaces s ON s.id=ch.space_id WHERE ch.id=?1", [channel], |r| Ok((r.get(0)?, r.get(1)?)))
        .unwrap_or_default();
    let reply_author: Option<i64> = msg["reply_to"].as_i64().and_then(|r| c.query_row("SELECT author_id FROM messages WHERE id=?1", [r], |x| x.get(0)).ok());
    let who = msg["as_name"].as_str().filter(|n| !n.is_empty()).unwrap_or(msg["author"]["display"].as_str().unwrap_or("Someone")).to_string();
    let author_addr = s.addr(msg["author"]["name"].as_str().unwrap_or(""));
    let text = if body.is_empty() { if msg["files"].as_array().map(|f| !f.is_empty()).unwrap_or(false) { "sent a file".to_string() } else { String::new() } } else { body.to_string() };
    let mutes = [format!("ch:{channel}"), format!("sp:{space}")];
    for &uid in audience {
        if uid == author {
            continue;
        }
        let Ok(name) = c.query_row("SELECT name FROM users WHERE id=?1 AND kind=''", [uid], |r| r.get::<_, String>(0)) else { continue };
        let by_name = is_mention(&lower, &name);
        let replied = reply_author == Some(uid);
        if !(by_name || replied || everyone) {
            continue;
        }
        if crate::social::blocked(&c, uid, &author_addr) {
            continue;
        }
        if !by_name && muted(&c, uid, &mutes) {
            continue;
        }
        let title = if by_name || everyone { format!("{who} mentioned you in #{ch_name}") } else { format!("{who} replied to you in #{ch_name}") };
        add(s, &c, uid, &format!("{title} · {space_name}"), &text, &format!("ch:{channel}"));
    }
}

/// After a private message: "New private message from …" (the host can't read what it says).
pub fn for_dm(s: &AppState, c: &Connection, conv: &str, sender: &str, locals: &[i64]) {
    let from = sender.strip_suffix(&format!("@{}", s.cfg.host)).and_then(|n| db::user_by_name(c, n)).map(|u| u.display).unwrap_or_else(|| sender.to_string());
    let title: String = c.query_row("SELECT title FROM convs WHERE id=?1", [conv], |r| r.get(0)).unwrap_or_default();
    for &uid in locals {
        let me = c.query_row("SELECT name FROM users WHERE id=?1", [uid], |r| r.get::<_, String>(0)).map(|n| s.addr(&n)).unwrap_or_default();
        if me == sender || muted(c, uid, &[format!("conv:{conv}")]) || crate::social::blocked(c, uid, sender) {
            continue;
        }
        let head = if title.is_empty() { format!("{from} sent you a private message") } else { format!("{from} in {title}") };
        add(s, c, uid, &head, "🔒 Open comms to read it", &format!("conv:{conv}"));
    }
}

#[derive(Deserialize)]
pub struct WaitQ {
    /// the last alert the phone has; leave out the first time
    after: Option<i64>,
    /// seconds to wait for a new one (at most 55)
    wait: Option<u64>,
}

/// The phone's long poll: new alerts, or an empty list after `wait` seconds.
pub async fn wait(State(s): S, h: HeaderMap, Query(q): Query<WaitQ>) -> R {
    let u = s.auth(&h)?;
    let latest = |s: &AppState| -> Result<i64, ApiErr> { s.db.lock().unwrap().query_row("SELECT COALESCE(MAX(id),0) FROM alerts WHERE user_id=?1", [u.id], |r| r.get(0)).map_err(dberr) };
    let Some(after) = q.after else {
        // first contact: start from now, nothing old
        return Ok(Json(json!({"alerts": [], "last": latest(&s)?})));
    };
    let notify = s.alert_wake.lock().unwrap().entry(u.id).or_insert_with(|| Arc::new(tokio::sync::Notify::new())).clone();
    let woken = notify.notified();
    tokio::pin!(woken);
    woken.as_mut().enable();
    let list = |s: &AppState| -> Result<Vec<Value>, ApiErr> {
        let c = s.db.lock().unwrap();
        let mut st = c.prepare("SELECT id, title, body, tag, created FROM alerts WHERE user_id=?1 AND id > ?2 ORDER BY id LIMIT 20").map_err(dberr)?;
        let v = st
            .query_map(params![u.id, after], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "title": r.get::<_, String>(1)?, "body": r.get::<_, String>(2)?, "tag": r.get::<_, String>(3)?, "created": r.get::<_, i64>(4)?})))
            .map_err(dberr)?
            .flatten()
            .collect();
        Ok(v)
    };
    let mut got = list(&s)?;
    if got.is_empty() {
        let _ = tokio::time::timeout(Duration::from_secs(q.wait.unwrap_or(50).min(55)), woken).await;
        got = list(&s)?;
    }
    let last = got.last().and_then(|a| a["id"].as_i64()).unwrap_or(after.max(0));
    // nobody waiting any more: drop the waker
    {
        let mut w = s.alert_wake.lock().unwrap();
        if w.get(&u.id).map(|n| Arc::strong_count(n) <= 2).unwrap_or(false) {
            w.remove(&u.id);
        }
    }
    Ok(Json(json!({"alerts": got, "last": last})))
}

#[cfg(test)]
mod tests {
    use super::is_mention;
    #[test]
    fn mentions() {
        assert!(is_mention("hi @ann!", "ann"));
        assert!(is_mention("@ann", "ann"));
        assert!(is_mention("ping @ann.", "ann"));
        assert!(!is_mention("hi @anna", "ann"));
        assert!(!is_mention("mail bob@ann.com", "ann"));
    }
}
