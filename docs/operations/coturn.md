# Running coturn for a Lem control plane

The control plane (`lem-control`) does not relay media itself. When a browser and a machine cannot
reach each other directly, both ends relay through a TURN server, and the control plane hands both of
them short-lived credentials for it. This page is for the operator who runs that TURN server. The
template is [`deploy/coturn/turnserver.conf`](../../deploy/coturn/turnserver.conf).

## How the credentials work

- The control plane mints coturn's REST-API credentials (`use-auth-secret`) in
  `POST /v1/connections` only, after the connection's permit, and gives the same ones to the
  browser and the machine:
  - username: `<expiry unix time>:<cid>`, one per connection;
  - credential: base64 of HMAC-SHA1(secret, username).
- coturn and the control plane share one secret: coturn's `static-auth-secret`, and the control
  plane's `turn.secret` or `turn.secret_file` (or `LEM_TURN_SECRET`).
- Lifetime: `turn.ttl`, default `10m`, from `1m` to `1h`.
- Mint limits: 60 per user and 120 per machine per 10 minutes.

The control plane configuration:

```json
"turn": {
  "urls": ["stun:turn.example.org:3478",
           "turn:turn.example.org:3478?transport=udp",
           "turns:turn.example.org:5349?transport=tcp"],
  "secret_file": "/etc/lem/turn-secret",
  "ttl": "10m"
}
```

With no `turn` section, connections asking for `relay` only are refused (`unavailable`), and the
others go direct or fail.

## What a harvested credential can do

Credentials reach the resource frame, and an app's own script shares that origin (ADR-0003 §7). So
assume any credential can be taken and used by someone else until it expires. coturn does not know
the cid, so it cannot tell that the use is not the connection's. The template bounds that use:

| Setting | Template | Why |
|---|---|---|
| `user-quota` | 4 | One username is one connection. Each end allocates once per TURN URL: 2 ends × 2 relay URLs. A harvested credential holds at most 4 relays. Raise it if you list more relay URLs. |
| `total-quota` | 1000 | The whole server's concurrent allocations. Size it for your users. |
| `max-bps` | 1 250 000 B/s per session | About 10 Mbit/s: ample for a terminal and most app UIs, and a ceiling on a stolen session. It is also the ceiling on a relayed transfer: measured in the e2e harness, 100 MB takes about 80 s each way over a forced relay. Raise it (and `bps-capacity`) for users who move large files over relayed connections. |
| `bps-capacity` | set it | The server's total. |
| `denied-peer-ip` | loopback, RFC 1918, CGNAT 100.64/10, link-local (cloud metadata 169.254.169.254), documentation, benchmarking, multicast and reserved ranges; IPv6 loopback, mapped, NAT64, ULA, link-local, multicast | A relay must never reach inward. Without these, a harvested credential is an SSRF pivot into your networks. **Add your own networks.** |
| `no-multicast-peers`, `no-tcp-relay` | on | No multicast; no TCP relaying (RFC 6062) to arbitrary TCP services. WebRTC needs neither. |
| `min-port`, `max-port` | 49160–49999 | A bounded relay range. Open exactly this range in the firewall. |
| `no-cli`, no `web-admin` | on, unset | No management listener. There are no static users, so no `userdb`. |

If both ends may relay through the same server, a peer address is the server's own relay address.
When that address falls in a denied range (a private address behind 1:1 NAT), allow it with
`allowed-peer-ip`.

## TLS

- List a `turns:` URL on port 5349, or on 443 if the host has nothing else there. Browsers on
  restrictive networks often reach only TCP 443.
- `cert` and `pkey` must name a certificate for the host name in the `turns:` URL. Renew it as you
  would any web certificate, then reload coturn.
- The template refuses TLS 1.0 and 1.1 and turns DTLS off.
- `static-auth-secret` sits in the configuration file. Keep it mode 0600, owned by the coturn user.
  Rotate it together with the control plane's secret: credentials minted with the old one stop
  working at the next Refresh.

## Open item: sessions longer than the credential

coturn checks a REST credential's expiry on every authenticated request, Refresh and
CreatePermission included. Permissions are refreshed every 300 s; allocations last 600 s by default.
So a relayed connection is expected to fail some minutes after its credential expires. A terminal
lasts hours.

Nothing renews `ice_servers` yet. The integration run will measure what coturn actually does at
expiry, using a short `turn.ttl` (for example `1m`). The result decides between:

- a renewal message followed by an ICE restart;
- a longer lifetime, which widens the harvest window above.

Until then, keep `turn.ttl` at its default. If relayed sessions must outlive it in your deployment,
raise it, up to `1h`, knowing that this also lengthens what a harvested credential can do.

## Checking it

- `turnutils_uclient -u "$(($(date +%s)+600)):test" -w <credential> turn.example.org` with a
  credential computed from the secret allocates.
- The same with an expired username is refused.
- With `-e` naming a peer in a denied range (`127.0.0.1`, `10.0.0.1`, `169.254.169.254`), the
  permission is refused (`403 Forbidden IP`).
