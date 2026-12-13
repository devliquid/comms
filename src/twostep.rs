//! Two-step sign-in: after the password, a 6-digit code from an authenticator app (TOTP, RFC 6238,
//! which every authenticator app reads), or one of ten recovery codes, each good once.
//!
//! users.totp is "" (off), "pending:<secret>" (being set up) or "on:<secret>"; the secret is base32.
//! users.recovery holds SHA-256 hashes of the unused recovery codes.

use crate::db;
use crate::server::{bad, dberr, ApiErr, R, S};
use axum::extract::State;
use axum::http::{HeaderMap, StatusCode};
use axum::Json;
use hmac::{Hmac, Mac};
use rand::RngCore;
use rusqlite::params;
use serde::Deserialize;
use serde_json::json;
use sha2::{Digest, Sha256};

const B32: &[u8; 32] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";

fn base32(bytes: &[u8]) -> String {
    let mut out = String::new();
    let (mut buf, mut bits) = (0u32, 0);
    for b in bytes {
        buf = (buf << 8) | *b as u32;
        bits += 8;
        while bits >= 5 {
            out.push(B32[((buf >> (bits - 5)) & 31) as usize] as char);
            bits -= 5;
        }
    }
    if bits > 0 {
        out.push(B32[((buf << (5 - bits)) & 31) as usize] as char);
    }
    out
}

fn unbase32(s: &str) -> Vec<u8> {
    let mut out = vec![];
    let (mut buf, mut bits) = (0u32, 0);
    for c in s.chars().filter(|c| !c.is_whitespace() && *c != '=') {
        let Some(v) = B32.iter().position(|x| *x as char == c.to_ascii_uppercase()) else { continue };
        buf = (buf << 5) | v as u32;
        bits += 5;
        if bits >= 8 {
            out.push((buf >> (bits - 8)) as u8);
            bits -= 8;
        }
    }
    out
}

/// The 6-digit code for one 30-second step.
pub fn code_at(secret: &[u8], step: u64) -> u32 {
    let mut mac = Hmac::<sha1::Sha1>::new_from_slice(secret).expect("any key length");
    mac.update(&step.to_be_bytes());
    let h = mac.finalize().into_bytes();
    let o = (h[19] & 15) as usize;
    let n = ((h[o] as u32 & 0x7f) << 24) | ((h[o + 1] as u32) << 16) | ((h[o + 2] as u32) << 8) | h[o + 3] as u32;
    n % 1_000_000
}

fn step_now() -> u64 {
    (db::now() / 1000) as u64 / 30
}

/// Whether a code matches now (or the step before or after, for clocks a little off). Returns the step.
fn check(secret_b32: &str, code: &str) -> Option<u64> {
    let code: String = code.chars().filter(|c| c.is_ascii_digit()).collect();
    if code.len() != 6 {
        return None;
    }
    let want: u32 = code.parse().ok()?;
    let secret = unbase32(secret_b32);
    let now = step_now();
    [now, now - 1, now + 1].into_iter().find(|s| code_at(&secret, *s) == want)
}

fn hash(code: &str) -> String {
    let clean: String = code.chars().filter(|c| c.is_ascii_alphanumeric()).collect::<String>().to_lowercase();
    hex::encode(Sha256::digest(clean.as_bytes()))
}

/// For signing in: checks a code from the app or a recovery code (which is then used up).
/// A code from the app works once: the same one can't be used again.
pub fn verify(c: &rusqlite::Connection, user: i64, code: &str) -> bool {
    let (totp, recovery, last): (String, String, i64) =
        match c.query_row("SELECT totp, recovery, totp_last FROM users WHERE id=?1", [user], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))) {
            Ok(v) => v,
            Err(_) => return false,
        };
    let Some(secret) = totp.strip_prefix("on:") else { return true };
    if let Some(step) = check(secret, code) {
        if step as i64 <= last {
            return false;
        }
        let _ = c.execute("UPDATE users SET totp_last=?1 WHERE id=?2", params![step as i64, user]);
        return true;
    }
    let mut left: Vec<String> = serde_json::from_str(&recovery).unwrap_or_default();
    let h = hash(code);
    if let Some(i) = left.iter().position(|x| *x == h) {
        left.remove(i);
        let _ = c.execute("UPDATE users SET recovery=?1 WHERE id=?2", params![serde_json::to_string(&left).unwrap(), user]);
        return true;
    }
    false
}

pub fn is_on(c: &rusqlite::Connection, user: i64) -> bool {
    c.query_row("SELECT totp FROM users WHERE id=?1", [user], |r| r.get::<_, String>(0)).map(|t| t.starts_with("on:")).unwrap_or(false)
}

