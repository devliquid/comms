//! The desktop app: a small local web server for the client (only on 127.0.0.1), its own
//! window, updates, and optionally a host for friends running inside the app.

use axum::extract::State;
use axum::routing::{get, post};
use axum::{Json, Router};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

#[derive(Serialize, Deserialize, Clone, Default)]
pub struct Settings {
    #[serde(default)]
    pub host_on: bool,
    #[serde(default)]
    pub host_port: Option<u16>,
    #[serde(default)]
    pub host_name: Option<String>,
    #[serde(default)]
    pub host_address: Option<String>,
    /// The app's page is served from the same local port every time: the window keeps what the
    /// page saves (accounts, sign-in details, settings) per address, so a new port would start empty.
    #[serde(default)]
    pub app_port: Option<u16>,
    /// Where the hosted server keeps files (a folder or a bucket).
    #[serde(default)]
    pub host_storage: crate::storage::Storage,
    /// The desktop (and Start menu) shortcut was made once; a deleted one stays deleted.
    #[serde(default)]
    pub shortcuts_made: bool,
    /// The program the shortcuts open, so they can follow it when it moves.
    #[serde(default)]
    pub shortcut_target: Option<String>,
}

struct Local {
    home: PathBuf,
    settings: Mutex<Settings>,
    hosting: Mutex<Option<(tokio::task::JoinHandle<()>, String)>>,
    host_error: Mutex<Option<String>>,
    show: Mutex<Option<Box<dyn Fn(UiCmd) + Send>>>,
    /// The game overlay: the call as the page last described it, and button presses on the
    /// overlay for the page to carry out.
    overlay_state: tokio::sync::watch::Sender<String>,
    overlay_cmds: tokio::sync::broadcast::Sender<String>,
}

/// What the page asks of the app's windows (Windows and Mac; elsewhere there are none).
#[cfg_attr(not(any(windows, target_os = "macos")), allow(dead_code))]
pub enum UiCmd {
    Show,
    Overlay(bool),
    OverlayReset,
}

pub fn lan_ip() -> Option<String> {
    // The address the system would use to reach the internet (no packet is sent).
    let s = std::net::UdpSocket::bind("0.0.0.0:0").ok()?;
    s.connect("192.0.2.1:9").ok()?;
    Some(s.local_addr().ok()?.ip().to_string())
}

fn load(home: &PathBuf) -> Settings {
    std::fs::read_to_string(home.join("settings.json")).ok().and_then(|t| serde_json::from_str(&t).ok()).unwrap_or_default()
}

fn save(home: &PathBuf, s: &Settings) {
    let _ = std::fs::write(home.join("settings.json"), serde_json::to_string_pretty(s).unwrap());
}

fn host_cfg(l: &Local) -> crate::server::Config {
    let s = l.settings.lock().unwrap().clone();
    let port = s.host_port.unwrap_or(8740);
    crate::server::Config {
        data_dir: l.home.join("host"),
        port,
        host: s.host_address.clone().filter(|a| !a.is_empty()).unwrap_or_else(|| format!("{}:{port}", lan_ip().unwrap_or("127.0.0.1".into()))),
        name: s.host_name.clone().filter(|n| !n.is_empty()).unwrap_or_else(|| "comms".into()),
        max_upload: 500 * 1_048_576,
        upload_note: None,
        registration: true,
        stun_port: Some(3478),
        extra_ice: vec![],
        storage: s.host_storage.clone(),
        // a host on this computer is on a home network, where game servers usually are too
        private_game_servers: true,
        relay_port: Some(3479),
        relay_ip: s.host_address.clone().filter(|a| !a.is_empty()).map(|a| a.rsplit_once(':').filter(|(_, p)| p.parse::<u16>().is_ok()).map(|(h, _)| h.to_string()).unwrap_or(a)),
        relay_from: 5,
    }
}

fn start_hosting(l: &Arc<Local>) {
    stop_hosting(l);
    let cfg = host_cfg(l);
    let addr = cfg.host.clone();
    let l2 = l.clone();
    *l.host_error.lock().unwrap() = None;
    let h = tokio::spawn(async move {
        if let Err(e) = crate::server::serve(cfg).await {
            *l2.host_error.lock().unwrap() = Some(e);
        }
    });
    *l.hosting.lock().unwrap() = Some((h, addr));
}

fn stop_hosting(l: &Local) {
    if let Some((h, _)) = l.hosting.lock().unwrap().take() {
        h.abort();
    }
}

