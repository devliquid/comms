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
