# Running coturn for a Lem control plane

The control plane (`lem-control`) does not relay media itself. When a browser and a machine cannot
reach each other directly, both ends relay through a TURN server, and the control plane hands both of
them short-lived credentials for it. This page is for the operator who runs that TURN server. The
template is [`deploy/coturn/turnserver.conf`](../../deploy/coturn/turnserver.conf), written for the
coturn that [`deploy/pins.env`](../../deploy/pins.env) pins (4.19.2); the end-to-end harness runs
exactly that image with exactly that template.

## How the credentials work

- The control plane mints coturn's REST-API credentials (`use-auth-secret`) in
  `POST /v1/connections` only, after the connection's permit. The browser gets them; the machine
  gets the same ones for a relay-only connection, and the STUN entries alone otherwise (an `auto`
  connection's browser relay reaches the machine, as TURN permissions are per IP):
  - username: `<expiry unix time>:<h>`, where `h` is one of the user's two **relay handles**
    (ADR-0015 §8.4): for a connection to the user's own machine, the first 16 characters of
    lower-case base32 of HMAC-SHA256(K, user ID), with K = HMAC-SHA256(secret,
    `"lem relay handle v1"`) (ADR-0006 §3.6); for a connection through a share, to what another
    user shared with them, the same with K = HMAC-SHA256(secret, `"lem relay shared handle v1"`).
    The control plane picks it from the connection's authorisation (a share ID it checked),
    never from anything the client says. Each is the same for all of one user's connections of
    its kind while the secret stays the same, and different for every user;
  - credential: base64 of HMAC-SHA1(secret, username).
- coturn counts `user-quota` on the username without its leading timestamp, that is on `h`: two
  quotas per user, one across their own machines' connections and one across their connections
  to what is shared with them. A shared app that harvests its guest's credentials fills the
  guest's shared quota only; the relay to their own machines is untouched.
- `h` does not reveal the user ID (it is keyed with the secret), but it is a stable pseudonym that
  an on-path observer sees in cleartext on UDP 3478; `turns:` hides it.
- coturn and the control plane share one secret: coturn's `static-auth-secret`, and the control
  plane's `turn.secret` or `turn.secret_file` (or `LEM_TURN_SECRET`). Rotating it changes every
  user's handle; coturn's restart, which a rotation needs, resets the quotas anyway.
- Lifetime: `turn.ttl`, default `10m`, from `1m` to `1h`. coturn checks it once, at the first
  allocation (see *Sessions longer than the credential*).
- Mint limits: 60 per user and 120 per machine per 10 minutes.

The control plane configuration:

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

Credentials reach the resource frame, and an app's own script shares that origin (ADR-0003 §7). So
assume any credential can be taken and used by someone else until it expires, together with every
other credential of the same user. The template bounds what they can do together:

| Setting | Template | Why |
|---|---|---|
| `user-quota` | 16 | Allocations per user (per relay handle), relayed connections or not. An end allocates once per `turn:`/`turns:` URL it gathers on. Relay only, each end gathers on the `turn:` URLs over UDP first, and on the `turns:` (and `turn:?transport=tcp`) ones only if UDP gives no relay candidate within 2 s (ADR-0015 §7.7): with the two URLs above a relay-only connection holds **2**, one per end (measured; before 2026-12-12 it held 4 with pion at both ends and 5 with Chromium, which opens two `turns:` allocations; an engine released before the fix still allocates on both, so 3). An end on a network that blocks UDP costs 1 (pion) or 2 (Chromium) over `turns:`, plus, for at most 10 s, an allocation over UDP the relay granted after the 2 s (the PeerConnection given up on stays open that long so that it is released, not left for 600 s). An `auto` one holds the browser's only, on both URLs at once, as the machine gets STUN only (pion 2, Firefox 2 where it trusts the certificate, Chromium up to 3: in the harness it logged none, so its real cost is unmeasured). So 8 relay-only tabs, or 5-8 `auto` ones, at once. An `auto` tab whose machine the browser's relay cannot reach (its UDP blocked) falls back to relay only after 15 s and then costs what a relay-only one does. A hostile app holds at most one handle's 16: its owner's own, or, shared, its guest's shared one, so it can deny relay to that user's own machines or to what is shared with them, never both. |
| `total-quota` | 160 | `user-quota` × the handles active at once (10 here). A person holds at most 2 × `user-quota` (32), on their two handles, so keep it at least 6 × `user-quota` (96), so no single person can deny the rest, and under the relay port range (840). The bundle's entrypoint refuses below 48 or above 840 and, so that a configuration from before still starts, only logs a warning at every start between 48 and 95 (`docker logs lem-turn-coturn-1`). |
| `max-bps` | 625 000 B/s | Per socket and per direction (5 Mbit/s). An allocation sends at most 2 × `max-bps` out, one to the peer and one to the client; one user's 16 at most 20 MB/s out (measured below). A relayed connection crosses two allocations, so it moves at most `max-bps` each way: 100 MiB took about 200 s each way (measured below). |
| no `bps-capacity` | unset | coturn reserves `max-bps` of it per allocation and refuses past it (`486 Allocation Bandwidth Quota Reached`): a second admission limit hidden behind `total-quota`. `total-quota` and `max-bps` already bound the server's rate. |
| `max-allocate-lifetime` | 120 s | How long an allocation lives without a Refresh: what bounds an abandoned one (a killed engine, a crashed browser) from holding its user's quota. coturn caps a request at it only when the request asks for 600 s or more (one asking for nothing counts as 600 s): an Allocate or a Refresh that asks for less than 600 s gets 600 s. So an abandoned allocation holds the quota for 120 s, or for **600 s** after such a request, whatever this is set to (measured below). |
| `denied-peer-ip` | loopback, RFC 1918, CGNAT 100.64/10, link-local (cloud metadata 169.254.169.254), documentation, benchmarking, multicast and reserved ranges; IPv6 loopback, IPv4-compatible (`::1-::ffff:ffff`), mapped, translated (`::ffff:0:0:0/96`), NAT64, documentation (`2001:db8::/32`, `3fff::/20`), SRv6 SIDs (`5f00::/16`), ULA, link-local, multicast | A relay must never reach inward. Without these, a harvested credential is an SSRF pivot into your networks. **Add your own networks.** In a range of your own, use neither `::` nor `0.0.0.0` as either end, and never mix families: coturn reads an all-zero end as no bound on that side, and it sorts every IPv4 address below every IPv6 one, so `::-<IPv6>` matches every IPv4 peer and `10.0.0.0-::1` every address from 10.0.0.0 up (in an `allowed-peer-ip`, it allows them all). The bundle's entrypoint refuses such ranges, a first address above the last, an IPv4-mapped or IPv4-compatible end (`::ffff:a.b.c.d`, `::a.b.c.d`, compared as IPv6: on an IPv4 relay it matches nothing; write it as IPv4), and `0.0.0.0` as its own address. The server's own address is allowed whatever this list says (below). |
| `no-multicast-peers`, `no-tcp-relay` | on | No multicast; no TCP relaying (RFC 6062) to arbitrary TCP services. WebRTC needs neither. |
| `min-port`, `max-port` | 49160–49999 | A bounded relay range. Open exactly this range in the firewall. |
| no `cli`, no `web-admin` | unset | No management listener: in 4.19.2 the telnet CLI is off unless `cli` is set (the old `no-cli` is deprecated and only logs an error). There are no static users, so no `userdb`. With a relay allowance the bundle's entrypoint adds `cli` and a `cli-password` (127.0.0.1:5766), `verbose` and a `log-file` for the relay meter alone, which shares coturn's network namespace ([`deploy.md`](deploy.md), "The relay allowance"; ADR-0006 Appendix C). The CLI can stop coturn and change its quotas: keep its password as you keep the TURN secret. |

When a user's quota is used up, coturn refuses the next allocation with `486 Allocation Quota
Reached`: that end gathers no relay candidate. A connection that can go direct still does; a
relay-only connection fails (the harness sees `connection.error` about 30 s later), and the user's
other connections carry on. The dashboard tries a refused relay-only reconnect once more after 2 s:
after a control-plane restart the old connections' allocations are counted off a second after the
reconnects ask for new ones.

If both ends may relay through the same server, a peer address is the server's own relay address.
coturn never refuses it: it allows `external-ip`'s private part by itself, whatever the denied lines
say, and maps a peer equal to the public part to it; without NAT the address is a public peer. So
no `allowed-peer-ip` is needed for it. The other side of that: a relay client can send UDP to every
listener on the server's own addresses. The bundle's host firewall
([`deploy/host/nftables.nft.template`](../../deploy/host/nftables.nft.template), `output`) drops
coturn's relayed traffic to the host's own addresses except UDP to the relay port range; a server
set up without it needs the same rule. In the bundle, coturn does not run long without those rules.
The check compares three chains: the one loaded, the one the last `provision.sh` installed
(`/etc/lem/nftables.nft`, which `lem-nftables` loads) and the bundle's template. Each file's chain
is loaded into a throwaway network namespace and listed by the host's own nft, so another nft
release's printing does not matter; where that cannot be done it compares the texts and says so.
`lem-selfcheck status` says which comparison it used. nft not installed is reported as such.

- **The loaded chain is neither the template's nor the installed one** (a flushed ruleset, a failed
  load at boot, an edit with `nft`), **or it is the installed one but that is not an earlier Lem
  template's** (an empty chain, a rule the template lacks): `lem-up` refuses to start coturn and stops a running one. The
  self-check (2 minutes after boot, then every 5 minutes) stops coturn whoever started it (Docker's
  restart policy at boot or after a crash, a hand-run restart), warns (the relay's health check goes
  red), and starts it again once the template's rules are loaded, unless the byte stop holds. So
  coturn can run without them until the next self-check. `lem-stack.service` does not run when
  `lem-nftables.service` fails.
- **The installed chain is loaded, but the template differs, and the installed chain is an earlier
  Lem template's** (its rules all the template's, with the output hook and the metadata rule: a new
  bundle extracted, `provision.sh` not yet run, also when the installed file predates the own-host
  rules): the self-check warns,
  "run provision.sh", and neither stops nor starts coturn. `lem-up` refuses to start coturn and
  leaves a running one as it is. coturn then runs on the rules it ran on before the upgrade.
- **The template's chain is loaded, but the installed file differs** (a reboot would load that one):
  everything runs, and the self-check warns.

So editing `/etc/lem/nftables.nft` and loading it (`systemctl reload-or-restart lem-nftables`, or a
reboot) gives: with the output chain left as the template's, nothing (the other chains are not
checked); with only some of the template's output rules kept, the output hook and the metadata rule
among them, a warning, and coturn is neither stopped nor started; anything else in that chain (a
rule added, the chain emptied), a stop. The next `provision.sh` writes the file again and loads it.

Not covered: a table someone marked dormant by hand (`nft add table inet lem_host '{ flags dormant;
}'`) lists the same and reads as loaded; Lem never sets that flag, and a reload clears it.
The relay ports are reserved from the kernel's ephemeral ports
(`net.ipv4.ip_local_reserved_ports`, added to the host's own reservations), so that no other
socket on the host is given one.

Those rules cover only the host's own addresses. A public address of the host's that is neither on
its interface nor `external-ip`'s public part (a second IPv4 address routed to it, or an IPv6
address when the relay host is dual-stack) is not local to the kernel, and coturn does not map it:
a relayed packet to it leaves the host and comes back through the provider's network to whatever
the provider's firewall lets in (UDP 3478: TURN inside TURN). The hosted relay has one static IPv4
address; a host with more should deny the others with `LEM_TURN_DENIED_PEERS`, each as a one-address
range (`198.51.100.7-198.51.100.7`).