async fn info(State(l): State<Arc<Local>>) -> Json<Value> {
    let s = l.settings.lock().unwrap().clone();
    let running = l.hosting.lock().unwrap().as_ref().map(|(h, a)| (!h.is_finished(), a.clone()));
    Json(json!({
        "app": true, "version": env!("CARGO_PKG_VERSION"), "os": std::env::consts::OS,
        "dictation": crate::dictate::available(), "global_ptt": cfg!(any(windows, target_os = "macos")),
        "native_notify": cfg!(target_os = "macos") && l.show.lock().unwrap().is_some(),
        "overlay": cfg!(any(windows, target_os = "macos")) && l.show.lock().unwrap().is_some(),
        "hosting": {"on": s.host_on, "port": s.host_port.unwrap_or(8740), "name": s.host_name, "address": s.host_address,
                    "running": running.as_ref().map(|r| r.0).unwrap_or(false), "url": running.map(|r| crate::server::host_url(&r.1)),
                    "error": l.host_error.lock().unwrap().clone(), "lan_ip": lan_ip(),
                    "storage": {"files_dir": s.host_storage.files_dir, "s3_endpoint": s.host_storage.s3_endpoint, "s3_bucket": s.host_storage.s3_bucket,
                                "s3_region": s.host_storage.s3_region, "s3_key": s.host_storage.s3_key, "s3_secret_set": s.host_storage.s3_secret.as_deref().map(|x| !x.is_empty()).unwrap_or(false),
                                "s3_virtual_host": s.host_storage.s3_virtual_host, "s3_public_url": s.host_storage.s3_public_url}},
    }))
}

async fn set_hosting(State(l): State<Arc<Local>>, Json(v): Json<Value>) -> Json<Value> {
    {
        let mut s = l.settings.lock().unwrap();
        if let Some(on) = v["on"].as_bool() {
            s.host_on = on;
        }
        if let Some(p) = v["port"].as_u64() {
            s.host_port = Some(p as u16);
        }
        if let Some(n) = v["name"].as_str() {
            s.host_name = Some(n.to_string());
        }
        if let Some(a) = v["address"].as_str() {
            s.host_address = Some(a.trim().to_string());
        }
        if v["storage"].is_object() {
            s.host_storage = merge_storage(&s.host_storage, &v["storage"]);
        }
        save(&l.home, &s);
    }
    if l.settings.lock().unwrap().host_on {
        start_hosting(&l);
        tokio::time::sleep(std::time::Duration::from_millis(300)).await;
    } else {
        stop_hosting(&l);
    }
    info(State(l)).await
}

/// New storage settings from the page; an empty secret keeps the saved one (the page never sees it).
fn merge_storage(old: &crate::storage::Storage, v: &Value) -> crate::storage::Storage {
    let f = |k: &str| v[k].as_str().map(|x| x.trim().to_string()).filter(|x| !x.is_empty());
    let secret = f("s3_secret").or_else(|| if v["s3_clear_secret"].as_bool().unwrap_or(false) { None } else { old.s3_secret.clone() });
    crate::storage::Storage {
        files_dir: f("files_dir"),
        s3_endpoint: f("s3_endpoint"),
        s3_bucket: f("s3_bucket"),
        s3_region: f("s3_region"),
        s3_key: f("s3_key"),
        s3_secret: secret,
        s3_virtual_host: v["s3_virtual_host"].as_bool().unwrap_or(false),
        s3_public_url: f("s3_public_url"),
    }
}

/// Tries storage settings before they are used: writes, reads and removes a small file.
async fn check_storage(State(l): State<Arc<Local>>, Json(v): Json<Value>) -> Json<Value> {
    let st = merge_storage(&l.settings.lock().unwrap().host_storage, &v);
    if let Some(s3) = st.s3() {
        return Json(match s3.check().await {
            Ok(()) => json!({"ok": true, "text": "The bucket works: a test file was written, read back through a link and removed."}),
            Err(e) => json!({"ok": false, "text": e}),
        });
    }
    if st.s3_endpoint.is_some() || st.s3_bucket.is_some() {
        return Json(json!({"ok": false, "text": "For a bucket, fill in the address, bucket name, access key and secret."}));
    }
    let dir = st.dir(&l.home.join("host"));
    let r = (|| -> std::io::Result<()> {
        std::fs::create_dir_all(&dir)?;
        let p = dir.join(".comms-check");
        std::fs::write(&p, b"ok")?;
        std::fs::read(&p)?;
        std::fs::remove_file(&p)
    })();
    Json(match r {
        Ok(()) => json!({"ok": true, "text": format!("Files will be kept in {}.", dir.display())}),
        Err(e) => json!({"ok": false, "text": format!("Can't use {}: {e}", dir.display())}),
    })
}

