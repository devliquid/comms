//! The app window on a Mac. The window itself is in src/mac.m; this hands it what it needs.

use crate::app::UiCmd;
use std::ffi::{c_char, CString};

extern "C" {
    fn comms_mac_run(url: *const c_char, home: *const c_char);
    fn comms_mac_show();
    fn comms_mac_overlay(on: bool);
    fn comms_mac_overlay_reset();
    fn comms_mac_notify(title: *const c_char, body: *const c_char);
    fn comms_mac_quit();
    fn comms_mac_down(key: u16) -> bool;
}

fn c(s: &str) -> CString {
    CString::new(s.replace('\0', "")).unwrap_or_default()
}

/// Shows the window; comes back only if there is no screen to show it on.
pub fn run(url: &str, home: &std::path::Path, set_show: impl FnOnce(Box<dyn Fn(UiCmd) + Send>)) {
    // SAFETY (all calls here): plain values and strings that live through the call; the other
    // side copies them and does its work on the main thread.
    set_show(Box::new(|cmd| unsafe {
        match cmd {
            UiCmd::Show => comms_mac_show(),
            UiCmd::Overlay(on) => comms_mac_overlay(on),
            UiCmd::OverlayReset => comms_mac_overlay_reset(),
        }
    }));
    #[cfg(feature = "drive")]
    drive::start(home.to_path_buf());
    let (url, home) = (c(url), c(&home.display().to_string()));
    unsafe { comms_mac_run(url.as_ptr(), home.as_ptr()) }
}

pub fn notify(title: &str, body: &str) {
    let (t, b) = (c(title), c(body));
    unsafe { comms_mac_notify(t.as_ptr(), b.as_ptr()) }
}
pub fn quit() {
    unsafe { comms_mac_quit() }
}
pub fn is_down(key: u16) -> bool {
    unsafe { comms_mac_down(key) }
}

/// The Mac's number for a key the page knows as KeyboardEvent.code: the place on the keyboard,
/// whatever letter is printed on it. Mouse buttons start at 1000.
pub fn key_number(code: &str) -> Option<u16> {
    const KEYS: &[(&str, u16)] = &[
        ("KeyA", 0), ("KeyS", 1), ("KeyD", 2), ("KeyF", 3), ("KeyH", 4), ("KeyG", 5), ("KeyZ", 6), ("KeyX", 7), ("KeyC", 8), ("KeyV", 9), ("IntlBackslash", 10), ("KeyB", 11),
        ("KeyQ", 12), ("KeyW", 13), ("KeyE", 14), ("KeyR", 15), ("KeyY", 16), ("KeyT", 17), ("Digit1", 18), ("Digit2", 19), ("Digit3", 20), ("Digit4", 21), ("Digit6", 22), ("Digit5", 23),
        ("Equal", 24), ("Digit9", 25), ("Digit7", 26), ("Minus", 27), ("Digit8", 28), ("Digit0", 29), ("BracketRight", 30), ("KeyO", 31), ("KeyU", 32), ("BracketLeft", 33), ("KeyI", 34),
        ("KeyP", 35), ("Enter", 36), ("KeyL", 37), ("KeyJ", 38), ("Quote", 39), ("KeyK", 40), ("Semicolon", 41), ("Backslash", 42), ("Comma", 43), ("Slash", 44), ("KeyN", 45), ("KeyM", 46),
        ("Period", 47), ("Tab", 48), ("Space", 49), ("Backquote", 50), ("Backspace", 51), ("Escape", 53), ("MetaRight", 54), ("MetaLeft", 55), ("ShiftLeft", 56), ("CapsLock", 57),
        ("AltLeft", 58), ("ControlLeft", 59), ("ShiftRight", 60), ("AltRight", 61), ("ControlRight", 62), ("F17", 64), ("NumpadDecimal", 65), ("NumpadMultiply", 67), ("NumpadAdd", 69),
        ("NumLock", 71), ("NumpadDivide", 75), ("NumpadEnter", 76), ("NumpadSubtract", 78), ("F18", 79), ("F19", 80), ("NumpadEqual", 81), ("Numpad0", 82), ("Numpad1", 83), ("Numpad2", 84),
        ("Numpad3", 85), ("Numpad4", 86), ("Numpad5", 87), ("Numpad6", 88), ("Numpad7", 89), ("F20", 90), ("Numpad8", 91), ("Numpad9", 92), ("IntlYen", 93), ("IntlRo", 94), ("F5", 96),
        ("F6", 97), ("F7", 98), ("F3", 99), ("F8", 100), ("F9", 101), ("F11", 103), ("F13", 105), ("F16", 106), ("F14", 107), ("F10", 109), ("ContextMenu", 110), ("F12", 111), ("F15", 113),
        ("Insert", 114), ("Help", 114), ("Home", 115), ("PageUp", 116), ("Delete", 117), ("F4", 118), ("End", 119), ("F2", 120), ("PageDown", 121), ("F1", 122), ("ArrowLeft", 123),
        ("ArrowRight", 124), ("ArrowDown", 125), ("ArrowUp", 126), ("Mouse4", 1003), ("Mouse5", 1004),
    ];
    KEYS.iter().find(|k| k.0 == code).map(|k| k.1)
}

