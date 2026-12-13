//! The client (plain HTML, CSS and JavaScript, built into the program).

use axum::http::header;
use axum::response::IntoResponse;

const INDEX: &str = include_str!("../ui/index.html");
const APP_JS: &str = include_str!("../ui/app.js");
/// "How to use comms" in every space's wiki: the manual's chapters (made by scripts/build-help.py).
const HELP_JSON: &str = include_str!("../ui/help.json");
const CRYPTO_JS: &str = include_str!("../ui/crypto.js");
const VOICE_JS: &str = include_str!("../ui/voice.js");
const KEEP_JS: &str = include_str!("../ui/keep.js");
const THEME_JS: &str = include_str!("../ui/theme.js");
const VIEW3D_JS: &str = include_str!("../ui/viewer3d.js");
const MORE_JS: &str = include_str!("../ui/more.js");
const SOCIAL_JS: &str = include_str!("../ui/social.js");
const MEDIA_JS: &str = include_str!("../ui/media.js");
const TOGETHER_JS: &str = include_str!("../ui/together.js");
const PARTY_JS: &str = include_str!("../ui/party.js");
const CODE_JS: &str = include_str!("../ui/code.js");
const SANDBOX: &str = include_str!("../ui/sandbox.html");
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
const LICENSE: &str = include_str!("../LICENSE.txt");
const NOTICES: &str = include_str!("../THIRD-PARTY-NOTICES.txt");
pub async fn license_txt() -> impl IntoResponse {
    page("text/plain; charset=utf-8", LICENSE)
}
pub async fn notices_txt() -> impl IntoResponse {
    page("text/plain; charset=utf-8", NOTICES)
}
pub async fn help_json() -> impl IntoResponse {
    ([(header::CONTENT_TYPE, "application/json; charset=utf-8"), (header::CACHE_CONTROL, "max-age=3600")], HELP_JSON)
}
pub async fn changes_json() -> impl IntoResponse {
    page("application/json; charset=utf-8", CHANGES)
}

pub async fn viewer3d_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", VIEW3D_JS)
}
pub async fn more_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", MORE_JS)
}
pub async fn party_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", PARTY_JS)
}
pub async fn together_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", TOGETHER_JS)
}
pub async fn media_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", MEDIA_JS)
}
pub async fn social_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", SOCIAL_JS)
}
pub async fn code_js() -> impl IntoResponse {
    page("text/javascript; charset=utf-8", CODE_JS)
}
/// Runs code from a message, in a frame with no network and no access to comms.
pub async fn sandbox() -> impl IntoResponse {
    (
        [
            (header::CONTENT_TYPE, "text/html; charset=utf-8"),
            (header::CACHE_CONTROL, "no-cache"),
            (
                header::CONTENT_SECURITY_POLICY,
                "default-src 'none'; script-src 'unsafe-inline' 'unsafe-eval'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; sandbox allow-scripts",
            ),
        ],
        SANDBOX,
    )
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
