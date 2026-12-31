// The app window on a Mac: the system's own web view (WebKit), so comms does not carry a whole
// browser of its own. Everything that needs the Mac itself is here: the window, the menu bar,
// questions, permission for microphone, camera and screen, downloads, notifications, the game
// overlay and the push-to-talk key. src/window_mac.rs is the Rust side.
#import <Cocoa/Cocoa.h>
#import <WebKit/WebKit.h>
#import <UserNotifications/UserNotifications.h>

static NSString *gUrl, *gHome;

@interface Panel : NSPanel
@end
@implementation Panel
- (BOOL)canBecomeKeyWindow { return NO; } // the game keeps the keyboard
- (BOOL)canBecomeMainWindow { return NO; }
@end
@interface OverlayView : WKWebView
@end
@implementation OverlayView
- (BOOL)acceptsFirstMouse:(NSEvent *)e { return YES; }
@end

@interface Comms : NSObject <NSApplicationDelegate, NSWindowDelegate, WKUIDelegate, WKNavigationDelegate, WKDownloadDelegate, WKScriptMessageHandler, UNUserNotificationCenterDelegate>
@property NSWindow *window;
@property WKWebView *view;
@property Panel *overlay;
@property OverlayView *overlayView;
@property NSTimer *drag;
@property NSMapTable<WKDownload *, NSURL *> *saving;
@property id awake;
@end
static Comms *gApp;