/// Tests: WebKit has no remote control, so this runs what it finds in ask.js and writes said.json.
#[cfg(feature = "drive")]
mod drive {
    use std::ffi::{c_char, CStr};
    use std::path::PathBuf;
    use std::sync::OnceLock;
    static HOME: OnceLock<PathBuf> = OnceLock::new();
    extern "C" {
        fn comms_mac_js(code: *const c_char, overlay: bool, said: extern "C" fn(*const c_char));
        fn comms_mac_go(url: *const c_char, w: f64, h: f64);
        fn comms_mac_shot(file: *const c_char, said: extern "C" fn(*const c_char));
        fn comms_mac_where(out: *mut f64);
    }
    fn say(t: &str) {
        let h = HOME.get().unwrap();
        let _ = std::fs::write(h.join("said.new"), t);
        let _ = std::fs::rename(h.join("said.new"), h.join("said.json"));
    }
    extern "C" fn said(t: *const c_char) {
        say(&unsafe { CStr::from_ptr(t) }.to_string_lossy());
    }
    pub fn start(home: PathBuf) {
        let _ = HOME.set(home.clone());
        std::thread::spawn(move || loop {
            std::thread::sleep(std::time::Duration::from_millis(15));
            let f = home.join("ask.js");
            let Ok(code) = std::fs::read_to_string(&f) else { continue };
            let _ = std::fs::remove_file(&f);
            if code.starts_with("//where") {
                let mut v = [0f64; 11];
                unsafe { comms_mac_where(v.as_mut_ptr()) };
                say(&serde_json::json!({ "value": v }).to_string());
            } else if let Some(a) = code.strip_prefix("//go ") {
                let v: Vec<&str> = a.splitn(3, ' ').collect();
                let u = super::c(v.get(2).unwrap_or(&"").trim());
                unsafe { comms_mac_go(u.as_ptr(), v[0].parse().unwrap_or(0.0), v[1].parse().unwrap_or(0.0)) };
                say("{\"value\":true}");
            } else if let Some(f) = code.strip_prefix("//shot ") {
                let f = super::c(f.trim());
                unsafe { comms_mac_shot(f.as_ptr(), said) };
            } else {
                let c = super::c(&code);
                unsafe { comms_mac_js(c.as_ptr(), code.starts_with("//overlay"), said) };
            }
        });
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn keys() {
        assert_eq!(super::key_number("Backquote"), Some(50));
        assert_eq!(super::key_number("Mouse4"), Some(1003));
        assert_eq!(super::key_number("nothing"), None);
    }
}
