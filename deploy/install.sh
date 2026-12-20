#!/usr/bin/env bash
# One-command RelayDesk server install for a fresh Linux VPS (Ubuntu/Debian).
#
#   curl -fsSL https://raw.githubusercontent.com/Avikg/teamconnect/main/deploy/install.sh | sudo bash
#
# Optional settings (put them before "bash", e.g. "| sudo DOMAIN=relay.example.com bash"):
#   DOMAIN   your own DNS name pointing at this VPS. Default: <ip>.sslip.io,
#            a free name that always resolves to this server's IP.
#   REPO     git repository to install from.
#   DIR      install folder (default /opt/relaydesk).
#
# Re-running the script updates to the latest code and keeps the existing secret.
set -euo pipefail

REPO="${REPO:-https://github.com/Avikg/teamconnect.git}"
DIR="${DIR:-/opt/relaydesk}"

say() { printf '\n\033[1;36m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" -eq 0 ] || die "run as root (use: curl ... | sudo bash)"

say "Installing prerequisites"
if command -v apt-get >/dev/null; then
  export DEBIAN_FRONTEND=noninteractive
  apt-get update -qq
  apt-get install -y -qq git curl openssl ca-certificates >/dev/null
elif command -v dnf >/dev/null; then
  dnf install -y -q git curl openssl ca-certificates
else
  die "unsupported Linux distribution (need apt-get or dnf)"
fi

if ! command -v docker >/dev/null || ! docker compose version >/dev/null 2>&1; then
  say "Installing Docker (official script from get.docker.com)"
  curl -fsSL https://get.docker.com | sh
fi
systemctl enable --now docker >/dev/null 2>&1 || true

say "Finding this server's public IP"
PUBLIC_IP="$(curl -4 -fsS --max-time 10 https://api.ipify.org || curl -4 -fsS --max-time 10 https://ifconfig.me || true)"
[[ "$PUBLIC_IP" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || die "could not detect the public IPv4 address"
DOMAIN="${DOMAIN:-${PUBLIC_IP//./-}.sslip.io}"
echo "Public IP: $PUBLIC_IP"
echo "Hostname:  $DOMAIN"

say "Getting RelayDesk server code"
if [ -d "$DIR/.git" ]; then
  git -C "$DIR" pull --ff-only
else
  git clone --depth 1 "$REPO" "$DIR"
fi
cd "$DIR/deploy"

if [ -f .env ] && grep -q '^TURN_SECRET=' .env; then
  TURN_SECRET="$(grep '^TURN_SECRET=' .env | cut -d= -f2-)"
else
  TURN_SECRET="$(openssl rand -hex 32)"
fi
umask 077
cat > .env <<EOF
DOMAIN=$DOMAIN
PUBLIC_IP=$PUBLIC_IP
TURN_SECRET=$TURN_SECRET
EOF

if command -v ufw >/dev/null && ufw status | grep -q 'Status: active'; then
  say "Opening firewall ports (ufw)"
  ufw allow 22/tcp >/dev/null
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  ufw allow 3478/tcp >/dev/null
  ufw allow 3478/udp >/dev/null
  ufw allow 49160:49200/udp >/dev/null
elif command -v iptables >/dev/null && iptables -S INPUT 2>/dev/null | grep -q -- '-j REJECT'; then
  # Oracle Cloud (and some other) Ubuntu images block everything but SSH
  # with iptables rules; add ours ahead of the REJECT and keep them on reboot.
  say "Opening firewall ports (iptables)"
  for rule in "-p tcp --dport 80" "-p tcp --dport 443" "-p tcp --dport 3478" \
              "-p udp --dport 3478" "-p udp --dport 49160:49200"; do
    # shellcheck disable=SC2086
    iptables -C INPUT $rule -j ACCEPT 2>/dev/null || iptables -I INPUT 1 $rule -j ACCEPT
  done
  if command -v netfilter-persistent >/dev/null; then
    netfilter-persistent save >/dev/null 2>&1 || true
  elif [ -d /etc/iptables ]; then
    iptables-save > /etc/iptables/rules.v4
  fi
fi

say "Starting RelayDesk server, HTTPS proxy and relay"
docker compose up -d --build

say "Waiting for the HTTPS certificate"
ok=""
for _ in $(seq 1 40); do
  if out="$(curl -fsS --max-time 5 "https://$DOMAIN/" 2>/dev/null)"; then ok="$out"; break; fi
  sleep 3
done

if [ -n "$ok" ]; then
  echo "$ok"
  say "Done. Use this server address in RelayDesk:  wss://$DOMAIN"
else
  echo "The server is running but https://$DOMAIN is not reachable yet."
  echo "Check that your VPS provider's firewall allows: 80/tcp 443/tcp 3478/tcp+udp 49160-49200/udp"
  echo "(Oracle Cloud: Networking > Virtual cloud networks > your VCN > Security Lists > Default > Add Ingress Rules)"
  echo "Logs: cd $DIR/deploy && docker compose logs --tail 50"
  say "Server address (once reachable):  wss://$DOMAIN"
fi