static NSString *js(NSString *s) { // as a JavaScript string
  NSData *d = [NSJSONSerialization dataWithJSONObject:@[ s ?: @"" ] options:0 error:nil];
  return [[[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding] stringByAppendingString:@"[0]"];
}

@implementation Comms
- (void)toast:(NSString *)t bad:(BOOL)bad {
  [self.view evaluateJavaScript:[NSString stringWithFormat:@"window.toast ? toast(%@, %@) : 0", js(t), bad ? @"true" : @"false"] completionHandler:nil];
}

// ----- the menu bar -----
static NSMenu *sub(NSMenu *bar, NSString *title) {
  NSMenuItem *i = [bar addItemWithTitle:title action:nil keyEquivalent:@""];
  i.submenu = [[NSMenu alloc] initWithTitle:title];
  return i.submenu;
}
static NSMenuItem *add(NSMenu *m, NSString *title, SEL what, NSString *key) { return [m addItemWithTitle:title action:what keyEquivalent:key]; }
- (void)menus {
  NSMenu *bar = [NSMenu new], *m = sub(bar, @"comms");
  add(m, @"About comms", @selector(orderFrontStandardAboutPanel:), @"");
  [m addItem:NSMenuItem.separatorItem];
  add(m, @"Hide comms", @selector(hide:), @"h");
  add(m, @"Hide Others", @selector(hideOtherApplications:), @"h").keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagOption;
  add(m, @"Show All", @selector(unhideAllApplications:), @"");
  [m addItem:NSMenuItem.separatorItem];
  add(m, @"Quit comms", @selector(terminate:), @"q");
  m = sub(bar, @"Edit");
  add(m, @"Undo", NSSelectorFromString(@"undo:"), @"z");
  add(m, @"Redo", NSSelectorFromString(@"redo:"), @"Z");
  [m addItem:NSMenuItem.separatorItem];
  add(m, @"Cut", @selector(cut:), @"x");
  add(m, @"Copy", @selector(copy:), @"c");
  add(m, @"Paste", @selector(paste:), @"v");
  add(m, @"Select All", @selector(selectAll:), @"a");
  m = sub(bar, @"View");
  add(m, @"Bigger", @selector(bigger:), @"+");
  add(m, @"Smaller", @selector(smaller:), @"-");
  add(m, @"Normal Size", @selector(normalSize:), @"0");
  [m addItem:NSMenuItem.separatorItem];
  add(m, @"Enter Full Screen", @selector(toggleFullScreen:), @"f").keyEquivalentModifierMask = NSEventModifierFlagCommand | NSEventModifierFlagControl;
  m = sub(bar, @"Window");
  add(m, @"Minimize", @selector(performMiniaturize:), @"m");
  add(m, @"Zoom", @selector(performZoom:), @"");
  add(m, @"Close", @selector(performClose:), @"w");
  NSApp.windowsMenu = m;
  NSApp.mainMenu = bar;
}
- (void)zoomTo:(double)z {
  self.view.pageZoom = MAX(0.5, MIN(3, z));
  [NSUserDefaults.standardUserDefaults setDouble:self.view.pageZoom forKey:@"zoom"];
}
- (void)bigger:(id)x { [self zoomTo:self.view.pageZoom * 1.1]; }
- (void)smaller:(id)x { [self zoomTo:self.view.pageZoom / 1.1]; }
- (void)normalSize:(id)x { [self zoomTo:1]; }

// ----- the window -----
- (WKWebViewConfiguration *)config {
  WKWebViewConfiguration *c = [WKWebViewConfiguration new];
  // tests bring their own folder and leave nothing behind
  if (getenv("COMMS_HOME")) c.websiteDataStore = WKWebsiteDataStore.nonPersistentDataStore;
  c.mediaTypesRequiringUserActionForPlayback = WKAudiovisualMediaTypeNone;
  // Switches of WebKit without a public name; one it doesn't know is left out.
#ifdef COMMS_DRIVE
  if (getenv("COMMS_MOCK")) { // a made-up microphone, camera and screen
    @try { [c.preferences setValue:@YES forKey:@"mockCaptureDevicesEnabled"]; } @catch (id e) { NSLog(@"comms: no made-up devices"); }
  }
  [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:@"window.__bad = []; addEventListener('error', (e) => __bad.push(String((e.error && e.error.stack) || e.message || 'could not load ' + (e.target && e.target.src))), true); addEventListener('unhandledrejection', (e) => __bad.push(String((e.reason && e.reason.stack) || e.reason))); { const w = console.error; console.error = (...a) => { __bad.push(a.map(String).join(' ')); w.apply(console, a); }; }" injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
#endif
  NSDictionary *want = @{ @"screenCaptureEnabled" : @YES, @"mediaDevicesEnabled" : @YES, @"fullScreenEnabled" : @YES, @"allowsPictureInPictureMediaPlayback" : @YES, @"tabFocusesLinks" : @YES,
    // calls and messages go on while the window is closed or behind others
    @"hiddenPageDOMTimerThrottlingEnabled" : @NO, @"pageVisibilityBasedProcessSuppressionEnabled" : @NO };
  for (NSString *k in want) {
    @try { [c.preferences setValue:want[k] forKey:k]; } @catch (id e) {}
  }
  return c;
}
- (void)applicationWillFinishLaunching:(NSNotification *)n { [self menus]; }
- (void)applicationDidFinishLaunching:(NSNotification *)n {
  self.saving = [NSMapTable strongToStrongObjectsMapTable];
  self.awake = [NSProcessInfo.processInfo beginActivityWithOptions:NSActivityUserInitiatedAllowingIdleSystemSleep reason:@"messages and calls"];
  self.window = [[NSWindow alloc] initWithContentRect:NSMakeRect(0, 0, 1280, 820)
                                            styleMask:NSWindowStyleMaskTitled | NSWindowStyleMaskClosable | NSWindowStyleMaskMiniaturizable | NSWindowStyleMaskResizable
                                              backing:NSBackingStoreBuffered defer:NO];
  self.window.title = [@"comms " stringByAppendingString:@COMMS_VERSION];
  self.window.contentMinSize = NSMakeSize(720, 480);
  self.window.releasedWhenClosed = NO;
  self.window.tabbingMode = NSWindowTabbingModeDisallowed;
  self.window.collectionBehavior = NSWindowCollectionBehaviorFullScreenPrimary;
  self.window.delegate = self;
  NSRect s = NSScreen.mainScreen.visibleFrame, f = self.window.frame;
  f.size.width = MIN(f.size.width, s.size.width); f.size.height = MIN(f.size.height, s.size.height);
  [self.window setFrame:f display:NO];
  [self.window center];
  if (!getenv("COMMS_HOME")) self.window.frameAutosaveName = @"comms";
  self.view = [[WKWebView alloc] initWithFrame:self.window.contentView.bounds configuration:[self config]];
  self.view.UIDelegate = self;
  self.view.navigationDelegate = self;
  double z = getenv("COMMS_HOME") ? 0 : [NSUserDefaults.standardUserDefaults doubleForKey:@"zoom"];
  if (z >= 0.5) self.view.pageZoom = z;
  self.window.contentView = self.view;
  [self.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:gUrl]]];
  if (NSBundle.mainBundle.bundleIdentifier) UNUserNotificationCenter.currentNotificationCenter.delegate = self;
  [self show];
}
- (void)show {
  if (self.window.miniaturized) [self.window deminiaturize:nil];
  [self.window makeKeyAndOrderFront:nil];
  [self.window makeFirstResponder:self.view];
  [NSApp activateIgnoringOtherApps:YES];
}
// The red button puts the window away, as in other chat apps on a Mac: messages and calls go on,
// the picture in the Dock brings it back, and Quit ends comms.
- (BOOL)windowShouldClose:(NSWindow *)w {
  if (w.styleMask & NSWindowStyleMaskFullScreen) { [w toggleFullScreen:nil]; return NO; }
  [w orderOut:nil];
  return NO;
}
- (BOOL)applicationShouldHandleReopen:(NSApplication *)a hasVisibleWindows:(BOOL)v {
  if (!self.window.visible || self.window.miniaturized) [self show];
  return YES;
}
- (BOOL)applicationSupportsSecureRestorableState:(NSApplication *)a { return YES; }
- (void)applicationWillTerminate:(NSNotification *)n { [NSFileManager.defaultManager removeItemAtPath:[gHome stringByAppendingPathComponent:@"app.port"] error:nil]; }