## Measured on coturn 4.19.2 (ADR-0006 H1-H6)

In the end-to-end harness (`e2e/probe/probe_relay_test.go`, `e2e/tests/specs/relay.spec.ts`,
`TestTURNExpiry`), with the template's values and production's two URLs (`turn:` on UDP 3478,
`turns:` on TCP 443):

| | Result |
|---|---|
| H1 | A relay-only connection holds **2** allocations, one per end, with pion at both ends and with Chromium (2026-12-12, UDP first; before it 4 with pion at both ends, 2 ends × 2 URLs, and 5 with Chromium). An `auto` connection holds the browser end's only: pion 2, Firefox 1 (on UDP: the harness CA is not trusted for `turns:`), Chromium none logged for tabs that went direct; the machine none. A browser on relay only reaches a machine that has STUN only. One user's relay-only connections at once: **8** (before the fix 4); the next failed cleanly after about 32 s (`connection.error`), the others kept working. With the user at quota, a credential freshly minted for the same user was refused with **486**, while another user was granted all 16 of his. |
| H2 | A connection closed by either end gives its allocations back within one poll (≤ 4 s). A page closed with a relay-only tab gives every allocation back within about 1.5 s: the frame closes its connection on `pagehide`. Without that, Chromium, which deallocates on `close()` but not when a page goes away, kept its allocations for 2-10 min, and the machine its own until ICE gave up (20-30 s). An allocation abandoned without a word (`TestRelayAbandoned`) was closed by coturn 1 min 58 s later if it had had no Refresh, 2 min later if its last Refresh was granted 120 s, and **10 min** later if it was granted 600 s; pion's Refreshes alternate between the two. After a control-plane restart with two relay-only tabs, both reconnected over the relay in all three browsers; Chromium peaked at 14 of 16 while old and new overlapped. |
| H3 | A relayed session outlives its credential: see *Sessions longer than the credential*. |
| H4 | One relay-only connection (`TestApp`, probe to engine): 100 MiB up in 203 s and down in 199 s, **0.52 MB/s** each way (83 % of `max-bps`; direct: 46-51 MB/s). |
| H6 | One user's 16 allocations, offered 40 MB/s in (each socket at 2 × `max-bps`): coturn sent **9.80 MB/s** to the peer and **9.96 MB/s** to the clients, **19.77 MB/s out** in all, 1.24 MB/s per allocation: 16 × 2 × `max-bps`. |

