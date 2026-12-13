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
            answer TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(event_id, user_id));
         CREATE TABLE IF NOT EXISTS ready_checks(event_id INTEGER PRIMARY KEY REFERENCES events(id) ON DELETE CASCADE, started INTEGER NOT NULL,
            by_user INTEGER NOT NULL, pinged INTEGER NOT NULL DEFAULT 0);
         CREATE TABLE IF NOT EXISTS ready_answers(event_id INTEGER NOT NULL REFERENCES events(id) ON DELETE CASCADE, user_id INTEGER NOT NULL,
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
    // 1: shown in Friends → Online to everyone on this host, so people can find you and ask to be friends
    add_column(&c, "users", "listed", "INTEGER NOT NULL DEFAULT 1")?;
    add_column(&c, "dms", "quiet", "INTEGER NOT NULL DEFAULT 0")?;
    add_column(&c, "members", "last_seen", "INTEGER")?;
    c.execute_batch("CREATE INDEX IF NOT EXISTS reactions_by_message ON reactions(message_id);")?;
    // 0.1.6: roles, forums, saved messages, polls, the space's emojis, webhooks and bots.
    add_column(&c, "channels", "tags", "TEXT NOT NULL DEFAULT '[]'")?;
    add_column(&c, "messages", "title", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "messages", "tags", "TEXT NOT NULL DEFAULT '[]'")?;
    // the name a webhook posted under
    add_column(&c, "messages", "as_name", "TEXT NOT NULL DEFAULT ''")?;
    // '' a person, 'bot' a bot account, 'hook' a webhook, 'gone' a deleted bot
    add_column(&c, "users", "kind", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "game_servers", "kind", "TEXT NOT NULL DEFAULT 'game'")?;
    add_column(&c, "users", "owner_id", "INTEGER")?;
    never_reuse_ids(&c, "messages")?;
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS roles(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            name TEXT NOT NULL, color TEXT NOT NULL DEFAULT '', perms TEXT NOT NULL DEFAULT '[]', position INTEGER NOT NULL DEFAULT 0, base TEXT);
         CREATE TABLE IF NOT EXISTS member_roles(space_id INTEGER NOT NULL, user_id INTEGER NOT NULL, role_id INTEGER NOT NULL REFERENCES roles(id) ON DELETE CASCADE,
            PRIMARY KEY(space_id, user_id, role_id), FOREIGN KEY(space_id, user_id) REFERENCES members(space_id, user_id) ON DELETE CASCADE);
         CREATE TABLE IF NOT EXISTS channel_overrides(channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, target TEXT NOT NULL,
            allow TEXT NOT NULL DEFAULT '[]', deny TEXT NOT NULL DEFAULT '[]', PRIMARY KEY(channel_id, target));
         CREATE TABLE IF NOT EXISTS saved(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
            created INTEGER NOT NULL, PRIMARY KEY(user_id, message_id));
         CREATE TABLE IF NOT EXISTS polls(id INTEGER PRIMARY KEY, message_id INTEGER NOT NULL UNIQUE REFERENCES messages(id) ON DELETE CASCADE,
            question TEXT NOT NULL, options TEXT NOT NULL, multi INTEGER NOT NULL DEFAULT 0, closes INTEGER, closed INTEGER NOT NULL DEFAULT 0, created_by INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS poll_votes(poll_id INTEGER NOT NULL REFERENCES polls(id) ON DELETE CASCADE, user_id INTEGER NOT NULL, option INTEGER NOT NULL,
            PRIMARY KEY(poll_id, user_id, option));
         CREATE TABLE IF NOT EXISTS emojis(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, name TEXT NOT NULL,
            url TEXT NOT NULL, created_by INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE(space_id, name));
         CREATE TABLE IF NOT EXISTS webhooks(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE, name TEXT NOT NULL, token TEXT NOT NULL, user_id INTEGER NOT NULL,
            created_by INTEGER NOT NULL, created INTEGER NOT NULL);",
    )?;
    // 0.1.9: profiles, friends, blocking, moderation tools, two-step sign-in, stickers, sounds.
    add_column(&c, "users", "about", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "users", "banner", "TEXT NOT NULL DEFAULT ''")?;
    // the round picture people see instead of their initials (a picture uploaded to this host, /files/...)
    add_column(&c, "users", "pic", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "members", "nick", "TEXT NOT NULL DEFAULT ''")?;
    // a time-out: until when this person may not write, react or talk in the space
    add_column(&c, "members", "quiet_until", "INTEGER")?;
    // seconds between two messages of one person ("slow mode"); 0 = off
    add_column(&c, "channels", "slow", "INTEGER NOT NULL DEFAULT 0")?;
    // the most people a voice channel takes; 0 = no limit
    add_column(&c, "channels", "user_limit", "INTEGER NOT NULL DEFAULT 0")?;
    // a forwarded message: where it came from
    add_column(&c, "messages", "fwd", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "users", "totp", "TEXT NOT NULL DEFAULT ''")?;
    add_column(&c, "users", "recovery", "TEXT NOT NULL DEFAULT '[]'")?;
    add_column(&c, "users", "totp_last", "INTEGER NOT NULL DEFAULT 0")?;
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS friends(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, other_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            state TEXT NOT NULL, created INTEGER NOT NULL, PRIMARY KEY(user_id, other_id));
         CREATE TABLE IF NOT EXISTS blocks(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE, target TEXT NOT NULL, created INTEGER NOT NULL,
            PRIMARY KEY(user_id, target));
         CREATE TABLE IF NOT EXISTS invites(code TEXT PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, created_by INTEGER NOT NULL,
            created INTEGER NOT NULL, expires INTEGER, max_uses INTEGER NOT NULL DEFAULT 0, uses INTEGER NOT NULL DEFAULT 0, note TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS audit(id INTEGER PRIMARY KEY AUTOINCREMENT, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, by_id INTEGER NOT NULL,
            action TEXT NOT NULL, target_id INTEGER, detail TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS audit_by_space ON audit(space_id, id);
         CREATE TABLE IF NOT EXISTS filters(space_id INTEGER PRIMARY KEY REFERENCES spaces(id) ON DELETE CASCADE, words TEXT NOT NULL DEFAULT '[]',
            links INTEGER NOT NULL DEFAULT 0, invites INTEGER NOT NULL DEFAULT 0, caps INTEGER NOT NULL DEFAULT 0, flood INTEGER NOT NULL DEFAULT 0,
            mentions INTEGER NOT NULL DEFAULT 0, action TEXT NOT NULL DEFAULT 'block', exempt TEXT NOT NULL DEFAULT '[]');
         CREATE TABLE IF NOT EXISTS reports(id INTEGER PRIMARY KEY AUTOINCREMENT, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE,
            message_id INTEGER, channel_id INTEGER, author_id INTEGER, snapshot TEXT NOT NULL DEFAULT '', by_id INTEGER NOT NULL, reason TEXT NOT NULL DEFAULT '',
            created INTEGER NOT NULL, closed_by INTEGER, closed INTEGER, outcome TEXT NOT NULL DEFAULT '');
         CREATE TABLE IF NOT EXISTS stickers(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, name TEXT NOT NULL,
            url TEXT NOT NULL, created_by INTEGER NOT NULL, created INTEGER NOT NULL, UNIQUE(space_id, name));
         CREATE TABLE IF NOT EXISTS sounds(id INTEGER PRIMARY KEY, space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, name TEXT NOT NULL,
            emoji TEXT NOT NULL DEFAULT '', url TEXT NOT NULL, volume REAL NOT NULL DEFAULT 1, created_by INTEGER NOT NULL, created INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS alerts(id INTEGER PRIMARY KEY AUTOINCREMENT, user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            title TEXT NOT NULL, body TEXT NOT NULL, tag TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL);
         CREATE INDEX IF NOT EXISTS alerts_by_user ON alerts(user_id, id);
         CREATE TABLE IF NOT EXISTS previews(url TEXT PRIMARY KEY, data TEXT NOT NULL, fetched INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS space_invites(user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
            space_id INTEGER NOT NULL REFERENCES spaces(id) ON DELETE CASCADE, from_id INTEGER NOT NULL, created INTEGER NOT NULL,
            PRIMARY KEY(user_id, space_id));",
    )?;
    // Moderators of spaces made before 0.1.9 get the new moderation permissions once.
    let version: i64 = c.query_row("PRAGMA user_version", [], |r| r.get(0))?;
    if version < 2 {
        for (base, p) in [("moderator", "timeout"), ("moderator", "manage_nicks"), ("moderator", "view_audit"), ("moderator", "handle_reports"), ("moderator", "stage"), ("member", "soundboard")] {
            c.execute(
                "UPDATE roles SET perms = json_insert(perms, '$[#]', ?1) WHERE base=?2 AND NOT EXISTS (SELECT 1 FROM json_each(roles.perms) WHERE value=?1)",
                params![p, base],
            )?;
        }
        c.execute_batch("PRAGMA user_version=2;")?;
    }
    // ...and of spaces made before 0.1.16 the voice moderation ones (mute, deafen and move people).
    if version < 3 {
        for p in ["mute_members", "move_members"] {
            c.execute(
                "UPDATE roles SET perms = json_insert(perms, '$[#]', ?1) WHERE base='moderator' AND NOT EXISTS (SELECT 1 FROM json_each(roles.perms) WHERE value=?1)",
                params![p],
            )?;
        }
        c.execute_batch("PRAGMA user_version=3;")?;
    }
    Ok(c)
}

/// SQLite hands out the highest id again after the newest row is deleted, so a reply, a saved
/// message or a read marker could end up pointing at a different message. AUTOINCREMENT stops that;
/// adding it to an older database means rebuilding the table once (SQLite's own recipe).
fn never_reuse_ids(c: &Connection, table: &str) -> rusqlite::Result<()> {
    let sql: String = c.query_row("SELECT sql FROM sqlite_master WHERE type='table' AND name=?1", [table], |r| r.get(0))?;
    if sql.contains("AUTOINCREMENT") {
        return Ok(());
    }
    let new_sql = sql.replacen(&format!("{table}("), &format!("{table}_new("), 1).replacen("id INTEGER PRIMARY KEY", "id INTEGER PRIMARY KEY AUTOINCREMENT", 1);
    let indexes: Vec<String> = {
        let mut st = c.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=?1 AND sql IS NOT NULL")?;
        let v = st.query_map([table], |r| r.get(0))?.flatten().collect();
        v
    };
    c.execute_batch("PRAGMA foreign_keys=OFF;")?;
    let done = c.execute_batch(&format!(
        "BEGIN;
         {new_sql};
         INSERT INTO {table}_new SELECT * FROM {table};
         DROP TABLE {table};
         ALTER TABLE {table}_new RENAME TO {table};
         {};
         COMMIT;",
        indexes.join(";\n")
    ));
    if done.is_err() {
        let _ = c.execute_batch("ROLLBACK;");
    }
    c.execute_batch("PRAGMA foreign_keys=ON;")?;
    done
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
    /// '' for a person, 'bot' for a bot account
    pub kind: String,
}

impl User {
    pub fn json(&self) -> Value {
        json!({"id": self.id, "name": self.name, "display": self.display, "bot": self.kind})
    }
    pub fn is_bot(&self) -> bool {
        !self.kind.is_empty()
    }
}

pub fn user_by_token(c: &Connection, token: &str) -> Option<User> {
    c.query_row(
        "SELECT u.id, u.name, u.display, u.kind FROM sessions s JOIN users u ON u.id = s.user_id WHERE s.token = ?1",
        [token],
        |r| Ok(User { id: r.get(0)?, name: r.get(1)?, display: r.get(2)?, kind: r.get(3)? }),
    )
    .optional()
    .ok()
    .flatten()
}

pub fn user_by_name(c: &Connection, name: &str) -> Option<User> {
    c.query_row("SELECT id, name, display, kind FROM users WHERE name = ?1", [name], |r| Ok(User { id: r.get(0)?, name: r.get(1)?, display: r.get(2)?, kind: r.get(3)? }))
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
        m.reply_to, m.pinned_at, m.pinned_by, m.title, m.tags, m.as_name, u.kind,
        (SELECT mb.nick FROM members mb JOIN channels cc ON cc.space_id = mb.space_id WHERE cc.id = m.channel_id AND mb.user_id = m.author_id), m.fwd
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
        if let Some(p) = poll_json(c, id) {
            m["poll"] = p;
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
    // a ready check from the last 3 hours, with who answered what
    if let Some((started, by)) = c
        .query_row("SELECT r.started, u.display FROM ready_checks r JOIN users u ON u.id=r.by_user WHERE r.event_id=?1 AND r.started > ?2", params![id, now() - 3 * 3600 * 1000], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?)))
        .optional()
        .ok()
        .flatten()
    {
        let mut st = c.prepare("SELECT a.user_id, u.display, a.answer FROM ready_answers a JOIN users u ON u.id=a.user_id WHERE a.event_id=?1 ORDER BY a.at").ok()?;
        let answers: Vec<Value> = st
            .query_map([id], |r| Ok(json!({"user_id": r.get::<_, i64>(0)?, "display": r.get::<_, String>(1)?, "answer": r.get::<_, String>(2)?})))
            .ok()?
            .flatten()
            .collect();
        ev["ready"] = json!({"started": started, "by": by, "answers": answers});
    }
    Some(ev)
}

/// The poll of a message, with who chose what.
pub fn poll_json(c: &Connection, message: i64) -> Option<Value> {
    let (id, question, options, multi, closes, closed, by): (i64, String, String, bool, Option<i64>, bool, i64) = c
        .query_row("SELECT id, question, options, multi, closes, closed, created_by FROM polls WHERE message_id=?1", [message], |r| {
            Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get(5)?, r.get(6)?))
        })
        .optional()
        .ok()
        .flatten()?;
    let opts: Vec<String> = serde_json::from_str(&options).unwrap_or_default();
    let mut votes: Vec<Vec<i64>> = vec![vec![]; opts.len()];
    let mut st = c.prepare("SELECT user_id, option FROM poll_votes WHERE poll_id=?1").ok()?;
    for (u, o) in st.query_map([id], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))).ok()?.flatten() {
        if let Some(v) = votes.get_mut(o as usize) {
            v.push(u);
        }
    }
    let over = closed || closes.map(|t| t <= now()).unwrap_or(false);
    Some(json!({"id": id, "question": question, "options": opts, "votes": votes, "multi": multi, "closes": closes, "closed": over, "created_by": by}))
}

