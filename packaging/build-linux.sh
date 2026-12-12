#!/bin/sh
# Builds the Linux release files into dist/ (run on Linux, e.g. the Mint build VM):
#   comms-linux-x64            the plain program (also what `comms serve` hosts use)
#   comms-x86_64.AppImage      the desktop app for any distro
#   comms-linux-arm64          the plain program for ARM servers (Oracle Ampere, Raspberry Pi)
#   comms-aarch64.AppImage     the desktop app for 64-bit ARM
# each with a .sha256 next to it. Needs appimagetool on PATH (or in ~/.local/bin), and for ARM:
# rustup target aarch64-unknown-linux-gnu + gcc-aarch64-linux-gnu.
set -eu
cd "$(dirname "$0")/.."
. "$HOME/.cargo/env" 2>/dev/null || true
PATH="$HOME/.local/bin:$PATH"
mkdir -p dist

appimage() { # $1 = binary, $2 = AppImage arch name
  dir=$(mktemp -d); chmod 755 "$dir"
  mkdir -p "$dir/usr/bin"
  install -m 755 "$1" "$dir/usr/bin/comms"
  cat > "$dir/AppRun" <<'EOF'
#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/usr/bin/comms" "$@"
EOF
  chmod 755 "$dir/AppRun"
  cat > "$dir/comms.desktop" <<'EOF'
[Desktop Entry]
Type=Application
Name=comms
Comment=Chat, voice and screen sharing
Exec=comms
Icon=comms
Terminal=false
Categories=Network;InstantMessaging;Chat;
EOF
  cp ui/icon.svg "$dir/comms.svg"
  cp ui/icon.svg "$dir/.DirIcon"
  ARCH="$2" appimagetool --no-appstream "$dir" "dist/comms-$2.AppImage" >/dev/null 2>&1
  rm -rf "$dir"
}

echo "== x86_64"
cargo build --release --locked
cp target/release/comms dist/comms-linux-x64
appimage target/release/comms x86_64

if rustup target list --installed 2>/dev/null | grep -q aarch64-unknown-linux-gnu && command -v aarch64-linux-gnu-gcc >/dev/null; then
  echo "== aarch64"
  CC_aarch64_unknown_linux_gnu=aarch64-linux-gnu-gcc CXX_aarch64_unknown_linux_gnu=aarch64-linux-gnu-g++ \
    BINDGEN_EXTRA_CLANG_ARGS_aarch64_unknown_linux_gnu="--sysroot=/usr/aarch64-linux-gnu" CARGO_TARGET_AARCH64_UNKNOWN_LINUX_GNU_LINKER=aarch64-linux-gnu-gcc \
    cargo build --release --locked --target aarch64-unknown-linux-gnu
  cp target/aarch64-unknown-linux-gnu/release/comms dist/comms-linux-arm64
  # appimagetool needs the ARM runtime; fetched once into ~/.local/share/appimage-runtime.
  RT="$HOME/.local/share/appimage-runtime/runtime-aarch64"
  if [ ! -f "$RT" ]; then
    mkdir -p "$(dirname "$RT")"
    curl -fsSL https://github.com/AppImage/type2-runtime/releases/download/continuous/runtime-aarch64 -o "$RT"
  fi
  dir=$(mktemp -d); chmod 755 "$dir"; mkdir -p "$dir/usr/bin"
  install -m 755 dist/comms-linux-arm64 "$dir/usr/bin/comms"
  printf '#!/bin/sh\nHERE="$(dirname "$(readlink -f "$0")")"\nexec "$HERE/usr/bin/comms" "$@"\n' > "$dir/AppRun"; chmod 755 "$dir/AppRun"
  printf '[Desktop Entry]\nType=Application\nName=comms\nComment=Chat, voice and screen sharing\nExec=comms\nIcon=comms\nTerminal=false\nCategories=Network;InstantMessaging;Chat;\n' > "$dir/comms.desktop"
  cp ui/icon.svg "$dir/comms.svg"; cp ui/icon.svg "$dir/.DirIcon"
  ARCH=aarch64 appimagetool --no-appstream --runtime-file "$RT" "$dir" dist/comms-aarch64.AppImage >/dev/null 2>&1
  rm -rf "$dir"
else
  echo "(skipping ARM: install the aarch64 Rust target and gcc-aarch64-linux-gnu)"
fi

cd dist
for f in comms-linux-x64 comms-x86_64.AppImage comms-linux-arm64 comms-aarch64.AppImage; do
  [ -f "$f" ] && sha256sum "$f" | sed "s|  .*|  $f|" > "$f.sha256"
done
ls -la
