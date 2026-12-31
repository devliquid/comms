// Windows: puts the comms icon and the name and version into comms.exe, so the downloaded file,
// the taskbar and shortcuts show the comms icon instead of a blank program icon.
fn main() {
    println!("cargo:rerun-if-changed=packaging/windows/comms.ico");
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        let mut res = winresource::WindowsResource::new();
        res.set_icon("packaging/windows/comms.ico")
            .set("ProductName", "comms")
            .set("FileDescription", "comms: chat, voice and screen sharing")
            .set("CompanyName", "devliquid")
            .set("LegalCopyright", "Free software; see LICENSE")
            .set("OriginalFilename", "comms.exe");
        if let Err(e) = res.compile() {
            println!("cargo:warning=the program icon could not be added: {e}");
        }
    }
    #[cfg(target_os = "macos")]
    {
        // Mac: the window
        println!("cargo:rerun-if-changed=src/mac.m");
        let mut c = cc::Build::new();
        c.file("src/mac.m").flag("-fobjc-arc").define("COMMS_VERSION", Some(format!("\"{}\"", env!("CARGO_PKG_VERSION")).as_str()));
        if std::env::var_os("CARGO_FEATURE_DRIVE").is_some() {
            c.define("COMMS_DRIVE", None);
        }
        c.compile("comms_mac");
        for f in ["Cocoa", "WebKit", "UserNotifications", "CoreGraphics"] {
            println!("cargo:rustc-link-lib=framework={f}");
        }
    }
}