pub fn row_message(r: &rusqlite::Row) -> rusqlite::Result<Value> {
    let files: String = r.get(7)?;
    // a nickname in this space is shown in place of the display name
    let display: String = r.get(5)?;
    let nick: String = r.get::<_, Option<String>>(19)?.unwrap_or_default();
    let fwd: String = r.get(20)?;
    Ok(json!({
        "id": r.get::<_, i64>(0)?, "channel_id": r.get::<_, i64>(1)?, "thread_root": r.get::<_, Option<i64>>(2)?,
        "author": {"id": r.get::<_, i64>(3)?, "name": r.get::<_, String>(4)?, "display": if nick.is_empty() { display.clone() } else { nick }, "account_display": display},
        "fwd": if fwd.is_empty() { Value::Null } else { serde_json::from_str::<Value>(&fwd).unwrap_or(Value::Null) },
        "body": r.get::<_, String>(6)?, "files": serde_json::from_str::<Value>(&files).unwrap_or(json!([])),
        "created": r.get::<_, i64>(8)?, "edited": r.get::<_, Option<i64>>(9)?,
        "replies": r.get::<_, i64>(10)?, "last_reply": r.get::<_, Option<i64>>(11)?,
        "reply_to": r.get::<_, Option<i64>>(12)?, "pinned_at": r.get::<_, Option<i64>>(13)?, "pinned_by": r.get::<_, Option<i64>>(14)?,
        "title": r.get::<_, String>(15)?, "tags": serde_json::from_str::<Value>(&r.get::<_, String>(16)?).unwrap_or(json!([])),
        "as_name": r.get::<_, String>(17)?, "bot": r.get::<_, String>(18)?,
    }))
}

