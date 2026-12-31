#!/usr/bin/env bash
# On the Mac, after test-build.sh: comms updates itself from a stand-in releases page. A damaged download and one signed by
# somebody else must be refused; the right one must take its place and open again.
set -uo pipefail
cd "$(dirname "$0")/../.."; S=$PWD; T=$(cd "$(mktemp -d)" && pwd -P); P=47971; V=9.9.9
export MACOSX_DEPLOYMENT_TARGET=11.3 CMAKE_OSX_DEPLOYMENT_TARGET=11.3 GGML_NATIVE=OFF GGML_AVX2=OFF GGML_FMA=OFF GGML_BMI2=OFF GGML_METAL=OFF LIBCLANG_PATH=${LIBCLANG_PATH:-/Library/Developer/CommandLineTools/usr/lib}
mkdir -p "$T/www" "$T/home" "$T/new" "$T/bad"
bundle(){ mkdir -p "$3/comms.app/Contents/MacOS" "$3/comms.app/Contents/Resources"; cp "$1" "$3/comms.app/Contents/MacOS/comms"; cp packaging/mac/comms.icns "$3/comms.app/Contents/Resources/"; sed "s/VERSION/$2/" packaging/mac/Info.plist > "$3/comms.app/Contents/Info.plist"; }
ver(){ plutil -extract CFBundleShortVersionString raw "$T/comms.app/Contents/Info.plist"; }
O=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1)
bundle target/drive/comms "$O" "$T"; bash packaging/mac/sign.sh "$T/comms.app"
# the same program with a higher version number
mkdir -p ../newer; rsync -a --delete --exclude target --exclude dist ./ ../newer/; sed -i '' "s/^version = \"$O\"/version = \"$V\"/" ../newer/Cargo.toml
(cd ../newer && CARGO_TARGET_DIR="$S/target" cargo build --release --offline --features drive --target x86_64-apple-darwin 2>&1 | grep -E "^error|Finished")
bundle target/x86_64-apple-darwin/release/comms $V "$T/new"; bash packaging/mac/sign.sh "$T/new/comms.app"
ditto "$T/new/comms.app" "$T/bad/comms.app"; codesign --force --deep -s - "$T/bad/comms.app" 2>/dev/null
for k in new bad; do hdiutil create -quiet -volname comms -fs HFS+ -format UDZO -srcfolder "$T/$k" "$T/$k.dmg"; done
echo "{\"tag_name\":\"v$V\",\"body\":\"\",\"assets\":[{\"name\":\"comms-mac.dmg\",\"browser_download_url\":\"http://127.0.0.1:$P/comms-mac.dmg\"},{\"name\":\"comms-mac.dmg.sha256\",\"browser_download_url\":\"http://127.0.0.1:$P/comms-mac.dmg.sha256\"}]}" > "$T/www/latest"
feed(){ cp "$1" "$T/www/comms-mac.dmg"; (cd "$T/www"; shasum -a 256 comms-mac.dmg > comms-mac.dmg.sha256); }
(cd "$T/www" && exec python3 -m http.server $P --bind 127.0.0.1 >/dev/null 2>&1) & W=$!
export COMMS_HOME="$T/home" COMMS_UPDATE_API=http://127.0.0.1:$P/latest
"$T/comms.app/Contents/MacOS/comms" >"$T/log" 2>&1 & A=$!
ask(){ rm -f "$T/home/said.json"; echo "$1" > "$T/home/ask.new"; mv "$T/home/ask.new" "$T/home/ask.js"; for i in $(seq 600); do [ -f "$T/home/said.json" ] && { cat "$T/home/said.json"; echo; return; }; sleep 0.1; done; echo "no answer"; }
sleep 6; ask 'window.up = async () => { window.res = ""; const r = await fetch("/local/update", { method: "POST" }); window.res = r.status + " " + await r.text(); }; return location.href'
try(){ ask 'up(); return 1' >/dev/null; for i in $(seq 60); do r=$(ask 'return window.res'); case $r in *'""'*|*null*) sleep 0.5;; *) echo "$r"; return;; esac; kill -0 $A 2>/dev/null || return; done; }
feed "$T/new.dmg"; printf x >> "$T/www/comms-mac.dmg"; r=$(try); echo "     $r"; [ "$(ver)" = "$O" ] && [[ $r == *damaged* ]] && echo "ok   a damaged download is refused" || echo "FAIL damaged download"
feed "$T/bad.dmg"; r=$(try); echo "     $r"; [ "$(ver)" = "$O" ] && [[ $r == *signature* ]] && echo "ok   one signed by somebody else is refused" || echo "FAIL wrong signature"
feed "$T/new.dmg"; ask 'up(); return 1' >/dev/null; for i in $(seq 90); do [ "$(ver 2>/dev/null)" = "$V" ] && break; sleep 1; done; [ "$(ver)" = "$V" ] && echo "ok   replaced itself" || echo "FAIL still $(ver)"
for i in $(seq 40); do kill -0 $A 2>/dev/null || break; sleep 0.5; done; kill -0 $A 2>/dev/null && echo "FAIL the old one is still running" || echo "ok   the old one closed"
N=; for i in $(seq 90); do N=$(pgrep -f "${T#/private}/comms.app/Contents/MacOS/comms" | head -1); [ -n "$N" ] && break; sleep 0.5; done; [ -n "$N" ] && echo "ok   opened again" || echo "FAIL did not open again"
codesign --verify --deep --strict "$T/comms.app" && echo "ok   whole and signed"; ls -A "$T" | grep '^\.comms' && echo "FAIL left something behind"; ls "$T/home" | grep -x update && echo "FAIL left the download behind"
kill $A $N $W 2>/dev/null; sleep 1; case $T in */T/tmp.*) rm -rf "$T";; esac
