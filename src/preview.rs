//! Link previews: the host fetches a linked page (title, description, picture) so the app can show a
//! card under the message. People's apps never contact the linked site; pictures come through the host.
//!
//! The host only fetches public addresses: nothing on its own network (no 10.x, 192.168.x, localhost,
//! cloud metadata addresses…), checked at every redirect, with the address pinned so DNS can't change
//! it between the check and the fetch. Pages are read up to 1 MB, pictures up to 3 MB, 6 s at most.

use crate::db;
use crate::server::{bad, dberr, not_found, ApiErr, R, S};
use axum::body::Body;
use axum::extract::{Path, Query, State};
use axum::http::{header, HeaderMap, StatusCode};
use axum::response::Response;
use axum::Json;
use futures_util::StreamExt;
use rusqlite::{params, OptionalExtension};
use serde::Deserialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::net::{IpAddr, SocketAddr};
use std::time::Duration;

const PAGE_MAX: usize = 1024 * 1024;
const IMAGE_MAX: usize = 3 * 1024 * 1024;
const KEEP_MS: i64 = 24 * 3600 * 1000;
/// Pictures a preview may show (no SVG: it can carry script).
const RASTER: [&str; 5] = ["image/png", "image/jpeg", "image/gif", "image/webp", "image/avif"];

fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v) => {
            let o = v.octets();
            !(v.is_private() || v.is_loopback() || v.is_link_local() || v.is_broadcast() || v.is_documentation() || v.is_unspecified() || v.is_multicast()
                || o[0] == 0 || o[0] >= 240                       // "this network", reserved
                || (o[0] == 100 && (64..128).contains(&o[1]))    // carrier-grade NAT
                || (o[0] == 192 && o[1] == 0 && o[2] == 0)       // IETF protocol assignments
                || (o[0] == 198 && (o[1] == 18 || o[1] == 19)))  // benchmarking
        }
        IpAddr::V6(v) => {
            if let Some(v4) = v.to_ipv4_mapped() {
                return public_ip(IpAddr::V4(v4));
            }
            let s = v.segments();
            !(v.is_loopback() || v.is_unspecified() || v.is_multicast()
                || (s[0] & 0xfe00) == 0xfc00   // unique local
                || (s[0] & 0xffc0) == 0xfe80   // link local
                || (s[0] == 0x2001 && s[1] == 0xdb8)
                || (s[0] == 0x64 && s[1] == 0xff9b))
        }
    }
}

/// Checks a URL and finds a public address for it.
async fn resolve(url: &reqwest::Url) -> Result<(String, SocketAddr), ApiErr> {
    if !matches!(url.scheme(), "http" | "https") {
        return Err(bad("only web links get previews"));
    }
    let host = url.host_str().ok_or(bad("that link has no host"))?.to_string();
    let port = url.port_or_known_default().unwrap_or(443);
    // tests run a fake site on this computer; nothing else turns this on
    let test = std::env::var("COMMS_TEST_PREVIEW_LOCAL").is_ok();
    if url.port().is_some() && ![80, 443, 8080, 8443].contains(&port) && !test {
        return Err(bad("links to unusual ports get no preview"));
    }
    let addrs: Vec<SocketAddr> = tokio::time::timeout(Duration::from_secs(3), tokio::net::lookup_host((host.trim_start_matches('[').trim_end_matches(']'), port)))
        .await
        .map_err(|_| bad("the site's name didn't resolve in time"))?
        .map_err(|_| bad("no such site"))?
        .collect();
    if addrs.is_empty() || (!test && addrs.iter().any(|a| !public_ip(a.ip()))) {
        return Err(ApiErr(StatusCode::FORBIDDEN, "no previews for addresses on a private network".into()));
    }
    Ok((host, addrs[0]))
}

