# comms

Chat, voice and screen sharing for friends and communities. One small program (about 6.5 MB)
is both the desktop app and a server ("host") that anyone can run. No paid tiers, no ads, no tracking.

**Download:** ready-to-run builds for Windows, Linux, Mac and Android are on the [releases page](https://github.com/devliquid/comms-releases/releases/latest) and on [Free Apps](https://devliquid.github.io/games/#apps). The free public host is `comms.kb3dprints.com`.

**License:** comms is free for everyone. It may be shared for free, but never sold or bundled with anything that is sold. You may fork it, change your fork and build it for yourself, but not hand out programs built from a changed version. The terms are in [LICENSE.txt](LICENSE.txt). The open-source parts it is built with are listed, with their licenses, in [THIRD-PARTY-NOTICES.txt](THIRD-PARTY-NOTICES.txt).

## What it does

| | |
|---|---|
| **Light app** | Rust program. On Windows, the window uses WebView2, which is part of Windows, so no browser ships inside the app. On a Mac it uses the web view that is part of macOS. On Linux it opens an installed Chromium/Chrome/Edge/Brave in app mode (or Firefox). |
| **Free high-quality streaming** | Screen sharing at 720p30 up to 4K60 (1080p60 by default, 8 Mbit/s per viewer). Voice uses Opus at up to 128 kbit/s stereo, and stream sound at up to 192 kbit/s. Media goes directly between people (WebRTC mesh), so the host pays nothing for it. |
| **Big uploads** | 500 MB per file by default (`--max-upload-mb`). Videos can be scrubbed (byte ranges). |
| **End-to-end encryption** | Private conversations (✉) are sealed on the device: ECDH P-256 per account, a fresh AES-256-GCM key per message, wrapped per member with HKDF. Files in conversations are encrypted before upload. Calls are encrypted by WebRTC (DTLS-SRTP) and never pass through the host. Safety numbers let people check that nobody is in between. |
| **Your password stays yours** | PBKDF2 (310 000 rounds) turns the password into two keys. One signs you in. The other seals your encryption key backup, and it never leaves your device. |
| **Self-hosting and federation** | `comms serve` runs a host. People are `name@host`. A conversation can include people on different hosts: hosts hand sealed messages to each other, and the receiving host asks the sending host to confirm each one. The app can be signed in to several hosts at once. |
| **No tracking** | No analytics or third-party requests. The app talks only to the hosts you sign in to, and to GitHub when it checks for updates. |
| **Nested channels and real threads** | Channels nest inside any channel, up to 6 levels deep, and fold away. Category headings group them. A reply can start a thread that stays out of the channel's main flow, or unfold right under its message. |
| **Forums** | Forum channels: every topic is a post with a title, tags and its own replies, sorted by newest activity or newest post and filtered by tag. |
| **Wiki per space** | A Wiki tab with Markdown pages and `[[page]]` links, for rules, guides and FAQs. |
| **Audio controls** | Pick your microphone and speakers. Mic volume goes up to 300%, with noise suppression, echo cancellation, auto gain and a noise gate with a level meter. **For each person in a call:** volume up to 400%, separate stream volume, an optional noise filter, mute-for-me, and their own output device (audio routing). |
| **Voice typing** | A 🎤 button next to every message box: click it, talk, click it again, and your words appear in the box. In the desktop app, Whisper turns speech into text on your own computer (a 140 MB speech model, downloaded once and checksum-checked), so your voice never leaves it. On Android it uses the phone's speech service, preferring on-device recognition. |
| **Messages** | Emoji reactions, replies with a quote that jumps to the original, editing and deleting your own messages, pins, and search across a space or a private conversation (results jump to any message, however old). @mentions suggest names as you type; unread markers and mention counts are kept on the host, so they follow you between devices. Mute a channel, a space or a conversation. All of this also works in end-to-end encrypted conversations, where reactions, edits and pins travel as sealed messages the host can't read. |
| **Writing** | Code blocks with the language found by itself, colours, line numbers and Copy; web code runs in a sealed-off box in the chat. `\|\|spoilers\|\|`, slash commands (`/roll 2d6`, rolled by the host; `/poll`, `/shrug`, `/me`…), polls, and the space's own `:emojis:`. |
| **Search and Saved** | Search filters (from, in, has a file/picture/link/code/poll, before, after, pinned), also typed as `from:ann has:image`. 🔖 saves messages to a personal Saved list. |
| **Webhooks and bots** | Webhooks let printers, Home Assistant, dashboards and GitHub post into a channel. Bots have accounts of their own, sign in with a key and are limited by roles; the host serves a JavaScript bot kit, a guide and example bots at `/sdk/` (see [docs/bot-api.md](docs/bot-api.md)). |
| **Roles and permissions** | Your own roles with a colour and exactly the permissions you tick, in a table of every permission. Each channel can allow or turn off permissions per role (private channels, read-only announcements), and channels inside it follow along. Nobody can hand out a permission they don't have. |
| **People and moderation** | Owner, admins and moderators. Moderators remove messages, pin, kick and ban; admins also manage channels and name moderators. Banned people can't rejoin until unbanned. Your status: online, away (set by itself when you're idle), do not disturb (no sounds or alerts) or invisible, with a short message of your own. |
| **Appearance** | Settings → Appearance: seven looks, your own colours, font, text size, spacing, corner roundness, and your own CSS. Save a look as a file and share it. |
| **3D models in chat** | STL, OBJ and 3MF files open in the chat in a viewer you can turn and zoom, with colours from 3MF files and their size in millimetres; a full-size view too. Works for encrypted files. |
| **Event cards** | Plan game nights and raids from a channel: Going, Maybe or Can't go, a limit on places, the time shown in each person's own time zone, a calendar file, and a reminder 10 minutes before (while comms is open). |
| **Watch together** | In a call, 🎬 starts a shared player for a video from the chat, a link, or everyone's own copy of a file. Play, pause, skipping and speed stay in step for everyone (the host's clock keeps them within a fraction of a second); people who join later land at the same moment. |
| **Servers** | Each space has a Servers tab: live status (players and their names, the map, the version, ping) of Minecraft servers and of every game that answers the Steam server query (Valheim, 7 Days to Die, ARK, Rust, Counter-Strike, Garry's Mod, Project Zomboid, Palworld and more). Any other game can be typed in (then comms checks whether its port answers), and servers that aren't games (a website, a NAS, Home Assistant) can be listed too. Admins get a console for RCON and the 7 Days to Die telnet console. Console passwords stay on the host. A host on the internet only reaches public addresses unless started with `--allow-private-game-servers`; a host run from the app is on a home network and allows them. |
| **Sounds** | Sounds for messages, mentions, people joining or leaving calls, mute and unmute, each with its own switch and a volume. |
| **Push to talk** | Settings → Voice & audio: voice activity (the noise gate) or push to talk on any key or mouse side button. In the Windows and Mac apps the key works even while another window is in front. Calls also get a "Hold to talk" button, which is how it works on phones. |

Space channels can be read by the host, like a forum, so new members can see the history. Private conversations are end-to-end encrypted.

## Running a host

```
comms serve --host chat.example.com --name "Our place"
```

| Option | Env | Default |
|---|---|---|
| `--port` | `PORT` | 8740 |
| `--data` | `COMMS_DATA` | `./comms-data` |
| `--host` (the address people and other hosts use) | `COMMS_HOST`, `RENDER_EXTERNAL_HOSTNAME` | `<lan-ip>:<port>` |
| `--name` | `COMMS_NAME` | comms |
| `--max-upload-mb` | `COMMS_MAX_UPLOAD_MB` | 500 |
| `--no-registration` | `COMMS_NO_REGISTRATION=1` | open |
| `--stun-port` (UDP, built-in STUN; 0 = off) | `COMMS_STUN_PORT` | 3478 |
| `--ice` (extra ICE/TURN servers, JSON) | `COMMS_ICE` | none |
| `--relay-port` (UDP, the relay for bigger calls; 0 = off) | `COMMS_RELAY_PORT` | 3479 (off on Render) |
| `--relay-ip` (the public address of the relay, if the host is behind a router) | `COMMS_RELAY_IP` | the address in `--host` |
| `--relay-from` (calls of this many people go through the relay) | `COMMS_RELAY_FROM` | 5 |
| (Settings → Host usage: who sees it, names separated by commas) | `COMMS_ADMINS` | nobody |
| (the plan's monthly transfer in GB, if DigitalOcean can't tell) | `COMMS_BANDWIDTH_GB` | from the plan |
| (a read-only DigitalOcean key, for what the hosting cost this month) | `COMMS_DO_TOKEN` | none |
| `--files-dir` (where uploads go: another drive, a NAS share) | `COMMS_FILES_DIR` | `<data>/files` |
| S3-compatible bucket for uploads (AWS, Cloudflare R2, Backblaze B2, MinIO...) | `COMMS_S3_ENDPOINT`, `COMMS_S3_BUCKET`, `COMMS_S3_REGION`, `COMMS_S3_KEY`, `COMMS_S3_SECRET`, `COMMS_S3_PUBLIC_URL`, `COMMS_S3_VIRTUAL_HOST=1` | off |
| `--allow-private-game-servers` (game server status for 192.168.x.x and other private addresses) | `COMMS_PRIVATE_GAME_SERVERS=1` | off |

**Own file storage.** With a bucket, uploads go to the bucket (signed, as `comms/<id>`) and downloads are sent there with a signed link that works for an hour (or to `COMMS_S3_PUBLIC_URL` for a public bucket), so files don't use the host's bandwidth. If the bucket can't be reached, the upload is kept on the host instead. Files in end-to-end encrypted conversations stay encrypted in the bucket. The app's Settings → Host a server has the same choices and a test button.

Browsers only allow the microphone and camera on HTTPS pages, and hosts talk to each other over HTTPS. So put a public host behind HTTPS. The desktop app works with plain-HTTP hosts on your own network.

Every host also serves the web client at `/`.

**The relay for bigger calls.** Small calls go straight between the people in them, end-to-end encrypted. With five or more people that gets heavy (each person sends a copy to everyone), so the call moves to the host's relay: each person sends one copy to the host, which passes it on. Relayed sound and video are encrypted on the way, but the host can read them, and the call says so. The relay needs UDP 3479 open, like STUN on 3478. If someone can't reach it, the call goes back to direct connections and the relay rests for ten minutes. On a Podium the relay also drops the sound of listeners.

### Free places to run it

* **Oracle Cloud Always Free (recommended for keeps).** A real Linux VM that is always on, with its disk kept and UDP open for calls. On the VM: `curl -fsSLO <raw url of scripts/install-host.sh> && sudo sh install-host.sh`. It installs the service and Caddy for HTTPS, and uses `<ip>.sslip.io` when you have no domain. In the Oracle console, also allow TCP 80/443 and UDP 3478-3479 in the subnet's security list.
* **Render free (testing).** `render.yaml` is a blueprint for it. The data is wiped on every restart and deploy, the service sleeps after 15 minutes idle, and there is no UDP, so calls use Cloudflare's public STUN to find each other and there is no relay for bigger calls.
* **Your own PC.** In the app: Settings → Host a server. On another network, forward TCP 8740 and UDP 3478-3479 on your router.
* **Docker.** `docker build -t comms .` then `docker run -p 8740:8740 -p 3478-3479:3478-3479/udp -v comms:/data -e COMMS_HOST=... comms`.

## The app

`comms` with no arguments opens the app. Settings live in `%APPDATA%\comms` on Windows, `~/Library/Application Support/comms` on a Mac and `~/.config/comms` on Linux; set `COMMS_HOME` to use another folder. **Icon and shortcuts:** the Windows program carries `packaging/windows/comms.ico` and its version info (added by `build.rs`). The first start makes a desktop shortcut (and a Start menu one on Windows; on Linux the AppImage adds an app-menu entry and `~/Desktop/comms.desktop`). Shortcuts follow the program when it moves; one the user deleted is not made again. Headless runs (`COMMS_HEADLESS`) make none unless `COMMS_SHORTCUT_DIR` says where. **Updates:** Settings → Updates checks `devliquid/comms-releases`. A new build is checked against its SHA-256, swapped in, and the app restarts. If anything fails, the old build is put back.

### Linux

`comms-x86_64.AppImage` (and `comms-aarch64.AppImage`) runs on any distro: make it executable and open it. On first start it adds itself to the app menu. The window is an installed Chromium, Chrome, Edge or Brave in app mode, with its own profile; Firefox or the default browser is the fallback. Closing the window ends comms, unless it is hosting a server. An AppImage updates itself in place. Build every Linux file with `sh packaging/build-linux.sh` on Linux (it needs appimagetool; ARM needs the aarch64 Rust target and gcc-aarch64-linux-gnu).

### Mac

`comms-mac.dmg` holds one app for Intel Macs and Apple chips, for macOS 11.3 and newer. Open it, drag comms into Applications and open it there. Apple doesn't know who we are, so the first time the Mac refuses: open System Settings → Privacy & Security, scroll down, and click **Open Anyway** (on older versions: right-click comms and choose Open). The Mac asks once each for the microphone, the camera and screen recording when you first use them. Closing the window leaves comms in the Dock, so calls and messages keep coming in; Quit ends it. comms updates itself, but only to a build that carries the same signature.

The window is `src/mac.m` (Objective-C, compiled by `build.rs`) with `src/window_mac.rs` beside it. `bash packaging/mac/to-mac.sh` copies the source to the build Mac (`ssh mac`), builds and signs there and brings `dist/comms-mac.dmg` back. The certificate must stay the same, or no installed comms accepts another update. `packaging/mac/test-build.sh` makes a build with remote control, `tests/mac-browser.mjs` lets the tests below run in it instead of Chrome, and `packaging/mac/test-update.sh` tries a real update.

### Android

`android/` is a small Kotlin app around the same client (`ui/` is copied in at build time). It supports chat, files, encrypted conversations, calls (they keep running with the screen off) and watching screen shares. Android's WebView can't capture the screen, so phones don't share theirs. Updates come from `comms-android.apk` on the releases page, after a checksum check. Build it with JDK 21:

```
cd android
./gradlew assembleRelease     # signed with keystore.properties (not in git) -> C:\Users\Devliquid\.android\comms-release.jks
```

That release key must never be lost: Android only accepts updates signed with the same key.

**Building the desktop app** needs CMake and libclang for the speech engine. On Windows, CMake comes with Visual Studio and libclang from `pip install libclang` (point `LIBCLANG_PATH` at its `clang/native` folder). On Linux: `apt install cmake clang libclang-dev`. `cargo build --no-default-features` leaves voice typing out (the Docker host image does this).

## User manual

`docs/manual/manual.html` is the user manual, with pictures in `docs/manual/img`. Retake the pictures with `node docs/manual/shots.mjs target/debug/comms.exe <scratch folder>` (it runs a host with stand-in users and game servers), then print `docs/manual/comms-manual.pdf` with `node docs/manual/make-pdf.mjs` (it puts the version from `Cargo.toml` in it). Upload the PDF with each release as `comms-manual.pdf`; Settings → About links to the latest one.

## Versions

`ui/changes.json` lists what each version changed, newest first; the app shows it in Settings → What's new (and once after each update), with the version at the top of the app. When releasing: bump `Cargo.toml`, set that version's `date` in `ui/changes.json`, print the manual again, and run `node scripts/sync-site-changes.mjs` to put the list on the Free Apps page (then push the games site). A version with no date shows as "not released yet" in the app and is left off the page.

## Tests

```
cargo test
node tests/e2e.mjs target/debug/comms(.exe) <scratch folder>      # two hosts: accounts, channels, threads, wiki, files, E2EE across hosts, calls, STUN
node tests/ui.mjs  target/debug/comms(.exe) <scratch folder>      # the real client in two headless Chrome windows: chat, wiki, E2EE, a live call, 1080p60 screen share
node tests/android.mjs target/debug/comms(.exe) <scratch folder>  # a debug build on an emulator (adb) with Chrome: chat, back key, E2EE, a call in the background, voice typing, phone alerts while comms is in the background
node tests/signin.mjs target/release/comms(.exe) <scratch folder>  # the app keeps its local address, your sign-in and settings across restarts; the sign-in box remembers host, name and (if ticked) password
node tests/social.mjs target/debug/comms(.exe) <scratch folder>  # reactions, replies, edits, mentions and unread counts, mute, roles and bans, pins, search, status, sounds (also in E2EE conversations)
node tests/people.mjs target/debug/comms(.exe) <scratch folder>  # profiles, nicknames, friends, blocking, time-outs, slow mode, filters, invite codes, reports, activity log, two-step sign-in, link previews, phone alerts, voice messages, forwarding, stickers, sound pad, Podium, people limits
node tests/relay.mjs target/debug/comms(.exe) <scratch folder>   # three headless Chrome windows: a call moving to the relay, sound, screen and camera through it, a Podium listener held back, falling back to direct
node tests/look.mjs target/debug/comms(.exe) <scratch folder>    # appearance, 3D models, event cards across time zones, watch together, version and What's new
node tests/storage.mjs target/debug/comms(.exe) <scratch folder> # uploads to another folder and to a stand-in S3 bucket that checks signatures; fallback when it fails
node tests/games.mjs target/debug/comms(.exe) <scratch folder>   # stand-in Minecraft, Steam-query, RCON and telnet servers: status, console, permissions, private addresses, typed games, other servers
node tests/chat.mjs target/debug/comms(.exe) <scratch folder>    # roles and channel permissions, forums, saved, polls and dice, search filters, emojis, webhooks (also GitHub), bots with the kit and the example bots
node tests/invite-popups.mjs target/debug/comms(.exe) <scratch folder>  # friend requests, space invitations: Accept/Join and Decline on the pop-up, its text opens where the invitation waits
node tests/relay-fallback.mjs target/debug/comms(.exe) <scratch folder>  # a two-person call between networks that block direct connections moves to the relay; one that can connect stays direct
node tests/host-usage.mjs target/debug/comms(.exe) <scratch folder>  # Settings → Host usage: only COMMS_ADMINS see it; bandwidth, server, comms's numbers, spending
node tests/overlay.mjs target/debug/comms(.exe) <scratch folder>  # the game overlay: the call's people, who's talking, mute and deafen from its buttons (the app without a window)
node tests/viewer3d.mjs                                          # the 3D viewer's readers without a browser: STL, OBJ, 3MF from slicers (part files, plates, zip64, sliced print files)
node tests/dictation.mjs target/release/comms(.exe) <scratch folder> <speech.wav>  # the app headless: voice typing from a spoken file, push to talk, settings
```

## Known limits (v0.1)

* Calls of five or more people need the host's relay (UDP 3479). Without it (on Render, or with the port closed) calls stay a mesh, which suits about 8 people.
* Calls in conversations reach only the people on the same host. Messages already cross hosts; calls don't yet.
* There is no TURN server built in. On very strict networks (some mobile carriers), add one with `--ice`.
* Federation delivery retries for about 5 minutes. A host that is down longer misses those messages.
* Bots can't join voice calls (so no music bots), start private conversations or make spaces. Roles and channel permissions apply to spaces; private conversations have no roles.