pub fn space_json(c: &Connection, space: i64, me: i64) -> Option<Value> {
    let (name, owner, invite): (String, i64, String) =
        c.query_row("SELECT name, owner_id, invite FROM spaces WHERE id=?1", [space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).optional().ok().flatten()?;
    let my_role = role(c, space, me)?;
    let px = crate::perms::Ctx::load(c, space);
    let my_perms = px.space(me);
    let my_name: String = c.query_row("SELECT name FROM users WHERE id=?1", [me], |r| r.get(0)).unwrap_or_default();
    let joined: i64 = c.query_row("SELECT joined FROM members WHERE space_id=?1 AND user_id=?2", params![space, me], |r| r.get(0)).unwrap_or(0);
    let mut st = c.prepare("SELECT id, parent_id, name, kind, topic, position, tags, slow, user_limit FROM channels WHERE space_id=?1 ORDER BY position, id").ok()?;
    let mut channels: Vec<Value> = st
        .query_map([space], |r| {
            Ok(json!({"id": r.get::<_, i64>(0)?, "parent_id": r.get::<_, Option<i64>>(1)?, "name": r.get::<_, String>(2)?,
                      "kind": r.get::<_, String>(3)?, "topic": r.get::<_, String>(4)?, "position": r.get::<_, i64>(5)?,
                      "tags": serde_json::from_str::<Value>(&r.get::<_, String>(6)?).unwrap_or(json!([])), "slow": r.get::<_, i64>(7)?, "user_limit": r.get::<_, i64>(8)?}))
        })
        .ok()?
        .flatten()
        // channels this person may not see are left out
        .filter(|ch| px.sees(me, ch["id"].as_i64().unwrap_or(0)))
        .collect();
    for ch in channels.iter_mut() {
        let id = ch["id"].as_i64().unwrap_or(0);
        let mut p: Vec<String> = px.channel(me, id).into_iter().collect();
        p.sort();
        ch["perms"] = json!(p);
    }
    // Unread messages (top level, by others) and mentions of me, per text channel. A channel never
    // opened counts from when I joined the space.
    for ch in channels.iter_mut().filter(|c| c["kind"] == "text" || c["kind"] == "forum") {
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
    let mut st = c.prepare("SELECT u.id, u.name, u.display, m.role, u.status, u.status_text, u.kind, m.nick, m.quiet_until, u.banner FROM members m JOIN users u ON u.id=m.user_id WHERE m.space_id=?1 ORDER BY u.name").ok()?;
    let members: Vec<Value> = st
        .query_map([space], |r| {
            let status: String = r.get(4)?;
            let id: i64 = r.get(0)?;
            // Someone invisible looks offline to everyone else.
            let shown = if status == "invisible" && id != me { String::new() } else { status };
            let display: String = r.get(2)?;
            let nick: String = r.get(7)?;
            let quiet: Option<i64> = r.get::<_, Option<i64>>(8)?.filter(|t| *t > now());
            Ok(json!({"id": id, "name": r.get::<_, String>(1)?, "display": if nick.is_empty() { display.clone() } else { nick.clone() }, "account_display": display, "nick": nick,
                      "role": r.get::<_, String>(3)?, "status": shown, "status_text": r.get::<_, String>(5)?, "bot": r.get::<_, String>(6)?, "roles": px.member_roles(id),
                      "quiet_until": quiet, "banner": r.get::<_, String>(9)?}))
        })
        .ok()?
        .flatten()
        .collect();
    let mut st = c.prepare("SELECT id, name, url FROM emojis WHERE space_id=?1 ORDER BY name").ok()?;
    let emojis: Vec<Value> = st.query_map([space], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "url": r.get::<_, String>(2)?}))).ok()?.flatten().collect();
    let mut st = c.prepare("SELECT id, name, url FROM stickers WHERE space_id=?1 ORDER BY name").ok()?;
    let stickers: Vec<Value> = st.query_map([space], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "url": r.get::<_, String>(2)?}))).ok()?.flatten().collect();
    let mut st = c.prepare("SELECT id, name, emoji, url, volume FROM sounds WHERE space_id=?1 ORDER BY name").ok()?;
    let sounds: Vec<Value> = st
        .query_map([space], |r| Ok(json!({"id": r.get::<_, i64>(0)?, "name": r.get::<_, String>(1)?, "emoji": r.get::<_, String>(2)?, "url": r.get::<_, String>(3)?, "volume": r.get::<_, f64>(4)?})))
        .ok()?
        .flatten()
        .collect();
    let open_reports: i64 = if my_perms.contains("handle_reports") {
        c.query_row("SELECT COUNT(*) FROM reports WHERE space_id=?1 AND closed IS NULL", [space], |r| r.get(0)).unwrap_or(0)
    } else {
        0
    };
    let mut perms: Vec<String> = my_perms.iter().cloned().collect();
    perms.sort();
    Ok::<_, ()>(json!({"id": space, "name": name, "owner_id": owner, "invite": if my_perms.contains("invite") { Value::from(invite) } else { Value::Null },
                       "role": my_role, "perms": perms, "roles": px.roles_json(), "channels": channels, "members": members, "emojis": emojis,
                       "stickers": stickers, "sounds": sounds, "open_reports": open_reports}))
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

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn message_ids_are_never_handed_out_twice() {
        let dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("target").join("test-ids");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // a database from an older version, with a message and a reaction in it
        {
            let c = Connection::open(dir.join("comms.db")).unwrap();
            c.execute_batch(
                "PRAGMA foreign_keys=OFF;
                 CREATE TABLE messages(id INTEGER PRIMARY KEY, channel_id INTEGER NOT NULL REFERENCES channels(id) ON DELETE CASCADE,
                    thread_root INTEGER REFERENCES messages(id) ON DELETE CASCADE, author_id INTEGER NOT NULL, body TEXT NOT NULL,
                    files TEXT NOT NULL DEFAULT '[]', created INTEGER NOT NULL, edited INTEGER);
                 CREATE INDEX messages_by_channel ON messages(channel_id, thread_root, id);
                 INSERT INTO messages(id, channel_id, author_id, body, created) VALUES (1, 1, 1, 'old', 0), (2, 1, 1, 'newest', 0);",
            )
            .unwrap();
        }
        let c = open(&dir).unwrap();
        let sql: String = c.query_row("SELECT sql FROM sqlite_master WHERE name='messages'", [], |r| r.get(0)).unwrap();
        assert!(sql.contains("AUTOINCREMENT") && sql.contains("as_name"), "{sql}");
        let body: String = c.query_row("SELECT body FROM messages WHERE id=2", [], |r| r.get(0)).unwrap();
        assert_eq!(body, "newest");
        let idx: i64 = c.query_row("SELECT COUNT(*) FROM sqlite_master WHERE name='messages_by_channel'", [], |r| r.get(0)).unwrap();
        assert_eq!(idx, 1);
        c.execute_batch("PRAGMA foreign_keys=OFF;").unwrap();
        c.execute("DELETE FROM messages WHERE id=2", []).unwrap();
        c.execute("INSERT INTO messages(channel_id, author_id, body, created) VALUES (1, 1, 'next', 0)", []).unwrap();
        assert_eq!(c.last_insert_rowid(), 3);
        drop(c);
        // and opening it again changes nothing
        let c = open(&dir).unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM messages", [], |r| r.get(0)).unwrap();
        assert_eq!(n, 2);
        let fk: i64 = c.query_row("PRAGMA foreign_keys", [], |r| r.get(0)).unwrap();
        assert_eq!(fk, 1);
    }
}
