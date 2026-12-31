#![cfg_attr(all(windows, not(debug_assertions)), windows_subsystem = "windows")]
//! comms: chat, voice and screen sharing among friends, on hosts anyone can run.
//!
//! `comms`          opens the app.
//! `comms serve`    runs a host (see README.md for every option).

mod alerts;
mod app;
mod db;
mod extras;
mod features;
mod games;
mod moderation;
mod social;
mod twostep;
mod perms;
mod preview;
mod relay;
mod shortcut;
mod dictate;
mod server;
mod storage;
mod stun;
mod ui;
mod update;
mod usage;
#[cfg(windows)]
mod window;
#[cfg(target_os = "macos")]
mod window_mac;

use clap::{Parser, Subcommand};
use std::path::PathBuf;

#[derive(Parser)]
#[command(name = "comms", version, about = "Private chat, voice and screen sharing")]
struct Cli {
    #[command(subcommand)]
    cmd: Option<Cmd>,
}

#[derive(Subcommand)]
enum Cmd {
    /// Run a comms host that people (and other hosts) connect to.
    Serve {
        /// TCP port (default: $PORT or 8740).
        #[arg(long)]
        port: Option<u16>,
        /// Where the database and files go (default: $COMMS_DATA or ./comms-data).
        #[arg(long)]
        data: Option<PathBuf>,
        /// The address people use for this host, e.g. chat.example.com (default: $COMMS_HOST).
        #[arg(long)]
        host: Option<String>,
        /// The host's name, shown on the sign-in page.
        #[arg(long)]
        name: Option<String>,
        /// Largest upload in MB (default 500).
        #[arg(long)]
        max_upload_mb: Option<u64>,
        /// A note shown next to the file size limit, e.g. "Run your own host for big files."
        #[arg(long)]
        upload_note: Option<String>,
        /// Do not let new people sign up.
        #[arg(long)]
        no_registration: bool,
        /// Keep uploaded files in this folder (a NAS share or another drive) instead of the data
        /// folder. A bucket is set with COMMS_S3_* settings in the environment (see the README).
        #[arg(long)]
        files_dir: Option<String>,
        /// Let spaces add game servers on private network addresses (192.168.x.x and the like).
        /// Fine for a host at home; leave it off for a host on the internet.
        #[arg(long)]
        allow_private_game_servers: bool,
        /// UDP port of the built-in STUN server (default 3478; 0 turns it off).
        #[arg(long)]
        stun_port: Option<u16>,
        /// Extra ICE servers as JSON, e.g. '[{"urls":"turn:turn.example.com","username":"u","credential":"p"}]'.
        #[arg(long)]
        ice: Option<String>,
        /// UDP port of the relay for bigger calls (default 3479; 0 turns it off, as it is on Render,
        /// which has no UDP). Like the STUN port, it must be reachable from outside.
        #[arg(long)]
        relay_port: Option<u16>,
        /// The public address of this host for the relay, if it is behind a router (default: the
        /// address in --host).
        #[arg(long)]
        relay_ip: Option<String>,
        /// Calls of this many people or more go through the relay (default 5).
        #[arg(long)]
        relay_from: Option<usize>,
    },
    /// Delete an account from a host (it can be running). Its sessions and space memberships go
    /// with it; spaces it owns must be deleted or handed over first.
    DeleteUser {
        /// The account's name, e.g. ann_85.
        name: String,
        /// The host's data folder (default: $COMMS_DATA or ./comms-data).
        #[arg(long)]
        data: Option<PathBuf>,
    },
    /// Internal: installs a downloaded update (started by the app itself).
    #[command(hide = true)]
    ApplyUpdate {
        #[arg(long)]
        url: String,
        #[arg(long)]
        sha256_url: Option<String>,
        #[arg(long)]
        target: PathBuf,
        #[arg(long)]
        wait_pid: u32,
    },
}

fn env(k: &str) -> Option<String> {
    std::env::var(k).ok().filter(|v| !v.trim().is_empty())
}

pub fn home() -> PathBuf {
    if let Some(h) = env("COMMS_HOME") {
        return PathBuf::from(h);
    }
    dirs::config_dir().unwrap_or_else(std::env::temp_dir).join("comms")
}