async fn check_update() -> Json<Value> {
    match tokio::task::spawn_blocking(crate::update::check).await.unwrap() {
        Ok(i) => Json(json!(i)),
        Err(e) => Json(json!({"error": e})),
    }
}

async fn install_update() -> Json<Value> {
    let r = tokio::task::spawn_blocking(|| {
        let info = crate::update::check()?;
        if !info.newer {
            return Err("you already have the newest version".to_string());
        }
        crate::update::hand_over(&info)
    })
    .await
    .unwrap();
    match r {
        Ok(()) => {
            tokio::spawn(async {
                tokio::time::sleep(std::time::Duration::from_millis(400)).await;
                #[cfg(target_os = "macos")]
                crate::window_mac::quit();
                #[cfg(not(target_os = "macos"))]
                std::process::exit(0);
            });
            Json(json!({"ok": true}))
        }
        Err(e) => Json(json!({"error": e})),
    }
}

async fn show(State(l): State<Arc<Local>>) -> Json<Value> {
    if let Some(f) = l.show.lock().unwrap().as_ref() {
        f(UiCmd::Show);
    }
    Json(json!({"ok": true}))
}

/// The Mac's web view has no notifications of its own, so the page asks the app to show them.
#[cfg(target_os = "macos")]
async fn notify(Json(v): Json<Value>) -> Json<Value> {
    crate::window_mac::notify(v["title"].as_str().unwrap_or("comms"), v["body"].as_str().unwrap_or(""));
    Json(json!({"ok": true}))
}

// ---------- the game overlay (Windows and Mac) ----------
// A small always-on-top window over games while you're in a call. The page sends the call's
// state here; the overlay listens, and its buttons come back to the page the same way.

async fn overlay_page() -> axum::response::Html<&'static str> {
    axum::response::Html(include_str!("../ui/overlay.html"))
}
async fn overlay_set_state(State(l): State<Arc<Local>>, body: String) -> Json<Value> {
    l.overlay_state.send_replace(body);
    Json(json!({"ok": true}))
}
fn sse_of(stream: impl futures_util::Stream<Item = String> + Send + 'static) -> axum::response::Response {
    use axum::response::sse::{Event, KeepAlive, Sse};
    use axum::response::IntoResponse;
    use futures_util::StreamExt;
    Sse::new(stream.map(|s| Ok::<_, std::convert::Infallible>(Event::default().data(s)))).keep_alive(KeepAlive::default()).into_response()
}
async fn overlay_state_events(State(l): State<Arc<Local>>) -> axum::response::Response {
    let rx = l.overlay_state.subscribe();
    sse_of(futures_util::stream::unfold((rx, true), |(mut rx, first)| async move {
        if !first && rx.changed().await.is_err() {
            return None;
        }
        let s = rx.borrow_and_update().clone();
        Some((s, (rx, false)))
    }))
}
async fn overlay_cmd(State(l): State<Arc<Local>>, Json(v): Json<Value>) -> Json<Value> {
    let cmd = v["cmd"].as_str().unwrap_or("");
    if ["mute", "deafen", "leave", "open"].contains(&cmd) {
        let _ = l.overlay_cmds.send(cmd.to_string());
    }
    Json(json!({"ok": true}))
}
async fn overlay_cmd_events(State(l): State<Arc<Local>>) -> axum::response::Response {
    let rx = l.overlay_cmds.subscribe();
    sse_of(futures_util::stream::unfold(rx, |mut rx| async move {
        loop {
            match rx.recv().await {
                Ok(s) => return Some((s, rx)),
                Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => continue,
                Err(_) => return None,
            }
        }
    }))
}
async fn overlay_show(State(l): State<Arc<Local>>, Json(v): Json<Value>) -> Json<Value> {
    let shown = l.show.lock().unwrap().is_some();
    if let Some(f) = l.show.lock().unwrap().as_ref() {
        if v["reset"].as_bool() == Some(true) {
            f(UiCmd::OverlayReset);
        }
        if let Some(on) = v["on"].as_bool() {
            f(UiCmd::Overlay(on));
        }
    }
    Json(json!({"ok": shown}))
}

