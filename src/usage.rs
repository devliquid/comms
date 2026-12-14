//! Host usage for the people who run the host (COMMS_ADMINS): how much the server sent and
//! received this month (what a cloud server's bandwidth allowance counts), the disk, memory and
//! load, what comms itself holds, files in a bucket, and, with a read-only DigitalOcean key,
//! what the hosting has cost so far this month.
//!
//! Settings (environment):
//!   COMMS_ADMINS=name,name        accounts that see Settings → Host usage
//!   COMMS_BANDWIDTH_GB=1000       the plan's monthly transfer allowance (shown as a bar)
//!   COMMS_NET_IFACE=eth0          the network card to count (default: the one with the default route)
//!   COMMS_DO_TOKEN=...            a DigitalOcean API key with billing:read (and droplet:read)

use crate::db;
use crate::server::{forbidden, ApiErr, AppState, R, S};
use axum::http::HeaderMap;
use axum::Json;
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().map(|v| v.trim().to_string()).filter(|v| !v.is_empty())
}

/// Whether this account may see the host's usage.
pub fn is_admin(name: &str) -> bool {
    env("COMMS_ADMINS").map(|v| v.split(',').any(|a| a.trim().trim_start_matches('@').eq_ignore_ascii_case(name))).unwrap_or(false)
}

/// The counts kept in usage.json: bytes in and out per day (UTC), and the card's counters at the
/// last look, so restarts and reboots (counters back at 0) lose nothing.
#[derive(serde::Serialize, serde::Deserialize, Default)]
struct Book {
    iface: String,
    last_rx: u64,
    last_tx: u64,
    /// "YYYY-MM-DD" -> [received, sent]
    days: BTreeMap<String, [u64; 2]>,
    since: i64,
}

static BOOK: Mutex<Option<(PathBuf, Book)>> = Mutex::new(None);

fn day(ms: i64) -> String {
    let t = crate::storage::amz_date(ms / 1000);
    format!("{}-{}-{}", &t[..4], &t[4..6], &t[6..8])
}

/// The network card with the default route (the one that reaches the internet).
fn default_iface() -> Option<String> {
    let routes = std::fs::read_to_string("/proc/net/route").ok()?;
    routes.lines().skip(1).find_map(|l| {
        let f: Vec<&str> = l.split_whitespace().collect();
        (f.len() > 2 && f[1] == "00000000").then(|| f[0].to_string())
    })
}

fn counters(iface: &str) -> Option<(u64, u64)> {
    let read = |w: &str| std::fs::read_to_string(format!("/sys/class/net/{iface}/statistics/{w}_bytes")).ok()?.trim().parse::<u64>().ok();
    Some((read("rx")?, read("tx")?))
}

/// Seconds since the machine started.
fn uptime() -> Option<f64> {
    std::fs::read_to_string("/proc/uptime").ok()?.split_whitespace().next()?.parse().ok()
}