/// Fetches a URL, following up to 4 redirects, each one checked. Returns the final URL and response.
async fn fetch(url: &str, accept: &str) -> Result<(reqwest::Url, reqwest::Response), ApiErr> {
    let mut url = reqwest::Url::parse(url).map_err(|_| bad("that isn't a link"))?;
    for _ in 0..5 {
        let (host, addr) = resolve(&url).await?;
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(6))
            .resolve(&host, addr)
            .user_agent(concat!("Mozilla/5.0 (compatible; comms-link-preview/", env!("CARGO_PKG_VERSION"), ")"))
            .build()
            .map_err(|e| ApiErr(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let r = client.get(url.clone()).header(header::ACCEPT, accept).header(header::ACCEPT_LANGUAGE, "en, *;q=0.5").send().await.map_err(|_| ApiErr(StatusCode::BAD_GATEWAY, "the site didn't answer".into()))?;
        if r.status().is_redirection() {
            let to = r.headers().get(header::LOCATION).and_then(|v| v.to_str().ok()).ok_or(ApiErr(StatusCode::BAD_GATEWAY, "a redirect to nowhere".into()))?;
            url = url.join(to).map_err(|_| ApiErr(StatusCode::BAD_GATEWAY, "a bad redirect".into()))?;
            continue;
        }
        if !r.status().is_success() {
            return Err(ApiErr(StatusCode::BAD_GATEWAY, format!("the site answered {}", r.status().as_u16())));
        }
        return Ok((url, r));
    }
    Err(ApiErr(StatusCode::BAD_GATEWAY, "too many redirects".into()))
}

async fn read_some(r: reqwest::Response, max: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut st = r.bytes_stream();
    while let Some(Ok(chunk)) = st.next().await {
        out.extend_from_slice(&chunk);
        if out.len() >= max {
            out.truncate(max);
            break;
        }
    }
    out
}

fn unescape(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut rest = s;
    while let Some(i) = rest.find('&') {
        out.push_str(&rest[..i]);
        rest = &rest[i..];
        let end = rest[..rest.len().min(12)].find(';');
        let Some(end) = end else {
            out.push('&');
            rest = &rest[1..];
            continue;
        };
        let ent = &rest[1..end];
        let ch = match ent {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" | "#39" => Some('\''),
            "nbsp" => Some(' '),
            _ if ent.starts_with("#x") || ent.starts_with("#X") => u32::from_str_radix(&ent[2..], 16).ok().and_then(char::from_u32),
            _ if ent.starts_with('#') => ent[1..].parse().ok().and_then(char::from_u32),
            _ => None,
        };
        match ch {
            Some(c) => {
                out.push(c);
                rest = &rest[end + 1..];
            }
            None => {
                out.push('&');
                rest = &rest[1..];
            }
        }
    }
    out.push_str(rest);
    out.split_whitespace().collect::<Vec<_>>().join(" ")
}

/// The value of an attribute in one tag, e.g. attr(`<meta property="og:title" content="X">`, "content").
fn attr(tag: &str, name: &str) -> Option<String> {
    let lower = tag.to_ascii_lowercase();
    let mut from = 0;
    while let Some(i) = lower[from..].find(name) {
        let at = from + i;
        let before = lower[..at].chars().last().unwrap_or(' ');
        let after = lower[at + name.len()..].trim_start();
        if (before.is_whitespace() || before == '<') && after.starts_with('=') {
            let v = tag[at + name.len()..].trim_start()[1..].trim_start();
            let (q, body) = match v.chars().next() {
                Some(q @ ('"' | '\'')) => (Some(q), &v[1..]),
                _ => (None, v),
            };
            let end = match q {
                Some(q) => body.find(q).unwrap_or(body.len()),
                None => body.find(|c: char| c.is_whitespace() || c == '>').unwrap_or(body.len()),
            };
            return Some(unescape(&body[..end]));
        }
        from = at + name.len();
    }
    None
}

/// Reads the title, description, picture and site name from a page's <head>.
pub fn parse_page(html: &str, base: &reqwest::Url) -> Value {
    let head_end = html.to_ascii_lowercase().find("</head").unwrap_or(html.len());
    let head = &html[..head_end];
    let mut meta: Vec<(String, String)> = vec![];
    let mut title = None;
    let lower = head.to_ascii_lowercase();
    let mut i = 0;
    while let Some(p) = lower[i..].find('<') {
        let s = i + p;
        let e = match lower[s..].find('>') {
            Some(e) => s + e + 1,
            None => break,
        };
        let tag = &head[s..e];
        let tl = &lower[s..e];
        if tl.starts_with("<meta") {
            let key = attr(tag, "property").or_else(|| attr(tag, "name")).unwrap_or_default().to_lowercase();
            if let Some(v) = attr(tag, "content") {
                if !key.is_empty() {
                    meta.push((key, v));
                }
            }
        } else if tl.starts_with("<title") && title.is_none() {
            if let Some(end) = lower[e..].find("</title") {
                title = Some(unescape(&head[e..e + end]));
            }
        }
        i = e;
    }
    let get = |keys: &[&str]| keys.iter().find_map(|k| meta.iter().find(|(mk, v)| mk == k && !v.is_empty()).map(|(_, v)| v.clone()));
    let cut = |s: String, n: usize| -> String {
        if s.chars().count() > n {
            s.chars().take(n - 1).collect::<String>() + "…"
        } else {
            s
        }
    };
    let image = get(&["og:image", "og:image:url", "og:image:secure_url", "twitter:image", "twitter:image:src"])
        .and_then(|i| base.join(&i).ok())
        .filter(|u| matches!(u.scheme(), "http" | "https"))
        .map(|u| u.to_string());
    let color = get(&["theme-color"]).filter(|c| c.len() == 7 && c.starts_with('#') && c[1..].chars().all(|x| x.is_ascii_hexdigit()));
    json!({
        "title": get(&["og:title", "twitter:title"]).or(title).map(|t| cut(t, 200)),
        "description": get(&["og:description", "twitter:description", "description"]).map(|t| cut(t, 300)),
        "site": get(&["og:site_name"]).map(|t| cut(t, 60)).unwrap_or_else(|| base.host_str().unwrap_or("").trim_start_matches("www.").to_string()),
        "image_src": image,
        "color": color,
        "big": get(&["twitter:card"]).map(|c| c == "summary_large_image").unwrap_or(false),
    })
}

fn key(url: &str) -> String {
    hex::encode(&Sha256::digest(url.as_bytes())[..12])
}

#[derive(Deserialize)]
pub struct PreviewQ {
    url: String,
}

/// A link's preview, from the cache when it is under a day old.
pub async fn preview(State(s): S, h: HeaderMap, Query(q): Query<PreviewQ>) -> R {
    s.auth(&h)?;
    let url = q.url.trim().to_string();
    if url.len() > 2000 {
        return Err(bad("that link is too long"));
    }
    let cached: Option<(String, i64)> = s.db.lock().unwrap().query_row("SELECT data, fetched FROM previews WHERE url=?1", [&url], |r| Ok((r.get(0)?, r.get(1)?))).optional().map_err(dberr)?;
    if let Some((d, at)) = &cached {
        if db::now() - at < KEEP_MS {
            return Ok(Json(serde_json::from_str(d).unwrap_or_default()));
        }
    }
    let data = match fetch(&url, "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5").await {
        Ok((final_url, r)) => {
            let ct = r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
            if RASTER.iter().any(|t| ct.starts_with(t)) {
                // a link straight to a picture: the picture is the preview
                json!({"url": url, "site": final_url.host_str().unwrap_or(""), "image": format!("/api/preview/img/{}", key(final_url.as_str())), "image_src": final_url.to_string(), "only_image": true})
            } else if ct.contains("html") || ct.is_empty() {
                let body = read_some(r, PAGE_MAX).await;
                let mut v = parse_page(&String::from_utf8_lossy(&body), &final_url);
                if let Some(src) = v["image_src"].as_str() {
                    v["image"] = json!(format!("/api/preview/img/{}", key(src)));
                }
                v["url"] = json!(url);
                v
            } else {
                json!({"url": url, "none": true})
            }
        }
        Err(e) if e.0 == StatusCode::FORBIDDEN || e.0 == StatusCode::BAD_REQUEST => return Err(e),
        Err(_) => json!({"url": url, "none": true}),
    };
    let none = data["title"].is_null() && data["image"].is_null();
    let data = if none { json!({"url": url, "none": true}) } else { data };
    {
        let c = s.db.lock().unwrap();
        c.execute("INSERT OR REPLACE INTO previews(url, data, fetched) VALUES(?1,?2,?3)", params![url, data.to_string(), db::now()]).map_err(dberr)?;
        // pictures are found by the hash of their address
        if let Some(src) = data["image_src"].as_str() {
            c.execute("INSERT OR REPLACE INTO previews(url, data, fetched) VALUES(?1,?2,?3)", params![format!("img:{}", key(src)), src, db::now()]).map_err(dberr)?;
        }
        c.execute("DELETE FROM previews WHERE fetched < ?1", [db::now() - 7 * KEEP_MS]).map_err(dberr)?;
    }
    Ok(Json(data))
}

/// A preview's picture, fetched through the host (only pictures of previews made here).
pub async fn image(State(s): S, Path(k): Path<String>) -> Result<Response, ApiErr> {
    let src: String = s.db.lock().unwrap().query_row("SELECT data FROM previews WHERE url=?1", [format!("img:{k}")], |r| r.get(0)).optional().map_err(dberr)?.ok_or_else(not_found)?;
    let (_, r) = fetch(&src, "image/avif,image/webp,image/png,image/jpeg,image/gif;q=0.9").await?;
    let ct = r.headers().get(header::CONTENT_TYPE).and_then(|v| v.to_str().ok()).unwrap_or("").to_lowercase();
    // no SVG: it can carry script
    if !RASTER.iter().any(|t| ct.starts_with(t)) {
        return Err(ApiErr(StatusCode::UNSUPPORTED_MEDIA_TYPE, "not a picture".into()));
    }
    if r.content_length().map(|l| l as usize > IMAGE_MAX).unwrap_or(false) {
        return Err(ApiErr(StatusCode::PAYLOAD_TOO_LARGE, "picture too big".into()));
    }
    let body = read_some(r, IMAGE_MAX + 1).await;
    if body.len() > IMAGE_MAX {
        return Err(ApiErr(StatusCode::PAYLOAD_TOO_LARGE, "picture too big".into()));
    }
    Ok(Response::builder()
        .header(header::CONTENT_TYPE, ct)
        .header(header::CACHE_CONTROL, "public, max-age=86400")
        .header("x-content-type-options", "nosniff")
        .body(Body::from(body))
        .unwrap())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn private_addresses_are_refused() {
        for a in ["127.0.0.1", "10.1.2.3", "192.168.1.5", "172.16.0.1", "169.254.169.254", "100.64.0.1", "0.0.0.0", "::1", "fd00::1", "fe80::1", "::ffff:127.0.0.1"] {
            assert!(!public_ip(a.parse().unwrap()), "{a}");
        }
        for a in ["1.1.1.1", "93.184.216.34", "2606:4700::1111"] {
            assert!(public_ip(a.parse().unwrap()), "{a}");
        }
    }
    #[test]
    fn reads_a_page() {
        let html = r##"<html><head><title>Plain &amp; simple</title><meta property="og:title" content="The &quot;Real&quot; Title">
            <meta name=description content='About things'><meta property="og:image" content="/pic.png"><meta name="theme-color" content="#336699"></head><body>x</body></html>"##;
        let v = parse_page(html, &reqwest::Url::parse("https://www.example.com/a/b").unwrap());
        assert_eq!(v["title"], "The \"Real\" Title");
        assert_eq!(v["description"], "About things");
        assert_eq!(v["image_src"], "https://www.example.com/pic.png");
        assert_eq!(v["site"], "example.com");
        assert_eq!(v["color"], "#336699");
    }
}