coturn logs one line per allocation (`allocation new`, `allocation refreshed`, `allocation delete`,
`closed (2nd stage)`) and per refusal (`error 486: Allocation Quota Reached`), with the username, so
its log shows which handle holds the quota. Note that `allocation new … lifetime=600` shows the
lifetime before `max-allocate-lifetime` caps it.

## TLS

- The template listens for `turns:` on TCP 443 (`tls-listening-port`), as the hosted service lists
  it on a dedicated instance; browsers on restrictive networks often reach only TCP 443. Binding 443
  as coturn's non-root user needs `net.ipv4.ip_unprivileged_port_start` ≤ 443 (the harness sets it
  on coturn's container) or `CAP_NET_BIND_SERVICE`. Use 5349 if the host has something else on 443.
- A certificate from a private CA works for machines too: the engine's `turns:` client (pion)
  verifies against the system pool only, so the engine puts `LEM_CA_FILE` (or the `ca.pem` of
  `lem install --ca-file`) into its system pool at start (`SSL_CERT_FILE`, unless already set; the
  public roots stay, from the certificate directories). Browsers need the CA in their own store.
- `cert` and `pkey` must name a certificate for the host name in the `turns:` URL. Renew it as you
  would any web certificate, then send coturn SIGUSR2, which reloads it.
