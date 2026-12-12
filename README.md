# comms

Chat, voice and screen sharing for friends and communities. One small program (about 6.5 MB)
is both the desktop app and a server ("host") that anyone can run. No paid tiers, no ads, no tracking.

## What it does

| | |
|---|---|
| **Light app** | Rust program. On Windows, the window uses WebView2, which is part of Windows, so no browser ships inside the app. On Linux it opens an installed Chromium/Chrome/Edge/Brave in app mode (or Firefox). |
| **Free high-quality streaming** | Screen sharing at 720p30 up to 4K60 (1080p60 by default, 8 Mbit/s per viewer). Voice uses Opus at up to 128 kbit/s stereo, and stream sound at up to 192 kbit/s. Media goes directly between people (WebRTC mesh), so the host pays nothing for it. |
| **Big uploads** | 500 MB per file by default (`--max-upload-mb`). Videos can be scrubbed (byte ranges). |
| **End-to-end encryption** | Private conversations (✉) are sealed on the device: ECDH P-256 per account, a fresh AES-256-GCM key per message, wrapped per member with HKDF. Files in conversations are encrypted before upload. Calls are encrypted by WebRTC (DTLS-SRTP) and never pass through the host. Safety numbers let people check that nobody is in between. |
| **Your password stays yours** | PBKDF2 (310 000 rounds) turns the password into two keys. One signs you in. The other seals your encryption key backup, and it never leaves your device. |
| **Self-hosting and federation** | `comms serve` runs a host. People are `name@host`. A conversation can include people on different hosts: hosts hand sealed messages to each other, and the receiving host asks the sending host to confirm each one. The app can be signed in to several hosts at once. |
| **No tracking** | No analytics or third-party requests. The app talks only to the hosts you sign in to, and to GitHub when it checks for updates. |
| **Nested channels and real threads** | Channels nest inside any channel, up to 6 levels deep, and fold away. Category headings group them. A reply can start a thread that stays out of the channel's main flow. |
| **Wiki per space** | A Wiki tab with Markdown pages and `[[page]]` links, for rules, guides and FAQs. |
| **Audio controls** | Pick your microphone and speakers. Mic volume goes up to 300%, with noise suppression, echo cancellation, auto gain and a noise gate with a level meter. **For each person in a call:** volume up to 400%, separate stream volume, an optional noise filter, mute-for-me, and their own output device (audio routing). |
| **Voice typing** | A 🎤 button next to every message box: click it, talk, click it again, and your words appear in the box. In the desktop app, Whisper turns speech into text on your own computer (a 140 MB speech model, downloaded once and checksum-checked), so your voice never leaves it. On Android it uses the phone's speech service, preferring on-device recognition. |
| **Push to talk** | Settings → Voice & audio: voice activity (the noise gate) or push to talk on any key or mouse side button. In the Windows app the key works even while another window is in front. Calls also get a "Hold to talk" button, which is how it works on phones. |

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

Browsers only allow the microphone and camera on HTTPS pages, and hosts talk to each other over HTTPS. So put a public host behind HTTPS. The desktop app works with plain-HTTP hosts on your own network.

Every host also serves the web client at `/`.

### Free places to run it

* **Oracle Cloud Always Free (recommended for keeps).** A real Linux VM that is always on, with its disk kept and UDP open for calls. On the VM: `curl -fsSLO <raw url of scripts/install-host.sh> && sudo sh install-host.sh`. It installs the service and Caddy for HTTPS, and uses `<ip>.sslip.io` when you have no domain. In the Oracle console, also allow TCP 80/443 and UDP 3478 in the subnet's security list.
* **Render free (testing).** `render.yaml` is a blueprint for it. The data is wiped on every restart and deploy, the service sleeps after 15 minutes idle, and there is no UDP, so calls use Cloudflare's public STUN to find each other.
* **Your own PC.** In the app: Settings → Host a server. On another network, forward TCP 8740 and UDP 3478 on your router.
* **Docker.** `docker build -t comms .` then `docker run -p 8740:8740 -p 3478:3478/udp -v comms:/data -e COMMS_HOST=... comms`.

## The app

`comms` with no arguments opens the app. Settings live in `%APPDATA%\comms` on Windows and `~/.config/comms` on Linux; set `COMMS_HOME` to use another folder. **Updates:** Settings → Updates checks `devliquid/comms-releases`. A new build is checked against its SHA-256, swapped in, and the app restarts. If anything fails, the old build is put back.

### Linux

`comms-x86_64.AppImage` (and `comms-aarch64.AppImage`) runs on any distro: make it executable and open it. On first start it adds itself to the app menu. The window is an installed Chromium, Chrome, Edge or Brave in app mode, with its own profile; Firefox or the default browser is the fallback. Closing the window ends comms, unless it is hosting a server. An AppImage updates itself in place. Build every Linux file with `sh packaging/build-linux.sh` on Linux (it needs appimagetool; ARM needs the aarch64 Rust target and gcc-aarch64-linux-gnu).

### Android

`android/` is a small Kotlin app around the same client (`ui/` is copied in at build time). It supports chat, files, encrypted conversations, calls (they keep running with the screen off) and watching screen shares. Android's WebView can't capture the screen, so phones don't share theirs. Updates come from `comms-android.apk` on the releases page, after a checksum check. Build it with JDK 21:

```
cd android
./gradlew assembleRelease     # signed with keystore.properties (not in git) -> C:\Users\Devliquid\.android\comms-release.jks
```

That release key must never be lost: Android only accepts updates signed with the same key.

**Building the desktop app** needs CMake and libclang for the speech engine. On Windows, CMake comes with Visual Studio and libclang from `pip install libclang` (point `LIBCLANG_PATH` at its `clang/native` folder). On Linux: `apt install cmake clang libclang-dev`. `cargo build --no-default-features` leaves voice typing out (the Docker host image does this).

## Tests

```
cargo test
node tests/e2e.mjs target/debug/comms(.exe) <scratch folder>      # two hosts: accounts, channels, threads, wiki, files, E2EE across hosts, calls, STUN
node tests/ui.mjs  target/debug/comms(.exe) <scratch folder>      # the real client in two headless Chrome windows: chat, wiki, E2EE, a live call, 1080p60 screen share
node tests/android.mjs target/debug/comms(.exe) <scratch folder>  # a debug build on an emulator (adb) with Chrome: chat, back key, E2EE, a call in the background, voice typing
node tests/signin.mjs target/release/comms(.exe) <scratch folder>  # the app keeps its local address, your sign-in and settings across restarts; the sign-in box remembers host, name and (if ticked) password
node tests/dictation.mjs target/release/comms(.exe) <scratch folder> <speech.wav>  # the app headless: voice typing from a spoken file, push to talk, settings
```

## Known limits (v0.1)

* Calls are a mesh, so they suit about 8 people. Bigger calls need a relay (SFU), which isn't built yet.
* Calls in conversations reach only the people on the same host. Messages already cross hosts; calls don't yet.
* There is no TURN server built in. On very strict networks (some mobile carriers), add one with `--ice`.
* Federation delivery retries for about 5 minutes. A host that is down longer misses those messages.