/// Push-to-talk that works while another window is in front (Windows and Mac): streams "1" while the
/// key is held and "0" when it is let go. Windows goes by the virtual-key code (e.g. 192 for the
/// ` key), a Mac by the key's place on the keyboard (KeyboardEvent.code, e.g. Backquote).
#[derive(Deserialize)]
struct PttQ {
    #[cfg_attr(target_os = "macos", allow(dead_code))]
    vk: i32,
    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    #[serde(default)]
    code: String,
}
async fn ptt(axum::extract::Query(q): axum::extract::Query<PttQ>) -> axum::response::Response {
    use axum::response::IntoResponse;
    #[cfg(any(windows, target_os = "macos"))]
    {
        use axum::response::sse::{Event, KeepAlive, Sse};
        #[cfg(windows)]
        let is_down = {
            if !(1..=254).contains(&q.vk) {
                return axum::http::StatusCode::BAD_REQUEST.into_response();
            }
            let vk = q.vk;
            // SAFETY: GetAsyncKeyState only reads the key's state.
            move || (unsafe { windows_sys::Win32::UI::Input::KeyboardAndMouse::GetAsyncKeyState(vk) } as u16 & 0x8000) != 0
        };
        #[cfg(target_os = "macos")]
        let is_down = {
            let Some(key) = crate::window_mac::key_number(&q.code) else {
                return axum::http::StatusCode::BAD_REQUEST.into_response();
            };
            move || crate::window_mac::is_down(key)
        };
        let tick = tokio::time::interval(std::time::Duration::from_millis(10));
        let stream = futures_util::stream::unfold((None::<bool>, tick), move |(last, mut tick)| async move {
            loop {
                tick.tick().await;
                let down = is_down();
                if Some(down) != last {
                    let ev = Event::default().data(if down { "1" } else { "0" });
                    return Some((Ok::<_, std::convert::Infallible>(ev), (Some(down), tick)));
                }
            }
        });
        Sse::new(stream).keep_alive(KeepAlive::default()).into_response()
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = q.vk;
        axum::http::StatusCode::NOT_FOUND.into_response()
    }
}

/// A copy of everything the page saves, in the app's folder. If the page ever starts with nothing
/// saved (a new local port, a cleared window profile), it puts this copy back.
async fn get_store(State(l): State<Arc<Local>>) -> axum::response::Response {
    use axum::response::IntoResponse;
    match std::fs::read_to_string(l.home.join("ui-store.json")) {
        Ok(t) => ([(axum::http::header::CONTENT_TYPE, "application/json"), (axum::http::header::CACHE_CONTROL, "no-store")], t).into_response(),
        Err(_) => axum::http::StatusCode::NO_CONTENT.into_response(),
    }
}
async fn put_store(State(l): State<Arc<Local>>, body: axum::body::Bytes) -> axum::http::StatusCode {
    if serde_json::from_slice::<serde_json::Map<String, Value>>(&body).is_err() {
        return axum::http::StatusCode::BAD_REQUEST;
    }
    let tmp = l.home.join("ui-store.json.tmp");
    if std::fs::write(&tmp, &body).is_ok() && std::fs::rename(&tmp, l.home.join("ui-store.json")).is_ok() {
        restrict(&l.home.join("ui-store.json"));
        axum::http::StatusCode::NO_CONTENT
    } else {
        axum::http::StatusCode::INTERNAL_SERVER_ERROR
    }
}
/// Only this user may read the file (it holds sign-in tokens and keys).
fn restrict(_p: &std::path::Path) {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(_p, std::fs::Permissions::from_mode(0o600));
    }
}

/// The local helpers answer only the app's own page: a request another website makes from the
/// browser carries that site's Origin and is turned away.
async fn same_origin(req: axum::extract::Request, next: axum::middleware::Next) -> axum::response::Response {
    use axum::response::IntoResponse;
    let h = req.headers();
    if let Some(origin) = h.get(axum::http::header::ORIGIN).and_then(|o| o.to_str().ok()) {
        let host = h.get(axum::http::header::HOST).and_then(|v| v.to_str().ok()).unwrap_or("");
        if origin != format!("http://{host}") {
            return axum::http::StatusCode::FORBIDDEN.into_response();
        }
    }
    next.run(req).await
}

async fn open_link(Json(v): Json<Value>) -> Json<Value> {
    let url = v["url"].as_str().unwrap_or("");
    if url.starts_with("https://") || url.starts_with("http://") {
        open_external(url);
    }
    Json(json!({"ok": true}))
}

