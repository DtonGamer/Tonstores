#!/usr/bin/env bash
#
# Install the Flutterwave transfer relay on a fresh Debian/Ubuntu VPS.
#
# Run as root from this directory (the one containing server.ts, Caddyfile and
# flw-relay.service). Idempotent: re-running updates the files and restarts both
# services, keeping an existing /etc/flw-relay.env (and therefore the secret).
#
#   RELAY_DOMAIN=flw-relay.example.com ./install.sh
#
# Optional: pass an existing secret to avoid regenerating one
#   RELAY_DOMAIN=... RELAY_SECRET=<hex> ./install.sh
#
set -euo pipefail

DOMAIN="${RELAY_DOMAIN:?set RELAY_DOMAIN, e.g. RELAY_DOMAIN=flw-relay.example.com ./install.sh}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

# server.ts and Caddyfile live one level up in the repo; allow either layout.
first_existing() {
  local name="$1"
  if [[ -f "$HERE/$name" ]]; then echo "$HERE/$name";
  elif [[ -f "$HERE/../$name" ]]; then echo "$HERE/../$name";
  else echo "missing $name (looked in $HERE and $HERE/..)" >&2; exit 1; fi
}

SRV="$(first_existing server.ts)"
CADDY="$(first_existing Caddyfile)"
for file in flw-relay.service flw-relay.env.example; do
  [[ -f "$HERE/$file" ]] || { echo "missing $file beside install.sh" >&2; exit 1; }
done

export DEBIAN_FRONTEND=noninteractive
apt-get update -qq
apt-get install -y -qq curl ca-certificates openssl ufw >/dev/null

# --- Deno (paths must match ExecStart in flw-relay.service) -------------------
if ! command -v deno >/dev/null 2>&1; then
  curl -fsSL https://deno.land/install.sh | sh -s -- -y >/dev/null
fi
DENO_BIN="$(command -v deno || echo /root/.deno/bin/deno)"
[[ -x "$DENO_BIN" ]] || { echo "deno install failed" >&2; exit 1; }

# --- Caddy --------------------------------------------------------------------
if ! command -v caddy >/dev/null 2>&1; then
  apt-get install -y -qq debian-keyring debian-archive-keyring apt-transport-https >/dev/null
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/gpg.key \
    | gpg --dearmor -o /usr/share/keyrings/caddy-stable-archive-keyring.gpg
  curl -1sLf https://dl.cloudsmith.io/public/caddy/stable/debian.deb.txt \
    > /etc/apt/sources.list.d/caddy-stable.list
  apt-get update -qq
  apt-get install -y -qq caddy >/dev/null
fi

# --- Relay service ------------------------------------------------------------
install -d -m 0750 /opt/flw-relay
install -m 0644 "$SRV" /opt/flw-relay/server.ts

if [[ -s /etc/flw-relay.env ]]; then
  echo "keeping existing /etc/flw-relay.env (secret unchanged)"
else
  SECRET="${RELAY_SECRET:-$(openssl rand -hex 32)}"
  printf 'RELAY_SECRET=%s\nPORT=8787\n' "$SECRET" > /etc/flw-relay.env
  echo "/etc/flw-relay.env created"
fi
chmod 600 /etc/flw-relay.env

# The unit hard-codes /root/.deno/bin/deno; point the installed copy at whatever
# deno path this host actually uses (the repo file is left untouched).
sed "s#/root/.deno/bin/deno#$DENO_BIN#" "$HERE/flw-relay.service" \
  > /etc/systemd/system/flw-relay.service
chmod 644 /etc/systemd/system/flw-relay.service

# --- Caddy --------------------------------------------------------------------
if [[ -s /etc/caddy/Caddyfile ]]; then
  cp /etc/caddy/Caddyfile "/etc/caddy/Caddyfile.bak.$(date +%s)"
fi
sed "s/flw-relay\.example\.com/${DOMAIN//./\\.}/" "$CADDY" > /etc/caddy/Caddyfile
caddy validate --config /etc/caddy/Caddyfile >/dev/null

# --- Firewall -----------------------------------------------------------------
if ufw status | grep -q "Status: active"; then
  ufw allow 80/tcp >/dev/null
  ufw allow 443/tcp >/dev/null
  echo "ufw: opened 80/tcp and 443/tcp"
fi

systemctl daemon-reload
systemctl enable --now flw-relay >/dev/null
systemctl enable --now caddy >/dev/null
systemctl restart flw-relay caddy

sleep 2
systemctl is-active --quiet flw-relay || { journalctl -u flw-relay -n 30 --no-pager; exit 1; }

IP="$(curl -fsS --max-time 10 https://api.ipify.org || true)"
echo
echo "relay is up"
echo "  public IPv4 : ${IP:-unknown}   <- whitelist THIS in Flutterwave"
echo "  health      : https://$DOMAIN/health"
echo "  secret      : $(grep '^RELAY_SECRET=' /etc/flw-relay.env | cut -d= -f2-)"
echo
echo "Next: whitelist the IP above, then set FLW_RELAY_URL=https://$DOMAIN and"
echo "FLW_RELAY_SECRET=<secret> as Supabase function secrets. See README.md."
