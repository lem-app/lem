# Running coturn for a Lem control plane

The template is [`deploy/coturn/turnserver.conf`](../../deploy/coturn/turnserver.conf), written for the
coturn that [`deploy/pins.env`](../../deploy/pins.env) pins (4.19.2).

## How the credentials work

- coturn and the control plane share one secret: coturn's `static-auth-secret`, and the control
  plane's `turn.secret` or `turn.secret_file` (or `LEM_TURN_SECRET`).
- Lifetime: `turn.ttl`, default `10m`, from `1m` to `1h`, or to `2m` with a relay allowance
  (`turn.allowance`). The bundle sets `1m`. coturn checks it once, at the first allocation (see
  *Sessions longer than the credential*).

The control plane configuration, without the bundle:

```json
"turn": {
  "urls": ["stun:turn.example.org:3478",
           "turn:turn.example.org:3478?transport=udp",
           "turns:turn.example.org:443?transport=tcp"],
  "secret_file": "/etc/lem/turn-secret",
  "ttl": "10m"
}
```

With no `turn` section, connections asking for `relay` only are refused (`unavailable`), and the
others go direct or fail.

## What one user's credentials can do

Assume any credential can be taken and used by someone else until it expires, together with every
other credential of the same user. The template bounds what they can do together:

| Setting | Template | Why |
|---|---|---|
| `user-quota` | 16 | Allocations per relay handle (a user has three: their own machines, what is shared with them, and what their machines relay to each other). A relay-only connection holds 2, so 8 relay-only tabs at once. An `auto` one holds the browser's alone: 1 where it reaches the relay over UDP, so 16 at once, and up to 3 where it does not. A hostile app holds at most one handle's 16. |
| `total-quota` | 160 | `user-quota` × the handles active at once (10 here). Keep it at least 6 × `user-quota` (96), so no single person can deny the rest, and under the relay port range (840). The bundle's entrypoint refuses below 48 or above 840, and warns at every start between 48 and 95 (`docker logs lem-turn-coturn-1`). |
| `max-bps` | 625 000 B/s | Per socket and per direction (5 Mbit/s). Past it coturn drops packets, the ICE checks that keep a connection too, so each end of a relayed connection sends its data at 500 000 B/s at most, a rate fixed in Lem (`RelayRate`). A higher `max-bps` makes a relayed connection no faster; a lower one brings the drops back. |
| no `bps-capacity` | unset | It would be a second admission limit hidden behind `total-quota`. |
| `max-allocate-lifetime` | 120 s | Bounds how long an abandoned allocation holds its user's quota: 120 s, or **600 s** after a request that asked for less than 600 s, whatever this is set to. |
| `denied-peer-ip` | private, link-local, metadata, documentation, multicast and reserved ranges, IPv4 and IPv6 | A relay must never reach inward: a harvested credential would be an SSRF pivot into your networks. **Add your own networks.** In a range of your own, use neither `::` nor `0.0.0.0` as either end, and never mix families: coturn reads an all-zero end as no bound on that side, and sorts every IPv4 address below every IPv6 one, so `::-<IPv6>` matches every IPv4 peer (in an `allowed-peer-ip`, it allows them all). Write an IPv4-mapped end as IPv4. The bundle's entrypoint refuses such ranges, and coturn does not start: the log names the entry. |
| `no-multicast-peers`, `no-tcp-relay` | on | WebRTC needs neither. |
| `min-port`, `max-port` | 49160–49999 | Open exactly this range in the firewall. |
| no `cli`, no `web-admin` | unset | No management listener. With a relay allowance the bundle's entrypoint adds `cli` and a `cli-password` (127.0.0.1:5766) for the relay meter ([`deploy.md`](deploy.md), "The relay allowance"). The CLI can stop coturn and change its quotas: keep its password as you keep the TURN secret. |

A relay-only connection holds 2 only when the URLs have both kinds, UDP and TCP or TLS, as those above
do: each end then tries UDP first and the others only when UDP gives no relay. URLs of one kind alone
are all tried at once, and each end holds an allocation for every one. With two of them the 4 relayed
lists of agent sessions a user may have at once can fill their 16, and leave their terminals and apps
no relay. List both kinds.