/// Adds what the card counted since the last look to today.
fn sample(path: &Path) {
    let Some(iface) = env("COMMS_NET_IFACE").or_else(default_iface) else { return };
    let Some((rx, tx)) = counters(&iface) else { return };
    let mut g = BOOK.lock().unwrap();
    if g.as_ref().map(|(p, _)| p != path).unwrap_or(true) {
        let book = std::fs::read(path).ok().and_then(|b| serde_json::from_slice::<Book>(&b).ok());
        let book = match book {
            Some(b) => b,
            None => {
                // The first look: what the card counted since the machine started belongs to
                // this month if it started this month.
                let now = db::now();
                let boot = uptime().map(|u| now - (u * 1000.0) as i64).unwrap_or(now);
                let same_month = day(boot)[..7] == day(now)[..7];
                let mut b = Book { iface: iface.clone(), last_rx: if same_month { 0 } else { rx }, last_tx: if same_month { 0 } else { tx }, since: if same_month { boot } else { now }, ..Default::default() };
                if !same_month {
                    b.days.insert(day(now), [0, 0]);
                }
                b
            }
        };
        *g = Some((path.to_path_buf(), book));
    }
    let (_, b) = g.as_mut().unwrap();
    if b.iface != iface {
        // another card: start counting it from here
        b.iface = iface;
        b.last_rx = rx;
        b.last_tx = tx;
    }
    // counters that went down: the machine restarted, so they count from 0 again
    let drx = if rx >= b.last_rx { rx - b.last_rx } else { rx };
    let dtx = if tx >= b.last_tx { tx - b.last_tx } else { tx };
    b.last_rx = rx;
    b.last_tx = tx;
    let today = b.days.entry(day(db::now())).or_insert([0, 0]);
    today[0] += drx;
    today[1] += dtx;
    // keep about 13 months
    while b.days.len() > 400 {
        let first = b.days.keys().next().cloned().unwrap();
        b.days.remove(&first);
    }
    if let Ok(data) = serde_json::to_vec(b) {
        let tmp = path.with_extension("json.tmp");
        if std::fs::write(&tmp, data).is_ok() {
            let _ = std::fs::rename(&tmp, path);
        }
    }
}

/// Counts the host's traffic every minute (Linux; elsewhere there is nothing to count).
pub async fn sample_loop(data_dir: PathBuf) {
    if !Path::new("/proc/net/route").exists() {
        return;
    }
    let path = data_dir.join("usage.json");
    let mut tick = tokio::time::interval(std::time::Duration::from_secs(60));
    loop {
        tick.tick().await;
        let p = path.clone();
        let _ = tokio::task::spawn_blocking(move || sample(&p)).await;
    }
}

fn disk(path: &Path) -> Value {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStrExt;
        let Ok(c) = std::ffi::CString::new(path.as_os_str().as_bytes()) else { return Value::Null };
        // SAFETY: statvfs fills the struct it is given and reads only the path.
        let mut st: libc::statvfs = unsafe { std::mem::zeroed() };
        if unsafe { libc::statvfs(c.as_ptr(), &mut st) } != 0 {
            return Value::Null;
        }
        let f = st.f_frsize as u64;
        json!({"total": st.f_blocks as u64 * f, "free": st.f_bavail as u64 * f})
    }
    #[cfg(not(unix))]
    {
        let _ = path;
        Value::Null
    }
}

fn memory() -> Value {
    let Ok(m) = std::fs::read_to_string("/proc/meminfo") else { return Value::Null };
    let get = |k: &str| m.lines().find(|l| l.starts_with(k)).and_then(|l| l.split_whitespace().nth(1)).and_then(|v| v.parse::<u64>().ok()).map(|kb| kb * 1024);
    json!({"total": get("MemTotal:"), "available": get("MemAvailable:"), "swap_total": get("SwapTotal:"), "swap_free": get("SwapFree:")})
}

fn load() -> Value {
    let Ok(l) = std::fs::read_to_string("/proc/loadavg") else { return Value::Null };
    let v: Vec<f64> = l.split_whitespace().take(3).filter_map(|x| x.parse().ok()).collect();
    let cpus = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(1);
    json!({"one": v.first(), "five": v.get(1), "fifteen": v.get(2), "cpus": cpus})
}

