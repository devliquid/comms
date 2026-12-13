#!/bin/sh
# Installs a comms host on a Linux server (Ubuntu/Debian), e.g. Oracle Cloud's Always Free VM,
# with automatic HTTPS from Caddy and Let's Encrypt.
#
#   sudo sh install-host.sh                    # address: <public-ip>.sslip.io (free, no domain needed)
#   sudo sh install-host.sh chat.example.com   # your own domain (point its DNS at this server first)
#
# Options (environment): COMMS_BIN=/path/to/comms (use this build instead of downloading),
# COMMS_NAME="Our place", NO_CADDY=1 (plain HTTP on port 8740, for testing on a home network).
# Run it again to update. Data lives in /var/lib/comms.
set -eu
[ "$(id -u)" = 0 ] || { echo "run with sudo"; exit 1; }

case "$(uname -m)" in
  x86_64|amd64) ASSET=comms-linux-x64 ;;
  aarch64|arm64) ASSET=comms-linux-arm64 ;;
  *) echo "unsupported CPU: $(uname -m)"; exit 1 ;;
esac

DOMAIN="${1:-}"
if [ -z "$DOMAIN" ] && [ -z "${NO_CADDY:-}" ]; then
  IP=$(curl -fsS https://api.ipify.org || true)
  [ -n "$IP" ] || { echo "could not find this server's public IP; pass a domain"; exit 1; }
  DOMAIN="$(echo "$IP" | tr . -).sslip.io"
fi

echo "== comms binary"
if [ -n "${COMMS_BIN:-}" ]; then
  install -m 755 "$COMMS_BIN" /usr/local/bin/comms
else
  URL="https://github.com/devliquid/comms-releases/releases/latest/download/$ASSET"
  curl -fL "$URL" -o /tmp/comms.new
  curl -fL "$URL.sha256" -o /tmp/comms.sha256
  [ "$(sha256sum /tmp/comms.new | cut -d' ' -f1)" = "$(cut -d' ' -f1 /tmp/comms.sha256)" ] || { echo "checksum mismatch"; exit 1; }
  install -m 755 /tmp/comms.new /usr/local/bin/comms
  rm -f /tmp/comms.new /tmp/comms.sha256
fi

echo "== service"
id comms >/dev/null 2>&1 || useradd --system --home /var/lib/comms --shell /usr/sbin/nologin comms
mkdir -p /var/lib/comms && chown comms:comms /var/lib/comms
HOSTADDR="$DOMAIN"
[ -n "${NO_CADDY:-}" ] && HOSTADDR="${DOMAIN:-$(hostname -I | awk '{print $1}'):8740}"
cat > /etc/systemd/system/comms.service <<EOF
[Unit]
Description=comms host
After=network-online.target
Wants=network-online.target

[Service]
User=comms
ExecStart=/usr/local/bin/comms serve --port 8740 --data /var/lib/comms --host $HOSTADDR --name "${COMMS_NAME:-comms}"
Restart=on-failure
RestartSec=3
NoNewPrivileges=true
ProtectSystem=strict
ReadWritePaths=/var/lib/comms
ProtectHome=true
PrivateTmp=true

[Install]
WantedBy=multi-user.target
EOF
systemctl daemon-reload
systemctl enable comms >/dev/null
systemctl restart comms

open_port() { # $1 = port, $2 = tcp|udp
  if command -v ufw >/dev/null && ufw status | grep -q active; then ufw allow "$1/$2" >/dev/null; fi
  # Oracle's Ubuntu images block everything but SSH in iptables.
  if command -v iptables >/dev/null && ! iptables -C INPUT -p "$2" --dport "$1" -j ACCEPT 2>/dev/null; then
    iptables -I INPUT 1 -p "$2" --dport "$1" -j ACCEPT
  fi
}
open_port 3478 udp
open_port 3479 udp
if [ -n "${NO_CADDY:-}" ]; then
  open_port 8740 tcp
else
  open_port 80 tcp; open_port 443 tcp
  if ! command -v caddy >/dev/null; then
    echo "== Caddy (HTTPS)"
    apt-get update -qq && apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https curl gnupg >/dev/null
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/gpg.key' | gpg --dearmor --yes -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
    curl -1sLf 'https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt' > /etc/apt/sources.list.d/caddy-stable.list
    apt-get update -qq && apt-get install -y -qq caddy >/dev/null
  fi
  cat > /etc/caddy/Caddyfile <<EOF
$DOMAIN {
	request_body {
		max_size 1GB
	}
	reverse_proxy 127.0.0.1:8740
}
EOF
  systemctl reload caddy || systemctl restart caddy
fi
command -v netfilter-persistent >/dev/null && netfilter-persistent save >/dev/null 2>&1 || true

sleep 2
if curl -fs http://127.0.0.1:8740/api/info >/dev/null; then
  echo
  if [ -n "${NO_CADDY:-}" ]; then echo "comms is running: http://$HOSTADDR"; else echo "comms is running: https://$DOMAIN"; fi
  echo "In the app, sign in with host: $HOSTADDR"
  echo "Oracle Cloud: also allow TCP 80, 443 and UDP 3478-3479 in the VM's subnet security list."
else
  echo "comms did not start; see: journalctl -u comms -n 50"; exit 1
fi