When a user's quota is used up, coturn refuses the next allocation with `486 Allocation Quota
Reached`: that end gathers no relay candidate. A relay-only connection fails, and the user's
other connections carry on.

coturn never refuses its own relay address as a peer, so a relay client can send UDP to every
listener on the server's own addresses. The bundle's host firewall
([`deploy/host/nftables.nft.template`](../../deploy/host/nftables.nft.template), `output`) drops
coturn's relayed traffic to the host's own addresses except UDP to the relay port range; a server
set up without it needs the same rule. `lem-selfcheck status` compares the loaded chain with the one
the last `provision.sh` installed (`/etc/lem/nftables.nft`) and the bundle's template:

- **The loaded chain is neither the installed one nor the template's** (a flushed ruleset, a failed
  load at boot): `lem-up` refuses to start coturn and stops a running one; the self-check stops
  coturn and warns (the relay's health check goes red). `sudo systemctl reload-or-restart
  lem-nftables` loads the installed rules again, and the next self-check starts coturn.
- **The installed chain is loaded but is not an earlier Lem template's** (an empty chain, a rule the
  template lacks): the same stop, and a reload loads the same rules again: run `provision.sh`.
- **A new bundle's template differs from the installed one** (`provision.sh` not yet run): the
  self-check warns "run provision.sh" and leaves coturn as it is; `lem-up` refuses to start coturn.
  Run `provision.sh`.

Those rules cover only the host's own addresses. A public address of the host's that is neither on
its interface nor `external-ip`'s public part (a second IPv4 address routed to it, or an IPv6
address when the relay host is dual-stack) is reachable through the provider's network. Deny each
with `LEM_TURN_DENIED_PEERS`, as a one-address range (`198.51.100.7-198.51.100.7`).

coturn logs one line per allocation (`allocation new`, `allocation refreshed`, `allocation delete`,
`closed (2nd stage)`) and per refusal (`error 486: Allocation Quota Reached`), with the username, so
its log shows which handle holds the quota. Note that `allocation new … lifetime=600` shows the
lifetime before `max-allocate-lifetime` caps it.

## TLS

- The template listens for `turns:` on TCP 443 (`tls-listening-port`): browsers on restrictive
  networks often reach only TCP 443. Binding 443 as coturn's non-root user needs
  `net.ipv4.ip_unprivileged_port_start` ≤ 443 or `CAP_NET_BIND_SERVICE`. Use 5349 if the host has
  something else on 443.
- A certificate from a private CA works for machines (`lem install --ca-file`). Browsers need the CA
  in their own store.
- `cert` and `pkey` must name a certificate for the host name in the `turns:` URL. Renew it as you
  would any web certificate, then send coturn SIGUSR2, which reloads it.
- TLS 1.2 stays on beside 1.3: what browsers' TURN-over-TLS clients negotiate is not measured, and
  `turns:` is the only relay path on a network that blocks UDP. Do not set `ec-curve-name`: it makes
  one classical curve the only group, and the post-quantum hybrid is gone.
- `static-auth-secret` sits in the configuration file. Keep it mode 0600, owned by the coturn user.
  Rotate it together with the control plane's secret ([`deploy.md`](deploy.md), "Rotating the TURN
  secret").

## Sessions longer than the credential

coturn checks a REST credential's expiry once per session, at the first authenticated request.
Measured on 4.19.2 with 1-minute credentials, a relayed terminal still answered after 13 minutes.
So no renewal message or ICE restart is needed, and `turn.ttl` bounds only how long a harvested credential
can **start** an allocation. Re-run the measurement at every coturn bump:

```bash
E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=13 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestTURNExpiry
```

## The patched relay

[`deploy/coturn/Dockerfile`](../../deploy/coturn/Dockerfile) builds the pinned image with
`bandwidth-counters.patch` beside it, two corrections to how `max-bps` is counted. Both of a relay
socket's byte counters are set back each second, where one was not. And that second is counted by a
relay thread's ticks: it was read from the clock, and could last two when the thread began at a
second's edge. `max-bps` limits as before. The end-to-end tests run this image. The bundle runs the
pinned one as it is, until an instance is given this:

```sh
# On the workstation, in a clean checkout:
. deploy/pins.env
docker buildx build --load --platform linux/amd64 --build-arg COTURN_IMAGE="$COTURN_IMAGE" \
  --tag lem-coturn --file deploy/coturn/Dockerfile .
docker save lem-coturn | gzip >/tmp/lem-coturn.tar.gz && sha256sum /tmp/lem-coturn.tar.gz
# On the instance, once the tar is there and its SHA-256 is the same:
gunzip -c /tmp/lem-coturn.tar.gz | sudo docker load
sudo docker image inspect --format '{{.Id}}' lem-coturn     # sha256:...
```

Put that id in the instance's own settings, never in `pins.env`: on the bundle's TURN instance
`COTURN_IMAGE=sha256:...` in `/etc/lem/lem.env`, which goes before `pins.env`, then
`sudo /opt/lem/deploy/bin/lem-up`; for a relay outside the bundle, as staging's is, the image its own
compose file names. coturn restarts, and every relayed tab reconnects once. At every coturn bump,
rebuild this image or take the line out: until then the instance stays on the old coturn, without the
new one's security fixes. To go back, take the line out (or put the pinned image back) and do the same.

## Checking it

- `turnutils_uclient -u "$(($(date +%s)+600)):test" -w <credential> turn.example.org` with a
  credential computed from the secret (`deploy/coturn/turnserver.conf`, its header) allocates.
- The same with an expired username is refused.
- Seventeen allocations for one username suffix (`<any expiry>:test`) at once: the seventeenth is refused
  with 486.
- With `-e` naming a peer in a denied range (`127.0.0.1`, `10.0.0.1`, `169.254.169.254`), the
  permission is refused (`403 Forbidden IP`).
- With `-e 1.1.1.1` (any public address), the permission is granted, and coturn's log has no
  `A peer IP 1.1.1.1 denied` line. A template that refuses it relays only to what an
  `allowed-peer-ip` covers and to its own address.