fn main() {
    let cli = Cli::parse();
    match cli.cmd {
        Some(Cmd::Serve { port, data, host, name, max_upload_mb, upload_note, no_registration, files_dir, allow_private_game_servers, stun_port, ice, relay_port, relay_ip, relay_from }) => {
            let port = port.or_else(|| env("PORT").and_then(|p| p.parse().ok())).unwrap_or(8740);
            let host = host
                .or_else(|| env("COMMS_HOST"))
                .or_else(|| env("RENDER_EXTERNAL_HOSTNAME"))
                .unwrap_or_else(|| format!("{}:{port}", app::lan_ip().unwrap_or_else(|| "127.0.0.1".into())));
            let stun = stun_port.or_else(|| env("COMMS_STUN_PORT").and_then(|p| p.parse().ok())).unwrap_or(3478);
            let ice = ice.or_else(|| env("COMMS_ICE")).map(|j| serde_json::from_str::<Vec<serde_json::Value>>(&j).unwrap_or_else(|e| {
                eprintln!("--ice is not a JSON list: {e}");
                std::process::exit(2)
            }));
            let cfg = server::Config {
                data_dir: data.or_else(|| env("COMMS_DATA").map(PathBuf::from)).unwrap_or_else(|| PathBuf::from("comms-data")),
                port,
                host: host.trim().trim_start_matches("https://").trim_start_matches("http://").trim_end_matches('/').to_lowercase(),
                name: name.or_else(|| env("COMMS_NAME")).unwrap_or_else(|| "comms".into()),
                max_upload: max_upload_mb.or_else(|| env("COMMS_MAX_UPLOAD_MB").and_then(|v| v.parse().ok())).unwrap_or(500) * 1_048_576,
                upload_note: upload_note.or_else(|| env("COMMS_UPLOAD_NOTE")),
                registration: !no_registration && env("COMMS_NO_REGISTRATION").is_none(),
                stun_port: (stun != 0).then_some(stun),
                extra_ice: ice.unwrap_or_default(),
                storage: storage::Storage::from_env(files_dir),
                private_game_servers: allow_private_game_servers || env("COMMS_PRIVATE_GAME_SERVERS").is_some(),
                relay_port: {
                    let default = if env("RENDER").is_some() { 0 } else { 3479 };
                    let p = relay_port.or_else(|| env("COMMS_RELAY_PORT").and_then(|p| p.parse().ok())).unwrap_or(default);
                    (p != 0).then_some(p)
                },
                relay_ip: relay_ip.or_else(|| env("COMMS_RELAY_IP")).or_else(|| Some(host.rsplit_once(':').filter(|(_, p)| p.parse::<u16>().is_ok()).map(|(h, _)| h.to_string()).unwrap_or(host.clone()))),
                relay_from: relay_from.or_else(|| env("COMMS_RELAY_FROM").and_then(|p| p.parse().ok())).unwrap_or(5).max(2),
            };
            let rt = tokio::runtime::Runtime::new().expect("tokio");
            if let Err(e) = rt.block_on(server::serve(cfg)) {
                eprintln!("comms: {e}");
                std::process::exit(1);
            }
        }
        Some(Cmd::ApplyUpdate { url, sha256_url, target, wait_pid }) => {
            let h = home();
            let _ = std::fs::create_dir_all(&h);
            if update::apply(&url, sha256_url.as_deref(), &target, wait_pid, &h).is_err() {
                std::process::exit(1);
            }
        }
        Some(Cmd::DeleteUser { name, data }) => {
            let dir = data.or_else(|| env("COMMS_DATA").map(PathBuf::from)).unwrap_or_else(|| PathBuf::from("comms-data"));
            let name = name.trim().to_lowercase();
            let run = || -> Result<String, String> {
                let db = db::open(&dir).map_err(|e| e.to_string())?;
                let id: i64 = db
                    .query_row("SELECT id FROM users WHERE name=?1", [&name], |r| r.get(0))
                    .map_err(|_| format!("no account called {name} in {}", dir.display()))?;
                let owned: i64 = db.query_row("SELECT COUNT(*) FROM spaces WHERE owner_id=?1", [id], |r| r.get(0)).map_err(|e| e.to_string())?;
                if owned > 0 {
                    return Err(format!("{name} owns {owned} space(s); delete them or hand them over first"));
                }
                db.execute("DELETE FROM conv_local WHERE user_id=?1", [id]).map_err(|e| e.to_string())?;
                db.execute("DELETE FROM users WHERE id=?1", [id]).map_err(|e| e.to_string())?;
                Ok(format!("deleted {name}"))
            };
            match run() {
                Ok(m) => println!("{m}"),
                Err(e) => {
                    eprintln!("comms: {e}");
                    std::process::exit(1);
                }
            }
        }
        None => app::run(),
    }
}
