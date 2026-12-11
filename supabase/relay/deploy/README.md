# Relay deployment runbook

Deploy `supabase/relay/server.ts` to a small VPS with a static IPv4. The relay is
the only caller of `POST /v3/transfers`; Supabase Edge Functions have no fixed
egress IP, and Flutterwave refuses transfers from unwhitelisted addresses.

Everything below is copy-paste. Replace:

- `flw-relay.example.com` — the relay hostname (DNS `A` record → VPS IPv4)
- `root@203.0.113.10` — the VPS SSH target

## 0. Prerequisites

- VPS: Debian 12 or Ubuntu 22.04+, 1 vCPU / 512 MB is plenty, **with a static IPv4**.
- DNS `A` record `flw-relay.example.com` → VPS IPv4, propagated
  (`dig +short flw-relay.example.com`).
- Ports 80 and 443 reachable (Caddy needs 80 for the ACME challenge).
- The repo checkout on your machine (`supabase/relay/`).

## 1. Copy the relay to the VPS

From the repo root:

```bash
ssh root@203.0.113.10 'mkdir -p /opt/flw-relay-deploy'
scp -r supabase/relay/* root@203.0.113.10:/opt/flw-relay-deploy/
ssh root@203.0.113.10 'chmod +x /opt/flw-relay-deploy/deploy/install.sh'
```

## 2. Run the installer

```bash
ssh root@203.0.113.10
cd /opt/flw-relay-deploy/deploy
RELAY_DOMAIN=flw-relay.example.com ./install.sh
```

It installs Deno and Caddy, writes `/opt/flw-relay/server.ts`,
`/etc/flw-relay.env` (mode 600, generated `RELAY_SECRET`), the systemd unit and the
Caddyfile, opens 80/443 if `ufw` is active, and starts both services. Re-running it
keeps the existing secret.

It prints three things you need — the **public IPv4**, the health URL, and the
**RELAY_SECRET**. Copy the secret somewhere safe; you need it in step 4.

Manual equivalent, if you prefer not to run a script: steps 2–5 of
`../README.md`.

## 3. Whitelist the VPS IP

Flutterwave Dashboard → Settings → Whitelisted IP Addresses → add the IPv4 printed
by the installer → confirm the OTP. Remove old entries (`102.91.92.124`, the mobile
IP used during testing) so only the VPS can move money.

## 4. Set the two Supabase secrets

Dashboard → Project Settings → Edge Functions → Secrets (the current PATs lack
`edge_functions_secrets_write`, so the CLI path needs a token with that scope):

| Name | Value |
| --- | --- |
| `FLW_RELAY_URL` | `https://flw-relay.example.com` (origin only, no trailing slash) |
| `FLW_RELAY_SECRET` | the `RELAY_SECRET` from step 2 |

CLI alternative, with a suitably scoped token:

```bash
supabase secrets set \
  FLW_RELAY_URL=https://flw-relay.example.com \
  FLW_RELAY_SECRET=<secret> \
  --project-ref hhxpuadernawdgdrdnok
```

Also unset `FLW_ALLOW_DIRECT_TRANSFERS` if it was ever set — with it present,
`flutterwave-payout` can bypass the relay entirely.

## 5. Verify, without moving money

Run from anywhere:

```bash
# TLS + process up
curl -fsS https://flw-relay.example.com/health            # -> ok

# shared secret enforced
curl -s -o /dev/null -w '%{http_code}\n' \
  -X POST https://flw-relay.example.com/v3/transfers       # -> 403

# anything outside the two allowed routes
curl -s -o /dev/null -w '%{http_code}\n' \
  https://flw-relay.example.com/v3/payments                # -> 404

# forwarding works: a read-only transfer lookup through the relay
KEY=$(cat ~/.cache/ts-creds/flw_live)   # live secret key
curl -s -H "X-Relay-Secret: $RELAY_SECRET" -H "Authorization: Bearer $KEY" \
  https://flw-relay.example.com/v3/transfers/120384359 | head -c 300
```

The last call must return the real transfer body (`"status":"success"`, amount
100, PalmPay). If it returns 403, the secret does not match; if it returns 502, the
Deno process is down (`journalctl -u flw-relay -n 50`).

## 6. Prove the payout path

Once §5 passes, the deployed code path is live:

1. `flutterwave-payout` no longer returns `503 relay_not_configured`.
2. Have a seller with a `payment_accounts` bank row request a payout (or insert a
   test `payouts` row and call the function with its id). Expect `pending` then
   `successful` after the webhook, with a `TS-…` reference.
3. Only after one real seller payout succeeds, set `FLW_WALLET_SWEEP_ENABLED=true`
   and run `flutterwave-wallet-sweep` with `{"dryRun": true}` first.

## Operations

```bash
systemctl status flw-relay caddy
journalctl -u flw-relay -n 50 --no-pager
systemctl restart flw-relay
```

The relay logs no request bodies and keeps no state; restarting it is always safe.
Certificate renewal is handled by Caddy automatically.
