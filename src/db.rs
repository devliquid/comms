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
         CREATE TABLE IF NOT EXISTS files(id TEXT PRIMARY KEY, owner_id INTEGER NOT NULL, name TEXT NOT NULL, size INTEGER NOT NULL, created INTEGER NOT NULL);",
    )?;
    Ok(c)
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

pub fn message_json(c: &Connection, id: i64) -> Option<Value> {
    c.query_row(
        "SELECT m.id, m.channel_id, m.thread_root, m.author_id, u.name, u.display, m.body, m.files, m.created, m.edited,
                (SELECT COUNT(*) FROM messages t WHERE t.thread_root = m.id),
                (SELECT MAX(t.created) FROM messages t WHERE t.thread_root = m.id)
         FROM messages m JOIN users u ON u.id = m.author_id WHERE m.id = ?1",
        [id],
        row_message,
    )
    .optional()
    .ok()
    .flatten()
}

pub fn row_message(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    let files: String = r.get(7)?;
    Ok(json!({
        "id": r.get::<_, i64>(0)?, "channel_id": r.get::<_, i64>(1)?, "thread_root": r.get::<_, Option<i64>>(2)?,
        "author": {"id": r.get::<_, i64>(3)?, "name": r.get::<_, String>(4)?, "display": r.get::<_, String>(5)?},
        "body": r.get::<_, String>(6)?, "files": serde_json::from_str::<Value>(&files).unwrap_or(json!([])),
        "created": r.get::<_, i64>(8)?, "edited": r.get::<_, Option<i64>>(9)?,
        "replies": r.get::<_, i64>(10)?, "last_reply": r.get::<_, Option<i64>>(11)?,
    }))
}

pub fn space_json(c: &Connection, space: i64, me: i64) -> Option<Value> {
    let (name, owner, invite): (String, i64, String) =
        c.query_row("SELECT name, owner_id, invite FROM spaces WHERE id=?1", [space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    let my_role = role(c, space, me)?;
    let mut st = c.prepare("SELECT id, parent_id, name, kind, topic, position FROM channels WHERE space_id=?1 ORDER BY position, id").ok()?;
    let channels: Vec<Value> = st
        .query_map([space], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "parent_id": r.get::<_, Option<i64>>(1)?, "name": r.get::<_, String>(2)?,
                      "kind": r.get::<_, String>(3)?, "topic": r.get::<_, String>(4)?, "position": r.get::<_, i64>(5)?}))
        })
        .ok()?
        .flatten()
        .collect();
    let mut st = c.prepare("SELECT u.id, u.name, u.display, m.role FROM members m JOIN users u ON u.id=m.user_id WHERE m.space_id=?1 ORDER BY u.name").ok()?;
    let members: Vec<Value> = st
        .query_map([space], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "display": r.get::<_, String>(2)?, "role": r.get::<_, String>(3)?})))
        .ok()?
        .flatten()
        .collect();
    let admin = my_role != "member";
    Ok::<_, ()>(json!({"id": space, "name": name, "owner_id": owner, "invite": if admin { Value::from(invite) } else { Value::Null },
                       "role": my_role, "channels": channels, "members": members}))
    .ok()
}

pub fn conv_json(c: &Connection, conv: &str, me: i64) -> Option<Value> {
    let (title, members, created): (String, String, i64) =
        c.query_row("SELECT title, members, created FROM convs WHERE id=?1", [conv], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    let last: Option<(i64, i64)> = c.query_row("SELECT seq, created FROM dms WHERE conv_id=?1 ORDER BY seq DESC LIMIT 1", [conv], |r| Ok((r.get(0)?, r.get(1)?))).optional().ok().flatten();
    let last_read: i64 = c.query_row("SELECT last_read FROM conv_local WHERE conv_id=?1 AND user_id=?2", params![conv, me], |r| r.get(0)).unwrap_or(0);
    Some(json!({"id": conv, "title": title, "members": serde_json::from_str::<Value>(&members).unwrap_or(json!([])), "created": created,
                "last_seq": last.map(|l| l.0).unwrap_or(0), "last_at": last.map(|l| l.1).unwrap_or(created), "last_read": last_read}))
}