/// What DigitalOcean has charged so far this month, and the server's plan (cached 10 minutes).
static BILLING: Mutex<Option<(i64, Value)>> = Mutex::new(None);
async fn billing(http: &reqwest::Client, ip: Option<String>) -> Value {
    let Some(token) = env("COMMS_DO_TOKEN") else { return json!({"provider": "DigitalOcean", "set": false}) };
    if let Some((at, v)) = BILLING.lock().unwrap().clone() {
        if db::now() - at < 10 * 60_000 {
            return v;
        }
    }
    // COMMS_DO_API: another address for the API (tests)
    let api = env("COMMS_DO_API").unwrap_or_else(|| "https://api.digitalocean.com".into());
    let get = |p: &str| http.get(format!("{api}/v2/{p}")).bearer_auth(&token).timeout(std::time::Duration::from_secs(15)).send();
    let mut out = json!({"provider": "DigitalOcean", "set": true});
    match get("customers/my/balance").await {
        Ok(r) if r.status().is_success() => {
            let b: Value = r.json().await.unwrap_or_default();
            out["month_to_date_usage"] = b["month_to_date_usage"].clone();
            out["month_to_date_balance"] = b["month_to_date_balance"].clone();
            out["account_balance"] = b["account_balance"].clone();
            out["generated_at"] = b["generated_at"].clone();
        }
        Ok(r) => out["error"] = json!(format!("DigitalOcean said {} (does the key have billing:read?)", r.status())),
        Err(e) => out["error"] = json!(format!("could not reach DigitalOcean: {e}")),
    }
    // the plan of the droplet this host runs on, matched by its public address
    if let Ok(r) = get("droplets?per_page=50").await {
        if r.status().is_success() {
            let d: Value = r.json().await.unwrap_or_default();
            let mine = ip;
            let list = d["droplets"].as_array().cloned().unwrap_or_default();
            let pick = list.iter().find(|x| x["networks"]["v4"].as_array().map(|n| n.iter().any(|a| Some(a["ip_address"].as_str().unwrap_or("").to_string()) == mine)).unwrap_or(false)).or(list.first());
            if let Some(x) = pick {
                out["server"] = json!({"name": x["name"], "plan": x["size_slug"], "price_monthly": x["size"]["price_monthly"], "transfer_tb": x["size"]["transfer"], "region": x["region"]["name"], "memory_mb": x["memory"], "disk_gb": x["disk"], "droplets": list.len()});
            }
        }
    }
    *BILLING.lock().unwrap() = Some((db::now(), out.clone()));
    out
}

/// GET /api/host/usage (host admins only)
pub async fn report(axum::extract::State(s): S, h: HeaderMap) -> R {
    let u = s.auth(&h)?;
    if !is_admin(&u.name) {
        return Err(forbidden());
    }
    report_json(&s).await.map(Json)
}

