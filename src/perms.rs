//! Who may do what in a space.
//!
//! Everyone in a space has a base role (owner, admin, moderator, member) and any number of the
//! space's own roles. A person's permissions are those of "Everyone" (the member role), plus the
//! moderator role's if they are a moderator, plus those of each of their own roles. The owner and
//! admins can do everything. Channels can change what a role may do there ("overrides"): a channel
//! takes the nearest override of each role from itself or the channels it sits inside; for each
//! permission a role's deny wins over Everyone's allow, and any of your roles' allows wins over a
//! deny.

use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

/// (key, label, can be changed per channel)
pub const ALL: &[(&str, &str, bool)] = &[
    ("view", "See the channel and read its messages", true),
    ("send", "Send messages and forum posts", true),
    ("attach", "Attach files", true),
    ("react", "Add reactions", true),
    ("connect", "Join voice channels", true),
    ("mention_everyone", "Mention @everyone", true),
    ("pin", "Pin messages", true),
    ("manage_messages", "Delete other people's messages, close polls, and write in slow mode without waiting", true),
    ("soundboard", "Play sounds from the sound pad in calls", true),
    ("stage", "Bring people up to speak in a stage channel", true),
    ("invite", "Invite people", false),
    ("manage_channels", "Make, change and delete channels", false),
    ("manage_wiki", "Write and change wiki pages", false),
    ("manage_servers", "Add game servers and use their console", false),
    ("manage_emojis", "Add and remove the space's emojis, stickers and sounds", false),
    ("manage_integrations", "Webhooks and bots", false),
    ("kick", "Remove people from the space", false),
    ("ban", "Ban people", false),
    ("timeout", "Give people a time-out (they can read but not write or talk)", false),
    ("mute_members", "Mute and deafen people in voice channels, for everyone", false),
    ("move_members", "Move people to another voice channel, or take them out of a call", false),
    ("manage_nicks", "Change other people's nicknames", false),
    ("view_audit", "See the activity log", false),
    ("handle_reports", "See and handle reported messages", false),
    ("manage_filters", "Change the automatic filters", false),
    ("manage_roles", "Make roles and give them to people", false),
];

pub const MEMBER_DEFAULT: &[&str] = &["view", "send", "attach", "react", "connect", "mention_everyone", "soundboard"];
pub const MODERATOR_DEFAULT: &[&str] = &["pin", "manage_messages", "kick", "ban", "timeout", "manage_nicks", "view_audit", "handle_reports", "stage", "mute_members", "move_members"];

/// What a time-out takes away: the person can still read.
pub const QUIET_LOSES: &[&str] = &["send", "attach", "react", "connect", "soundboard", "mention_everyone"];

pub fn known(p: &str) -> bool {
    ALL.iter().any(|(k, _, _)| *k == p)
}
pub fn per_channel(p: &str) -> bool {
    ALL.iter().any(|(k, _, c)| *k == p && *c)
}
pub fn catalog() -> Value {
    json!(ALL.iter().map(|(k, l, c)| json!({"key": k, "label": l, "channel": c})).collect::<Vec<_>>())
}

/// Keeps known permissions only (and, for channel overrides, the per-channel ones).
pub fn clean(list: &[String], channel: bool) -> Vec<String> {
    let mut out: Vec<String> = list.iter().filter(|p| known(p) && (!channel || per_channel(p))).cloned().collect();
    out.sort();
    out.dedup();
    out
}

fn parse(s: &str) -> Vec<String> {
    serde_json::from_str(s).unwrap_or_default()
}

/// The two built-in roles every space has a row for, made the first time they are needed.
pub fn ensure_base_roles(c: &Connection, space: i64) {
    for (base, name, perms) in [("member", "Everyone", MEMBER_DEFAULT), ("moderator", "Moderator", MODERATOR_DEFAULT)] {
        let have = c.query_row("SELECT 1 FROM roles WHERE space_id=?1 AND base=?2", params![space, base], |_| Ok(())).is_ok();
        if !have {
            let _ = c.execute(
                "INSERT INTO roles(space_id, name, color, perms, position, base) VALUES(?1,?2,'',?3,0,?4)",
                params![space, name, serde_json::to_string(perms).unwrap(), base],
            );
        }
    }
}

#[derive(Clone)]
pub struct Role {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub perms: Vec<String>,
    pub position: i64,
    pub base: Option<String>,
}