pub fn open_external(url: &str) {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        let _ = std::process::Command::new("rundll32").args(["url.dll,FileProtocolHandler", url]).creation_flags(0x0800_0000).spawn();
    }
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("/usr/bin/open").arg(url).spawn();
    }
    #[cfg(not(any(windows, target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(url).spawn();
    }
}

/// Linux AppImage: an entry in the app menu (and the icon), pointing at this AppImage file.
/// Done at every start so it follows the file when it is moved or updated.
#[cfg(target_os = "linux")]
fn add_menu_entry() {
    let Some(img) = crate::update::appimage() else { return };
    let Some(data) = dirs::data_dir() else { return };
    let icons = data.join("icons/hicolor/scalable/apps");
    let apps = data.join("applications");
    let _ = std::fs::create_dir_all(&icons);
    let _ = std::fs::create_dir_all(&apps);
    let _ = std::fs::write(icons.join("comms.svg"), include_str!("../ui/icon.svg"));
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=comms\nComment=Chat, voice and screen sharing\nExec=\"{}\"\nIcon=comms\nTerminal=false\nCategories=Network;InstantMessaging;Chat;\nStartupWMClass=comms\n",
        img.display()
    );
    let path = apps.join("comms.desktop");
    if std::fs::read_to_string(&path).ok().as_deref() != Some(entry.as_str()) {
        let _ = std::fs::write(&path, entry);
        let _ = std::process::Command::new("update-desktop-database").arg(&apps).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null()).status();
    }
}

#[cfg(not(target_os = "macos"))]
/// Linux (and Windows without WebView2): an installed browser in app mode. Returns the
/// browser process when it is one comms can wait on (its own profile, so its own process).
fn open_app_window(url: &str, profile: &std::path::Path) -> Option<std::process::Child> {
    let candidates: &[&str] = if cfg!(windows) { &["msedge", "chrome"] } else { &["chromium", "chromium-browser", "google-chrome", "google-chrome-stable", "microsoft-edge", "brave-browser"] };
    for b in candidates {
        let child = std::process::Command::new(b)
            .arg(format!("--app={url}"))
            .arg(format!("--user-data-dir={}", profile.display()))
            .arg("--no-first-run")
            .arg("--no-default-browser-check")
            // comms keeps nothing in the browser's password store; this skips the keyring prompt on Linux.
            .arg("--password-store=basic")
            .arg("--class=comms")
            .arg("--window-size=1280,820")
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn();
        if let Ok(c) = child {
            return Some(c);
        }
    }
    if !cfg!(windows) && std::process::Command::new("firefox").arg("--new-window").arg(url).spawn().is_ok() {
        return None;
    }
    open_external(url);
    None
}