/// Starts setting up: a new secret, shown as a QR code and as text to type in.
pub async fn start(State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    if u.is_bot() {
        return Err(bad("bots sign in with a token"));
    }
    let c = s.db.lock().unwrap();
    if is_on(&c, u.id) {
        return Err(bad("two-step sign-in is already on"));
    }
    let mut raw = [0u8; 20];
    rand::thread_rng().fill_bytes(&mut raw);
    let secret = base32(&raw);
    c.execute("UPDATE users SET totp=?1 WHERE id=?2", params![format!("pending:{secret}"), u.id]).map_err(dberr)?;
    let label = format!("comms:{}", s.addr(&u.name));
    let uri = format!("otpauth://totp/{}?secret={secret}&issuer=comms&digits=6&period=30", urlenc(&label));
    // the QR code as rows of 0 and 1: the app draws it (it never puts markup from a host on the page)
    let rows: Vec<String> = qrcode::QrCode::new(uri.as_bytes())
        .map(|q| {
            let w = q.width();
            q.to_colors().chunks(w).map(|r| r.iter().map(|c| if *c == qrcode::Color::Dark { '1' } else { '0' }).collect()).collect()
        })
        .unwrap_or_default();
    // the secret in groups of four, easier to type
    let spaced = secret.as_bytes().chunks(4).map(|c| std::str::from_utf8(c).unwrap()).collect::<Vec<_>>().join(" ");
    Ok(Json(json!({"secret": spaced, "uri": uri, "qr": rows})))
}

fn urlenc(s: &str) -> String {
    s.bytes().map(|b| if b.is_ascii_alphanumeric() || b"-._~:@".contains(&b) { (b as char).to_string() } else { format!("%{b:02X}") }).collect()
}

#[derive(Deserialize)]
pub struct CodeReq {
    code: String,
}

/// Finishes setting up with a first code from the app; hands out the recovery codes (shown once).
pub async fn confirm(State(s): S, h: HeaderMap, Json(r): Json<CodeReq>) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    let totp: String = c.query_row("SELECT totp FROM users WHERE id=?1", [u.id], |r| r.get(0)).map_err(dberr)?;
    let Some(secret) = totp.strip_prefix("pending:") else { return Err(bad("start setting up first")) };
    let Some(step) = check(secret, &r.code) else {
        return Err(ApiErr(StatusCode::BAD_REQUEST, "that code doesn't match; check the clock on your phone is right, and type the newest code".into()));
    };
    let mut codes = vec![];
    let mut hashes = vec![];
    for _ in 0..10 {
        let mut b = [0u8; 5];
        rand::thread_rng().fill_bytes(&mut b);
        let code = base32(&b).to_lowercase();
        let code = format!("{}-{}", &code[..4], &code[4..]);
        hashes.push(hash(&code));
        codes.push(code);
    }
    c.execute("UPDATE users SET totp=?1, recovery=?2, totp_last=?3 WHERE id=?4", params![format!("on:{secret}"), serde_json::to_string(&hashes).unwrap(), step as i64, u.id]).map_err(dberr)?;
    // other signed-in devices stay signed in; new sign-ins need a code
    Ok(Json(json!({"ok": true, "recovery": codes})))
}

/// Turns it off (with a code from the app or a recovery code), or makes new recovery codes.
pub async fn off(State(s): S, h: HeaderMap, Json(r): Json<CodeReq>) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    if !is_on(&c, u.id) {
        c.execute("UPDATE users SET totp='' WHERE id=?1", [u.id]).map_err(dberr)?;
        return Ok(Json(json!({"ok": true})));
    }
    if !verify(&c, u.id, &r.code) {
        return Err(ApiErr(StatusCode::FORBIDDEN, "that code doesn't match".into()));
    }
    c.execute("UPDATE users SET totp='', recovery='[]' WHERE id=?1", [u.id]).map_err(dberr)?;
    Ok(Json(json!({"ok": true})))
}

pub async fn new_recovery(State(s): S, h: HeaderMap, Json(r): Json<CodeReq>) -> R {
    let u = s.auth(&h)?;
    let c = s.db.lock().unwrap();
    if !is_on(&c, u.id) {
        return Err(bad("two-step sign-in is off"));
    }
    if !verify(&c, u.id, &r.code) {
        return Err(ApiErr(StatusCode::FORBIDDEN, "that code doesn't match".into()));
    }
    let mut codes = vec![];
    let mut hashes = vec![];
    for _ in 0..10 {
        let mut b = [0u8; 5];
        rand::thread_rng().fill_bytes(&mut b);
        let code = base32(&b).to_lowercase();
        let code = format!("{}-{}", &code[..4], &code[4..]);
        hashes.push(hash(&code));
        codes.push(code);
    }
    c.execute("UPDATE users SET recovery=?1 WHERE id=?2", params![serde_json::to_string(&hashes).unwrap(), u.id]).map_err(dberr)?;
    Ok(Json(json!({"ok": true, "recovery": codes})))
}

pub fn recovery_left(c: &rusqlite::Connection, user: i64) -> usize {
    c.query_row("SELECT recovery FROM users WHERE id=?1", [user], |r| r.get::<_, String>(0)).ok().and_then(|r| serde_json::from_str::<Vec<String>>(&r).ok()).map(|v| v.len()).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn rfc6238_vectors() {
        // RFC 6238, appendix B, SHA-1, 8 digits: the last 6 digits are what a 6-digit app shows.
        let secret = b"12345678901234567890";
        assert_eq!(code_at(secret, 59 / 30), 287082);
        assert_eq!(code_at(secret, 1111111109 / 30), 81804);
        assert_eq!(code_at(secret, 1234567890 / 30), 5924);
        assert_eq!(code_at(secret, 2000000000 / 30), 279037);
    }
    #[test]
    fn base32_round_trip() {
        let b = [1u8, 2, 3, 250, 99, 0, 7, 8, 9, 10];
        assert_eq!(unbase32(&base32(&b)), b);
        assert_eq!(base32(b"foobar"), "MZXW6YTBOI");
    }
}