// ----- where links go -----
static BOOL web(NSURL *u) { return [u.scheme isEqual:@"https"] || [u.scheme isEqual:@"http"]; }
- (void)webView:(WKWebView *)v decidePolicyForNavigationAction:(WKNavigationAction *)a decisionHandler:(void (^)(WKNavigationActionPolicy))ok {
  NSURL *u = a.request.URL;
  if (a.shouldPerformDownload) { ok(WKNavigationActionPolicyDownload); return; }
  BOOL ours = [u.absoluteString hasPrefix:gUrl] || [@[ @"about", @"blob", @"data" ] containsObject:u.scheme ?: @""];
  // parts of the page (a video player, say) may show other addresses; the page itself stays
  if (ours || (a.targetFrame && !a.targetFrame.mainFrame) || !a.targetFrame) { ok(WKNavigationActionPolicyAllow); return; }
  if (web(u) && v == self.view) [NSWorkspace.sharedWorkspace openURL:u];
  ok(WKNavigationActionPolicyCancel);
}
- (void)webView:(WKWebView *)v decidePolicyForNavigationResponse:(WKNavigationResponse *)r decisionHandler:(void (^)(WKNavigationResponsePolicy))ok {
  ok(r.canShowMIMEType ? WKNavigationResponsePolicyAllow : WKNavigationResponsePolicyDownload);
}
- (WKWebView *)webView:(WKWebView *)v createWebViewWithConfiguration:(WKWebViewConfiguration *)c forNavigationAction:(WKNavigationAction *)a windowFeatures:(WKWindowFeatures *)f {
  if (web(a.request.URL)) [NSWorkspace.sharedWorkspace openURL:a.request.URL];
  return nil;
}
- (void)webViewWebContentProcessDidTerminate:(WKWebView *)v { [v reload]; }

