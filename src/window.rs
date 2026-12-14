//! The app window on Windows: a native window with a WebView2 view (part of Windows 10/11),
//! so comms does not carry a whole browser of its own.

use crate::app::UiCmd;
use tao::dpi::{LogicalSize, PhysicalPosition};
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder, EventLoopProxy, EventLoopWindowTarget};
use tao::platform::windows::{WindowBuilderExtWindows, WindowExtWindows};
use tao::window::{Icon, Window, WindowBuilder};
use wry::{WebContext, WebView, WebViewBuilder};

enum UiEvent {
    Cmd(UiCmd),
    /// the overlay's grip was pressed: move the window with the mouse
    OverlayDrag,
    /// the overlay was clicked: the game gets the keyboard back
    OverlayClicked,
    /// the overlay's content changed size (logical pixels)
    OverlaySize(f64, f64),
}

/// The game overlay: a small see-through window that stays on top of other windows (games in
/// borderless or windowed mode), never takes the keyboard from the game, and stays where it
/// was dragged to.
struct Overlay {
    window: Window,
    _view: WebView,
}

fn overlay_pos_file(data_dir: &std::path::Path) -> std::path::PathBuf {
    data_dir.parent().unwrap_or(data_dir).join("overlay.json")
}

/// Where the overlay was left, if that place is still on a screen.
fn saved_overlay_pos(target: &EventLoopWindowTarget<UiEvent>, data_dir: &std::path::Path) -> Option<PhysicalPosition<i32>> {
    let v: serde_json::Value = serde_json::from_slice(&std::fs::read(overlay_pos_file(data_dir)).ok()?).ok()?;
    let (x, y) = (v["x"].as_i64()? as i32, v["y"].as_i64()? as i32);
    let on_screen = target.available_monitors().any(|m| {
        let (p, s) = (m.position(), m.size());
        x + 40 > p.x && x < p.x + s.width as i32 - 40 && y >= p.y - 10 && y < p.y + s.height as i32 - 30
    });
    on_screen.then_some(PhysicalPosition::new(x, y))
}

/// The top right corner of the main screen, a little in from the edges.
fn default_overlay_pos(target: &EventLoopWindowTarget<UiEvent>) -> PhysicalPosition<i32> {
    match target.primary_monitor().or_else(|| target.available_monitors().next()) {
        Some(m) => {
            let f = m.scale_factor();
            PhysicalPosition::new(m.position().x + m.size().width as i32 - (260.0 * f) as i32, m.position().y + (90.0 * f) as i32)
        }
        None => PhysicalPosition::new(40, 90),
    }
}

/// Clicking the overlay must not take the keyboard away from the game. tao sets a window's
/// extended style again when it changes the window, so this is done after each change.
fn no_activate(window: &Window) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{GetWindowLongPtrW, SetWindowLongPtrW, GWL_EXSTYLE, WS_EX_NOACTIVATE, WS_EX_TOOLWINDOW};
    let hwnd = window.hwnd() as windows_sys::Win32::Foundation::HWND;
    // SAFETY: the handle belongs to a live window of ours; only its extended style changes.
    unsafe {
        let ex = GetWindowLongPtrW(hwnd, GWL_EXSTYLE);
        let want = ex | (WS_EX_NOACTIVATE | WS_EX_TOOLWINDOW) as isize;
        if want != ex {
            SetWindowLongPtrW(hwnd, GWL_EXSTYLE, want);
        }
    }
}

/// Shows or hides the overlay without making it the active window (the game keeps the keyboard).
fn show_overlay(window: &Window, on: bool) {
    use windows_sys::Win32::UI::WindowsAndMessaging::{ShowWindow, SW_HIDE, SW_SHOWNOACTIVATE};
    no_activate(window);
    // SAFETY: the handle belongs to a live window of ours.
    unsafe {
        ShowWindow(window.hwnd() as windows_sys::Win32::Foundation::HWND, if on { SW_SHOWNOACTIVATE } else { SW_HIDE });
    }
}

/// The window that was in front before the overlay (the game). WebView takes the focus when
/// the overlay is clicked; once the mouse button is let go, the game gets it back.
static BEFORE_OVERLAY: std::sync::atomic::AtomicIsize = std::sync::atomic::AtomicIsize::new(0);

