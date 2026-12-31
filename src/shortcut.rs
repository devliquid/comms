//! Shortcuts for the desktop app: on the first start comms puts a shortcut on the desktop (and,
//! on Windows, in the Start menu), so it can be opened like an installed program. If the person
//! deletes the desktop shortcut it stays deleted; if comms is moved, the shortcuts follow it.
//! Tests (COMMS_HEADLESS) leave the real desktop alone; COMMS_SHORTCUT_DIR points them elsewhere.

use std::path::{Path, PathBuf};

/// Where the shortcuts go: (desktop folder, start menu folder if any).
fn places() -> Option<(PathBuf, Option<PathBuf>)> {
    if let Some(d) = std::env::var_os("COMMS_SHORTCUT_DIR").filter(|d| !d.is_empty()) {
        let d = PathBuf::from(d);
        return Some((d.join("Desktop"), Some(d.join("Start Menu"))));
    }
    if std::env::var_os("COMMS_HEADLESS").is_some() {
        return None;
    }
    if cfg!(target_os = "macos") {
        return None; // a Mac program lives in Applications and the Dock
    }
    let desktop = dirs::desktop_dir()?;
    #[cfg(windows)]
    let menu = dirs::data_dir().map(|d| d.join("Microsoft").join("Windows").join("Start Menu").join("Programs"));
    #[cfg(not(windows))]
    let menu = None; // Linux: the app menu entry is made in app.rs
    Some((desktop, menu))
}

/// The program people start: the AppImage file on Linux, the .exe on Windows.
fn program() -> Option<PathBuf> {
    #[cfg(target_os = "linux")]
    {
        crate::update::appimage()
    }
    #[cfg(not(target_os = "linux"))]
    {
        std::env::current_exe().ok()
    }
}

/// Makes or refreshes the shortcuts. `made` is the saved "shortcuts were made once" flag and
/// `target` the program they were made for; returns the new values when something changed.
pub fn ensure(made: bool, target: Option<&str>) -> Option<(bool, String)> {
    let (desktop, menu) = places()?;
    let prog = program()?;
    let prog_s = prog.display().to_string();
    let desk_file = desktop.join(file_name());
    let moved = target != Some(prog_s.as_str());
    // First start: make them. Later: only refresh shortcuts that still exist, when comms moved.
    if !made || (moved && desk_file.exists()) {
        let _ = std::fs::create_dir_all(&desktop);
        if let Err(e) = write(&desk_file, &prog) {
            eprintln!("comms: could not make the desktop shortcut: {e}");
        }
    }
    if let Some(menu) = menu {
        let f = menu.join(file_name());
        if !made || moved || !f.exists() {
            let _ = std::fs::create_dir_all(&menu);
            if let Err(e) = write(&f, &prog) {
                eprintln!("comms: could not make the Start menu shortcut: {e}");
            }
        }
    }
    if !made || moved { Some((true, prog_s)) } else { None }
}

fn file_name() -> &'static str {
    if cfg!(windows) { "comms.lnk" } else { "comms.desktop" }
}

#[cfg(windows)]
fn write(lnk: &Path, prog: &Path) -> Result<(), String> {
    use std::os::windows::process::CommandExt;
    // Windows' own shortcut maker (WScript.Shell), with the paths passed in the environment so
    // no quoting can go wrong.
    let script = "$s = (New-Object -ComObject WScript.Shell).CreateShortcut($env:COMMS_LNK); $s.TargetPath = $env:COMMS_PROG; \
                  $s.WorkingDirectory = Split-Path $env:COMMS_PROG; $s.IconLocation = $env:COMMS_PROG + ',0'; \
                  $s.Description = 'comms: chat, voice and screen sharing'; $s.Save()";
    let out = std::process::Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .env("COMMS_LNK", lnk)
        .env("COMMS_PROG", prog)
        .creation_flags(0x0800_0000)
        .output()
        .map_err(|e| e.to_string())?;
    if out.status.success() && lnk.exists() {
        Ok(())
    } else {
        Err(String::from_utf8_lossy(&out.stderr).trim().to_string())
    }
}

#[cfg(not(windows))]
fn write(file: &Path, prog: &Path) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    let entry = format!(
        "[Desktop Entry]\nType=Application\nName=comms\nComment=Chat, voice and screen sharing\nExec=\"{}\"\nIcon=comms\nTerminal=false\nCategories=Network;InstantMessaging;Chat;\nStartupWMClass=comms\n",
        prog.display()
    );
    std::fs::write(file, entry).map_err(|e| e.to_string())?;
    let _ = std::fs::set_permissions(file, std::fs::Permissions::from_mode(0o755));
    // Desktops like Cinnamon and GNOME only start a desktop file that is marked trusted.
    let _ = std::process::Command::new("gio")
        .args(["set", &file.display().to_string(), "metadata::trusted", "true"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status();
    Ok(())
}