// ----- downloads: into Downloads, never over a file that is there -----
- (void)webView:(WKWebView *)v navigationAction:(WKNavigationAction *)a didBecomeDownload:(WKDownload *)d { d.delegate = self; }
- (void)webView:(WKWebView *)v navigationResponse:(WKNavigationResponse *)r didBecomeDownload:(WKDownload *)d { d.delegate = self; }
- (void)download:(WKDownload *)d decideDestinationUsingResponse:(NSURLResponse *)r suggestedFilename:(NSString *)name completionHandler:(void (^)(NSURL *))ok {
  NSFileManager *fm = NSFileManager.defaultManager;
  NSURL *dir = getenv("COMMS_HOME") ? [NSURL fileURLWithPath:[gHome stringByAppendingPathComponent:@"Downloads"]] : [fm URLsForDirectory:NSDownloadsDirectory inDomains:NSUserDomainMask].firstObject;
  [fm createDirectoryAtURL:dir withIntermediateDirectories:YES attributes:nil error:nil];
  name = [name stringByReplacingOccurrencesOfString:@"/" withString:@"-"];
  while ([name hasPrefix:@"."]) name = [name substringFromIndex:1];
  if (!name.length) name = @"file";
  NSString *stem = name.stringByDeletingPathExtension, *ext = name.pathExtension;
  NSURL *to = [dir URLByAppendingPathComponent:name];
  for (int i = 2; [fm fileExistsAtPath:to.path]; i++) to = [dir URLByAppendingPathComponent:ext.length ? [NSString stringWithFormat:@"%@ %d.%@", stem, i, ext] : [NSString stringWithFormat:@"%@ %d", stem, i]];
  [self.saving setObject:to forKey:d];
  ok(to);
}
- (void)downloadDidFinish:(WKDownload *)d {
  NSURL *u = [self.saving objectForKey:d];
  [self.saving removeObjectForKey:d];
  [self toast:[NSString stringWithFormat:@"Saved in Downloads: %@", u.lastPathComponent] bad:NO];
}
- (void)download:(WKDownload *)d didFailWithError:(NSError *)e resumeData:(NSData *)r {
  [self.saving removeObjectForKey:d];
  [self toast:[@"The download did not work: " stringByAppendingString:e.localizedDescription] bad:YES];
}

// ----- questions the page asks, and choosing files -----
- (NSAlert *)alert:(NSString *)t {
  NSAlert *a = [NSAlert new];
  NSArray<NSString *> *p = [t componentsSeparatedByString:@"\n\n"];
  a.messageText = p.firstObject;
  if (p.count > 1) a.informativeText = [[p subarrayWithRange:NSMakeRange(1, p.count - 1)] componentsJoinedByString:@"\n\n"];
  [a addButtonWithTitle:@"OK"];
  return a;
}
- (void)webView:(WKWebView *)v runJavaScriptAlertPanelWithMessage:(NSString *)t initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(void))ok {
  [[self alert:t] beginSheetModalForWindow:v.window completionHandler:^(__unused NSModalResponse r) { ok(); }];
}
- (void)webView:(WKWebView *)v runJavaScriptConfirmPanelWithMessage:(NSString *)t initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(BOOL))ok {
  NSAlert *a = [self alert:t];
  [a addButtonWithTitle:@"Cancel"];
  [a beginSheetModalForWindow:v.window completionHandler:^(NSModalResponse r) { ok(r == NSAlertFirstButtonReturn); }];
}
- (void)webView:(WKWebView *)v runJavaScriptTextInputPanelWithPrompt:(NSString *)t defaultText:(NSString *)d initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSString *))ok {
  NSAlert *a = [self alert:t];
  [a addButtonWithTitle:@"Cancel"];
  NSTextField *x = [[NSTextField alloc] initWithFrame:NSMakeRect(0, 0, 300, 24)];
  x.stringValue = d ?: @"";
  a.accessoryView = x;
  a.window.initialFirstResponder = x;
  [a beginSheetModalForWindow:v.window completionHandler:^(NSModalResponse r) { ok(r == NSAlertFirstButtonReturn ? x.stringValue : nil); }];
}
- (void)webView:(WKWebView *)v runOpenPanelWithParameters:(WKOpenPanelParameters *)p initiatedByFrame:(WKFrameInfo *)f completionHandler:(void (^)(NSArray<NSURL *> *))ok {
  NSOpenPanel *o = [NSOpenPanel openPanel];
  if (!o) { ok(nil); return; }
  o.allowsMultipleSelection = p.allowsMultipleSelection;
  o.canChooseDirectories = p.allowsDirectories;
  [o beginSheetModalForWindow:v.window completionHandler:^(NSModalResponse r) { ok(r == NSModalResponseOK ? o.URLs : nil); }];
}