async fn report_json(s: &AppState) -> Result<Value, ApiErr> {
    let now = db::now();
    let month = day(now)[..7].to_string();
    let (days, since, iface) = {
        let path = s.cfg.data_dir.join("usage.json");
        let p2 = path.clone();
        let _ = tokio::task::spawn_blocking(move || sample(&p2)).await;
        let g = BOOK.lock().unwrap();
        match g.as_ref() {
            Some((_, b)) => (b.days.iter().filter(|(d, _)| d.starts_with(&month)).map(|(d, v)| json!({"date": d, "in": v[0], "out": v[1]})).collect::<Vec<_>>(), b.since, b.iface.clone()),
            None => (vec![], 0, String::new()),
        }
    };
    let (sent, received) = days.iter().fold((0u64, 0u64), |(o, i), d| (o + d["out"].as_u64().unwrap_or(0), i + d["in"].as_u64().unwrap_or(0)));
    let months: Vec<Value> = {
        let g = BOOK.lock().unwrap();
        let mut by: BTreeMap<String, [u64; 2]> = BTreeMap::new();
        if let Some((_, b)) = g.as_ref() {
            for (d, v) in &b.days {
                let e = by.entry(d[..7].to_string()).or_insert([0, 0]);
                e[0] += v[0];
                e[1] += v[1];
            }
        }
        by.into_iter().rev().take(12).map(|(m, v)| json!({"month": m, "in": v[0], "out": v[1]})).collect()
    };
    let allowance_gb: Option<f64> = env("COMMS_BANDWIDTH_GB").and_then(|v| v.parse().ok());
    let comms = {
        let c = s.db.lock().unwrap();
        let n = |q: &str| c.query_row(q, [], |r| r.get::<_, i64>(0)).unwrap_or(0);
        json!({
            "accounts": n("SELECT COUNT(*) FROM users"),
            "spaces": n("SELECT COUNT(*) FROM spaces"),
            "messages": n("SELECT COUNT(*) FROM messages"),
            "private_messages": n("SELECT COUNT(*) FROM dms"),
            "files": n("SELECT COUNT(*) FROM files"),
            "files_bytes": n("SELECT COALESCE(SUM(size),0) FROM files"),
            "bucket_files": n("SELECT COUNT(*) FROM files WHERE store='s3'"),
            "bucket_bytes": n("SELECT COALESCE(SUM(size),0) FROM files WHERE store='s3'"),
            "database_bytes": std::fs::metadata(s.cfg.data_dir.join("comms.db")).map(|m| m.len()).unwrap_or(0),
        })
    };
    let online = s.clients.lock().unwrap().values().filter(|v| !v.is_empty()).count();
    let (calls, in_calls) = {
        let v = s.voice.lock().unwrap();
        (v.values().filter(|l| !l.is_empty()).count(), v.values().map(|l| l.len()).sum::<usize>())
    };
    let relayed = s.relay_rooms.lock().unwrap().len();
    let bucket = s.cfg.storage.s3().map(|b| {
        let bytes = comms["bucket_bytes"].as_i64().unwrap_or(0) as f64;
        let gb = bytes / 1e9;
        json!({"bucket": b.bucket, "endpoint": b.endpoint, "bytes": bytes, "files": comms["bucket_files"],
               "r2": b.endpoint.contains("r2.cloudflarestorage.com"),
               // Cloudflare R2: 10 GB free, then $0.015 per GB a month; downloads are free
               "estimated_monthly_usd": if b.endpoint.contains("r2.cloudflarestorage.com") { json!(((gb - 10.0).max(0.0) * 0.015 * 100.0).round() / 100.0) } else { Value::Null }})
    });
    Ok(json!({
        "host": s.cfg.host,
        "version": env!("CARGO_PKG_VERSION"),
        "now": now,
        "bandwidth": {"month": month, "iface": iface, "since": since, "sent": sent, "received": received, "days": days, "months": months,
                      "allowance_gb": allowance_gb,
                      // DigitalOcean: $0.01 per GB sent beyond the allowance
                      "over_usd": allowance_gb.map(|a| (((sent as f64 / 1e9) - a).max(0.0) * 0.01 * 100.0).round() / 100.0)},
        "disk": disk(&s.cfg.data_dir),
        "memory": memory(),
        "load": load(),
        "uptime": uptime(),
        "comms": comms,
        "live": {"online": online, "calls": calls, "in_calls": in_calls, "relayed_calls": relayed, "relay": s.relay.is_some()},
        "bucket": bucket,
        "billing": billing(&s.http, s.cfg.relay_ip.clone()).await,
    }))
}

#[cfg(all(test, target_os = "linux"))]
mod tests {
    use super::*;

    #[test]
    fn counts_traffic_into_today_and_survives_a_restart() {
        let dir = std::env::temp_dir().join(format!("comms-usage-{}", std::process::id()));
        let _ = std::fs::create_dir_all(&dir);
        let path = dir.join("usage.json");
        let _ = std::fs::remove_file(&path);
        sample(&path);
        let b: Book = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(!b.iface.is_empty());
        let today = day(db::now());
        assert!(b.days.contains_key(&today));
        // the card's counters went back (a reboot): what it counts now is added, nothing is lost
        let before = b.days[&today];
        {
            let mut g = BOOK.lock().unwrap();
            let (_, bk) = g.as_mut().unwrap();
            bk.last_rx = u64::MAX;
            bk.last_tx = u64::MAX;
        }
        sample(&path);
        let b: Book = serde_json::from_slice(&std::fs::read(&path).unwrap()).unwrap();
        assert!(b.days[&today][0] >= before[0] && b.days[&today][1] >= before[1]);
        assert!(b.last_rx < u64::MAX);
        let _ = std::fs::remove_dir_all(&dir);
    }
}