- TLS 1.0 and 1.1 and the DTLS listeners are off in coturn since 4.7.0 unless enabled; the template
  enables neither. (The `no-tlsv1`, `no-tlsv1_1` and `no-dtls` options of older templates no longer
  exist: coturn only warns `Bad configuration format` about them. The harness's `TestCoturn` fails
  on that warning, on a deprecated option, and on a version other than the pinned one.)
- TLS 1.2 stays on beside 1.3 (ADR-0006 §4.4, amended 2026-12-03); 1.0 and 1.1 are refused (coturn's
  default, and OpenSSL 3.5's security level: even `tlsv1` does not open them without a lower
  `cipher-list` level; measured). What browsers' TURN-over-TLS clients negotiate is not measured, and
  `turns:` is the only relay path on a network that blocks UDP, so `no-tlsv1_2` waits for that
  measurement: each browser engine (Chromium, Gecko, WebKit) relaying over `turns:` with UDP blocked,
  its TLS version and group read on the server. A client that offers the hybrid negotiates TLS 1.3
  anyway. The key exchange groups are OpenSSL's defaults, which from OpenSSL 3.5 (the pinned image's
  3.5.7) put the post-quantum hybrid X25519MLKEM768 first. Do not set `ec-curve-name`: it makes one
  classical curve the only group, and the hybrid is gone.
- `static-auth-secret` sits in the configuration file. Keep it mode 0600, owned by the coturn user.
  Rotate it together with the control plane's secret, and restart coturn.

## Sessions longer than the credential

coturn checks a REST credential's expiry once per session, at the first authenticated request: it
looks the key up only while the session has none, and keeps it for the Refreshes,
CreatePermissions and ChannelBinds that follow. Measured (H3, `TestTURNExpiry` with 1-minute
credentials): on coturn 4.6.2 and again on 4.19.2, a relayed terminal kept working long past its
credential's expiry; on 4.19.2 it still answered after 13 minutes, across the allocation and
permission Refreshes and a stale nonce (438, at 10 minutes). So no
renewal message or ICE restart is needed, and `turn.ttl` bounds only how long a harvested credential
can **start** an allocation. Re-run the measurement at every coturn bump:

```bash
E2E_CONTROL_CONFIG=control-ttl1m.json LEM_E2E_TURN_MEASURE=13 E2E_PHASES="probe" \
  scripts/e2e.sh -test.run TestTURNExpiry
```

## Checking it

- `turnutils_uclient -u "$(($(date +%s)+600)):test" -w <credential> turn.example.org` with a
  credential computed from the secret allocates.
- The same with an expired username is refused.
- Seventeen allocations for one username suffix (`<any expiry>:test`) at once: the seventeenth is refused
  with 486.
- With `-e` naming a peer in a denied range (`127.0.0.1`, `10.0.0.1`, `169.254.169.254`), the
  permission is refused (`403 Forbidden IP`).
- With `-e 1.1.1.1` (any public address), the permission is granted, and coturn's log has no
  `A peer IP 1.1.1.1 denied` line. A template that refuses it relays only to what an
  `allowed-peer-ip` covers and to its own address.

A relay set up from the template before 2026-12-09 refuses **every** IPv4 peer: its line
`denied-peer-ip=::-::ffff:ffff` matches them all (above), so it relays only to what an
`allowed-peer-ip` covers and to its own address (`external-ip`'s private part, allowed implicitly):
at best another allocation on itself, so a relayed connection works only when both ends relay. Take the current template, or change that line to
`denied-peer-ip=::1-::ffff:ffff`, and restart coturn
([`upgrade.md`](upgrade.md), "The relay's peer list (2026-12-09)").