#[derive(Clone)]
struct Override {
    allow: Vec<String>,
    deny: Vec<String>,
}

/// Everything about one space's permissions, loaded once and asked many times.
pub struct Ctx {
    pub space: i64,
    pub roles: Vec<Role>,
    /// user -> (base role, own role ids)
    pub members: HashMap<i64, (String, Vec<i64>)>,
    parents: HashMap<i64, Option<i64>>,
    /// channel -> target ("member", "moderator", "role:<id>") -> override
    overrides: HashMap<i64, HashMap<String, Override>>,
    /// people in a time-out right now
    pub quiet: HashSet<i64>,
}

impl Ctx {
    pub fn load(c: &Connection, space: i64) -> Ctx {
        ensure_base_roles(c, space);
        let mut roles = vec![];
        if let Ok(mut st) = c.prepare("SELECT id, name, color, perms, position, base FROM roles WHERE space_id=?1 ORDER BY base IS NULL, position DESC, id") {
            if let Ok(rows) = st.query_map([space], |r| {
                Ok(Role { id: r.get(0)?, name: r.get(1)?, color: r.get(2)?, perms: parse(&r.get::<_, String>(3)?), position: r.get(4)?, base: r.get(5)? })
            }) {
                roles = rows.flatten().collect();
            }
        }
        let mut members: HashMap<i64, (String, Vec<i64>)> = HashMap::new();
        let mut quiet = HashSet::new();
        let now = crate::db::now();
        if let Ok(mut st) = c.prepare("SELECT user_id, role, quiet_until FROM members WHERE space_id=?1") {
            if let Ok(rows) = st.query_map([space], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, Option<i64>>(2)?))) {
                for (u, role, q) in rows.flatten() {
                    if q.map(|t| t > now).unwrap_or(false) && role != "owner" && role != "admin" {
                        quiet.insert(u);
                    }
                    members.insert(u, (role, vec![]));
                }
            }
        }
        if let Ok(mut st) = c.prepare("SELECT user_id, role_id FROM member_roles WHERE space_id=?1") {
            if let Ok(rows) = st.query_map([space], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, i64>(1)?))) {
                for (u, r) in rows.flatten() {
                    if let Some(m) = members.get_mut(&u) {
                        m.1.push(r);
                    }
                }
            }
        }
        let mut parents = HashMap::new();
        if let Ok(mut st) = c.prepare("SELECT id, parent_id FROM channels WHERE space_id=?1") {
            if let Ok(rows) = st.query_map([space], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, Option<i64>>(1)?))) {
                parents = rows.flatten().collect();
            }
        }
        let mut overrides: HashMap<i64, HashMap<String, Override>> = HashMap::new();
        if let Ok(mut st) = c.prepare("SELECT o.channel_id, o.target, o.allow, o.deny FROM channel_overrides o JOIN channels ch ON ch.id=o.channel_id WHERE ch.space_id=?1") {
            if let Ok(rows) = st.query_map([space], |r| Ok((r.get::<_, i64>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?, r.get::<_, String>(3)?))) {
                for (ch, t, a, d) in rows.flatten() {
                    overrides.entry(ch).or_default().insert(t, Override { allow: parse(&a), deny: parse(&d) });
                }
            }
        }
        Ctx { space, roles, members, parents, overrides, quiet }
    }

    pub fn base(&self, user: i64) -> Option<&str> {
        self.members.get(&user).map(|m| m.0.as_str())
    }
    pub fn is_admin(&self, user: i64) -> bool {
        matches!(self.base(user), Some("owner") | Some("admin"))
    }
    fn base_role(&self, base: &str) -> Option<&Role> {
        self.roles.iter().find(|r| r.base.as_deref() == Some(base))
    }

    /// What this person may do in the space as a whole.
    pub fn space(&self, user: i64) -> HashSet<String> {
        let Some((base, own)) = self.members.get(&user) else { return HashSet::new() };
        if base == "owner" || base == "admin" {
            return ALL.iter().map(|(k, _, _)| k.to_string()).collect();
        }
        let mut set: HashSet<String> = HashSet::new();
        if let Some(r) = self.base_role("member") {
            set.extend(r.perms.iter().cloned());
        }
        if base == "moderator" {
            if let Some(r) = self.base_role("moderator") {
                set.extend(r.perms.iter().cloned());
            }
        }
        for id in own {
            if let Some(r) = self.roles.iter().find(|r| r.id == *id) {
                set.extend(r.perms.iter().cloned());
            }
        }
        self.strip_quiet(user, &mut set);
        set
    }

    fn strip_quiet(&self, user: i64, set: &mut HashSet<String>) {
        if self.quiet.contains(&user) {
            for p in QUIET_LOSES {
                set.remove(*p);
            }
        }
    }

    /// The nearest override of each target for a channel, from itself or a channel it sits in.
    fn nearest(&self, channel: i64) -> HashMap<String, Override> {
        let mut out: HashMap<String, Override> = HashMap::new();
        let mut at = Some(channel);
        let mut guard = 0;
        while let Some(ch) = at {
            if let Some(list) = self.overrides.get(&ch) {
                for (t, o) in list {
                    out.entry(t.clone()).or_insert_with(|| o.clone());
                }
            }
            at = self.parents.get(&ch).copied().flatten();
            guard += 1;
            if guard > 10 {
                break;
            }
        }
        out
    }

    /// What this person may do in one channel.
    pub fn channel(&self, user: i64, channel: i64) -> HashSet<String> {
        let mut set = self.space(user);
        if self.is_admin(user) {
            return set;
        }
        let Some((base, own)) = self.members.get(&user) else { return set };
        let ov = self.nearest(channel);
        if ov.is_empty() {
            return set;
        }
        let apply = |set: &mut HashSet<String>, o: &Override| {
            for p in &o.deny {
                set.remove(p);
            }
            set.extend(o.allow.iter().cloned());
        };
        if let Some(o) = ov.get("member") {
            apply(&mut set, o);
        }
        if base == "moderator" {
            if let Some(o) = ov.get("moderator") {
                apply(&mut set, o);
            }
        }
        let mine: Vec<&Override> = own.iter().filter_map(|id| ov.get(&format!("role:{id}"))).collect();
        for o in &mine {
            for p in &o.deny {
                set.remove(p);
            }
        }
        for o in &mine {
            set.extend(o.allow.iter().cloned());
        }
        self.strip_quiet(user, &mut set);
        set
    }

    pub fn can(&self, user: i64, perm: &str) -> bool {
        self.space(user).contains(perm)
    }
    pub fn can_in(&self, user: i64, channel: i64, perm: &str) -> bool {
        self.channel(user, channel).contains(perm)
    }

    /// Whether a channel shows for this person: they may see it and every channel it sits in.
    pub fn sees(&self, user: i64, channel: i64) -> bool {
        let mut at = Some(channel);
        let mut guard = 0;
        while let Some(ch) = at {
            if !self.can_in(user, ch, "view") {
                return false;
            }
            at = self.parents.get(&ch).copied().flatten();
            guard += 1;
            if guard > 10 {
                break;
            }
        }
        true
    }

    /// Everyone in the space who sees this channel.
    pub fn viewers(&self, channel: i64) -> Vec<i64> {
        self.members.keys().copied().filter(|u| self.sees(*u, channel)).collect()
    }

    /// How much say someone has over others: owner, admin, then moderators, then members, each
    /// ordered by their highest own role.
    pub fn level(&self, user: i64) -> i64 {
        let Some((base, own)) = self.members.get(&user) else { return -1 };
        let top = own.iter().filter_map(|id| self.roles.iter().find(|r| r.id == *id).map(|r| r.position + 1)).max().unwrap_or(0);
        crate::db::rank(base) as i64 * 1_000_000 + top
    }

    /// The highest own-role position this person may hand out or change (admins: any).
    pub fn role_ceiling(&self, user: i64) -> i64 {
        if self.is_admin(user) {
            return i64::MAX;
        }
        let Some((_, own)) = self.members.get(&user) else { return -1 };
        own.iter().filter_map(|id| self.roles.iter().find(|r| r.id == *id).map(|r| r.position)).max().unwrap_or(-1)
    }

    pub fn roles_json(&self) -> Value {
        json!(self
            .roles
            .iter()
            .map(|r| json!({"id": r.id, "name": r.name, "color": r.color, "perms": r.perms, "position": r.position, "base": r.base}))
            .collect::<Vec<_>>())
    }

    pub fn member_roles(&self, user: i64) -> Vec<i64> {
        self.members.get(&user).map(|m| m.1.clone()).unwrap_or_default()
    }
}

