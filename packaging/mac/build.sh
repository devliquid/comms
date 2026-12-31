#!/usr/bin/env bash
# Builds dist/comms-mac.dmg, one file for Intel Macs and Apple chips, and its .sha256 file. Runs on a Mac, outside anybody's home folder.
# Needs Xcode's command line tools, CMake and both Rust targets. Signed with our own certificate: updates are only accepted as long as it is
# always the same one. Apple does not know it, so people allow comms once in the system settings under Privacy & Security.
set -euo pipefail
cd "$(dirname "$0")/../.."
# the speech engine for every Mac that can run this, not just for the one it is built on
export MACOSX_DEPLOYMENT_TARGET=11.3 CMAKE_OSX_DEPLOYMENT_TARGET=11.3 GGML_NATIVE=OFF GGML_AVX2=OFF GGML_FMA=OFF GGML_BMI2=OFF GGML_METAL=OFF
export LIBCLANG_PATH=${LIBCLANG_PATH:-/Library/Developer/CommandLineTools/usr/lib}
for t in x86_64 aarch64; do cargo build --release --locked --target $t-apple-darwin; done
t=$(mktemp -d); trap 'rm -rf "$t"' EXIT; app="$t/comms.app"; mkdir -p "$app/Contents/MacOS" "$app/Contents/Resources"
lipo -create target/{x86_64,aarch64}-apple-darwin/release/comms -output "$app/Contents/MacOS/comms"; lipo -archs "$app/Contents/MacOS/comms"
v=$(sed -n 's/^version = "\(.*\)"/\1/p' Cargo.toml | head -1); sed "s/VERSION/$v/" packaging/mac/Info.plist > "$app/Contents/Info.plist"
cp packaging/mac/comms.icns LICENSE.txt THIRD-PARTY-NOTICES.txt "$app/Contents/Resources/"
if grep -qaF "$HOME" "$app/Contents/MacOS/comms"; then echo "The program contains $HOME. Build in /Users/Shared, with CARGO_HOME there too."; exit 1; fi
bash packaging/mac/sign.sh "$app"; ln -s /Applications "$t/Applications"
mkdir -p dist; rm -f dist/comms-mac.dmg
hdiutil create -quiet -volname comms -fs HFS+ -format UDZO -srcfolder "$t" dist/comms-mac.dmg
cd dist; shasum -a 256 comms-mac.dmg > comms-mac.dmg.sha256; ls -l comms-mac.dmg*
