#!/usr/bin/env bash
# From the PC: copies the source to the Mac, builds there, and brings the .dmg back.
set -euo pipefail
cd "$(dirname "$0")/../.."; b=/Users/Shared/comms-build
git ls-files -co --exclude-standard -- . ':!mockup' ':!android' ':!dist' | tar c -T - | ssh -q mac "mkdir -p $b/src && cd $b/src && rm -rf src ui tests packaging docs && tar xm && find packaging tests -name '*.sh' -exec perl -pi -e 's/\r\n/\n/' {} +"
ssh -q mac "set -e -o pipefail; export CARGO_HOME=$b/cargo PATH=\$HOME/tools/venv/bin:\$HOME/.cargo/bin:\$PATH; cd $b/src; bash packaging/mac/build.sh 2>&1 | grep -vE '^ +(Compiling|Downloaded|Downloading)' | tail -60"
mkdir -p dist; scp -q "mac:$b/src/dist/comms-mac.dmg*" dist/; ls -l dist/comms-mac.dmg*
