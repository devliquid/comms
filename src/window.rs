//! The app window on Windows: a native window with a WebView2 view (part of Windows 10/11),
//! so comms does not carry a whole browser of its own.

use tao::dpi::LogicalSize;
use tao::event::{Event, WindowEvent};
use tao::event_loop::{ControlFlow, EventLoopBuilder};
use tao::window::{Icon, WindowBuilder};
use wry::{WebContext, WebViewBuilder};

enum UiEvent {
    Show,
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

pub fn run(url: String, data_dir: std::path::PathBuf, set_show: impl FnOnce(Box<dyn Fn() + Send>)) -> Result<(), String> {
    let event_loop = EventLoopBuilder::<UiEvent>::with_user_event().build();
    let window = WindowBuilder::new()
        .with_title(format!("comms {}", env!("CARGO_PKG_VERSION")))
        .with_inner_size(LogicalSize::new(1280.0, 820.0))
        .with_min_inner_size(LogicalSize::new(720.0, 480.0))
        .with_window_icon(icon())
        .build(&event_loop)
        .map_err(|e| e.to_string())?;
    let mut context = WebContext::new(Some(data_dir));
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
    set_show(Box::new(move || {
        let _ = proxy.send_event(UiEvent::Show);
    }));
    event_loop.run(move |event, _, control_flow| {
        *control_flow = ControlFlow::Wait;
        let _ = (&context, &webview);
        match event {
            Event::UserEvent(UiEvent::Show) => {
                window.set_minimized(false);
                window.set_visible(true);
                window.set_focus();
            }
            Event::WindowEvent { event: WindowEvent::CloseRequested, .. } => *control_flow = ControlFlow::Exit,
            _ => {}
        }
    })
}
