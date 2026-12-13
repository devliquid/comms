//! A space's stickers (big pictures sent as a message of their own) and its sound pad (short sounds
//! anyone in a call can play for everyone there).

use crate::db;
use crate::server::{bad, dberr, need, not_found, space_changed, ApiErr, AppState, R, S};
use axum::extract::{Path, State};
use axum::http::HeaderMap;
use axum::Json;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};

fn clean_name(n: &str, max: usize) -> Result<String, ApiErr> {
    let n: String = n.trim().chars().filter(|c| !c.is_control()).take(max).collect();
    if n.is_empty() {
        return Err(bad("give it a name"));
    }
    Ok(n)
}

/// An uploaded file of this person: (url, name, size).
fn my_file(s: &AppState, user: i64, file: &str) -> Result<(String, String, i64), ApiErr> {
    let c = s.db.lock().unwrap();
    let (fname, size): (String, i64) =
        c.query_row("SELECT name, size FROM files WHERE id=?1 AND owner_id=?2", params![file, user], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let url = format!("/files/{}/{}", file, fname.replace(['/', '\\', '?', '#', '%', ' '], "_"));
    Ok((url, fname, size))
}

fn ext(name: &str) -> String {
    name.rsplit('.').next().unwrap_or("").to_lowercase()
}

// ---------- stickers ----------

#[derive(Deserialize)]
pub struct StickerReq {
    name: String,
    /// an uploaded picture (PNG, GIF, WebP or JPEG, up to 1 MB)
    file: String,
}

pub async fn add_sticker(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<StickerReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_emojis")?;
    let name = clean_name(&r.name, 30)?;
    let (url, fname, size) = my_file(&s, u.id, &r.file)?;
    if !["png", "gif", "webp", "jpg", "jpeg"].contains(&ext(&fname).as_str()) {
        return Err(bad("a sticker is a PNG, GIF, WebP or JPEG picture"));
    }
    if size > 1024 * 1024 {
        return Err(bad("a sticker can be up to 1 MB"));
    }
    {
        let c = s.db.lock().unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM stickers WHERE space_id=?1", [space], |r| r.get(0)).map_err(dberr)?;
        if n >= 100 {
            return Err(bad("a space can have 100 stickers"));
        }
        c.execute("INSERT INTO stickers(space_id, name, url, created_by, created) VALUES(?1,?2,?3,?4,?5)", params![space, name, url, u.id, db::now()])
            .map_err(|_| bad("this space already has a sticker with that name"))?;
        crate::moderation::log_with(&c, space, u.id, "sticker_add", None, &name);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

pub async fn delete_sticker(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, name): (i64, String) = s.db.lock().unwrap().query_row("SELECT space_id, name FROM stickers WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    need(&s, space, u.id, "manage_emojis")?;
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM stickers WHERE id=?1", [id]).map_err(dberr)?;
        crate::moderation::log_with(&c, space, u.id, "sticker_delete", None, &name);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

/// The file entry a sticker becomes in a message, if it belongs to this space.
pub fn sticker_file(s: &AppState, space: i64, id: i64) -> Result<Value, ApiErr> {
    let (name, url): (String, String) = s
        .db
        .lock()
        .unwrap()
        .query_row("SELECT name, url FROM stickers WHERE id=?1 AND space_id=?2", params![id, space], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(dberr)?
        .ok_or(bad("that sticker isn't in this space"))?;
    let ty = mime_guess::from_path(&url).first().map(|m| m.essence_str().to_string()).unwrap_or_else(|| "image/png".into());
    Ok(json!({"url": url, "name": name, "type": ty, "sticker": id}))
}

// ---------- the sound pad ----------

#[derive(Deserialize)]
pub struct SoundReq {
    name: String,
    emoji: Option<String>,
    /// an uploaded sound (MP3, OGG, WAV, WebM or M4A, up to 1 MB; the app keeps them short)
    file: String,
    volume: Option<f64>,
}

pub async fn add_sound(State(s): S, h: HeaderMap, Path(space): Path<i64>, Json(r): Json<SoundReq>) -> R {
    let u = s.auth(&h)?;
    need(&s, space, u.id, "manage_emojis")?;
    let name = clean_name(&r.name, 30)?;
    let emoji: String = r.emoji.unwrap_or_default().trim().chars().take(4).collect();
    let (url, fname, size) = my_file(&s, u.id, &r.file)?;
    if !["mp3", "ogg", "oga", "opus", "wav", "webm", "m4a"].contains(&ext(&fname).as_str()) {
        return Err(bad("a sound is an MP3, OGG, WAV, WebM or M4A file"));
    }
    if size > 1024 * 1024 {
        return Err(bad("a sound can be up to 1 MB"));
    }
    {
        let c = s.db.lock().unwrap();
        let n: i64 = c.query_row("SELECT COUNT(*) FROM sounds WHERE space_id=?1", [space], |r| r.get(0)).map_err(dberr)?;
        if n >= 48 {
            return Err(bad("a space can have 48 sounds"));
        }
        c.execute(
            "INSERT INTO sounds(space_id, name, emoji, url, volume, created_by, created) VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![space, name, emoji, url, r.volume.unwrap_or(1.0).clamp(0.05, 1.0), u.id, db::now()],
        )
        .map_err(dberr)?;
        crate::moderation::log_with(&c, space, u.id, "sound_add", None, &name);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

pub async fn delete_sound(State(s): S, h: HeaderMap, Path(id): Path<i64>) -> R {
    let u = s.auth(&h)?;
    let (space, name): (i64, String) = s.db.lock().unwrap().query_row("SELECT space_id, name FROM sounds WHERE id=?1", [id], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?.ok_or_else(not_found)?;
    need(&s, space, u.id, "manage_emojis")?;
    {
        let c = s.db.lock().unwrap();
        c.execute("DELETE FROM sounds WHERE id=?1", [id]).map_err(dberr)?;
        crate::moderation::log_with(&c, space, u.id, "sound_delete", None, &name);
    }
    space_changed(&s, space);
    Ok(Json(json!({"ok": true})))
}

// ---------- calls in channels: people limits, the Podium and the sound pad ----------

/// What a call room in a channel is: (channel, space, kind, people limit).
pub fn room_channel(s: &AppState, room: &str) -> Option<(i64, i64, String, i64)> {
    let ch = room.strip_prefix("ch:")?.parse::<i64>().ok()?;
    let c = s.db.lock().unwrap();
    c.query_row("SELECT id, space_id, kind, user_limit FROM channels WHERE id=?1", [ch], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get::<_, Option<i64>>(3)?.unwrap_or(0)))).ok()
}

fn can_in(s: &AppState, space: i64, user: i64, ch: i64, perm: &str) -> bool {
    let c = s.db.lock().unwrap();
    crate::perms::Ctx::load(&c, space).can_in(user, ch, perm)
}

/// Before someone joins a call in a channel: None to go ahead (and whether they speak on a
/// Podium), or the reason they can't.
pub fn may_enter(s: &AppState, room: &str, user: i64) -> Result<bool, String> {
    let Some((ch, space, kind, limit)) = room_channel(s, room) else { return Ok(true) };
    if limit > 0 {
        let here: std::collections::HashSet<i64> = s.voice.lock().unwrap().get(room).map(|l| l.iter().map(|u| u.user_id).filter(|u| *u != user).collect()).unwrap_or_default();
        if here.len() as i64 >= limit && !can_in(s, space, user, ch, "manage_channels") {
            return Err(format!("This channel is full ({limit} of {limit} people)."));
        }
    }
    Ok(kind != "stage" || can_in(s, space, user, ch, "stage"))
}

/// Raise or lower your hand on a Podium (listeners only).
pub fn stage_hand(s: &AppState, user: i64, conn: u64, room: &str, up: bool) -> bool {
    let mut v = s.voice.lock().unwrap();
    let Some(list) = v.get_mut(room) else { return false };
    let mut changed = false;
    for u in list.iter_mut().filter(|u| u.user_id == user && u.conn == conn && !u.speaker) {
        u.hand = up;
        changed = true;
    }
    changed
}

/// Bring someone up to speak, or back to listening. Anyone may step down; the rest needs "stage".
pub fn stage_speaker(s: &AppState, by: i64, by_conn: u64, room: &str, target: i64, speaker: bool) -> bool {
    let Some((ch, space, kind, _)) = room_channel(s, room) else { return false };
    if kind != "stage" {
        return false;
    }
    let by_here = s.voice.lock().unwrap().get(room).map(|l| l.iter().any(|u| u.user_id == by && u.conn == by_conn)).unwrap_or(false);
    if !by_here {
        return false;
    }
    let own_step_down = target == by && !speaker;
    if !own_step_down && !can_in(s, space, by, ch, "stage") {
        return false;
    }
    let mut changed = false;
    if let Some(list) = s.voice.lock().unwrap().get_mut(room) {
        for u in list.iter_mut().filter(|u| u.user_id == target) {
            u.speaker = speaker;
            u.hand = false;
            if !speaker {
                u.muted = true;
            }
            changed = true;
        }
    }
    if changed && !own_step_down {
        let c = s.db.lock().unwrap();
        crate::moderation::log_with(&c, space, by, if speaker { "stage_speaker" } else { "stage_listener" }, Some(target), "");
    }
    changed
}

/// Plays a sound of the space for everyone in the call: (the people to tell, the event).
pub fn play_sound(s: &AppState, user: i64, conn: u64, display: &str, room: &str, id: i64) -> Option<(Vec<(i64, u64)>, Value)> {
    let (ch, space, _, _) = room_channel(s, room)?;
    let here: Vec<(i64, u64)> = {
        let v = s.voice.lock().unwrap();
        let list = v.get(room)?;
        let me = list.iter().find(|u| u.user_id == user && u.conn == conn)?;
        if !me.speaker {
            return None; // listeners on a Podium can't
        }
        list.iter().map(|u| (u.user_id, u.conn)).collect()
    };
    if !can_in(s, space, user, ch, "soundboard") {
        return None;
    }
    // one sound every 3 seconds per person
    {
        let now = db::now();
        let mut last = s.sound_last.lock().unwrap();
        if now - last.get(&user).copied().unwrap_or(0) < 3000 {
            return None;
        }
        last.insert(user, now);
    }
    let (name, emoji, url, volume): (String, String, String, f64) = s
        .db
        .lock()
        .unwrap()
        .query_row("SELECT name, emoji, url, volume FROM sounds WHERE id=?1 AND space_id=?2", params![id, space], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
        .ok()?;
    Some((here, json!({"t": "sound", "room": room, "id": id, "name": name, "emoji": emoji, "url": url, "volume": volume, "by": display, "by_id": user})))
}