// ----- microphone, camera and screen: only for comms' own page; the Mac asks the person itself -----
static BOOL own(WKSecurityOrigin *o) { return [o.host isEqual:@"127.0.0.1"]; }
- (void)webView:(WKWebView *)v requestMediaCapturePermissionForOrigin:(WKSecurityOrigin *)o initiatedByFrame:(WKFrameInfo *)f type:(WKMediaCaptureType)t decisionHandler:(void (^)(WKPermissionDecision))ok API_AVAILABLE(macos(12.0)) {
  ok(own(o) && f.mainFrame ? WKPermissionDecisionGrant : WKPermissionDecisionDeny);
}
- (BOOL)mayShowScreen {
  if (NSProcessInfo.processInfo.operatingSystemVersion.majorVersion >= 14) return YES; // there the system's own chooser is the permission
  if (CGPreflightScreenCaptureAccess()) return YES;
  CGRequestScreenCaptureAccess();
  [self toast:@"To share your screen, turn comms on in the system settings, Privacy & Security, Screen Recording. Then quit comms and open it again." bad:YES];
  return NO;
}
// up to macOS 12: the whole screen (2 = microphone, 1 = camera, 4 = screen)
- (void)_webView:(WKWebView *)v requestUserMediaAuthorizationForDevices:(NSUInteger)d url:(NSURL *)u mainFrameURL:(NSURL *)m decisionHandler:(void (^)(BOOL))ok {
  BOOL mine = [u.host isEqual:@"127.0.0.1"] && [m.host isEqual:@"127.0.0.1"];
  ok(mine && (!(d & 4) || [self mayShowScreen]));
}
// from macOS 13: a screen or a window (0 = no, 1 = choose a screen, 2 = choose a window)
- (void)_webView:(WKWebView *)v requestDisplayCapturePermissionForOrigin:(WKSecurityOrigin *)o initiatedByFrame:(WKFrameInfo *)f withSystemAudio:(BOOL)s decisionHandler:(void (^)(NSInteger))ok {
  if (!own(o) || !f.mainFrame || ![self mayShowScreen]) { ok(0); return; }
  NSAlert *a = [NSAlert new];
  a.messageText = @"What do you want to share?";
  [a addButtonWithTitle:@"A Screen"];
  [a addButtonWithTitle:@"One Window"];
  [a addButtonWithTitle:@"Cancel"];
  [a beginSheetModalForWindow:v.window completionHandler:^(NSModalResponse r) { ok(r == NSAlertFirstButtonReturn ? 1 : r == NSAlertSecondButtonReturn ? 2 : 0); }];
}

// ----- notifications -----
- (void)notify:(NSString *)title body:(NSString *)body {
  if (!NSBundle.mainBundle.bundleIdentifier) return;
  UNUserNotificationCenter *c = UNUserNotificationCenter.currentNotificationCenter;
  [c requestAuthorizationWithOptions:UNAuthorizationOptionAlert | UNAuthorizationOptionSound completionHandler:^(BOOL yes, NSError *e) {
    if (!yes) { NSLog(@"comms: no notifications: %@", e.localizedDescription ?: @"not allowed"); return; }
    UNMutableNotificationContent *n = [UNMutableNotificationContent new];
    n.title = title; n.body = body; n.sound = UNNotificationSound.defaultSound;
    [c addNotificationRequest:[UNNotificationRequest requestWithIdentifier:NSUUID.UUID.UUIDString content:n trigger:nil] withCompletionHandler:nil];
  }];
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)c willPresentNotification:(UNNotification *)n withCompletionHandler:(void (^)(UNNotificationPresentationOptions))ok {
  ok(UNNotificationPresentationOptionBanner | UNNotificationPresentationOptionSound);
}
- (void)userNotificationCenter:(UNUserNotificationCenter *)c didReceiveNotificationResponse:(UNNotificationResponse *)r withCompletionHandler:(void (^)(void))ok {
  dispatch_async(dispatch_get_main_queue(), ^{ [self show]; });
  ok();
}

