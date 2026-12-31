#!/usr/bin/env bash
# On the Mac: target/drive/comms, the program with remote control for the tests (see tests/mac-browser.mjs).
set -euo pipefail
cd "$(dirname "$0")/../.."; export MACOSX_DEPLOYMENT_TARGET=11.3 CMAKE_OSX_DEPLOYMENT_TARGET=11.3 GGML_NATIVE=OFF GGML_AVX2=OFF GGML_FMA=OFF GGML_BMI2=OFF GGML_METAL=OFF LIBCLANG_PATH=${LIBCLANG_PATH:-/Library/Developer/CommandLineTools/usr/lib}
cargo test --release --locked --target x86_64-apple-darwin 2>&1 | grep -E "^test result|FAILED|panicked|^error" || true
cargo build --release --locked --features drive --target x86_64-apple-darwin; mkdir -p target/drive; cp target/x86_64-apple-darwin/release/comms target/drive/comms
