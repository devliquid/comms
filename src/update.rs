//! Updates from the public releases repo (devliquid/comms-releases).
//!
//! "Check for updates" asks GitHub for the latest release. Installing hands over to a copy
//! of this program in the temp folder, which waits for comms to close, downloads the new
//! build, checks its SHA-256, swaps it in and starts comms again. If any step fails it puts
//! the old build back and starts that, so nobody is left without the app.

use serde::Serialize;
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

pub const RELEASES_REPO: &str = "devliquid/comms-releases";

/// The AppImage file this copy runs from, if any (set by the AppImage runtime).
pub fn appimage() -> Option<PathBuf> {
    std::env::var_os("APPIMAGE").map(PathBuf::from).filter(|p| p.is_file())
}

pub fn asset_name() -> &'static str {
    if cfg!(windows) {
        "comms-windows-x64.exe"
    } else if cfg!(target_os = "macos") {
        "comms-mac.dmg"
    } else if appimage().is_some() {
        if cfg!(target_arch = "aarch64") { "comms-aarch64.AppImage" } else { "comms-x86_64.AppImage" }
    } else if cfg!(target_arch = "aarch64") {
        "comms-linux-arm64"
    } else {
        "comms-linux-x64"
    }
}

#[derive(Clone, Debug, Serialize, Default)]
pub struct UpdateInfo {
    pub current: String,
    pub latest: Option<String>,
    pub newer: bool,
    pub notes: String,
    pub url: Option<String>,
    pub sha256_url: Option<String>,
    pub page: String,
}

fn quiet(cmd: &mut Command) -> &mut Command {
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        cmd.creation_flags(0x0800_0000);
    }
    cmd
}