// ----- the game overlay: a small see-through window over everything, also over full screen games -----
- (NSString *)posFile { return [gHome stringByAppendingPathComponent:@"overlay.json"]; }
// kept as the top left corner, so it stays put when it grows
- (NSPoint)corner {
  NSData *d = [NSData dataWithContentsOfFile:self.posFile];
  id v = d ? [NSJSONSerialization JSONObjectWithData:d options:0 error:nil] : nil;
  if ([v isKindOfClass:NSDictionary.class] && [v[@"x"] isKindOfClass:NSNumber.class] && [v[@"y"] isKindOfClass:NSNumber.class]) {
    NSPoint p = NSMakePoint([v[@"x"] doubleValue], [v[@"y"] doubleValue]);
    for (NSScreen *s in NSScreen.screens) if (NSPointInRect(NSMakePoint(p.x + 40, p.y - 15), s.visibleFrame)) return p;
  }
  NSRect s = NSScreen.screens.firstObject.visibleFrame;
  return NSMakePoint(NSMaxX(s) - 260, NSMaxY(s) - 60);
}
- (void)overlayOn:(BOOL)on {
  if (on && !self.overlay) {
    Panel *p = [[Panel alloc] initWithContentRect:NSMakeRect(0, 0, 230, 120) styleMask:NSWindowStyleMaskBorderless | NSWindowStyleMaskNonactivatingPanel backing:NSBackingStoreBuffered defer:NO];
    p.releasedWhenClosed = NO;
    p.opaque = NO; p.backgroundColor = NSColor.clearColor; p.hasShadow = NO;
    p.hidesOnDeactivate = NO;
    p.level = NSStatusWindowLevel;
    p.collectionBehavior = NSWindowCollectionBehaviorCanJoinAllSpaces | NSWindowCollectionBehaviorFullScreenAuxiliary | NSWindowCollectionBehaviorStationary | NSWindowCollectionBehaviorIgnoresCycle;
    WKWebViewConfiguration *c = [self config];
    [c.userContentController addScriptMessageHandler:self name:@"overlay"];
    [c.userContentController addUserScript:[[WKUserScript alloc] initWithSource:@"window.ipc = { postMessage: (m) => webkit.messageHandlers.overlay.postMessage(String(m)) };" injectionTime:WKUserScriptInjectionTimeAtDocumentStart forMainFrameOnly:YES]];
    self.overlayView = [[OverlayView alloc] initWithFrame:p.contentView.bounds configuration:c];
    [self.overlayView setValue:@NO forKey:@"drawsBackground"];
    self.overlayView.navigationDelegate = self;
    p.contentView = self.overlayView;
    [p setFrameTopLeftPoint:[self corner]];
    self.overlay = p;
    [self.overlayView loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:[gUrl stringByAppendingString:@"overlay.html"]]]];
  }
  if (on) [self.overlay orderFrontRegardless]; else [self.overlay orderOut:nil];
}
- (void)overlayReset {
  [NSFileManager.defaultManager removeItemAtPath:self.posFile error:nil];
  [self.overlay setFrameTopLeftPoint:[self corner]];
}
- (void)userContentController:(WKUserContentController *)c didReceiveScriptMessage:(WKScriptMessage *)m {
  NSString *t = m.body;
  if (![t isKindOfClass:NSString.class] || !m.frameInfo.mainFrame) return;
  if ([t hasPrefix:@"size:"]) {
    NSArray<NSString *> *wh = [[t substringFromIndex:5] componentsSeparatedByString:@"x"];
    if (wh.count != 2) return;
    double w = MAX(120, MIN(600, wh[0].doubleValue)), h = MAX(40, MIN(900, wh[1].doubleValue));
    NSRect f = self.overlay.frame;
    [self.overlay setFrame:NSMakeRect(f.origin.x, NSMaxY(f) - h, w, h) display:YES];
  } else if ([t isEqual:@"drag"] && !self.drag) {
    // it follows the mouse until the button is let go
    NSPoint m0 = NSEvent.mouseLocation, o0 = self.overlay.frame.origin;
    self.drag = [NSTimer timerWithTimeInterval:1.0 / 120 repeats:YES block:^(NSTimer *x) {
      NSPoint p = NSEvent.mouseLocation;
      [self.overlay setFrameOrigin:NSMakePoint(o0.x + p.x - m0.x, o0.y + p.y - m0.y)];
      if (NSEvent.pressedMouseButtons & 1) return;
      [x invalidate];
      self.drag = nil;
      NSRect f = self.overlay.frame;
      [[NSString stringWithFormat:@"{\"x\":%d,\"y\":%d}", (int)f.origin.x, (int)NSMaxY(f)] writeToFile:self.posFile atomically:YES encoding:NSUTF8StringEncoding error:nil];
    }];
    [NSRunLoop.mainRunLoop addTimer:self.drag forMode:NSRunLoopCommonModes];
  }
}
@end

