# Flutterwave transfer relay

`flutterwave-payout` cannot call `POST /v3/transfers` directly: Flutterwave only
accepts transfer calls from a whitelisted IP, and Supabase Edge Functions have no
fixed egress IP. This relay is the single fixed-IP caller.

It forwards **only**:

- `POST /v3/transfers`
- `GET /v3/transfers/{id}`

Everything else (`/v3/payments`, verify, banks, account resolve, webhook) is not
IP-gated and still calls `api.flutterwave.com` from Supabase.

## Deploy (Debian/Ubuntu VPS, ~$4/month)

1. Point a DNS `A` record (e.g. `flw-relay.example.com`) at the VPS public IP.
2. Install Deno and Caddy:
   `curl -fsSL https://deno.land/install.sh | sh` and the Caddy install guide.
3. Copy `server.ts` to `/opt/flw-relay/server.ts`, and set `RELAY_SECRET` in
   `/etc/flw-relay.env` (`RELAY_SECRET=<long random string>`).
4. systemd unit `/etc/systemd/system/flw-relay.service`:

   ```
   [Unit]
   Description=Flutterwave transfer relay
   After=network-online.target

   [Service]
   ExecStart=/root/.deno/bin/deno run --allow-net --allow-env /opt/flw-relay/server.ts
   EnvironmentFile=/etc/flw-relay.env
   Restart=always
   User=root

   [Install]
   WantedBy=multi-user.target
   ```

5. Copy `Caddyfile` to `/etc/caddy/Caddyfile`, replace the hostname, then
   `systemctl enable --now flw-relay caddy`.
6. Check `curl https://flw-relay.example.com/health` returns `ok`, and that a
   request without `X-Relay-Secret` returns 403.

## Before the first transfer

`flutterwave-payout` refuses to run when `FLW_RELAY_URL` / `FLW_RELAY_SECRET` are
unset (503 `relay_not_configured`) and leaves the payout row `pending`. That is
deliberate: Flutterwave rejects transfer calls from unwhitelisted IPs **even in
test mode**, and Supabase egress addresses are not stable.

Two ways to unblock the sandbox transfer:

1. **Relay (production path).** Deploy this relay, whitelist its IP, set both
   secrets. This is the only acceptable production setup.
2. **Test-mode bypass (sandbox only).** Flutterwave test mode accepts `0.0.0.0` in
   the IP whitelist, which permits any source IP. Use it only long enough to prove
   one sandbox transfer to Access Bank `044` / `0690000030`–`0690000041`, then
   remove it and move to the relay before any live payout.

Note the split: `/v3/payments`, verify, banks and account resolve are **not**
IP-gated, so the checkout half can be proven before the relay exists. Only
`/v3/transfers` (payouts and wallet sweeps) needs the whitelist.

## Wire it up

- Whitelist the VPS public IP in the Flutterwave dashboard (Settings → API).
- Supabase function secrets:
  - `FLW_RELAY_URL=https://flw-relay.example.com` (origin only, no trailing slash)
  - `FLW_RELAY_SECRET=<same value as RELAY_SECRET>`
- Prove one sandbox transfer before pointing production payouts at it.

## Notes

- The relay keeps the Flutterwave secret in the `Authorization` header only; it
  stores and logs nothing.
- It has no business logic: payout amounts and references still come from the
  `payouts` row in Supabase.