fn curl(args: &[&str]) -> Result<Vec<u8>, String> {
    let out = quiet(Command::new("curl").args(["-sSfL", "--max-time", "600", "-H", "User-Agent: comms-updater"]).args(args)).output().map_err(|e| format!("could not run curl: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    Ok(out.stdout)
}

/// "1.2.10" > "1.2.9"; a leading "v" is ignored.
pub fn is_newer(latest: &str, current: &str) -> bool {
    let parse = |s: &str| -> Vec<u64> { s.trim_start_matches('v').split(['.', '-']).map(|p| p.parse().unwrap_or(0)).collect() };
    let (a, b) = (parse(latest), parse(current));
    for i in 0..a.len().max(b.len()) {
        let (x, y) = (a.get(i).copied().unwrap_or(0), b.get(i).copied().unwrap_or(0));
        if x != y {
            return x > y;
        }
    }
    false
}

pub fn check() -> Result<UpdateInfo, String> {
    let current = env!("CARGO_PKG_VERSION").to_string();
    let page = format!("https://github.com/{RELEASES_REPO}/releases");
    let api = std::env::var("COMMS_UPDATE_API").unwrap_or_else(|_| format!("https://api.github.com/repos/{RELEASES_REPO}/releases/latest"));
    let body = match curl(&["-H", "Accept: application/vnd.github+json", &api]) {
        Ok(b) => b,
        Err(e) if e.contains("404") => return Ok(UpdateInfo { current, page, notes: "No releases have been published yet.".into(), ..Default::default() }),
        Err(e) => return Err(format!("could not reach GitHub: {e}")),
    };
    let v: serde_json::Value = serde_json::from_slice(&body).map_err(|e| e.to_string())?;
    let tag = v["tag_name"].as_str().unwrap_or("").to_string();
    let find = |name: &str| v["assets"].as_array().and_then(|a| a.iter().find(|x| x["name"].as_str() == Some(name))).and_then(|x| x["browser_download_url"].as_str()).map(String::from);
    let url = find(asset_name());
    let sha256_url = find(&format!("{}.sha256", asset_name()));
    let latest = tag.trim_start_matches('v').to_string();
    Ok(UpdateInfo {
        newer: !latest.is_empty() && is_newer(&latest, &current) && url.is_some() && sha256_url.is_some(),
        current,
        latest: Some(latest).filter(|l| !l.is_empty()),
        notes: v["body"].as_str().unwrap_or("").to_string(),
        url,
        sha256_url,
        page,
    })
}

/// The .app this runs from, unless it is still on the disk it was downloaded as.
#[cfg(target_os = "macos")]
fn mac_app() -> Option<PathBuf> {
    let me = std::env::current_exe().ok()?.canonicalize().ok()?;
    let a = me.ancestors().find(|p| p.extension().is_some_and(|e| e == "app"))?.to_path_buf();
    (!a.starts_with("/Volumes") && !a.components().any(|c| c.as_os_str() == "AppTranslocation")).then_some(a)
}

/// On a Mac everything happens before comms closes, so a problem can still be shown: the new
/// comms must match its checksum, carry the same signature as this one and run on this Mac.
/// Then it takes this one's place and opens as soon as this one has closed.
#[cfg(target_os = "macos")]
pub fn hand_over(info: &UpdateInfo) -> Result<(), String> {
    use std::process::Stdio;
    let url = info.url.clone().ok_or("this release has no build for this system")?;
    let sha = info.sha256_url.clone().ok_or("this release has no checksum")?;
    let v = info.latest.clone().unwrap_or_default();
    let me = mac_app().ok_or("comms is still running from the download. Quit it, move it into Applications, and open it from there.")?;
    let run = |c: &mut Command| c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).status().is_ok_and(|s| s.success());
    let home = crate::home();
    let dir = home.join("update");
    let (dmg, disk) = (dir.join("comms-mac.dmg"), dir.join("disk"));
    let close = || {
        for i in 0..8 {
            if !disk.exists() || std::fs::remove_dir(&disk).is_ok() {
                break;
            }
            let mut c = Command::new("/usr/bin/hdiutil");
            c.arg("detach").arg(&disk);
            if i > 3 {
                c.arg("-force");
            }
            if !run(&mut c) {
                std::thread::sleep(Duration::from_millis(400));
            }
        }
        // never through a disk that is still open
        if !disk.exists() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    };
    close(); // left by a try that was cut off
    std::fs::create_dir_all(&disk).map_err(|e| format!("could not save the update: {e}"))?;
    let (new, old) = (me.with_file_name(".comms.new.app"), me.with_file_name(".comms.old.app"));
    let r = (|| -> Result<(), String> {
        log(&home, &format!("update: downloading {url}"));
        curl(&["-o", &dmg.display().to_string(), &url])?;
        let want = String::from_utf8_lossy(&curl(&[&sha])?).split_whitespace().next().unwrap_or("").to_lowercase();
        let got = hex::encode(Sha256::digest(std::fs::read(&dmg).map_err(|e| e.to_string())?));
        if want != got {
            return Err("the download was damaged; nothing was changed".into());
        }
        if !run(Command::new("/usr/bin/hdiutil").args(["attach", "-nobrowse", "-readonly", "-noautoopen", "-mountpoint"]).arg(&disk).arg(&dmg)) {
            return Err("the download could not be opened; nothing was changed".into());
        }
        let _ = (std::fs::remove_dir_all(&new), std::fs::remove_dir_all(&old));
        if !run(Command::new("/usr/bin/ditto").arg(disk.join("comms.app")).arg(&new)) {
            return Err(format!("could not save the update in {}: is there enough room, and may you change that folder?", me.parent().unwrap_or(&me).display()));
        }
        let mine = Command::new("/usr/bin/codesign").args(["-d", "-r-"]).arg(&me).output().map_err(|e| e.to_string())?;
        let mine = String::from_utf8_lossy(&mine.stdout).lines().find_map(|l| l.split_once("designated => ").map(|d| d.1.to_string())).ok_or("this copy of comms has no signature to compare with; get the new version from the releases page")?;
        if !run(Command::new("/usr/bin/codesign").args(["--verify", "--deep", "--strict", "-R", &format!("={mine}")]).arg(&new)) {
            return Err("the download does not carry our signature; nothing was changed".into());
        }
        let o = Command::new(new.join("Contents/MacOS/comms")).arg("--version").output();
        if !o.is_ok_and(|o| String::from_utf8_lossy(&o.stdout).trim() == format!("comms {v}")) {
            return Err("the new version does not run on this Mac; nothing was changed".into());
        }
        let put = |e: std::io::Error| if e.kind() == std::io::ErrorKind::PermissionDenied { "the Mac did not allow the update. Allow comms in the system settings under Privacy & Security, App Management, then try again.".to_string() } else { format!("could not put the new version in place: {e}") };
        std::fs::rename(&me, &old).map_err(put)?;
        std::fs::rename(&new, &me).map_err(|e| {
            let _ = std::fs::rename(&old, &me);
            put(e)
        })
    })();
    close();
    let _ = std::fs::remove_dir_all(if r.is_err() { &new } else { &old });
    if let Err(e) = r {
        log(&home, &format!("update failed: {e}"));
        return Err(e);
    }
    log(&home, "update: installed; comms opens again");
    use std::os::unix::process::CommandExt;
    let mut c = Command::new("/bin/sh");
    c.args(["-c", "n=0; while kill -0 \"$1\" 2>/dev/null && [ $n -lt 100 ]; do sleep 0.2; n=$((n+1)); done; exec /usr/bin/open \"$2\"", "comms", &std::process::id().to_string()]).arg(&me);
    c.stdin(Stdio::null()).stdout(Stdio::null()).stderr(Stdio::null()).process_group(0).spawn().map(|_| ()).map_err(|e| format!("the new version is in place; open comms again yourself: {e}"))
}

/// Starts the updater from a temp copy of this program. The caller then shuts down.
#[cfg(not(target_os = "macos"))]
pub fn hand_over(info: &UpdateInfo) -> Result<(), String> {
    let url = info.url.clone().ok_or("this release has no build for this system")?;
    let sha = info.sha256_url.clone().ok_or("this release has no checksum")?;
    let exe = std::env::current_exe().map_err(|e| e.to_string())?;
    // What gets replaced: the AppImage file when running from one, else this program.
    let target = appimage().unwrap_or_else(|| exe.clone());
    let dir = std::env::temp_dir().join(format!("comms-update-{}", std::process::id()));
    std::fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let helper = dir.join(if cfg!(windows) { "comms-updater.exe" } else { "comms-updater" });
    std::fs::copy(&exe, &helper).map_err(|e| format!("could not prepare the updater: {e}"))?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&helper, std::fs::Permissions::from_mode(0o755));
    }
    let mut c = Command::new(&helper);
    c.arg("apply-update").arg("--url").arg(&url).arg("--sha256-url").arg(&sha).arg("--target").arg(&target).arg("--wait-pid").arg(std::process::id().to_string());
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0000_0008 | 0x0000_0200 | 0x0800_0000);
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        c.process_group(0);
    }
    c.spawn().map_err(|e| format!("could not start the updater: {e}"))?;
    Ok(())
}