// ----- what Rust calls -----
static void onMain(dispatch_block_t b) { dispatch_async(dispatch_get_main_queue(), b); }
void comms_mac_run(const char *url, const char *home) {
  @autoreleasepool {
    gUrl = @(url); gHome = @(home);
    gApp = [Comms new];
    [NSApplication sharedApplication];
    NSApp.activationPolicy = NSApplicationActivationPolicyRegular;
    NSApp.delegate = gApp;
  }
  [NSApp run];
}
void comms_mac_show(void) { onMain(^{ [gApp show]; }); }
void comms_mac_overlay(bool on) { onMain(^{ [gApp overlayOn:on]; }); }
void comms_mac_overlay_reset(void) { onMain(^{ [gApp overlayReset]; }); }
void comms_mac_notify(const char *title, const char *body) {
  NSString *t = @(title), *b = @(body);
  onMain(^{ [gApp notify:t body:b]; });
}
void comms_mac_quit(void) { onMain(^{ [NSApp terminate:nil]; }); }
// The push-to-talk key: whether a key (or, from 1000, a mouse button) is down right now.
bool comms_mac_down(uint16_t key) {
  if (key >= 1000) return CGEventSourceButtonState(kCGEventSourceStateCombinedSessionState, (CGMouseButton)(key - 1000));
  return CGEventSourceKeyState(kCGEventSourceStateCombinedSessionState, key);
}
#ifdef COMMS_DRIVE
// Tests: runs a piece of JavaScript in the window (or the overlay) and gives back what it returns.
void comms_mac_js(const char *code, bool overlay, void (*said)(const char *)) {
  NSString *c = @(code);
  onMain(^{
    WKWebView *v = overlay ? gApp.overlayView : gApp.view;
    if (!v) { said("{\"error\":\"no window\"}"); return; }
    [v callAsyncJavaScript:c arguments:nil inFrame:nil inContentWorld:WKContentWorld.pageWorld completionHandler:^(id r, NSError *e) {
      NSString *why = e ? (e.userInfo[@"WKJavaScriptExceptionMessage"] ?: e.localizedDescription) : nil;
      NSData *d = [NSJSONSerialization dataWithJSONObject:e ? @{ @"error" : why } : @{ @"value" : r ?: NSNull.null } options:0 error:nil];
      said([[NSString alloc] initWithData:d encoding:NSUTF8StringEncoding].UTF8String);
    }];
  });
}
void comms_mac_go(const char *url, double w, double h) { // another page, and the size of the window
  NSString *u = @(url);
  onMain(^{
    if (w > 0) [gApp.window setContentSize:NSMakeSize(w, h)];
    if (!u.length) return;
    gUrl = u;
    [gApp.view loadRequest:[NSURLRequest requestWithURL:[NSURL URLWithString:u]]];
  });
}
void comms_mac_shot(const char *file, void (*said)(const char *)) {
  NSString *f = @(file);
  onMain(^{
    [gApp.view takeSnapshotWithConfiguration:nil completionHandler:^(NSImage *i, NSError *e) {
      NSData *d = [[NSBitmapImageRep imageRepWithData:i.TIFFRepresentation] representationUsingType:NSBitmapImageFileTypePNG properties:@{}];
      said([d writeToFile:f atomically:YES] ? "{\"value\":true}" : "{\"error\":\"no picture\"}");
    }];
  });
}
void comms_mac_where(double *out) { // the main window's page and the overlay, from the top left of the screen
  dispatch_sync(dispatch_get_main_queue(), ^{
    double top = NSMaxY(NSScreen.screens.firstObject.frame);
    NSRect a = [gApp.window contentRectForFrameRect:gApp.window.frame], b = gApp.overlay ? gApp.overlay.frame : NSZeroRect;
    double v[] = { a.origin.x, top - NSMaxY(a), a.size.width, a.size.height, b.origin.x, top - NSMaxY(b), b.size.width, b.size.height, gApp.window.visible, gApp.overlay.visible, NSApp.active };
    memcpy(out, v, sizeof v);
  });
}
#endif
