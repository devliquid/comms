#!/bin/sh
# Updates the comms host on the DigitalOcean server to the source in this folder:
# builds the server-only program on the Linux build box (ssh buildbox), copies it over (ssh comms),
# restarts the service and checks the version it reports.
# Usage (Git Bash, from the comms folder):  sh scripts/update-host.sh
set -e
cd "$(dirname "$0")/.."
echo "copying the source to the build box..."
tar cf - src ui sdk docs/bot-api.md Cargo.toml Cargo.lock build.rs LICENSE.txt THIRD-PARTY-NOTICES.txt | ssh buildbox 'mkdir -p ~/src/comms && cd ~/src/comms && tar xf -'
echo "building..."
ssh buildbox 'cd ~/src/comms && ~/.cargo/bin/cargo build --release --locked --no-default-features 2>&1 | tail -1 && strip target/release/comms'
want=$(ssh buildbox '~/src/comms/target/release/comms --version')
echo "installing $want..."
ssh buildbox 'cat ~/src/comms/target/release/comms' | ssh comms 'cat > /usr/local/bin/comms.new && chmod 755 /usr/local/bin/comms.new && cp /usr/local/bin/comms /usr/local/bin/comms.old 2>/dev/null; mv /usr/local/bin/comms.new /usr/local/bin/comms && systemctl restart comms'
host=$(ssh comms '. /etc/comms.env; echo $COMMS_HOST')
for i in 1 2 3 4 5 6 7 8 9 10; do
  v=$(curl -s --max-time 5 "https://$host/api/info" | sed -n 's/.*"version":"\([^"]*\)".*/\1/p')
  [ -n "$v" ] && break
  sleep 2
done
echo "https://$host now runs comms $v"
case "$want" in *"$v") ;; *) echo "but the new build is $want: something went wrong (the old one is /usr/local/bin/comms.old)"; exit 1;; esac
