//! Voice typing for the desktop app. Speech is turned into text by Whisper running on this
//! computer: the recording never leaves it. The speech model (about 140 MB) is downloaded once,
//! when someone first uses voice typing, and checked against its SHA-256.

use axum::body::Bytes;
use axum::extract::{Query, State};
use axum::Json;
use serde::Deserialize;
use serde_json::{json, Value};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex, OnceLock};

const MODEL_URL: &str = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.bin";
const MODEL_SHA256: &str = "60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe";
const MODEL_FILE: &str = "ggml-base.bin";
/// Longest recording accepted: 5 minutes of 16 kHz mono float samples.
const MAX_SAMPLES: usize = 16_000 * 300;

#[derive(Default)]
pub struct Dictation {
    dir: PathBuf,
    progress: Mutex<Progress>,
}

#[derive(Default, Clone)]
struct Progress {
    downloading: bool,
    done: u64,
    total: u64,
    error: Option<String>,
}

impl Dictation {
    pub fn new(home: &Path) -> Arc<Self> {
        Arc::new(Self { dir: home.join("models"), progress: Mutex::new(Progress::default()) })
    }
    fn model(&self) -> PathBuf {
        self.dir.join(MODEL_FILE)
    }
}

pub fn available() -> bool {
    cfg!(feature = "dictation")
}

pub async fn status(State(d): State<Arc<Dictation>>) -> Json<Value> {
    let p = d.progress.lock().unwrap().clone();
    Json(json!({
        "available": available(), "ready": d.model().is_file(), "downloading": p.downloading,
        "done": p.done, "total": p.total, "error": p.error, "size": 147_951_465u64,
    }))
}

/// Starts downloading the speech model (once; later calls report the same download).
pub async fn download(State(d): State<Arc<Dictation>>) -> Json<Value> {
    {
        let mut p = d.progress.lock().unwrap();
        if p.downloading || d.model().is_file() {
            return Json(json!({"ok": true}));
        }
        *p = Progress { downloading: true, ..Default::default() };
    }
    let d2 = d.clone();
    tokio::spawn(async move {
        let r = fetch_model(&d2).await;
        let mut p = d2.progress.lock().unwrap();
        p.downloading = false;
        p.error = r.err();
    });
    Json(json!({"ok": true}))
}

async fn fetch_model(d: &Dictation) -> Result<(), String> {
    use futures_util::StreamExt;
    use sha2::{Digest, Sha256};
    use tokio::io::AsyncWriteExt;
    tokio::fs::create_dir_all(&d.dir).await.map_err(|e| e.to_string())?;
    let part = d.dir.join(format!("{MODEL_FILE}.part"));
    let res = reqwest::Client::builder()
        .user_agent(concat!("comms/", env!("CARGO_PKG_VERSION")))
        .build()
        .map_err(|e| e.to_string())?
        .get(MODEL_URL)
        .send()
        .await
        .and_then(|r| r.error_for_status())
        .map_err(|e| format!("could not download the speech model: {e}"))?;
    d.progress.lock().unwrap().total = res.content_length().unwrap_or(147_951_465);
    let mut f = tokio::fs::File::create(&part).await.map_err(|e| e.to_string())?;
    let mut hash = Sha256::new();
    let mut body = res.bytes_stream();
    while let Some(chunk) = body.next().await {
        let chunk = chunk.map_err(|e| format!("the download stopped: {e}"))?;
        hash.update(&chunk);
        f.write_all(&chunk).await.map_err(|e| e.to_string())?;
        d.progress.lock().unwrap().done += chunk.len() as u64;
    }
    f.flush().await.map_err(|e| e.to_string())?;
    drop(f);
    if hex::encode(hash.finalize()) != MODEL_SHA256 {
        let _ = tokio::fs::remove_file(&part).await;
        return Err("the speech model did not download correctly (checksum mismatch); try again".into());
    }
    tokio::fs::rename(&part, d.model()).await.map_err(|e| e.to_string())
}

#[derive(Deserialize)]
pub struct DictateQ {
    lang: Option<String>,
}

/// Turns a recording (16 kHz mono, 32-bit float little-endian samples) into text.
pub async fn dictate(State(d): State<Arc<Dictation>>, Query(q): Query<DictateQ>, body: Bytes) -> Json<Value> {
    if !d.model().is_file() {
        return Json(json!({"error": "the speech model is not downloaded yet"}));
    }
    let samples: Vec<f32> = body.chunks_exact(4).take(MAX_SAMPLES).map(|b| f32::from_le_bytes([b[0], b[1], b[2], b[3]])).collect();
    if samples.len() < 1_600 {
        return Json(json!({"text": ""}));
    }
    let lang = q.lang.filter(|l| l.len() == 2 && l.chars().all(|c| c.is_ascii_lowercase()));
    let model = d.model();
    match tokio::task::spawn_blocking(move || transcribe(&model, &samples, lang.as_deref())).await {
        Ok(Ok(text)) => Json(json!({"text": text})),
        Ok(Err(e)) => Json(json!({"error": e})),
        Err(e) => Json(json!({"error": e.to_string()})),
    }
}

#[cfg(feature = "dictation")]
fn transcribe(model: &Path, samples: &[f32], lang: Option<&str>) -> Result<String, String> {
    use whisper_rs::{FullParams, SamplingStrategy, WhisperContext, WhisperContextParameters};
    // The model is loaded once and kept: loading takes a moment, transcribing is quick.
    static CTX: OnceLock<Mutex<Option<WhisperContext>>> = OnceLock::new();
    let cell = CTX.get_or_init(|| Mutex::new(None));
    let mut guard = cell.lock().unwrap();
    if guard.is_none() {
        whisper_rs::install_logging_hooks(); // keeps Whisper's own log lines off the console
        let ctx = WhisperContext::new_with_params(model, WhisperContextParameters::default()).map_err(|e| format!("could not load the speech model: {e}"))?;
        *guard = Some(ctx);
    }
    let ctx = guard.as_ref().unwrap();
    let mut state = ctx.create_state().map_err(|e| e.to_string())?;
    let mut params = FullParams::new(SamplingStrategy::Greedy { best_of: 1 });
    params.set_language(Some(lang.unwrap_or("auto")));
    let threads = std::thread::available_parallelism().map(|n| n.get()).unwrap_or(4).clamp(1, 8);
    params.set_n_threads(threads as i32);
    params.set_print_progress(false);
    params.set_print_realtime(false);
    params.set_print_special(false);
    params.set_print_timestamps(false);
    params.set_no_timestamps(true);
    params.set_suppress_blank(true);
    params.set_suppress_nst(true);
    state.full(params, samples).map_err(|e| e.to_string())?;
    let mut text = String::new();
    for i in 0..state.full_n_segments() {
        if let Some(seg) = state.get_segment(i) {
            if let Ok(t) = seg.to_str_lossy() {
                text.push_str(&t);
            }
        }
    }
    Ok(text.trim().to_string())
}

#[cfg(not(feature = "dictation"))]
fn transcribe(_model: &Path, _samples: &[f32], _lang: Option<&str>) -> Result<String, String> {
    let _ = OnceLock::<()>::new();
    Err("voice typing is not included in this build".into())
}