/// The overrides of one channel, for the editor.
pub fn overrides_json(c: &Connection, channel: i64) -> Value {
    let mut out = vec![];
    if let Ok(mut st) = c.prepare("SELECT target, allow, deny FROM channel_overrides WHERE channel_id=?1") {
        if let Ok(rows) = st.query_map([channel], |r| Ok((r.get::<_, String>(0)?, r.get::<_, String>(1)?, r.get::<_, String>(2)?))) {
            for (t, a, d) in rows.flatten() {
                out.push(json!({"target": t, "allow": parse(&a), "deny": parse(&d)}));
            }
        }
    }
    json!(out)
}

/// The space a channel belongs to.
pub fn space_of_channel(c: &Connection, channel: i64) -> Option<i64> {
    c.query_row("SELECT space_id FROM channels WHERE id=?1", [channel], |r| r.get(0)).optional().ok().flatten()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn db() -> Connection {
        let dir = std::env::temp_dir().join(format!("comms-perms-{}", crate::db::random_token(6)));
        std::fs::create_dir_all(&dir).unwrap();
        let c = crate::db::open(&dir).unwrap();
        for (id, name) in [(1, "own"), (2, "mod"), (3, "mem"), (4, "vip")] {
            c.execute("INSERT INTO users(id, name, display, auth_salt, auth_hash, created) VALUES(?1,?2,?2,'','',0)", params![id, name]).unwrap();
        }
        c.execute("INSERT INTO spaces(id, name, owner_id, invite, created) VALUES(1,'s',1,'x',0)", []).unwrap();
        for (u, r) in [(1, "owner"), (2, "moderator"), (3, "member"), (4, "member")] {
            c.execute("INSERT INTO members(space_id, user_id, role, joined) VALUES(1,?1,?2,0)", params![u, r]).unwrap();
        }
        c.execute("INSERT INTO channels(id, space_id, name, kind) VALUES(10,1,'cat','category')", []).unwrap();
        c.execute("INSERT INTO channels(id, space_id, parent_id, name, kind) VALUES(11,1,10,'secret','text')", []).unwrap();
        c.execute("INSERT INTO channels(id, space_id, name, kind) VALUES(12,1,'open','text')", []).unwrap();
        c
    }

    #[test]
    fn roles_and_overrides() {
        let c = db();
        let x = Ctx::load(&c, 1);
        assert!(x.can_in(3, 12, "send") && !x.can(3, "kick") && x.can(2, "kick") && x.can(1, "manage_roles"));
        // A category only one role may see: its channel is hidden from others, shown to that role.
        c.execute("INSERT INTO roles(id, space_id, name, color, perms, position) VALUES(50,1,'VIP','#f00','[]',1)", []).unwrap();
        c.execute("INSERT INTO member_roles(space_id, user_id, role_id) VALUES(1,4,50)", []).unwrap();
        c.execute(r#"INSERT INTO channel_overrides(channel_id, target, allow, deny) VALUES(10,'member','[]','["view"]')"#, []).unwrap();
        c.execute(r#"INSERT INTO channel_overrides(channel_id, target, allow, deny) VALUES(10,'role:50','["view"]','[]')"#, []).unwrap();
        let x = Ctx::load(&c, 1);
        assert!(!x.sees(3, 11) && !x.sees(2, 11) && x.sees(4, 11) && x.sees(1, 11) && x.sees(3, 12));
        let mut v = x.viewers(11);
        v.sort();
        assert_eq!(v, vec![1, 4]);
        // A read-only channel: Everyone may not send, but the role may.
        c.execute(r#"INSERT INTO channel_overrides(channel_id, target, allow, deny) VALUES(12,'member','[]','["send"]')"#, []).unwrap();
        c.execute(r#"INSERT INTO channel_overrides(channel_id, target, allow, deny) VALUES(12,'role:50','["send"]','[]')"#, []).unwrap();
        let x = Ctx::load(&c, 1);
        assert!(!x.can_in(3, 12, "send") && x.can_in(4, 12, "send") && x.can_in(1, 12, "send") && x.can_in(3, 12, "view"));
        // Levels: owner > moderator > member with a role > member.
        assert!(x.level(1) > x.level(2) && x.level(2) > x.level(4) && x.level(4) > x.level(3));
    }
}
