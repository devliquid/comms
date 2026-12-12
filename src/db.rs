//! The host's database: one SQLite file in the data folder.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::path::Path;

pub fn open(dir: &Path) -> rusqlite::Result<Connection> {
    let c = Connection::open(dir.join("comms.db"))?;
    c.execute_batch(
        "PRAGMA journal_mode=WAL;
         PRAGMA foreign_keys=ON;
         CREATE TABLE IF NOT EXISTS users(
            id INTEGER PRIMARY KEY, name TEXT UNIQUE NOT NULL COLLATE NOCASE, display TEXT NOT NULL,
            auth_salt TEXT NOT NULL, auth_hash TEXT NOT NULL,
            identity_pub TEXT NOT NULL DEFAULT '', key_backup TEXT NOT NULL DEFAULT '',
            created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS sessions(token TEXT PRIMARY KEY, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS spaces(id INTEGER PRIMARY KEY, name TEXT NOT NULL, owner_id INTEGER NOT NULL, invite TEXT UNIQUE NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS members(space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            role TEXT NOT NULL DEFAULT 'member', joined INTEGER NOT NULL, PRIMARY KEY(space_id, user_id));
         CREATE TABLE IF NOT EXISTS channels(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            parent_id INTEGER REFERENCES channels(id) ON DELETE CASCADE, name TEXT NOT NULL, kind TEXT NOT NULL, topic TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE IF NOT EXISTS messages(id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
            thread_root INTEGER REFERENCES messages(id) ON DELETE CASCADE, author_id INTEGER NOT NULL, body TEXT NOT NULL,
            files TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL, edited INTEGER);
         CREATE INDEX IF NOT EXISTS messages_by_channel ON messages(channel_id, thread_root, id);
         CREATE TABLE IF NOT EXISTS wiki(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            slug TEXT NOT NULL, title TEXT NOT NULL, body TEXT NOT NULL, position INTEGER NOT NULL DEFAULT 0,
            updated_by INTEGER NOT NULL, updated INTEGER NOT NULL, UNIQUE(space_id, slug));
         CREATE TABLE IF NOT EXISTS convs(id TEXT PRIMARY KEY, title TEXT NOT NULL DEFAULT '', members TEXT NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS conv_local(conv_id TEXT NOT NULL REFERENCES convs(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, last_read INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(conv_id, user_id));
         CREATE TABLE IF NOT EXISTS dms(id TEXT PRIMARY KEY, conv_id TEXT NOT NULL REFERENCES convs(id) ON DELETE CASCADE, seq INTEGER NOT NULL,
            sender TEXT NOT NULL, envelope TEXT NOT NULL, created INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS dms_by_conv ON dms(conv_id, seq);
         CREATE TABLE IF NOT EXISTS outbox(id TEXT PRIMARY KEY, digest TEXT NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS reactions(message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE, user_id INTEGER NOT NULL,
            emoji TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(message_id, user_id, emoji));
         CREATE TABLE IF NOT EXISTS channel_read(user_id INTEGER NOT NULL, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
            last_read INTEGER NOT NULL, PRIMARY KEY(user_id, channel_id));
         CREATE TABLE IF NOT EXISTS mutes(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, target TEXT NOT NULL, PRIMARY KEY(user_id, target));
         CREATE TABLE IF NOT EXISTS bans(space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, user_id INTEGER NOT NULL,
            by_id INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL, PRIMARY KEY(space_id, user_id));
         CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
            title TEXT NOT NULL, game TEXT NOT NULL DEFAULT '', about TEXT NOT NULL DEFAULT '', starts INTEGER NOT NULL, minutes INTEGER NOT NULL DEFAULT 60,
            max_going INTEGER NOT NULL DEFAULT 0, tz TEXT NOT NULL DEFAULT '', created_by INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS game_servers(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            name TEXT NOT NULL, game TEXT NOT NULL DEFAULT '', query TEXT NOT NULL DEFAULT 'steam', address TEXT NOT NULL, port INTEGER NOT NULL,
            query_port INTEGER NOT NULL DEFAULT 0, console TEXT NOT NULL DEFAULT 'none', console_port INTEGER NOT NULL DEFAULT 0,
            console_password TEXT NOT NULL DEFAULT '', position INTEGER NOT NULL DEFAULT 0, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS rsvps(event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, user_id INTEGER NOT NULL,
            answer TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(event_id, user_id));",
    )?;
    // Columns added after the first release (older databases get them here).
    add_column(&c, "messages", "reply_to", "INTEGER")?;
    // "" for the host's folder, "s3" for a bucket
    add_column(&c, "files", "store", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "messages", "pinned_at", "INTEGER")?;
    add_column(&c, "messages", "pinned_by", "INTEGER")?;
    add_column(&c, "users", "status", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "users", "status_text", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "dms", "quiet", "INTEGER NOT NULL DEFAULT 0")?;
    add_column(&c, "members", "last_seen", "INTEGER")?;
    c.execute_batch("CREATE INDEX IF NOT EXISTS reactions_by_message ON reactions(message_id);")?;
    Ok(c)
}

fn add_column(c: &Connection, table: &str, col: &str, def: &str) -> rusqlite::Result<()> {
    let mut st = c.prepare(&format!("PRAGMA table_info({table})"))?;
    let have = st.query_map([], |r| r.get::<_, String>(1))?.flatten().any(|n| n == col);
    if !have {
        c.execute_batch(&format!("ALTER TABLE {table} ADD COLUMN {col} {def}"))?;
    }
    Ok(())
}

/// Owner 3, admin 2, moderator 1, member 0.
pub fn rank(role: &str) -> u8 {
    match role {
        "owner" => 3,
        "admin" => 2,
        "moderator" => 1,
        _ => 0,
    }
}

pub fn now() -> i64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as i64).unwrap_or(0)
}

pub fn random_token(bytes: usize) -> String {
    use rand::RngCore;
    let mut b = vec![0u8; bytes];
    rand::thread_rng().fill_bytes(&mut b);
    hex::encode(b)
}

pub fn hash_auth(salt: &str, auth_key: &str) -> String {
    use sha2::{Digest, Sha256};
    hex::encode(Sha256::digest(format!("comms-auth-v1|{salt}|{auth_key}").as_bytes()))
}

#[derive(Clone, Debug)]
pub struct User {
    pub id: i64,
    pub name: String,
    pub display: String,
}

impl User {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "display": self.display})
    }
}

pub fn user_by_token(c: &Connection, token: &str) -> Option<User> {
    c.query_row(
        "SELECT u.id, u.name, u.display FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?1",
        [token],
        |r| Ok(User { id: r.get(0)?, name: r.get(1)?, display: r.get(2)? }),
    )
    .optional()
    .ok()
    .flatten()
}

pub fn user_by_name(c: &Connection, name: &str) -> Option<User> {
    c.query_row("SELECT id, name, display FROM users WHERE name = ?1", [name], |r| Ok(User { id: r.get(0)?, name: r.get(1)?, display: r.get(2)? }))
        .optional()
        .ok()
        .flatten()
}

pub fn role(c: &Connection, space: i64, user: i64) -> Option<String> {
    c.query_row("SELECT role FROM members WHERE space_id=?1 AND user_id=?2", params![space, user], |r| r.get(0)).optional().ok().flatten()
}

pub fn space_members(c: &Connection, space: i64) -> Vec<i64> {
    let mut st = c.prepare("SELECT user_id FROM members WHERE space_id=?1").unwrap();
    st.query_map([space], |r| r.get(0)).unwrap().flatten().collect()
}

pub fn channel_space(c: &Connection, channel: i64) -> Option<(i64, String)> {
    c.query_row("SELECT space_id, kind FROM channels WHERE id=?1", [channel], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten()
}

/// The columns row_message reads; add a WHERE / ORDER BY after it.
pub const MSG_SELECT: &str = "SELECT m.id, m.channel_id, m.thread_root, m.author_id, u.name, u.display, m.body, m.files, m.created, m.edited,
        (SELECT COUNT(*) FROM messages t WHERE t.thread_root = m.id), (SELECT MAX(t.created) FROM messages t WHERE t.thread_root = m.id),
        m.reply_to, m.pinned_at, m.pinned_by
        FROM messages m JOIN users u ON u.id = m.author_id";

pub fn message_json(c: &Connection, id: i64) -> Option<Value> {
    let mut v = c.query_row(&format!("{MSG_SELECT} WHERE m.id = ?1"), [id], row_message).optional().ok().flatten()?;
    enrich(c, std::slice::from_mut(&mut v));
    Some(v)
}

/// Adds reactions and the message being replied to.
pub fn enrich(c: &Connection, list: &mut [Value]) {
    let Ok(mut rs) = c.prepare("SELECT emoji, user_id FROM reactions WHERE message_id=?1 ORDER BY created") else { return };
    let Ok(mut rp) = c.prepare("SELECT m.id, m.author_id, u.display, m.body, m.files FROM messages m JOIN users u ON u.id=m.author_id WHERE m.id=?1") else { return };
    for m in list.iter_mut() {
        let id = m["id"].as_i64().unwrap_or(0);
        let mut groups: Vec<(String, Vec<i64>)> = vec![];
        if let Ok(rows) = rs.query_map([id], |r| Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))) {
            for (e, u) in rows.flatten() {
                match groups.iter_mut().find(|g| g.0 == e) {
                    Some(g) => g.1.push(u),
                    None => groups.push((e, vec![u])),
                }
            }
        }
        m["reactions"] = json!(groups.into_iter().map(|(e, u)| json!({"emoji": e, "users": u})).collect::<Vec<_>>());
        if let Some(rid) = m["reply_to"].as_i64() {
            let r = rp
                .query_row([rid], |r| {
                    let body: String = r.get(3)?;
                    let files: String = r.get(4)?;
                    Ok(json!({"id": r.get::<_, i64>(0)?, "author_id": r.get::<_, i64>(1)?, "author": r.get::<_, String>(2)?,
                              "body": body.chars().take(200).collect::<String>(), "files": files != "[]"}))
                })
                .optional()
                .ok()
                .flatten();
            m["reply"] = r.unwrap_or(json!({"id": rid, "gone": true}));
        }
        if let Some(ev) = event_json(c, id) {
            m["event"] = ev;
        }
    }
}

/// The event card of a message, with everyone's answers.
pub fn event_json(c: &Connection, message: i64) -> Option<Value> {
    let mut ev = c
        .query_row(
            "SELECT id, title, game, about, starts, minutes, max_going, tz, created_by FROM events WHERE message_id=?1",
            [message],
            |r| {
                Ok(json!({"id": r.get::<_, i64>(0)?, "title": r.get::<_, String>(1)?, "game": r.get::<_, String>(2)?, "about": r.get::<_, String>(3)?,
                          "starts": r.get::<_, i64>(4)?, "minutes": r.get::<_, i64>(5)?, "max": r.get::<_, i64>(6)?, "tz": r.get::<_, String>(7)?,
                          "created_by": r.get::<_, i64>(8)?}))
            },
        )
        .optional()
        .ok()
        .flatten()?;
    let id = ev["id"].as_i64().unwrap_or(0);
    let mut st = c.prepare("SELECT r.user_id, u.display, r.answer FROM rsvps r JOIN users u ON u.id=r.user_id WHERE r.event_id=?1 ORDER BY r.at").ok()?;
    let rs: Vec<Value> = st
        .query_map([id], |r| Ok(json!({"user_id": r.get::<_, i64>(0)?, "display": r.get::<_, String>(1)?, "answer": r.get::<_, String>(2)?})))
        .ok()?
        .flatten()
        .collect();
    ev["rsvps"] = json!(rs);
    Some(ev)
}

pub fn row_message(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    let files: String = r.get(7)?;
    Ok(json!({
        "id": r.get::<_, i64>(0)?, "channel_id": r.get::<_, i64>(1)?, "thread_root": r.get::<_, Option<i64>>(2)?,
        "author": {"id": r.get::<_, i64>(3)?, "name": r.get::<_, String>(4)?, "display": r.get::<_, String>(5)?},
        "body": r.get::<_, String>(6)?, "files": serde_json::from_str::<Value>(&files).unwrap_or(json!([])),
        "created": r.get::<_, i64>(8)?, "edited": r.get::<_, Option<i64>>(9)?,
        "replies": r.get::<_, i64>(10)?, "last_reply": r.get::<_, Option<i64>>(11)?,
        "reply_to": r.get::<_, Option<i64>>(12)?, "pinned_at": r.get::<_, Option<i64>>(13)?, "pinned_by": r.get::<_, Option<i64>>(14)?,
    }))
}

pub fn space_json(c: &Connection, space: i64, me: i64) -> Option<Value> {
    let (name, owner, invite): (String, i64, String) =
        c.query_row("SELECT name, owner_id, invite FROM spaces WHERE id=?1", [space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    let my_role = role(c, space, me)?;
    let my_name: String = c.query_row("SELECT name FROM users WHERE id=?1", [me], |r| r.get(0)).unwrap_or_default();
    let joined: i64 = c.query_row("SELECT joined FROM members WHERE space_id=?1 AND user_id=?2", params![space, me], |r| r.get(0)).unwrap_or(0);
    let mut st = c.prepare("SELECT id, parent_id, name, kind, topic, position FROM channels WHERE space_id=?1 ORDER BY position, id").ok()?;
    let mut channels: Vec<Value> = st
        .query_map([space], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "parent_id": r.get::<_, Option<i64>>(1)?, "name": r.get::<_, String>(2)?,
                      "kind": r.get::<_, String>(3)?, "topic": r.get::<_, String>(4)?, "position": r.get::<_, i64>(5)?}))
        })
        .ok()?
        .flatten()
        .collect();
    // Unread messages (top level, by others) and mentions of me, per text channel. A channel never
    // opened counts from when I joined the space.
    for ch in channels.iter_mut().filter(|c| c["kind"] == "text") {
        let id = ch["id"].as_i64().unwrap_or(0);
        let last: Option<i64> = c.query_row("SELECT last_read FROM channel_read WHERE user_id=?1 AND channel_id=?2", params![me, id], |r| r.get(0)).optional().ok().flatten();
        let (cond, arg) = match last {
            Some(l) => ("m.id > ?2", l),
            None => ("m.created > ?2", joined),
        };
        let (unread, mentions): (i64, i64) = c
            .query_row(
                &format!("SELECT COUNT(*), COALESCE(SUM(CASE WHEN (' ' || lower(m.body) || ' ') LIKE ?4 OR lower(m.body) LIKE '%@everyone%' THEN 1 ELSE 0 END),0)
                          FROM messages m WHERE m.channel_id=?1 AND {cond} AND m.thread_root IS NULL AND m.author_id != ?3"),
                params![id, arg, me, format!("%@{}%", my_name.to_lowercase())],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        ch["unread"] = json!(unread);
        ch["mentions"] = json!(mentions);
    }
    let mut st = c.prepare("SELECT u.id, u.name, u.display, m.role, u.status, u.status_text FROM members m JOIN users u ON u.id=m.user_id WHERE m.space_id=?1 ORDER BY u.name").ok()?;
    let members: Vec<Value> = st
        .query_map([space], |r| {
            let status: String = r.get(4)?;
            // Someone invisible looks offline to everyone else.
            let shown = if status == "invisible" && r.get::<_, i64>(0)? != me { String::new() } else { status };
            Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "display": r.get::<_, String>(2)?, "role": r.get::<_, String>(3)?,
                      "status": shown, "status_text": r.get::<_, String>(5)?}))
        })
        .ok()?
        .flatten()
        .collect();
    let admin = rank(&my_role) >= 2;
    Ok::<_, ()>(json!({"id": space, "name": name, "owner_id": owner, "invite": if admin { Value::from(invite) } else { Value::Null },
                       "role": my_role, "channels": channels, "members": members}))
    .ok()
}

pub fn conv_json(c: &Connection, conv: &str, me: i64) -> Option<Value> {
    let (title, members, created): (String, String, i64) =
        c.query_row("SELECT title, members, created FROM convs WHERE id=?1", [conv], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    // Quiet messages (reactions, edits, pins) don't count as new messages.
    let last: Option<(i64, i64)> = c.query_row("SELECT seq, created FROM dms WHERE conv_id=?1 AND quiet=0 ORDER BY seq DESC LIMIT 1", [conv], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
    let last_read: i64 = c.query_row("SELECT last_read FROM conv_local WHERE conv_id=?1 AND user_id=?2", params![conv, me], |r| r.get(0)).unwrap_or(0);
    Some(json!({"id": conv, "title": title, "members": serde_json::from_str::<Value>(&members).unwrap_or(json!([])), "created": created,
                "last_seq": last.map(|l| l.0).unwrap_or(0), "last_at": last.map(|l| l.1).unwrap_or(created), "last_read": last_read}))
}
