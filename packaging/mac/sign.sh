#!/usr/bin/env bash
# sign.sh <app>: with our own certificate, from the keychain "devliquid-sign" on the build Mac
set -euo pipefail
K=$HOME/Library/Keychains/devliquid-sign.keychain-db; security unlock-keychain -p "$(cat ~/.devliquid-sign)" "$K"
ID=$(security find-certificate -c "Devliquid Mac apps" -Z "$K" | sed -n 's/^SHA-1 hash: //p')
codesign --force --deep --timestamp=none --keychain "$K" -s "$ID" "$1"; codesign --verify --deep --strict "$1"