fn watch_foreground(overlay: isize) {
    use windows_sys::Win32::UI::WindowsAndMessaging::GetForegroundWindow;
    std::thread::spawn(move || loop {
        // SAFETY: only reads which window is in front.
        let fg = unsafe { GetForegroundWindow() } as isize;
        if fg != 0 && fg != overlay {
            BEFORE_OVERLAY.store(fg, std::sync::atomic::Ordering::Relaxed);
        }
        std::thread::sleep(std::time::Duration::from_millis(150));
    });
}

fn give_focus_back() {
    use windows_sys::Win32::UI::Input::KeyboardAndMouse::{GetAsyncKeyState, VK_LBUTTON};
    use windows_sys::Win32::UI::WindowsAndMessaging::{IsWindow, SetForegroundWindow};
    let before = BEFORE_OVERLAY.load(std::sync::atomic::Ordering::Relaxed);
    if before == 0 {
        return;
    }
    std::thread::spawn(move || {
        // wait for the click (or the drag) to finish
        for _ in 0..600 {
            // SAFETY: only reads the mouse button's state.
            if unsafe { GetAsyncKeyState(VK_LBUTTON as i32) } as u16 & 0x8000 == 0 {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        std::thread::sleep(std::time::Duration::from_millis(60));
        let h = before as windows_sys::Win32::Foundation::HWND;
        // SAFETY: the handle is checked to still be a window; bringing it forward is allowed
        // because comms is the active program at this moment.
        unsafe {
            if IsWindow(h) != 0 {
                SetForegroundWindow(h);
            }
        }
    });
}

fn make_overlay(target: &EventLoopWindowTarget<UiEvent>, context: &mut WebContext, url: &str, data_dir: &std::path::Path, proxy: EventLoopProxy<UiEvent>) -> Result<Overlay, String> {
    let pos = saved_overlay_pos(target, data_dir).unwrap_or_else(|| default_overlay_pos(target));
    let window = WindowBuilder::new()
        .with_title("comms overlay")
        .with_decorations(false)
        .with_transparent(true)
        .with_always_on_top(true)
        .with_skip_taskbar(true)
        .with_undecorated_shadow(false)
        .with_resizable(false)
        .with_focused(false)
        .with_visible(false)
        .with_inner_size(LogicalSize::new(230.0, 120.0))
        .with_position(pos)
        .with_window_icon(icon())
        .build(target)
        .map_err(|e| e.to_string())?;
    let view = WebViewBuilder::new_with_web_context(context)
        .with_url(format!("{url}overlay.html"))
        .with_transparent(true)
        .with_background_color((0, 0, 0, 0))
        .with_focused(false)
        .with_devtools(cfg!(debug_assertions))
        .with_ipc_handler(move |req| {
            let body = req.body();
            if body == "drag" {
                let _ = proxy.send_event(UiEvent::OverlayDrag);
            } else if body == "clicked" {
                let _ = proxy.send_event(UiEvent::OverlayClicked);
            } else if let Some(size) = body.strip_prefix("size:") {
                if let Some((w, h)) = size.split_once('x') {
                    if let (Ok(w), Ok(h)) = (w.parse::<f64>(), h.parse::<f64>()) {
                        let _ = proxy.send_event(UiEvent::OverlaySize(w.clamp(120.0, 600.0), h.clamp(40.0, 900.0)));
                    }
                }
            }
        })
        .with_navigation_handler(|target| target.starts_with("http://127.0.0.1:") || target.starts_with("about:"))
        .build(&window)
        .map_err(|e| e.to_string())?;
    no_activate(&window);
    watch_foreground(window.hwnd());
    Ok(Overlay { window, _view: view })
}

/// The comms mark (a speech bubble with three bars) as a 64×64 RGBA icon.
fn icon() -> Option<Icon> {
    const N: i32 = 64;
    let mut px = vec![0u8; (N * N * 4) as usize];
    for y in 0..N {
        for x in 0..N {
            let i = ((y * N + x) * 4) as usize;
            let inside_round = |x0: i32, y0: i32, x1: i32, y1: i32, r: i32| {
                if x < x0 || x >= x1 || y < y0 || y >= y1 {
                    return false;
                }
                let cx = x.clamp(x0 + r, x1 - r - 1);
                let cy = y.clamp(y0 + r, y1 - r - 1);
                (x - cx).pow(2) + (y - cy).pow(2) <= r * r
            };
            let tail = x >= 14 && y >= 44 && y < 58 && (x - 14) < (58 - y) * 16 / 14;
            let bubble = inside_round(4, 6, 60, 46, 14) || tail;
            if bubble {
                px[i..i + 4].copy_from_slice(&[0x1d, 0xb9, 0x9a, 0xff]);
            }
            for (bx, h) in [(18, 14), (29, 22), (40, 14)] {
                if x >= bx && x < bx + 7 && y >= 26 - h / 2 && y < 26 + h / 2 {
                    px[i..i + 4].copy_from_slice(&[0xff, 0xff, 0xff, 0xff]);
                }
            }
        }
    }
    Icon::from_rgba(px, N as u32, N as u32).ok()
}

pub fn run(url: String, data_dir: std::path::PathBuf, set_show: impl FnOnce(Box<dyn Fn(UiCmd) + Send>)) -> Result<(), String> {
    let event_loop = EventLoopBuilder::<UiEvent>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_title(format!("comms {}", env!("CARGO_PKG_VERSION")))
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .with_min_inner_size(LogicalSize::new(720.0, 480.0))
        .with_window_icon(icon())
        .build(&event_loop)
        .map_err(|e| e.to_string())?;
    let mut context = WebContext::new(Some(data_dir.clone()));
    let base = url.clone();
    let webview = WebViewBuilder::new_with_web_context(&mut context)
        .with_url(&url)
        .with_devtools(cfg!(debug_assertions))
        // The client stays in the window; other links open in the normal browser.
        .with_navigation_handler(move |target| {
            if target.starts_with(&base) || target.starts_with("about:") || target.starts_with("blob:") || target.starts_with("data:") {
                return true;
            }
            if target.starts_with("https://") || target.starts_with("http://") {
                crate::app::open_external(&target);
            }
            false
        })
        .with_new_window_req_handler(|target, _| {
            crate::app::open_external(&target);
            wry::NewWindowResponse::Deny
        })
        .build(&window)
        .map_err(|e| format!("WebView2 is not available: {e}"))?;
    let proxy = event_loop.create_proxy();
    let send = proxy.clone();
    set_show(Box::new(move |cmd| {
        let _ = send.send_event(UiEvent::Cmd(cmd));
    }));
    let mut overlay: Option<Overlay> = None;
    let pos_file = overlay_pos_file(&data_dir);
    event_loop.run(move |event, target, control_flow| {
        *control_flow = ControlFlow::Wait;
        let _ = &webview;
        match event {
            Event::UserEvent(UiEvent::Cmd(UiCmd::Show)) => {
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
            }
            Event::UserEvent(UiEvent::Cmd(UiCmd::Overlay(on))) => {
                if on && overlay.is_none() {
                    match make_overlay(target, &mut context, &url, &data_dir, proxy.clone()) {
                        Ok(o) => overlay = Some(o),
                        Err(e) => eprintln!("comms: the game overlay could not open: {e}"),
                    }
                }
                if let Some(o) = &overlay {
                    show_overlay(&o.window, on);
                }
            }
            Event::UserEvent(UiEvent::Cmd(UiCmd::OverlayReset)) => {
                let _ = std::fs::remove_file(&pos_file);
                if let Some(o) = &overlay {
                    o.window.set_outer_position(default_overlay_pos(target));
                }
            }
            Event::UserEvent(UiEvent::OverlayDrag) => {
                if let Some(o) = &overlay {
                    let _ = o.window.drag_window();
                    no_activate(&o.window);
                }
                give_focus_back();
            }
            Event::UserEvent(UiEvent::OverlayClicked) => give_focus_back(),
            Event::UserEvent(UiEvent::OverlaySize(w, h)) => {
                if let Some(o) = &overlay {
                    o.window.set_inner_size(LogicalSize::new(w, h));
                    no_activate(&o.window);
                }
            }
            Event::WindowEvent { window_id, event: WindowEvent::Focused(true), .. } if overlay.as_ref().map(|o| o.window.id()) == Some(window_id) => give_focus_back(),
            Event::WindowEvent { window_id, event: WindowEvent::Moved(p), .. } if overlay.as_ref().map(|o| o.window.id()) == Some(window_id) => {
                let _ = std::fs::write(&pos_file, serde_json::json!({"x": p.x, "y": p.y}).to_string());
            }
            Event::WindowEvent { window_id, event: WindowEvent::CloseRequested, .. } if window_id == window.id() => *control_flow = ControlFlow::Exit,
            _ => {}
        }
    })
}