fn process_alive(pid: u32) -> bool {
    #[cfg(windows)]
    {
        use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
        use windows_sys::Win32::System::Threading::{OpenProcess, WaitForSingleObject, PROCESS_SYNCHRONIZE};
        unsafe {
            let h = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
            if h.is_null() {
                return false;
            }
            let r = WaitForSingleObject(h, 0);
            CloseHandle(h);
            r == WAIT_TIMEOUT
        }
    }
    #[cfg(unix)]
    {
        unsafe { libc::kill(pid as i32, 0) == 0 }
    }
}

fn log(home: &Path, msg: &str) {
    use std::io::Write;
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(home.join("update.log")) {
        let _ = writeln!(f, "{} {msg}", crate::db::now());
    }
}

fn start(target: &Path) {
    let mut c = Command::new(target);
    c.stdin(std::process::Stdio::null()).stdout(std::process::Stdio::null()).stderr(std::process::Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0000_0008 | 0x0800_0000);
    }
    let _ = c.spawn();
}

/// The updater's job (runs as `comms apply-update ...` from the temp folder).
pub fn apply(url: &str, sha256_url: Option<&str>, target: &Path, wait_pid: u32, home: &Path) -> Result<(), String> {
    log(home, &format!("update: waiting for comms (pid {wait_pid}) to close"));
    for _ in 0..600 {
        if !process_alive(wait_pid) {
            break;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
    let new = target.with_extension("new");
    let old: PathBuf = target.with_extension("old");
    let result = (|| -> Result<(), String> {
        log(home, &format!("update: downloading {url}"));
        let data = curl(&[url])?;
        if data.len() < 100_000 {
            return Err("the download is too small to be comms".into());
        }
        let s = sha256_url.ok_or("no checksum to check the download against")?;
        let want = String::from_utf8_lossy(&curl(&[s])?).split_whitespace().next().unwrap_or("").to_lowercase();
        let got = hex::encode(Sha256::digest(&data));
        if want != got {
            return Err(format!("checksum mismatch (expected {want}, got {got})"));
        }
        std::fs::write(&new, &data).map_err(|e| format!("could not save the new build: {e}"))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&new, std::fs::Permissions::from_mode(0o755));
        }
        let _ = std::fs::remove_file(&old);
        let mut moved = false;
        for _ in 0..50 {
            if std::fs::rename(target, &old).is_ok() {
                moved = true;
                break;
            }
            std::thread::sleep(Duration::from_millis(200));
        }
        if !moved {
            return Err(format!("could not replace {} (is it still running?)", target.display()));
        }
        if let Err(e) = std::fs::rename(&new, target) {
            let _ = std::fs::rename(&old, target);
            return Err(format!("could not put the new build in place: {e}"));
        }
        Ok(())
    })();
    match &result {
        Ok(()) => log(home, "update: installed; starting comms"),
        Err(e) => {
            log(home, &format!("update failed: {e}; starting the previous version"));
            if !target.exists() && old.exists() {
                let _ = std::fs::rename(&old, target);
            }
            let _ = std::fs::remove_file(&new);
        }
    }
    start(target);
    result
}

#[cfg(test)]
mod tests {
    use super::is_newer;
    #[test]
    fn versions_compare_numerically() {
        assert!(is_newer("0.1.10", "0.1.9"));
        assert!(is_newer("v1.0.0", "0.9.9"));
        assert!(!is_newer("0.1.0", "0.1.0"));
    }
}
