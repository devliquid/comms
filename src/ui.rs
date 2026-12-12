//! The client (plain HTML, CSS and JavaScript, built into the program).

use axum::http::header;
use axum::response::IntoResponse;

const INDEX: &str = include_str!("../ui/index.html");
const APP_JS: &str = include_str!("../ui/app.js");
const CRYPTO_JS: &str = include_str!("../ui/crypto.js");
const VOICE_JS: &str = include_str!("../ui/voice.js");
const KEEP_JS: &str = include_str!("../ui/keep.js");
const THEME_JS: &str = include_str!("../ui/theme.js");
const VIEW3D_JS: &str = include_str!("../ui/viewer3d.js");
const CHANGES: &str = include_str!("../ui/changes.json");
const STYLE: &str = include_str!("../ui/style.css");
const ICON: &str = include_str!("../ui/icon.svg");

fn page(ct: &'static str, body: &'static str) -> impl IntoResponse {
    ([(header::CONTENT_TYPE, ct), (header::CACHE_CONTROL, "no-cache")], body)
}

pub async fn index() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (header::REFERRER_POLICY, "no-referrer"),
            (header::X_CONTENT_TYPE_OPTIONS, "nosniff"),
        ],
        INDEX,
    )
}
pub async fn app_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", APP_JS)
}
pub async fn crypto_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", CRYPTO_JS)
}
pub async fn keep_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", KEEP_JS)
}
pub async fn theme_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", THEME_JS)
}
/// What each version changed (shown in Settings > What's new).
pub async fn changes_json() -> impl IntoResponse {
    page("application/json; charset=utf-8", CHANGES)
}

pub async fn viewer3d_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", VIEW3D_JS)
}
pub async fn voice_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", VOICE_JS)
}
pub async fn style_css() -> impl IntoResponse {
    page("text/css; charset=utf-8", STYLE)
}
pub async fn icon() -> impl IntoResponse {
    page("image/svg+xml", ICON)
}