pub fn run() {
    let home = crate::home();
    let _ = std::fs::create_dir_all(&home);
    // One app at a time: a second start brings the first one forward.
    if let Ok(p) = std::fs::read_to_string(home.join("app.port")) {
        if let Ok(port) = p.trim().parse::<u16>() {
            if let Ok(mut s) = std::net::TcpStream::connect_timeout(&([127, 0, 0, 1], port).into(), std::time::Duration::from_millis(500)) {
                use std::io::Write;
                let _ = s.write_all(b"POST /local/show HTTP/1.0\r\nContent-Length: 0\r\n\r\n");
                std::thread::sleep(std::time::Duration::from_millis(200));
                return;
            }
        }
    }
    let rt = tokio::runtime::Runtime::new().expect("tokio");
    let local = Arc::new(Local { settings: Mutex::new(load(&home)), home: home.clone(), hosting: Mutex::new(None), host_error: Mutex::new(None), show: Mutex::new(None),
        overlay_state: tokio::sync::watch::channel("null".to_string()).0, overlay_cmds: tokio::sync::broadcast::channel(16).0 });
    let env_port: Option<u16> = std::env::var("COMMS_APP_PORT").ok().and_then(|p| p.parse().ok());
    let saved_port = local.settings.lock().unwrap().app_port;
    let listener = match env_port.or(saved_port) {
        Some(p) => rt.block_on(tokio::net::TcpListener::bind(("127.0.0.1", p))).or_else(|_| rt.block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0)))),
        None => rt.block_on(tokio::net::TcpListener::bind(("127.0.0.1", 0))),
    }
    .expect("local port");
    let port = listener.local_addr().unwrap().port();
    if env_port.is_none() && saved_port != Some(port) {
        let mut s = local.settings.lock().unwrap();
        s.app_port = Some(port);
        save(&home, &s);
    }
    let _ = std::fs::write(home.join("app.port"), port.to_string());
    let app = Router::new()
        .route("/", get(crate::ui::index))
        .route("/app.js", get(crate::ui::app_js))
        .route("/keep.js", get(crate::ui::keep_js))
        .route("/crypto.js", get(crate::ui::crypto_js))
        .route("/voice.js", get(crate::ui::voice_js))
        .route("/theme.js", get(crate::ui::theme_js))
        .route("/viewer3d.js", get(crate::ui::viewer3d_js))
        .route("/more.js", get(crate::ui::more_js))
        .route("/social.js", get(crate::ui::social_js))
        .route("/media.js", get(crate::ui::media_js))
        .route("/together.js", get(crate::ui::together_js))
        .route("/party.js", get(crate::ui::party_js))
        .route("/code.js", get(crate::ui::code_js))
        .route("/sandbox.html", get(crate::ui::sandbox))
        .route("/changes.json", get(crate::ui::changes_json))
        .route("/license.txt", get(crate::ui::license_txt))
        .route("/notices.txt", get(crate::ui::notices_txt))
        .route("/style.css", get(crate::ui::style_css))
        .route("/icon.svg", get(crate::ui::icon))
        .route("/local/info", get(info))
        .route("/local/hosting", post(set_hosting))
        .route("/local/storage-check", post(check_storage))
        .route("/local/update", get(check_update).post(install_update))
        .route("/local/show", post(show))
        .route("/overlay.html", get(overlay_page))
        .route("/local/overlay/state", get(overlay_state_events).post(overlay_set_state))
        .route("/local/overlay/cmd", get(overlay_cmd_events).post(overlay_cmd))
        .route("/local/overlay/show", post(overlay_show))
        .route("/local/open", post(open_link))
        .route("/local/ptt", get(ptt))
        .route("/local/store", get(get_store).put(put_store))
        .with_state(local.clone())
        .merge(
            Router::new()
                .route("/local/dictation", get(crate::dictate::status))
                .route("/local/dictation/download", post(crate::dictate::download))
                .route("/local/dictate", post(crate::dictate::dictate).layer(axum::extract::DefaultBodyLimit::max(24 * 1024 * 1024)))
                .with_state(crate::dictate::Dictation::new(&home)),
        );
    #[cfg(target_os = "macos")]
    let app = app.route("/local/notify", post(notify));
    let app = app
        .layer(axum::middleware::from_fn(same_origin));
    rt.spawn(async move {
        let _ = axum::serve(listener, app).await;
    });
    if local.settings.lock().unwrap().host_on {
        let l = local.clone();
        rt.spawn(async move { start_hosting(&l) });
    }
    let url = format!("http://127.0.0.1:{port}/");
    {
        // In the background: making a Windows shortcut takes a second, and the window shouldn't wait.
        let (l, home) = (local.clone(), home.clone());
        std::thread::spawn(move || {
            let (made, target) = { let s = l.settings.lock().unwrap(); (s.shortcuts_made, s.shortcut_target.clone()) };
            #[cfg(target_os = "linux")]
            add_menu_entry(); // the icon the desktop shortcut uses
            if let Some((m, t)) = crate::shortcut::ensure(made, target.as_deref()) {
                let mut s = l.settings.lock().unwrap();
                s.shortcuts_made = m;
                s.shortcut_target = Some(t);
                save(&home, &s);
            }
        });
    }
    if std::env::var_os("COMMS_HEADLESS").is_some() {
        eprintln!("comms app (headless) on {url}");
        rt.block_on(std::future::pending::<()>());
    }
    #[cfg(windows)]
    {
        let l = local.clone();
        match crate::window::run(url.clone(), home.join("webview"), move |f| *l.show.lock().unwrap() = Some(f)) {
            Ok(()) => {
                let _ = std::fs::remove_file(home.join("app.port"));
                std::process::exit(0);
            }
            Err(e) => eprintln!("comms: {e}; using a browser window"),
        }
    }
    #[cfg(target_os = "macos")]
    {
        let l = local.clone();
        crate::window_mac::run(&url, &home, move |f| *l.show.lock().unwrap() = Some(f));
        std::process::exit(0);
    }
    #[cfg(not(target_os = "macos"))]
    {
        // comms ends with its window, unless it is hosting a server for friends.
        if let Some(mut child) = open_app_window(&url, &home.join("browser-profile")) {
            let _ = child.wait();
            if !local.settings.lock().unwrap().host_on {
                let _ = std::fs::remove_file(home.join("app.port"));
                std::process::exit(0);
            }
        }
        rt.block_on(std::future::pending::<()>());
    }
}
