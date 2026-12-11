# ADR-0006: Deployment: the hosted service and self-hosting

- **Status:** Proposed, revision 5, for owner decision. Revisions 4-5 stage a per-user relay cap in
  §3.6, Appendix C and Q6 (owner, 2026-11-28; review 3). Appendix B: reviews 1-3. Design only.
- **Date:** 2026-11-28 · **Deciders:** project owner, architect thread
- *Amended 2026-12-09:* the hosted frames domain is `lemhosted.app`; `lemhost.app` is retired and
  kept registered (§4, §5).
- **Depends on:** PLAN P7 (gate: "clean self-host with upstream domains blocked") and YAGNI;
  ADR-0001; ADR-0002 §3, §4, §7, §10-§12, Q1, Q6; ADR-0003 §7, §8, §11.2, §12; ADR-0004 §9; ADR-0005
  (proposed, branch `adr/0005-install-release`). ADR-0005 §4.1 defines the release artifacts deployed
  here: `lem-control_V_*.tar.gz` and the signed manifest (ADR-0005 publishes no image, its Q7: R1.31). How they
  are built and signed, and how the engine is installed, is ADR-0005's subject.

Scope: a **closed alpha** for a handful of allowlisted users. Anything that serves only public
sign-up is collected in §11.3.

*Note 2026-12-09:* the hosted service now runs `signup: "open"`, a public alpha; the closed alpha
above is history, and the allowlist stays an option for self-hosters (§7.2). R2.4's refusal page,
which only an allowlist shows, is titled "No access yet" and no longer says "invite-only".

Evidence marks: **[V path:line]** read at trunk `06a6ad8`; **[W n]** a public source read on 2026-11-28
(Appendix A); **[E]** an estimate; **[A]** assumed, each one measured in §10 or listed as work in §11.

## 1. Context

Nothing is deployed; only the e2e harness wires the whole system together. The code fixes these
points for any deployment: **One process, plain HTTP.** `lem-control` runs behind a TLS terminator
that passes `Host` and, with `trust_proxy_headers`, overwrites `X-Real-IP` [V
`cmd/lem-control/main.go:22-26`, `internal/cp/httpx/httpx.go:148-157`]. It routes by Host [V
`internal/cp/server/server.go:235-259`]. **One SQLite file**, in WAL mode with `synchronous(FULL)`
[V `internal/cp/store/store.go:76-79`]. Migrations are forward-only, and an older binary refuses a
newer database (L22). **The hub's live state is in memory**, so a restart loses it [V
`internal/cp/live/hub.go:22-25`]. **Keys.** There is no session key: cookies are stored as hashes.
The permit key is a file, and a different file withdraws the old key and raises every epoch
(L19-L21). **Health and logs.** `/healthz` checks nothing [V `server.go:228-241`]. Request lines are
logged at debug level only [V `main.go:152-162`]. **Sign-up is open**: any authenticated identity
gets a user and a tenant [V `internal/cp/auth/auth.go:474-483`].

A first deployment unblocks what the harness cannot test: Safari and iOS, real NATs and cross-site
partitioning (ADR-0003 B-4, B-6, B-8).

## 2. Decision (summary)

1. **Two small Lightsail instances run the bundle a self-hoster runs.** The CP instance runs nginx,
   `lem-control` and lego; the TURN instance runs coturn and lego. No load balancer, managed edge,
   managed database or container service (§3).
2. **coturn has its own instance.** Co-located, a TURN compromise can become a CP compromise, against
   ADR-0002 §3 and §12. Two instances cost the same as one 2 GB instance (§3.3, Q3).
3. **One CP process**: SQLite and the in-memory hub allow only one (§3.4).
4. **About $16-19 a month** (§3.5). Relay is capped per user in concurrency and rate now, in monthly
   volume before sign-up opens; a server-wide byte stop bounds cost (§3.6). Nothing bounds the CP's
   own egress beyond an alarm and rate limits (§9.3).
5. **coturn 4.19.2** (current; ≥ 4.18.0), and a monthly patch policy for every pinned image (§3.7).
6. **Names and certificates.** `app.lem.gg` is permanent from the first enrollment, `*.u.lem.gg` is
   replaceable, `turn.lem.gg` is the relay. Let's Encrypt: DNS-01 on the CP instance with a Route 53
   key limited to its `_acme-challenge` TXT records; HTTP-01 on the TURN instance, which holds no AWS
   key. CAA pins the ACME accounts. HSTS, never preloaded (§4).
7. **The second domain is not decided.** The suffix stays replaceable; a throwaway lab measures B-4,
   B-6 and B-8 cross-site (§5).
8. **OIDC: neither candidate is proven for step-up.** One sign-in per candidate, measured before
   anything is registered for real, decides; Microsoft if both pass (§7.1, Q2). *Void, superseded by
   ADR-0007 (accepted 2026-11-28): Google and GitHub at launch; re-authentication is a round trip
   whose freshness is Lem's own callback time, so nothing depends on `auth_time`.*
9. **A sign-up allowlist** is checked on every sign-in, held in the database, changed without a
   restart, and in force before DNS is published (§7.2).
10. **A restore** installs a fresh permit key, revokes every session, raises every epoch by 1000 and
    re-applies the removals the owner knows of. There is no off-host audit record by default (§9.1,
    Q11). **No infrastructure-as-code tool** (§10.1).

## 3. Topology

### 3.1 What runs where

```
CP instance   Lightsail 1 GB, static IPv4, Ubuntu LTS, Docker (live-restore)
  nginx        :443 app.lem.gg + *.u.lem.gg; :80 redirect for app.lem.gg only
               → lem-control 127.0.0.1:8082 (plain HTTP, trust_proxy_headers: true)
  lem-control  /var/lib/lem-control (SQLite, permit key); local json-file logs (§9.3)
  lego         host systemd timer, DNS-01; app.lem.gg + *.u.lem.gg
TURN instance Lightsail 512 MB, static IPv4; holds no AWS key
  coturn       network_mode: host; UDP 3478, TLS on TCP 443, UDP 49160-49999; hardened (§3.3)
  lego         host systemd timer, HTTP-01 standalone on :80; turn.lem.gg
Route 53 zone lem.gg (assumed to be in the owner's account: Q1)
```

**Firewalls.** CP: TCP 80 and 443. TURN: TCP 80 (HTTP-01 only), TCP 443, UDP 3478 and 49160-49999.
SSH only from the owner's IPv4 address; Lightsail's IPv4 and IPv6 firewalls are separate and its
Ubuntu default opens 22 to everyone on both [W18], so 22 is closed on IPv6 explicitly. Lightsail's
browser SSH works under a restricted rule only if the rule also allows it [A]; that is the way back
in when the owner's address changes. **The private network is not firewalled.** Lightsail rules do
not apply to traffic between an account's instances in a region [W18], and Lightsail does not filter
egress. So host nftables on the CP instance drop inbound from the private range (except
established), and `lem-control` binds loopback, never `0.0.0.0`. The CP never needs to reach the
TURN instance; they share only a secret. **Secrets reach a host by SSH into 0600 files**, never
through the launch script (user data is readable through instance metadata by local processes [A]).
**coturn's addresses.** The entrypoint derives `external-ip` (no `allowed-peer-ip` is needed: §4.4
as amended) from instance metadata at boot [A], because a rebuilt instance has a new private address.

### 3.2 Why VMs, and why Lightsail

coturn needs UDP, a stable address and a relay port range; SQLite needs a local disk.

| Option | Verdict |
|---|---|
| **Lightsail, one bundle per instance** | **Chosen.** UDP port ranges in the firewall [W1, W18]; static IPv4 and transfer allowance included [W1]; snapshots; the same artifact as a self-host |
| EC2 | Equal technically, and an instance role would replace the static Route 53 key of §4.2. But IPv4 costs $0.005/h [W4] and only 100 GB of egress a month is free [W2], so relayed bytes are billed from the start (Q4). The migration is a snapshot restore plus DNS |
| ECS/Fargate, App Runner, Lambda, EKS, Beanstalk | No relay port range behind a stable address, or no UDP. SQLite on EFS is unsafe under WAL |
| ALB, CloudFront, any managed TLS edge | A TLS terminator is CP-equivalent (ADR-0002 §3). PLAN rules out a public edge |
| RDS | The code is SQLite-only (L22) |

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §2, §16):* "PLAN rules out a public edge" no longer holds: PLAN now allows a public edge only as ADR-0011 bounds it, for publications on `lemhosted.app`. The rejection of a managed TLS edge in front of the CP stands on its other ground (a TLS terminator is CP-equivalent).
*Withdrawn 2026-12-08 with ADR-0011:* PLAN rules out a public edge again, so the row above holds on both grounds.

### 3.3 coturn and the trust model

ADR-0002 §3 counts the TURN path as a signaling-only attacker: one that can drop, delay and observe
(§12). That holds only if coturn shares nothing with the CP. Co-located with host networking, it
does not hold: Docker's default set includes `NET_RAW`, and with host networking a packet socket
sees the host's loopback and bridges. Code execution in coturn **plus root inside the container**
can then capture the plain-HTTP hop between nginx and `lem-control`, which carries every session
cookie and every engine's control channel: a control-channel position, CP-equivalent under ADR-0002
§3. The upstream image runs `turnserver` as `nobody` with only `CAP_NET_BIND_SERVICE` [W17], so
in-container root is needed first, which is easier than an escape. Without `NET_RAW`, coturn can
still reach the CP and forge `X-Real-IP`. An escape from the container reads the permit key, the
database and every TLS key.

coturn is a C daemon on 840+ UDP ports, with 19 CVEs open against 4.6.x (§3.7). **coturn therefore
runs on its own instance** (Q3).

On either instance (R-1), coturn runs as non-root, with `cap_drop: [ALL]` (it binds only ports
above 1024), `read_only`, `no-new-privileges` and the default seccomp profile. It mounts only its own
certificate, key and secret, read-only (stage 2's meter shares its network namespace and reads
its log volume, Appendix C). No container ever gets the Docker socket. Co-located, the CP
would also have to listen on a Unix socket, which needs code.

### 3.4 One CP process

HA would need a shared database **and** a shared hub, because an engine's control socket and a
browser's signaling socket must meet in one process. Neither exists. A restart drops every live
connection's routing, and every open tab reconnects once it is back (§9.2). Losing the instance means a restore (§9.1), with an RPO of 24 h or less and
an RTO of about 30 minutes [E] (Q7).

### 3.5 Cost

| Item | $/month | Basis |
|---|---|---|
| CP instance: 1 GB, 2 vCPU, 40 GB, 2 TB transfer, static IPv4 | 7.00 | [W1] |
| TURN instance: 512 MB, 20 GB, 1 TB transfer, static IPv4 | 5.00 | [W1]; the $7 plan if 512 MB is short [A] |
| CP snapshots, daily, 7 kept (the TURN instance is rebuilt instead) | 1-2 | $0.05/GB-month [W1]; size [E] |
| Route 53 zone, if it already exists (Q1), plus queries | 0.50 + < 0.10 | [W5] |
| HTTPS check on `app.lem.gg`; TCP checks on `turn.lem.gg:443` and on the TURN warning listener (§9.3) | 2.50-4.25 | [W5]; AWS or non-AWS endpoint rate is unclear |
| Alarms, SNS | < 1 | [A] |
| Relayed bytes beyond the allowance | 0 while the stop works | §3.6 |
| **Total** | **≈ 16-19** | |

Co-located on one 2 GB instance (Q3), the cost is the same $12 for the same 3 TB. EC2 comes to about
$19 before egress [W2-W4; E].

### 3.6 Relay: per-user limits now, a monthly allowance before sign-up opens

Owner decision (2026-11-28): each user needs a relay cap. It is **staged**: stage 1 before the first
enrollment (R-1, R-6); stage 2, a monthly allowance per user, specified in Appendix C and built
before sign-up opens beyond the allowlist or any paid tier (R-8). Stage 1 fixes the credential
format for both. coturn 4.19.2 has no byte quota; it keys `user-quota` on the username minus its
numeric timestamp, and checks a REST credential's expiry once per session [W27 `userdb.c:368-397`,
`:687-727`; `ns_turn_server.c:3933`]. The CP minted `<expiry>:<cid>`, per connection, until R-6; it
now mints `<expiry>:<h>` [V `turn.go:135`, `Handle` at `:151`].

**Stage 1.** The username becomes `<expiry>:<h>`: h is the first 16 characters of lower-case base32
of HMAC-SHA256(K, `user_id`), with K = HMAC-SHA256(TURN secret, "lem relay handle v1"). h is stable
per user while the secret is (a rotation restarts coturn, which resets quotas, §6), so the quota
keys on the user across every credential the user's apps could harvest. h hides the user ID, but it
is a stable pseudonym in cleartext on UDP 3478 (`turns:` hides it); Synapse sends the user ID [W29].
h is the **connecting** user's, not the machine owner's: with sharing later, a guest spends the
guest's own quota. (Since ADR-0015 §8.4, a user has two handles, one for their own machines and one,
under the label "lem relay shared handle v1", for every connection through a share, each with its
own quota and monthly allowance: a guest spends the guest's shared quota and allowance.)

**The cap counts open connections, not relayed ones.** coturn counts every allocation a user holds,
and each end of a connection allocates once per relay URL it is given, whatever path ICE then picks
(H1). So the stage-1 changes are about what a connection costs as much as about the number:

- the host gets STUN only unless the connection is relay-only [V `live/browser.go` `hostICE`]: an
  `auto` connection costs the browser's allocations only, and the browser's relay still reaches a
  host behind any NAT, as TURN permissions are per IP; only a host whose UDP is blocked needs relay
  only, where it keeps its TURN entries. **Field report, v0.1.0 (2026-11-30):** a phone on cellular
  to a VM behind NAT failed twice on `auto` and connected at once on relay only. Reproduced with the
  harness's machine c (behind NAT, out of the browser's reach): with its UDP out open, `auto` goes
  through the browser's relay in 8.1-8.4 s (the host's 8 s relay wait); with its UDP blocked (TCP
  out only) `auto` cannot connect (connection.error after 30 s), relay only connects within 0.4 s.
  *Amended 2026-12-09: in production the browser's relay reached no host's public address until the
  template's `::-::ffff:ffff` line was fixed (§3.7): it refused every IPv4 peer, and the harness
  allows its own network, which hid it. The field report's `auto`
  failure is consistent with that defect as well.*
  "The user chooses relay only" is now the dashboard's: an `auto` attempt the host has not reported
  established within 15 s is replaced once by a relay-only one, spending no reconnect
  [V `connection.ts`, 11; `nat.spec.ts`, `TestBehindNAT`]. What an `auto` connection costs is
  unchanged; one that falls back costs what relay only does. The alternative, the host's TURN
  entries on `auto` too, connects such a host in one attempt but makes every `auto` connection cost
  relay only's 4-5 allocations (about 3-4 tabs per user at `user-quota` 16, not about 8): an owner
  decision, not taken;
- the frame closes its connection on `pagehide` [V `lem-frame.js`]: Chromium deallocates on
  `close()` but not when a page goes away with a connection open, which left 2-10 min of residue at
  every reload or tab close (H2); the host then deallocates at once too, on the DTLS close;
- a relay-only reconnect its host refuses is tried once more after 2 s [V `connection.ts`, 10]: after
  a CP restart the old connections' allocations are counted off a second after the new ones are
  asked for (H2).

What a tab costs, with production's two relay URLs (`turn:` and `turns:` on 443, which the harness
now lists too; H1): relay only 4 (pion at both ends), 5 with Chromium, which opens a second `turns:`
allocation (measured); `auto` the browser's only: pion 2 and Firefox 1 measured (Firefox 2 where it
trusts the certificate), Chromium **unmeasured**: the harness logged none for `auto` tabs that went
direct, and up to 3 if it gathers as for relay only. A real-machine measurement is open (Q6).

| Setting | Value | Meaning |
|---|---|---|
| `user-quota` / `total-quota` | 16 / 160 | 4 relay-only tabs per user at once with pion at both ends, 3 in Chromium (5 each, measured); about 8 `auto` tabs with pion (2 each). Chromium's `auto` cost is unmeasured: the harness logged none; up to 3 per tab if it gathers as for relay only, which would be 5 `auto` tabs. No reload residue. `total-quota` = `user-quota` × the users active at once (10 for the hosted alpha); at least 3 × `user-quota`, so one user cannot deny the rest, and under the relay port range (840) |
| `max-bps` | 625,000 B/s (5 Mbit/s) | Per socket and direction [W27 `ns_ioalib_engine_impl.c:990-1050`]: ≤ 4 × `max-bps` per allocation in and out, so ≤ 20 MB/s out per user (H6: 19.8 MB/s). A relayed 100 MiB took 205 s each way (H4) |
| `bps-capacity` | unset | It reserves `max-bps` per allocation and refuses past it: at 125 MB/s a hidden second admission limit of 200 allocations. `total-quota` and `max-bps` already bound the server's rate |
| `no-tcp-relay`, `max-allocate-lifetime` | on; 120 s (H2) | No RFC 6062 relaying. How long an abandoned allocation holds its user's quota: coturn caps a request at 120 s only when it asks for 600 s or more (one asking for nothing counts as 600 s): an Allocate or a Refresh asking for less than 600 s gets 600 s [W27 `ns_turn_msg.c:1494-1510`, `ns_turn_server.c:2147-2150`]. So **up to 600 s** after such a request. A CP restart makes each relayed tab reconnect once (§9.2): with 2 relayed tabs the user's new connections fit only if the old ones' allocations are freed when the dashboard closes them, which H2 measures |

**Per-user worst case** (review relay-stage1-1, from H6: 1.245 MB/s out per allocation, both
directions driven; hours to the 900 GB stop count outbound plus the accepted inbound, about 2 × out):

| `user-quota` | Out per user | Hours for one hostile user to reach the stop | Per day if the stop and the alarms both fail ($0.09/GB out) |
|---|---|---|---|
| 8 | ~10 MB/s | ~12.5 h | ~$78 |
| 12 | ~15 MB/s | ~8.4 h | ~$116 |
| **16** | **~20 MB/s** | **~6.3 h** | **~$155** |
| 24 | ~30 MB/s | ~4.2 h | ~$232 |
| 32 | ~40 MB/s | ~3.1 h | ~$310 |

While the stop works the owner's cost is $0 in every row: the quota changes only how fast one user's
hostile app can turn relay off for everyone for the month. For an allowlisted alpha, 16.

**What stage 1 gives:** per-user concurrency and rate; a hostile app can deny relay only to its own
user. **Not a monthly volume per user:** at 40 MB/s in and out, one user's app can use up the
server's month in about 6.3 h, and relay is off for everyone until the owner acts (`disallow`, then
a coturn restart), as the stop alarm and coturn's log show.

**The byte stop and the alarms** bound cost in both stages. Every 5 minutes the self-check adds the
instance's bytes in and out to a file that survives reboots, per Lightsail month (UTC [A]); at **900
GB** it stops coturn and fails the TURN health check. coturn is also the only STUN server, so only
connections where the two ends reach each other at their own addresses keep working (one network, or
a machine with a public address; `docs/operations/self-host.md`, "Relay and STUN"). Lightsail
counts both directions but bills only outbound overage [W1], so an inbound flood can trip the stop
cheaply (Q6 (c)). Recreating an instance does not reset Lightsail's count [W28], so a rebuilt TURN
instance seeds its file from the console figure. `NetworkOut` alarms and Budgets at $30 back it up.

| [E] | Stage 1 | Stage 2 (Appendix C) |
|---|---|---|
| One user's hostile app | Holds its user's 16 allocations; can use the server's month | Burns its own user's 7 GB in about 6 minutes. A stranger's UDP at the relay ports is charged to no one (§17 R8.18) |
| Relay denied to everyone | 10 users' apps together, or 1 app through the stop | 10 users' apps together (`total-quota`); the meter failing (fail closed, §17); a TURN host or meter compromise. Not a stranger: unauthenticated TCP/TLS traffic feeds no trigger (§17 R8.16). Not one user: the relay-only-mint signal only alerts (R8.3) |
| The stop fails | ~$155 a day per hostile user (20 MB/s out), ~$465 for three, ~$1,550 a day for ten, until the alarms are acted on | $0 while the meter works; else as stage 1 |

**Sign-up abuse.** A per-user cap is worth what an account costs: now the owner's `allow` (§7.2),
so N is the allowlist. Before sign-up opens (§11.3), relay must cost more than an OIDC account: a
pool for new accounts, an allowance after an account age or a verified email, or payment.

**Measurements** on the pinned coturn (H7 at step 8): H1-H6 **gate step 8**, H3 every bump, H8-H10 R-8.

| | Measures | Result, coturn 4.19.2 in the harness (R-6 and review relay-stage1-1, 2026-11-29; `turn:` and `turns:` on 443, as production; `user-quota` 16) |
|---|---|---|
| H1 | Allocations per relayed connection. One user's 2 forced-relay connections work, a 3rd fails cleanly, another user's works. A CP restart with 2 relayed tabs | A relay-only connection holds **4** with pion at both ends (2 ends × 2 URLs); a Chromium relay-only tab 5 (it opens two `turns:` allocations). An `auto` connection holds the browser end's only: pion 2, Firefox 1 (UDP; it cannot trust the harness CA for `turns:`), Chromium none logged for tabs that went direct; the host none (STUN only). A browser on relay only reaches a STUN-only host. One user's relay-only connections at once: **4** (pion), the 5th failed cleanly (`connection.error` after 32 s), the 4 kept working; a credential freshly minted for the user at quota: 486; another user meanwhile got all 16. Across a CP restart, 2 relayed connections kept working, the handle unchanged. Peaks in the final gate's browser lanes: Chromium **14** (its CP-restart spec: 2 relay-only tabs at 5 each, old and new overlapping), Firefox 11, WebKit 8; no 486 and no expiry in any lane. Before (one URL, 8, the host on TURN for every connection): an `auto` connection held 2, the Chromium lane hit 8 and failed. `TestRelayQuotaPerUser` (`SECURE:`), `relay.spec.ts` |
| H2 | Whether a closed tab frees its allocations at once or at expiry, under each `max-allocate-lifetime`. Also: a CP restart with one user's 2 relayed tabs open: does each tab's automatic reconnect get relay (the dashboard closes the old connection first; pion sends a zero-lifetime Refresh on close), or is the second refused until the old allocations expire (§11.2) | Closed by either end: given back within 4 s. **A page closed** with a relay-only tab: every allocation given back within about 1.5 s (spec: 5 s), now that the frame closes its connection on `pagehide`; without it Chromium kept 3 for 2-10 min and the host its own until ICE gave up (20-30 s). Abandoned allocations (one URL, `TestRelayAbandoned`): closed after 1 min 58 s with no Refresh, 2 min after a Refresh granted 120 s, **10 min** after one granted 600 s; pion's Refreshes alternate. **CP restart with 2 relay-only tabs:** the old connections are deallocated at once by both ends (Chromium on `close()` too), but counted off a second later while the reconnects allocate; at 16 both tabs reconnected relayed in all three browsers, with no 486 (Chromium peaked at 14 of 16). At 8 Chromium's second tab was refused and stayed failed; a refused relay-only reconnect is now tried once more after 2 s (`connection.ts`) |
| H3 | Expiry checked only at the first allocation. If at Refresh, relayed sessions fail at `turn.ttl` and renewal blocks relay | Checked only at the first allocation, as on 4.6.2: on 1-minute credentials a relayed terminal still worked after 13 min, across Refreshes and a stale nonce (438) at 10 min (`TestTURNExpiry`) |
| H4 | The throughput of one relayed connection, which sizes the timeouts in the relayed specs | 100 MiB relay-only, probe to engine: 203 s up, 199 s down, **0.52 MB/s** each way (83 % of `max-bps`; direct 46-51 MB/s). About 4 Mbit/s: fine for terminals, slow for bulk |
| H5 | What rotating the secret without a restart ends | Not measured. A rotation changes every handle; allocations made before it keep running under the old ones (key and expiry are checked once), so a user can briefly hold up to twice the quota |
| H6 | One user's harvested credentials: ≤ 16 allocations together, 4 × `max-bps` each, by `turnutils_uclient` both ways | 16 allocations offered 40 MB/s in (2 × `max-bps` per socket, pion clients rather than `turnutils_uclient`): 9.80 MB/s out to the peer, 9.96 MB/s out to the clients, **19.77 MB/s out**, 1.24 MB/s per allocation. `SECURE:` `TestRelayEgressPerUser` (≤ 1.2 × 20 MB/s; 39.77 MB/s without `max-bps`) |
| H7 | Step 8: the byte-stop counter compared with Lightsail's own transfer figure over the same days | Step 8 |
| H8-H10 | Stage 2: the meter against the byte-stop counter (forced-relay 100 MB); overshoot and time to kill (16 hostile allocations, 1 GB allowance, 1,500 B and 64 KB packets); mint to each end's first allocation (sizes `turn.ttl`), `cs` from the meter, final usage at SIGTERM | R-8 |

**What H1 and H2 changed (review relay-stage1-1, accepted).** At 8, with the host on TURN for every
connection and Chromium leaving allocations behind at every page close, the cap counted open
connections at twice the harness's rate in production and failed the gate. Stage 1 therefore takes
the three cost fixes above and `user-quota` 16 (`total-quota` 160). **Follow-ups**, not stage 1: one
relay URL for `auto` (`turns:` only for relay only or a TLS retry); a "relay limit reached" message
for a 486 instead of `connection.error` after about 30 s; relay only after a direct attempt fails
(STUN-only first, as the upstream does; needs a second connection, as Lem never restarts ICE,
Appendix C.1); a coturn pin Dependabot can see (§3.7). The extra engine allocation the review saw on
every engine connection (new, released a second later, new again) was the specs' auto-then-relay-only
switch: the auto connection's host allocation, released when the dashboard closed that connection;
with the host on STUN for `auto` it is gone.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.4, [ADR-0011](0011-publishing-apps.md) §10.2):* a grantee spends the grantee's own allowance, as above; visitors to a publication spend the publisher's separate visitor pool (Appendix C), never the publisher's own.
*Withdrawn in part 2026-12-08 with ADR-0011:* the grantee rule stands; there are no visitors and no visitor pool.

### 3.7 Versions and patching

**coturn 4.19.2.** Debian lists 19 open CVEs against 4.6.1, all fixed in its 4.18.0-1 package
[W19]. Upstream tags 4.18.0 and 4.19.2 exist (4.19.2 is current [W27]); R-6 pins its digest. One,
CVE-2026-27624 ("IPv4-mapped IPv6 bypasses denied-peer-ip ACL", fixed in 4.9.0 [W20]), undermines
the control that keeps a harvested credential from reaching inward. Whether the template's `::ffff:`
deny line mitigates it is unknown. The harness runs 4.19.2 since R-6 [V `deploy/pins.env`]; it
pinned 4.6.2 before.

*Amended 2026-12-09 (branch `fix/relay-ipv4-peers`): **the template refused every IPv4 peer.** Its
line `denied-peer-ip=::-::ffff:ffff` (::/96) matched them all: coturn 4.19.2 reads an all-zero first
address as no lower bound, and sorts every IPv4 address below every IPv6 one [V coturn
`src/client/ns_turn_ioaddr.c` `ioa_addr_in_range`, `addr_less_eq`]. So a relay reached only what an
`allowed-peer-ip` covered and its own address (coturn allows `external-ip`'s private part by itself,
§4.4): a connection relayed only when both ends did. The harness and the
bundle test allow their test network, and allowed beats denied, so neither saw it. The line now
starts at `::1` (coturn refuses `::` itself, `ioa_addr_is_zero`). The bundle test runs the template
with no `allowed-peer-ip`, both families, and plants the removal of each line coturn does not
enforce on its own (`TestRelayPeerPolicy`, `deploy/test/peers.yaml`). That run also answers the
question above for 4.19.2: an IPv4-mapped peer (`::ffff:1.1.1.1`) is refused by the `::ffff:`
line, and with that line removed it is permitted. After review (2026-12-10) the list also denies
`::ffff:0:0:0/96` (IPv4-translated, which coturn does not reduce to IPv4), `3fff::/20`
(documentation) and `5f00::/16` (SRv6 SIDs), each with its plant, and the TCP-relay refusal (442,
`no-tcp-relay`) has one too.*

**One pin file**, `deploy/pins.env`, read by both the harness (`scripts/e2e.sh`) and the bundle
(`docker compose --env-file`), holds the digests of nginx, coturn, lego, the base images and
`lem-control`; so far it holds coturn only (the index digest of `coturn/coturn:4.19.2`), and R-1
moves the rest in. The coturn version is a visible line in it and in release notes. Between 4.6.2
and 4.19.2, 4.7.0 removed `no-tlsv1`, `no-tlsv1_1` and `no-dtls` (TLS 1.0/1.1 and DTLS are now off
unless enabled); coturn only warns about an unknown option, so the probe fails on that warning
(`TestCoturn`) and on a version other than the pinned one. `no-software-attribute` and `no-cli` are
deprecated (the attribute and the CLI are off by default; `no-cli` logs an error) and leave the
template too; no other option it sets changed.

**Patching.** The maintainer bumps every digest monthly, and within 7 days of a CVE in an exposed
component (coturn, nginx, the Go toolchain). Each bump passes `scripts/e2e.sh` before deploy.
Dependabot reads `FROM`/`image:` literals only, so it cannot see coturn's pin (`FROM
${COTURN_IMAGE}` from `deploy/pins.env`): the coturn bump is manual, by editing that line, until a
follow-up makes the pin visible to it; the images still named literally it can bump [A]. OS updates
never patch images. Unattended security updates install
without reboots; Docker runs with `live-restore: true`, so a `docker-ce` upgrade keeps containers
running. The instance reboots in a weekly window when `/var/run/reboot-required` exists (Q7).

## 4. DNS and TLS

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §7.3, §14):* a second zone, `lemhosted.app` (publications), gets its own wildcard certificate by DNS-01, CAA, the IAM policy extended to `_acme-challenge.lemhosted.app`, and its own nginx `server` block with its own rate limits; from ADR-0011's phase 2, nginx `stream` with `ssl_preread` and Caddy for custom domains. The frame domain `lemhost.app` (§5) gets the same treatment as `*.u.lem.gg` when frames move.
*Withdrawn 2026-12-08 with ADR-0011:* none of this is planned for publications: no publication `server` block, `stream` routing or Caddy. The last sentence, on the frame domain, stands.
*Amended 2026-12-09:* `lemhosted.app` is the frame domain instead (§5), with the frames' treatment, not the publications': a wildcard A record, CAA, `_acme-challenge.lemhosted.app` a CNAME into `lem.gg`'s zone, and one certificate with `app.lem.gg`. `lemhost.app`, the frame domain from 2026-12-07, is retired: its wildcard A and `_acme-challenge` CNAME are removed after a renewal cycle, then its CAA, and it stays registered ([`frame-domain.md`](../operations/frame-domain.md)).

### 4.1 Records (zone `lem.gg`)

| Name | Type | Value |
|---|---|---|
| `app.lem.gg`, `*.u.lem.gg` | A (AAAA if dual-stack) | The CP instance; TTL 300 during the alpha |
| `turn.lem.gg` | A | The TURN instance; IPv4 only at first |
| `app.lem.gg`, `u.lem.gg` | CAA | `0 issue "letsencrypt.org;validationmethods=dns-01;accounturi=<account>"`, for the CP's production and staging ACME accounts; at `u.lem.gg`, also `issuewild` for both [W6] |
| `turn.lem.gg` | CAA | The same form, with `validationmethods=http-01` and the TURN instance's accounts |
| `_acme-challenge.{app,u}.lem.gg` | TXT | Written by lego only |

CAA sits on these names, not on the apex, so nothing else on `lem.gg` is affected. CAA values are
additive [W6], so the first issuance can be rehearsed on staging. Drills never run lego (§9.1). MX and
SPF are untouched.

### 4.2 Certificates and HSTS

**Issuance.** The CP issues `app.lem.gg` and `*.u.lem.gg` by DNS-01, the only method for a wildcard
(ADR-0003 §8.1), through lego's Route 53 provider [W8]. The TURN instance issues `turn.lem.gg` by
HTTP-01, with lego standalone on port 80, and holds no AWS credential. coturn therefore never holds a
key that can impersonate the dashboard.

**Renewal.** A host systemd timer runs lego. Only when a certificate has changed does a host script
reload nginx, or send coturn SIGUSR2, which reloads the certificate without dropping sessions [W17
`mainrelay.c:3216`]. Nothing restarts, and lego never gets the Docker socket. Keep
`worker_shutdown_timeout` high, so that reloads leave WebSockets on the old workers. Certificates
renew when a third of their lifetime remains (lego's dynamic renewal or ARI [A]): lifetimes drop to
64 days on 2027-02-10 and to 45 days on 2028-02-16 [W21]. Expiry emails ended on 2025-06-04 [W22],
so §9.3 checks expiry.

**The CP's DNS credential.** Lightsail has no instance roles, so the CP holds the static key of a
dedicated IAM user, in a 0600 file that only lego reads. The policy [W7, W8] allows:
`route53:ChangeResourceRecordSets` on the zone, restricted by `ForAllValues:StringEquals` to the two
`_acme-challenge` names (`…NormalizedRecordNames`), to `TXT` (`…RecordTypes`) and to
`UPSERT`/`DELETE` (`…Actions`); `ListResourceRecordSets` on the zone, `GetChange` and
`ListHostedZonesByName`.

The key cannot touch A, CAA or NS records, and with CAA's `accounturi` it cannot get a certificate
issued without the ACME account key. It is rotated every 90 days. DNS-PERSIST-01 would take it off
the host; its production status and lego support are unconfirmed [W23] (LATER).

**HSTS.** nginx adds `Strict-Transport-Security: max-age=31536000` on `app.lem.gg` and the label
hosts; the CP sends none [V: no occurrence in `internal/`]. There is no `includeSubDomains` on the
apex, and `lem.gg` is never preloaded: that would commit every subdomain to HTTPS for months [W9].

*Amended 2026-12-03 (branch `feat/tls-pq-edge`), after the NSA's advisory of 2 December 2026 [W31],
whose inventory guidance flags every elliptic curve but P-384 and P-521. **Both certificates have
P-384 keys:** lego's `LEGO_KEY_TYPE` is `EC384` (was `EC256`) in both compose files. P-384, not
RSA-3072: the advisory names it, the handshake stays small, and Let's Encrypt issues it from the same
ECDSA hierarchy as P-256. Its one cost: a TLS 1.2 client must list P-384 among its groups to accept
an ECDSA P-384 certificate (OpenSSL refuses the handshake otherwise; measured); every mainstream
stack lists it. lego reads the key type at each issuance and makes a new key each time (no
`--reuse-key`). A changed key type alone re-issues nothing until the certificate is due (lego
compares names and profile only; the bundle test checks it), so a live host switches at its next
renewal, or at once with one `lem-renew --renew-force` (docs/operations/deploy.md). The ACME account
key keeps whatever type it was created with. The certificates and every signature stay classical:
ADR-0009 (proposed) is where post-quantum signatures are decided.*

### 4.3 What the CP requires of the TLS terminator

The terminator is inside the CP's trust boundary (ADR-0002 §3), so it runs on the CP instance. Its
template derives from `e2e/config/nginx.conf.template`.

| Requirement | Why | Harness today |
|---|---|---|
| Pass the full Host, port included: `proxy_set_header Host $http_host` | The CP matches the whole Host, including the label host's port [V `server.go:243`, `:265-279`] | **No.** `$host` drops the port [V `nginx.conf.template:26`, W24]: harmless on 443, broken on any other port |
| Overwrite `X-Real-IP`; set `trust_proxy_headers` only then | Rate limits and enrollment networks [V `httpx.go:148-157`] | Yes |
| Pass `Origin`, `Referer`, `Sec-Fetch-*`, `Service-Worker` and the dashboard's `Cookie` unchanged; never add `Origin` | The Origin and Fetch Metadata rules [V `server.go:322-338`]; L37; L28 | Yes |
| Upgrade WebSockets on `/v1/signaling` and `/v1/engine/control`, with a read timeout well over 90 s | Control sessions last 24 h (ADR-0002 §7.1) | Yes |
| Accept 1 MB of request headers, including a ~700 KB `Cookie`, over HTTP/1.1 and HTTP/2 | ADR-0003 §8.1; the CP accepts 1 MB [V `main.go:94-96`] | **No.** `8 64k` caps a line at 64 KB [V `nginx.conf.template:21`]; O-20 is open |
| Strip `Cookie` on label hosts | ADR-0003 §8.3 | **No** |
| Leave response headers unchanged apart from adding HSTS; no cache; no `X-Frame-Options` | ADR-0003 §9.2-§9.3 | Yes, without HSTS |
| Log access without query strings | `/auth/callback/*` carries the authorization code in its query [V `main.go:152-154`] | No |

*Amended 2026-12-03 (branch `feat/tls-pq-edge`): **key exchange and protocol versions.** The
terminator prefers the post-quantum hybrid X25519MLKEM768 [W31], then P-384, then X25519 and P-256:
`ssl_ecdh_curve X25519MLKEM768/secp384r1/X25519:prime256v1`, in OpenSSL 3.5's tuple syntax (the
pinned nginx image is built with, and runs, OpenSSL 3.5.9; an older OpenSSL refuses the line). What
the server enforces, measured with OpenSSL 3.5.7's `s_client` and Go 1.25 against the pinned image:*

- *TLS 1.3 picks from the first tuple holding a group the client supports, by HelloRetryRequest when
  the client sent no key share for it. A client offering the hybrid gets it, even if its only key
  share was X25519. A classical client that lists P-384 gets P-384, also when its one key share is
  X25519 or P-256 (one extra round trip). A client without P-384 gets X25519 or P-256 by its share.*
- *A plain colon list (`X25519MLKEM768:secp384r1:X25519:prime256v1`) is one tuple in OpenSSL 3.5:
  the client's key share decides within it, so a client sending X25519 and P-384 shares, or an
  X25519 share alone, gets X25519, and P-384 would be a preference in name only
  (`ssl_prefer_server_ciphers on` makes the first case P-384, not the second). The tuples make it
  real. Without the line, OpenSSL 3.5's default list already puts the hybrid first; only the P-384
  step goes. The bundle test plants all three.*
- *Forcing P-384 costs a round trip to clients without the hybrid, which are few now (current
  Chrome, Firefox, Safari and Edge send a hybrid share; so does the engine, Go 1.25); it buys the
  advisory's curve for them. The round trip is paid on every full handshake and on every resumed
  TLS 1.3 one (clients resume with psk_dhe_ke, a fresh key exchange), and so once per connection to each
  per-user label host a browser does not coalesce onto an existing connection. Against a quantum adversary P-384 is no better than X25519: only the
  hybrid helps there.*
- *TLS 1.2 stays (`ssl_protocols TLSv1.2 TLSv1.3`) for one client: the Route 53 HTTPS check of
  `/healthz` (§9.3), whose documentation says the endpoint "must support TLS v1.0, v1.1, or v1.2"
  [W32]. Every other client of this edge negotiates 1.3: browsers, the engine and `lem enroll` (Go,
  TLS 1.2-1.3 by default, nothing pinned), and the TURN host's relay meter (Go). The installer and
  `lem update` fetch from `lem.gg` and GitHub, not this edge; ACME validates the CP by DNS-01. A TLS
  1.2 handshake gets a classical group, the client's choice among the three. Once AWS documents TLS
  1.3 for its checkers, drop 1.2 and turn the bundle test's version check around.*

*This protects the TLS sessions' key exchange against an adversary who records traffic now and
has a quantum computer later. It does not make the certificates or any signature post-quantum
(ADR-0009, proposed), and it does not cover the WebRTC data channel between the browser and the
engine, whose DTLS is negotiated end to end, not by this edge.*

### 4.4 TURN over TLS

From day one the relay offers `stun:` and `turn:` on UDP 3478, and `turns:` on **TCP 443** (free on a
dedicated instance, and the TLS port restrictive networks pass); there is no port 5349. Step 9 records
which path each network takes. The harness lists only UDP `turn:` [V `e2e/config/control.json`]; R-6
adds the TLS path. Both ends may relay through one coturn behind Lightsail's 1:1 NAT. Step 8 first checks whether
hairpinning to the public address works as configured. If `allowed-peer-ip=<private address>` is
needed, it exposes every UDP listener on the host to relay clients, so `ss -ulpn` must first show
only coturn's sockets and loopback-bound ones.

*Amended 2026-12-10 (branch `fix/relay-ipv4-peers`, review of #299): **the paragraph above was
wrong.** No `allowed-peer-ip` is needed, and its condition already holds without one: coturn allows
`external-ip`'s private part as a peer whatever the denied lines say, and maps a peer equal to the
public part to it [V coturn 4.19.2 `src/apps/relay/mainrelay.c` ("Whitelisting external-ip
private part"), `src/client/ns_turn_ioaddr.c` `map_addr_from_public_to_private`]. So both ends relay through one coturn as configured, and every
listener on the TURN host's own addresses (3478, Docker's 9201, anything bound to `0.0.0.0`) was a
relay target for any credential. The host firewall now drops, in `output` for coturn's uid, traffic
to the host's own addresses except UDP from a relay port to a relay port (relay to relay) and except
loopback (the relay meter's CLI) [V `deploy/host/nftables.nft.template`]. The bundle test loads that
template in coturn's namespace and relays to its own private, public and IPv6 address on the STUN,
an arbitrary and the warning port: nothing arrives, relay to relay delivers, and with the rules
removed all three arrive (`TestRelayOwnHost`). The relay range in the rules is checked against
`min-port`/`max-port`. The entrypoint now refuses `0.0.0.0` as either own address and any range
coturn would read as unbounded (an all-zero end, mixed families, first above last).
Since that protection rests on the table being loaded, the TURN host compares three `inet
lem_host output` chains: the loaded one, the one the last `provision.sh` installed
(`/etc/lem/nftables.nft`) and the bundle's template, each file's loaded into a throwaway network
namespace and listed by the host's own nft (a text comparison, said as such, where that cannot be
done). Loaded neither the template's nor the installed one (a flush, a failed load, a hand edit):
`lem-up` refuses to start coturn and stops a running one, and `lem-selfcheck` stops coturn whoever
started it (the firewall stop, distinct from the byte stop, so neither lifts the other), warns (the
relay's health check goes red), and starts it again once the template's chain is loaded. Loaded the
installed one, an earlier Lem template's (an upgrade before `provision.sh`; any other installed
chain is a stop): the self-check only
warns, and `lem-up` refuses but leaves a running coturn alone, so an upgrade does not stop the relay
part-way. Nothing starts coturn on rules other than the template's. coturn can still run without the
rules until the next self-check (2 minutes after boot, then every 5 minutes): Docker's restart
policy starts it at boot and after a crash. `lem-stack.service` requires `lem-nftables.service`, and
`provision.sh` reloads the firewall rather than restarting it, so that it does not restart the stack.
The bundle test plants a flushed ruleset, a pre-amendment one (installed and not), an accept before
the drops, a chain without its hook, the same rules printed otherwise and a failed start, runs the
real `unshare -n` path, and removes each check, stop and lift. `provision.sh` reserves the relay
ports from the kernel's ephemeral ports (`net.ipv4.ip_local_reserved_ports`, merged with the
host's own), and the entrypoint refuses IPv4-mapped and IPv4-compatible range ends.*

*Amended 2026-12-03 (branch `feat/tls-pq-edge`): **`turns:` keeps TLS 1.2 and 1.3**; 1.0 and 1.1
are refused (coturn's default and OpenSSL 3.5's security level; measured). Dropping 1.2 would buy
nothing post-quantum (a client that offers the hybrid negotiates 1.3 and cannot be pushed lower), and
what browsers' TURN-over-TLS clients negotiate is not measured: only the engine's pion client (Go
1.25's defaults, TLS 1.3 with the hybrid) is exercised, and `turns:` is the only relay path on a
network that blocks UDP. Dropping 1.2 there is deferred until it is measured: each browser engine
(Chromium, Gecko, WebKit) relaying over `turns:` with UDP blocked, its TLS version and group read on
the server. The Route 53 check of `turn.lem.gg:443` is plain TCP. coturn's image links Debian trixie's
OpenSSL 3.5.7, whose default group list puts X25519MLKEM768 first, so a client offering the hybrid
gets it (the engine does). coturn cannot set an order beyond that: `ec-curve-name` takes one classical
curve and makes it the only group (the hybrid included, measured), and an `OPENSSL_CONF` `Groups` line
does not reach coturn's TLS context (measured). So a classical client gets the group of its key share
(X25519 for most), not P-384; browsers' TURN-over-TLS may well be one, since libwebrtc does not enable
the hybrid there (not measured). What `turns:` protects is the TURN exchange itself (credentials, peer
addresses); the relayed media and data are DTLS, end to end.*

## 5. The second registrable domain

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §7.4, §14 item 3):* decided: **`lemhost.app`**, already owned. §5.3's measurement still decides when frames move, and the move gates app sharing (ADR-0010 phase 1b). Publications go on a different domain, `lemhosted.app`, never on this one ([ADR-0011](0011-publishing-apps.md) §7.1).

*Status 2026-12-06 ([ADR-0013](0013-sharing-apps.md) §14 PR 1):* the move is implemented as configuration (`LEM_ORIGIN_SUFFIX`, [`frame-domain.md`](../operations/frame-domain.md)) and the harness runs cross-site by default; production's move is **pending**. The bundle issues one certificate for both domains, the frames' `_acme-challenge` a
CNAME into the dashboard's zone (`LEM_ORIGIN_ACME_CNAME`, a name of the shape `<label>.acme.<zone>`
kept for it), so lego's key never writes the frames' zone. While `lem.env`'s names differ from those
the running nginx serves, `lem-renew` issues nothing unless run by hand with `--move`, and it
reloads nginx only onto a certificate that covers the names nginx serves.

*Amended 2026-12-09:* production's frames moved to `lemhost.app` on 2026-12-07 and, with own tabs
([ADR-0014](0014-resources-in-their-own-tab.md)), to **`lemhosted.app`** on 2026-12-09, by the same
runbook; publishing's withdrawal (2026-12-08, which also withdraws the 2026-12-04 note's last
sentence) freed that domain. The hosted service's second
registrable domain is `lemhosted.app`. `lemhost.app` is retired: it serves nothing and stays
registered, because browsers still hold data for its origins that sign-out cannot clear
([ADR-0003](0003-browser-origins-domains-and-runtime-isolation.md) §8.2).

### 5.1 What it buys

From ADR-0003 §8.2, building on §7 and §8.1. With app frames cross-site to the dashboard: the
session cookie is not sent on requests that apps make; an app's `Domain=` cookies can neither reach
the dashboard nor evict `__Host-lem_session`; desktop Chromium and Firefox put apps in separate
processes; an app's `about:blank` popup lands in an empty partition.

The cost is that every resource frame becomes third-party. If B-4 (a worker in a cross-site frame),
B-6 (persistence and ITP) or B-8 (private and strict modes, Brave) fails on a supported engine, apps
break there.

### 5.2 What is fixed now, and what stays replaceable

**`cp_origin` (`https://app.lem.gg`) is permanent from the first enrollment.** It is signed into
`M_confirm`, `M_auth`, `M_host` and every permit's `iss`, and stored in each engine's
`enrollment.json` (ADR-0002 §3, §5). Both answers to the domain question keep it.

**The suffix can change without touching an engine.** Engines get it in `hello_ack` and do not persist
it (ADR-0002 notes N.1), and the label `core` excludes it (ADR-0003 §3). Nothing bookmarkable lives
on a label host: at top level it returns the refusal page (ADR-0003 §6.1), and dashboard routes name
IDs, not hosts [V `web/dashboard/src/App.tsx:147-151`]. A move therefore costs app storage only.
Every app frame starts empty, and the old data is inert, because `lem.origins.v1` records
`{user_id, core}` and not hosts.

The move stays cheap because the suffix has its own certificate, only configuration names
`u.lem.gg`, `lem.gg` is neither preloaded nor on the PSL, and alpha users are told that app data may
be reset once.

### 5.3 The measurement that decides

A **throwaway lab instance**, never production, runs its own bundle: `cp_origin`
`https://lab.lem.gg`, suffix `u.<candidate domain>`, its own coturn and one test machine. It costs
cents a day, is deleted afterwards, and doubles as the real self-host of §8.2.

On it, run B-1, B-4, B-6, B-8 and B-9 in profile S (production) and profile X (lab), on these
browsers: Safari on macOS; Safari and one other browser on iOS; Chrome with third-party cookies
blocked; Firefox Strict; Brave.

The results decide as follows: X passes wherever S does: move the suffix before sign-up opens. X
fails where S passes on a supported engine: stay on `*.u.lem.gg`, and publish ADR-0003 §7/§8.1's
same-site residuals as accepted. Mixed results: the owner trades those residuals against the browser
list.

### 5.4 What else becomes costly after public sign-up

Two more things become costly once sign-up is public: **Re-registering an OIDC client strands its
users.** Users are keyed by `(iss, sub)`, and Microsoft's `sub` is pairwise per application [A]. **A
PSL listing takes months to undo** [W9], and it also resets app storage (ADR-0003 §12).

## 6. Secrets and keys

| Secret | Where | Rotation | What a compromise allows |
|---|---|---|---|
| **Permit-signing key** | CP `/var/lib/lem-control`, 0600 (in snapshots) | No schedule. Withdrawal: a new file plus a restart (L21). Every epoch rises and every connection ends. Every restore does this (§9.1) | Minting permits, not delivering them. Together with a control-channel position, full owner authority (ADR-0002 §12) |
| Session cookies | Not held: the database keeps hashes | `lem-control admin revoke-sessions` (R-2) | A read gives hashes only; database write access is CP compromise |
| **OIDC client secret** | `client_secret_file`, 0600 | Add a second at the provider, switch, restart, delete the old [A]. Microsoft secrets expire within 2 years [A] | Phishing under Lem's client name. No sign-in: codes are bound to Lem's PKCE verifier |
| **TURN shared secret** | coturn config (TURN) and `turn.secret_file` (CP), 0600, copied by SSH | Change both and restart coturn, which ends every relayed session, as a leak needs. H5 covers rotation without a restart | Relay credentials for any user; in stage 2, signed usage reports (Appendix C). No inward reach (§3.7), no plaintext (DTLS) |
| coturn CLI password (stage 2 only) | `/etc/lem/secrets/turn/turn-cli-password`, 0600, read by coturn's entrypoint and the meter; in clear in the rendered tmpfs configuration, beside the TURN secret (§17 R8.4) | With the TURN secret | `stop`, quota changes, every session listed: §3.6's limits undone (Appendix C.4) |
| TLS keys | lego's directory on each instance, 0600; a new key per renewal | Each renewal; revoke via ACME on suspicion | On-path with `app.lem.gg` or the wildcard: CP-equivalent (ADR-0002 §3). `turn.lem.gg`: a fake relay, which sees only DTLS |
| ACME account keys | lego's directory | Rarely; update CAA to match | Issuance (on the CP, only together with the Route 53 key) |
| Route 53 key (CP only) | 0600, read by lego only | Every 90 days | TXT at the two challenge names |
| AWS account, SSH keys | The owner, with MFA | — | Everything |
| Release and device keys | Never on a server (ADR-0005 §5, ADR-0002 §3) | — | — |

**ADR-0002's "no key rotation in v1", operationally:** Machine keys never rotate. A suspect or
reinstalled machine is re-enrolled as "replaces machine X", which needs step-up (§7) and keeps its
`machine_id` and app origins (ADR-0002 §11). The permit key rotates only when withdrawn, in an
emergency or a restore, at the cost of one full disconnect. A lost key file is recoverable: a
missing file refuses to start (L20), but a new file withdraws the old key (L21). So the key is never
copied off-host.

## 7. OIDC for the closed alpha

### 7.1 What each provider requires

*Superseded by ADR-0007 §3.3: the step-up rows of this table (`auth_time`, forced
re-authentication, the R-3 code row, what an approval costs) and "the measurement" below are void;
freshness is the time of Lem's own callback, and `auth_time` is display and audit only.*

The CP asks for step-up with `max_age=0` only [V `auth.go:360-363`], and fails closed when
`auth_time` is missing [V `idtoken.go:147-157`, `auth.go:282-291`] (ADR-0002 Q6). Approving an
enrollment and replacing a machine both need step-up. **Neither candidate is proven to provide it.**

| | Google | Microsoft personal accounts (`consumers`) |
|---|---|---|
| `auth_time` | Only on request through `claims`, with "Session age claims" enabled, for a **published, verified** app [W11] | An **optional claim**, configured on the app registration. The discovery document lists it [W13], but Microsoft's reference does **not** mark it as supported for personal accounts [W26] |
| Forced re-authentication | None: `prompt` is `none`, `consent` or `select_account` [W12]; "Google does not support Google Account reauth requests" [W11]; `max_age=0` is undocumented | `prompt=login` is documented [W14]; `max_age` is undocumented |
| Issuer | `https://accounts.google.com` | Fixed: `https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0` [W13]. The `common` issuer is templated, which fails Lem's exact check |
| `email_verified` | Yes (`email_verified_trusted: true`, L2) | **Not listed** [W13]. The allowlist uses `(iss, sub)`, `email_verified_trusted` is false, and `--expect-account` cannot match, so enrollments are interactive |
| Owner work | Cloud project; branding; a **homepage and privacy policy on a verified domain**; Search Console TXT on `lem.gg`; a web client; publication and brand verification (minutes, or 2-3 business days when manual [W12]) | A free Azure account [A]; an app registration with the `auth_time` optional claim; a client secret; the redirect URI |
| Code (R-3) | The `claims` request | `prompt=login` |
| What an approval costs the user | A Google sign-in under 10 minutes old: sign out of Google and back in | A password or passkey prompt |

**The measurement** (step 3a) needs no deployment. For each candidate, register a throwaway client
with a throwaway redirect (for example `https://lem.localhost`). Sign in once with the step-up request
(`max_age=0` plus `prompt=login` for Microsoft, `claims` for Google), and read the ID token for a fresh
`auth_time`. Google gives `auth_time` only to a verified app, so its measurement waits on
verification.

**Default: whichever passes, and Microsoft if both do** (Q2). Google follows before sign-up opens
(§11.3). If neither passes, Q2's option (c) or an ADR-0002 amendment is needed before step 8.

Redirect URIs are exact: `https://app.lem.gg/auth/callback/<slug>` [V `config.go:158-161`]. These
are not registered: GitHub, which is not OIDC (ADR-0002 Q1) (*superseded by ADR-0007 §3.1: GitHub is
registered, as a GitHub App, through its own adapter*); GitLab.com, which lists no `auth_time`
[W15]; and Apple, which needs a JWT client secret and a `form_post` callback [A].

### 7.2 The sign-up gate (R-2)

With open sign-up, anyone with an account at the provider could create a tenant, enroll machines and
relay at the owner's cost. Google's "Testing" status does not prevent that: with basic scopes, "any
user can access without being on the allowlist" [W25].

**Mode.** `signup: "allowlist" | "open"` is required and has no default: the CP refuses to start
without it. That breaks `e2e/config/control.json` and every existing config until each is updated,
which is intended. The hosted service runs `allowlist`.

**Entries** are `(issuer, subject)` pairs, or verified emails at an `email_verified_trusted` issuer.
*Amended by ADR-0007 §3.1: an entry names its provider (`allow <provider> <email>` or `allow
<provider> <iss> <sub>`); an email entry matches only at that provider, only if it is marked
`email_verified_trusted` and its claim says verified, and is bound to the `(iss, sub)` of its first
match by a conditional update.*
*Built as R2.1-R2.4 in §15.*
They live in the database and are changed by `lem-control admin allow|disallow` beside the running
process (`docker compose exec`). That is safe because the store uses `busy_timeout` and immediate
transactions [V `store.go:77-80`].

**Every sign-in is checked** before `SignInUser` writes a row. A refusal is audited, and the refused
`(iss, sub)` is logged so that the owner can copy it into `allow`. That is also how the owner
bootstraps: the first sign-in is refused, then `allow`. Any account at the provider can write refusal
rows, bounded by the per-address sign-in limit.

**`disallow`** disables the user and revokes their sessions (*the revocation is the server's
sweep, within a minute: R2.5*). `Authenticate` and the lease checks
already honour a disabled user [V `auth.go:263-265`, `store.go:522`], so their connections end at the
next lease-extension tick, within about 120 s [V `hub.go:341-364`].

**Tests** (`SECURE:`/`[secure]`), each of which fails without its control: a non-listed identity is
refused, and no `users` row exists; a disallowed user gets 401, and their connection ends within 120
s; a missing `signup` refuses startup.

**Before DNS is published** (step 7), a browser with a hosts entry completes a sign-in as a
non-listed account. It must be refused, and `sqlite3 … 'select count(*) from users'` on the host must
show that no row was written.

## 8. Self-hosting

### 8.1 What a self-hoster brings

A self-hoster runs the same bundle and release images; only `.env` and the config file differ. They
bring: **A domain.** A dashboard name plus a wildcard one level below a dedicated suffix
(`app.example.org`, `*.u.example.org`), with DNS that lego can drive for DNS-01, or manual renewals
(ADR-0003 §8.3). **A Linux host.** amd64 or arm64, 1-2 GB of RAM, Docker and Compose, and a public
IPv4 address with TCP 443, UDP 3478 and the relay range open inbound. **An OIDC provider** whose
confidential client returns `auth_time` on `max_age=0` and re-authenticates (Q6) (*superseded by
ADR-0007 §3.3: any OIDC confidential client will do; `auth_time` is not needed*). **For a LAN-only
setup**, their own CA, plus `LEM_CA_FILE` on the engines [V
`internal/engine/tlstrust/tlstrust.go:34`].

Co-locating coturn is the self-hoster's choice; the runbook states the consequence and §3.3's
hardening. Without a `turn` section, relay-only connections are refused. Ports other than 443 work,
because the template passes `$http_host`; R-7 tests that.

**Configurable:** everything in `internal/cp/config` [V `config.go:86-122`], plus `signup`. Nothing
defaults to a domain [V `config.go:27-31`, `cmd/lem/enroll.go:40`]. **Fixed in code:** rate limits,
lifetimes, the step-up window and the label scheme. (*ADR-0007 notes N15: the window may be configured shorter, never longer.*)

### 8.2 "Upstream domains blocked"

"Upstream" means the names the project runs or depends on at run time: `lem.gg` and its subdomains,
`bitba.ng`, `cdn.jsdelivr.net`, `github.com` and `ghcr.io`. Installing and updating use the release
host (ADR-0005 §4.4); the gate covers running only.

**(1) A `selfhost` harness lane (R-7).** It runs the bundle, with the pin file's images, under a
neutral test domain on a non-443 port. It keeps the harness's containment and `TestZZEgress`, and
adds a list of upstream names that must never appear in either resolver's log. Its phases are
enroll, baseline, revoke and egress.

**(2) One real self-host, on the lab instance (§5.3).** Host nftables let out only the OIDC
provider, ACME and a local logging resolver that sinkholes the list. The machines' and the phone's
resolvers sinkhole it too, and the phone has encrypted DNS and iCloud Private Relay turned off. It
passes when both machines are reachable from the phone and no listed name appears in any log. P7's
gate is both.

## 9. Operations for the alpha

### 9.1 Backups, restore and the drill

**Backups.** The CP instance is snapshotted daily (7 kept) and before every upgrade. Snapshots are
crash-consistent, which SQLite in WAL mode with `FULL` sync is built to survive [A: the drill checks
this]. A snapshot holds the database, the keys and the secrets. The TURN instance holds only its
secret and certificate, and is rebuilt, not restored.

**By default there is no off-host audit record** (Q11). That leaves a residual: a machine removed or
re-keyed in the 24 h before a disaster comes back after a restore, and nothing records it, so a
stolen machine removed in that window can reconnect until it is removed again. After any restore,
the owner asks alpha users to re-check their machine lists.

**Restore**, onto a new instance from the snapshot, using R-2's `lem-control admin`: (1) Boot with
the services masked (the cloud-init restore flag), and copy the secrets in by SSH. (2) **Install a
fresh permit-key file.** L21 then withdraws whatever key the snapshot held, including one withdrawn
later as suspect. Every connection is down already, so this costs nothing. (3) `revoke-sessions
--all`. (4) `raise-epochs --by 1000`. L21 raises the epoch by only 1 [V `store.go:1043`], and that
is not enough: engines refuse epochs below the highest they have seen [V
`internal/engine/resources/admit.go:43`]; the CP raises by 1 per removal, replacement or withdrawal
[V `store.go:670`, `:944`, `:1043`]; so a restored CP could otherwise sign below a machine's floor.
1000 exceeds any day's raises. (5) `revoke-machine` for every removal **or key replacement** the
owner knows of after the snapshot, because the restored database holds the old key. A replaced
machine then re-enrolls. (6) Unmask the services and move the static IP.

Machines enrolled after the snapshot get 4001 and re-enroll; whether `lem enroll` works over a stale
`enrollment.json` is ADR-0005's to check. Every machine raises an expected
`machine.clone_or_rollback` (ADR-0002 §7.2).

**The drill**, at step 10 and then quarterly: (1) Restore with the flag set, and run the steps
above. (2) Run `PRAGMA integrity_check`, then `/healthz` with the right `Host`. (3) Rebuild a
throwaway TURN instance (secret copied in by SSH) and make one `turnutils_uclient` allocation. (4)
Delete both instances, and check that they are gone.

A drill never runs lego and never touches DNS; otherwise the restored lego account and Route 53 key
would race production's renewals.

### 9.2 Restarts and upgrades

**A CP restart** (as fixed for D-1, §11.2): (1) `Hub.Close` sends 4000 to every socket [V
`main.go:106-111`, `hub.go:281-299`]. (2) The dashboard keeps every frame: the data channel is peer
to peer, and each host keeps its connections until their leases lapse (≤ 300 s). Terminals and
apps keep working while the CP is down. (3) The dashboard reopens signaling with backoff (0.5 s
doubling to 8 s), and engines reconnect with theirs. (4) Once signaling is open and a connection's
machine is listed online (checked within 0-2 s of the socket opening, so tabs spread out), that
connection reconnects once, without a click, spending one of its capped automatic reconnects; a
permit refused `rate_limited` or `unavailable` is not spent, and the connection waits again. A
terminal re-attaches to the same tmux session; an app frame's open requests fail once. [V
`web/dashboard/src/runtime/connection.ts`, ADR-0002 notes N.12.]

A restart that lasts longer than a lease ends the connections on their hosts first, and each tab
then needs a click. Backgrounding an iOS tab can still drop its connection, and step 9 records it.

Also lost in a restart: in-flight operation results (a retry with the same key returns them,
ADR-0004 §3.4); queued revocations, which are dropped at 300 s anyway [V `hub.go:318-328`];
rate-limit windows (L11); handshakes in progress.

**Upgrade**, in the maintenance window (Q7): (1) Verify the image against the ADR-0005 manifest. (2)
Take a snapshot. (3) Run `docker compose up -d lem-control`, with a `stop_grace_period` of at least
20 s [V `main.go:55-56`, `hub.go:274`].

The CP upgrades first; engines may lag one release (ADR-0005 §4.2). Rolling back past a migration
means restoring the pre-upgrade snapshot (L22).

### 9.3 Logs, audit, monitoring and alerting

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §9, [ADR-0011](0011-publishing-apps.md) §10.1, §12):* sharing and publishing add per-account limits (one table, ADR-0011 §10.1, read through `entitlements.For`), a `reports` table read with `lem-control admin reports`, `lem-control admin takedown|restore|publishing|suspend-publishing|entitle`, and logs on `lemhosted.app` with no path or query and truncated client addresses (ADR-0011 §12.4).
*Withdrawn in part 2026-12-08 with ADR-0011:* what was built for sharing stands: the limits read through `entitlements.For`, the `reports` table, `lem-control admin reports`, `entitle` and `hold-report`. `admin takedown|restore|publishing|suspend-publishing` and logs on `lemhosted.app` were for publishing and are not planned.

**Logs and audit.** `lem-control`'s JSON log, nginx's access log (no query strings) and coturn's log
stay local, in `json-file` rotation for 14 days; stage 2 adds coturn's `log-file` (Appendix C). The
audit trail stays in `audit_events` (L24). Every event is also logged, with alert-class events at
Warn (R-4). There is no read path, and ADR-0002 §7.2's banner is deferred.

**Monitoring.** Alerts go by SNS email. Three Route 53 health checks, each with an alarm, watch:
HTTPS on `https://app.lem.gg/healthz`, with SNI; TCP on `turn.lem.gg:443`; TCP on a dummy warning
listener on the TURN instance.

**The host self-check** runs every 5 minutes on each instance. It raises a warning for a certificate
expiring within 14 days (Route 53 does not validate certificates [W16]), a disk over 80 % full, or
an unsynchronised clock (permit times are CP time, ADR-0002 §7.3).

On the CP, a warning makes nginx answer 503 on `/healthz`. On TURN, a warning closes the warning
listener. **Only the byte stop stops coturn** (*amended 2026-12-10:* and the firewall stop, while
the loaded rules for coturn are neither the template's nor the installed ones, §4.4).

**Cost alarms.** Lightsail `NetworkOut` alarms cover both instances, and AWS Budgets alerts at $30.
nginx `limit_req` covers the static dashboard and runtime paths. The CP's own egress has no byte
bound; §2 item 4 bounds relayed bytes only.

**Abuse controls.** Already in code, all in memory (L11): sign-in attempts, 20 per address (L6);
enrollment limits (L11); handshakes, 30 a minute per /64 and 120 per /24 or /48, ahead of a global
256 [V `engine.go:104-114`, `hub.go:97-99`]; connection, operation, message and socket caps [V
`hub.go:92-101`]; TURN mints [V `turn.go:50`], coturn's per-user quotas (§3.6).

For the closed alpha, the allowlist is the control that matters. One /64 holds about 30-60 of the
256 handshake slots, so three /48s fill them; PLAN's per-prefix share stays open (§11.3).

## 10. Rollout

**Rev.** = reversible; **Owner** = needs the owner's money, accounts or DNS.

| # | Step | Rev. | Owner |
|---|---|---|---|
| 1 | Land §11.1, and a tagged release (ADR-0005) or an image built from a tagged commit | Yes | No |
| 2 | Answer §14; confirm the zone (Q1); AWS root MFA, a daily-use identity with MFA, Budgets | Yes | **Yes** |
| 3a | **Measure step-up**: one throwaway sign-in per candidate provider (§7.1), no deployment needed. *Void (ADR-0007 §3.3)* | Yes | **Yes** (accounts) |
| 3 | Register the chosen OIDC client (Q2). For Google, also the homepage, privacy policy, Search Console and verification, all of which take time | Mostly | **Yes** |
| 4 | Create both instances and their static IPs; set the firewalls and the CP's nftables (§3.1) on both IP families | Yes | **Yes** |
| 5 | Create the IAM user and policy for the CP's DNS-01; copy that key and the shared secrets in by SSH | Yes | **Yes** |
| 6 | Run cloud-init. Start the CP in `allowlist` mode: the owner signs in, is refused, and runs `allow`. Add CAA for staging and production; run lego on staging, then production | Yes | **Yes** (DNS) |
| 7 | **Before adding A records**, through `curl --resolve` and a hosts entry: §4.3 (O-20 on HTTP/1.1 and HTTP/2, Origin refusal, Host routing); **a non-listed account refused, and no `users` row written**; the `docs/operations/coturn.md` checks; `ss -ulpn`. Then publish the A records | Yes | **Yes** (DNS) |
| 8 | **Gated by H1-H6.** Enroll two machines on different real NATs, interactively. Check step-up live, both ends relaying through one coturn (§4.4), and H7. **From here `app.lem.gg` is baked into the machines** | Re-enroll two machines | Yes |
| 9 | Phone, iOS Safari on cellular and on Wi-Fi: a terminal and the app on each machine; the path each network takes; backgrounding; B-1, B-4, B-6, B-8 in profile S | Yes | Yes |
| 10 | Monitoring (§9.3); the first restore drill (§9.1) | Yes | No |
| 11 | The lab with the candidate domain: profile X and the decision (§5.3), plus the real self-host (§8.2); then delete it | Yes | **Yes** (domain) |

### 10.1 Infrastructure as code

None, for about a dozen AWS objects in one environment.

The CP instance is rebuilt from snapshots, and the TURN instance from cloud-init. A runbook in
`docs/operations/` records the exact AWS CLI commands, next to the cloud-init script and bundle that
a self-hoster also uses. A tool (OpenTofu or CloudFormation [A]) earns its keep once there is a
second environment or a second operator.

## 11. Required work

### 11.1 Before the first enrollment (step 8)

- **R-1. The deployment bundle** in `deploy/`: one `compose.yaml` per instance; the nginx template
  for §4.3, with `limit_req`; coturn's stage-1 values, hardening and boot-time addressing; the pin
  file; lego timers and reload-on-change, without the Docker socket; the self-check, with the byte
  stop (seeded on rebuild) and the warning listener; the CP's nftables; `live-restore`, and
  unattended upgrades without automatic reboots; cloud-init with a restore flag; the runbook; if Q3
  is "co-locate", a Unix-socket listener for the CP. *Built 2026-11-29 (branch
  `feat/deploy-bundle`) for Q3 (a), two instances; tested in containers by
  `scripts/bundle-test.sh`; the choices made where this ADR is silent, and the one deviation (coturn
  keeps `NET_BIND_SERVICE`), are §16's notes R1.1-R1.31 (R1.21-R1.27: review deploy-bundle-1; R1.28 on: deploy-bundle-2). Not yet run on AWS.*
- **R-2. `lem-control admin` and the sign-up gate.** It needs the `signup` mode (with the harness
  configs updated), the allowlist in the database, the commands `allow`, `disallow`,
  `revoke-sessions --all`, `raise-epochs --by N` and `revoke-machine`, and the tests of §7.2. The
  first drill needs it too. *Done 2026-11-28 (branch `feat/signup-allowlist`), with ADR-0007's
  A-01; the choices made where this ADR and ADR-0007 are silent are §15's notes R2.1-R2.12.*
- **R-3. Step-up for the provider Q2 chooses:** `prompt=login` for Microsoft, `claims` for Google.
  *Void (ADR-0007 §3.3); a per-issuer `reauth_param` may come later.*
- **R-4. Every audit event logged**, with identifiers only; alert-class events at Warn.
- **R-5. Terminator conformance tests:** the table in §4.3, plus O-20 over HTTP/1.1 and HTTP/2.
- **R-6. coturn 4.19.2 in the harness and stage 1 of §3.6** (about 20 lines): the handle username,
  the values, H1-H6, `turns:` on 443, the forced-relay lanes. `SECURE:` tests: one user's
  connections share h and two users' differ (unit); one user's 9th allocation is refused while
  another user allocates (probe). `TestTURNCredentials` changes from per connection to per user.
  *Done on `feat/relay-stage1`:* the handle, the values, `deploy/pins.env`, the tests
  (`internal/cp/turn`, `TestTURNHandlePerUser`, `TestRelayQuotaPerUser`, `TestRelayEgressPerUser`,
  `TestCoturn`, `relay.spec.ts`), `turns:` on 443 in the harness, the host on STUN for `auto`, the
  frame's `pagehide` close, the refused-reconnect retry, `user-quota` 16, H1-H4 and H6 (§3.6).
  *Left:* H5; Q6's text for the 16 row; Appendix C's figures, which still assume 8.

### 11.2 Code defect recorded for scheduling

**D-1. Fixed** (ADR-0002 implementation notes N.12). On a signaling close, the dashboard ended
every connection at once, and spent its automatic reconnect while signaling was still down [V, before
the fix, `signaling.ts:73-80`, `connection.ts:312-321`].

The CP keeps no connection across the close either: it forgets the connections of a closed socket
[V `browser.go` `browserGone`, `hub.go` `extendLeases`], and a restarted CP holds no records at all.
Keeping a connection would need a CP and wire change, such as leases tied to the session or adoption
of a `cid`. The fix is the cheap one, in the dashboard: frames stay up while signaling is lost,
signaling reopens with backoff, and each connection spends its reconnect only once signaling is open
again and its machine is online. ADR-0002 note L32 now says that the CP side ends a closed socket's
connections within 300 s, and that the dashboard's reconnect is what keeps terminals.

What remains: the reconnect is a short interruption, not a seamless one (a terminal redraws; an app
frame's open requests fail); a restart longer than a lease still needs a click; and a session ended,
or a machine removed, while a page has no signaling is not relayed to the host for that page's
connections, so a frame that ignores the dashboard's `close` keeps its connection until the lease, as
before the fix, while an honest one ends at the dashboard's next check (about 15 s; about 60 s in a
hidden tab, ADR-0002 N.12). The CP change that closes that gap is in §11.3.

**Relay under the per-user cap (§3.6).** Each relayed tab reconnects once. The old connection is
closed before the new permit is asked for, so with 2 relayed tabs the new allocations fit only if a
closed connection frees its allocations at once. If they linger to their expiry, the user needs about
twice the quota for that long, and the second tab's relay is refused: coturn refuses it, not the CP,
so the handshake fails on the host and that tab needs a click once the old allocations expire. The
dashboard does not retry it, since it cannot tell a relay refusal from any other failed handshake
(ADR-0002 N.12). H1/H2 measure it.

### 11.3 Later

**For P7's gate:** R-7, the `selfhost` lane, including the non-443 port test (§8.2).

**Follow-up from D-1 (§11.2; ADR-0002 notes N.12):** the CP keeps a closed signaling socket's
connection records, not extended, until their leases lapse, so that a sign-out or a machine removal
during a browser-side blip reaches the host by `policy.revoke` within seconds, whatever the frame
does. A CP change without a wire change; no help across a CP restart.

**Before sign-up opens beyond the allowlist:** PLAN's per-prefix share of the handshake cap;
per-tenant caps; **R-8**, stage 2 of §3.6 (Appendix C; also before any paid tier; *built
2026-11-30, branch `feat/relay-allowance`: §17's notes R8.1-R8.20, the deviations among them*); relay cost for
unverified accounts (§3.6); audit and session retention;
off-account backups; the clone-alert banner; Google, if it was not chosen; a readiness endpoint; the
AGPL source link and `lem-control version` (ADR-0005 §11); the suffix move, if §5.3 calls for it.

## 12. Tensions with ADR-0001 to ADR-0004

**ADR-0002 Q1 against Q6.** *Resolved by ADR-0007 §3.3, which drops Q6.* Google satisfies Q6's step-up only with verification and the `claims`
request, and never re-authenticates on demand [W11]. Microsoft's personal accounts are not
documented to carry `auth_time` [W26]. ADR-0002 §4 should record which issuers can do step-up, and
how (R-3). **ADR-0002 §3/§12 assume coturn shares nothing with the CP.** Co-location breaks that
(§3.3). **ADR-0002 notes L32/R2-5 against the dashboard:** D-1, fixed (§11.2). **ADR-0003 §8.1/§8.3 against the
harness terminator:** 64 KB header lines, no `Cookie` stripping, and `$host` drops the port (§4.3).
**ADR-0003 §12's PSL listing against the startup check** that refuses a public suffix (L4, [V
`config.go:489-492`]). The list is compiled in via `x/net`, so a listing breaks startup only at the
first release after an `x/net` bump. **Stale text, not changed here:** `docs/operations/coturn.md`'s
open item and the head of `0002-implementation-notes.md` predate PLAN's 4.6.2 measurement (H3
redoes it), and the template's `bps-capacity` comment omits its admission role. **ADR-0001 defect 3 and
`TestTURNCredentials`** say one credential per connection; §3.6 keys it on a per-user handle.

## 13. Alternatives rejected (beyond §3.2, §3.6 and §5)

| Alternative | Why rejected |
|---|---|
| CloudWatch Logs as the default audit record (revision 2) | A key on the host that can forge and flood events; log delivery that blocks request handling by default; per-GB billing with no byte stop. Now an owner choice (Q11) |
| TLS in the CP, or Caddy | The CP has no TLS of its own, and autocert does no DNS-01. Caddy needs a third-party DNS module. nginx is the terminator the harness tests |
| Per-user bytes from Prometheus, Redis statsdb or CLI `ps` (§3.6) | Prometheus counts only at allocation end, and `--prometheus-username-labels` makes one series per timestamped credential, the leak coturn warns of [W27 `prom_server.c:409-417`, `README.turnserver:350-353`]. Statsdb needs a Redis. `ps` shows the larger of a session's reported and pending counts, not their sum [W27 `ns_turn_server.c:622-644`], and misses sessions that end between polls. Counting at the endpoints misses harvested credentials |
| The allowlist in the config file; Google's Testing status as the allowlist | A config change needs a restart, which drops every connection (§9.2). Testing does not limit basic scopes [W25] |

## 14. Owner questions

Each question gives the default this ADR assumes, and what changes otherwise.

1. **Is `lem.gg` a Route 53 hosted zone in your AWS account?** Nobody has checked. *Default:* yes.
   *Otherwise:* create a small Route 53 zone (for example `acme.lem.gg`, delegated by NS) and CNAME
   the two `_acme-challenge` names into it, which lego follows [A]. The A and CAA records stay at
   your DNS host, and §4.2's scoping still holds.
2. **Which OIDC provider for the closed alpha?** *Superseded: this question became ADR-0007's Q1,
   answered 2026-11-28 (Google and GitHub, Microsoft by configuration).* Neither is proven to give step-up. Step 3a measures
   one sign-in for each against a throwaway redirect, with no deployment needed. **(a) Microsoft
   personal accounts.** A free Azure account and an app registration with the `auth_time` optional
   claim configured. No verification, homepage or privacy policy. Microsoft does not document
   `auth_time` for personal accounts, so (a) passes only if step 3a sees it. R-3 adds
   `prompt=login`. Users are allowlisted by `(iss, sub)`, and enrollments are interactive. **(b)
   Google.** A homepage and privacy policy on `lem.gg`, Search Console, publication, brand
   verification (days of lead time) and the session-age setting. R-3 adds the `claims` request.
   Every approval needs a Google sign-in less than 10 minutes old. **(c) A weaker step-up** for
   issuers without `auth_time`: a fresh round trip for the same `(iss, sub)`. It defeats a stolen
   Lem cookie, but not someone at an unlocked browser. It deviates from ADR-0002 Q6. *Default:*
   whichever of (a) and (b) passes step 3a, and (a) if both do. *Otherwise:* if neither passes, (c)
   needs an ADR-0002 amendment before step 8.
3. **Where does coturn run?** (a) On its own $5 instance: the same compute cost, and one more host
   to patch. (b) On the CP instance, hardened: one host, but a coturn code-execution bug together
   with in-container root, or a missed `NET_RAW` drop, is a CP compromise. *Default:* (a).
   *Otherwise:* one 2 GB instance; R-1 adds the Unix-socket listener; ADR-0002 §12 gains a row.
4. **Lightsail at about $16-19 a month, a $30 budget alert, and one static AWS key (Route 53, on the
   CP)?** *Default:* yes. *Otherwise:* EC2 with an instance role: no static key, about $5-8 a month
   more, and egress billed beyond 100 GB.
5. **Region?** *Default:* the Lightsail region nearest you and your test machines, outside the
   half-allowance regions (Mumbai, Sydney, Jakarta, Malaysia, Hong Kong, São Paulo [W1]).
   *Otherwise:* only latency changes.
6. **Relay caps per user, staged.** *Default:* **stage 1 now**: a per-user handle in the TURN
   username, so coturn allows a user 16 allocations (4 relay-only connections, 3 in Chromium, or
   about 8 `auto` ones with pion; Chromium's `auto` cost is unmeasured, §3.6) and 160 server-wide,
   at 5 Mbit/s per socket and direction; the 900 GB byte stop and the alarms bound cost. **Stage 2 before
   sign-up opens** beyond the allowlist or any paid tier: 20 GB per user per month, bytes in and out
   at both ends (a relayed 1 GB download counts 2-4 GB). **You accept, in stage 1:** no per-user
   volume, so one user's app can use the server's month in about 6.3 h, relay off for everyone
   until you act; ten users' apps can hold every allocation; an inbound flood can trip the stop;
   if the stop fails, about $4,700 a month (~$155 a day) per hostile user until the alarms are acted on; the handle
   is a stable pseudonym in cleartext on UDP. *Otherwise:* (a) stage 2 now: about 1,500 lines and a
   log-parsing security control before any user exists, and its residuals (Appendix C): an app burns
   its user's 20 GB in about 8 minutes, a stalled meter leaves running sessions uncapped until the
   stop, fail-closed periods refuse relay to users behind symmetric NAT; (b) 10 or 50 GB in stage 2
   (the stop then carries 52 or 15 users); (c) stop at 450 GB outbound and only alarm on inbound: a
   flood cannot turn relay off, at a risk of about $40 a month.
   **Open before the hosted deploy (owner, 2026-11-29):** stage 1 keeps `user-quota` 16 and both relay
   URLs for `auto` connections, so that users on networks that block UDP need not find "Relay only".
   Step 9 measures Chromium's `auto` cost on a real machine (the harness logged none; up to 3 per
   tab if it gathers as for relay only); then choose between (i) relay only after a direct attempt
   fails (preferred: it fixes the cost and UDP-blocked users together; needs a second connection,
   as Lem never restarts ICE), (ii) `auto` on the UDP `turn:` URL only (`turns:` for relay only or a
   TLS retry; about 1 per Chromium `auto` tab, but `auto` fails where UDP is blocked), or (iii)
   `user-quota` 24 (`total-quota` 240; about 30 MB/s out per hostile user, the stop in about 4.2 h).
7. **Availability.** RPO 24 h and RTO about 30 minutes. A CP restart makes every open tab reconnect
   once, without a click, if it is over within a lease (D-1, fixed). Upgrades and reboots happen in a
   weekly window, for example Sunday 03:00 your time.
   *Default:* accept, with the window you name. *Otherwise:* Litestream comes forward.
8. **When does sign-up open beyond the allowlist?** *Default:* not before §11.3's "before sign-up
   opens" items are done and the domain question is decided. *Otherwise:* those items move into
   §11.1.
9. **Buy a candidate second domain now**, for the lab measurement, at about one year's registration?
   *Default:* yes, a name you would keep. Let it lapse if B-4, B-6 or B-8 rules it out. *Otherwise:*
   step 11 waits, and the decision waits with it.
10. **Is `app.lem.gg` the permanent dashboard name?** The first enrollment fixes it. *Default:* yes.
    *Otherwise:* choose the name before step 8.
11. **Should there be an off-host audit record?** *Default:* none. Removals and key replacements
    made in the 24 h before a disaster cannot be re-applied from a record (§9.1). *Otherwise:*
    CloudWatch Logs through `awslogs`. That puts a write-only key on the host, which can forge and
    flood events and must sit in an `EnvironmentFile=` with mode 0600. Ingestion is billed per GB
    with no byte stop. Log delivery blocks request handling by default, or is lossy with
    `mode=non-blocking`.

## 15. Implementation notes: R-2 (2026-11-28, branch `feat/signup-allowlist`)

What was built for §7.2 and R-2, as amended by ADR-0007 §3.1, and the choices made where the two
ADRs are silent.

- **R2.1. The commands.** `lem-control admin <command>`, from the server's binary, reading the
  server's configuration (`LEM_CONFIG`) and acting on its database file directly (no network admin
  API): `allow <provider> <email>`, `allow <provider> <issuer> <subject>`, `disallow` with the same
  two forms, `list`, `revoke-sessions --all`, `raise-epochs --by N` (1 to 1,000,000) and
  `revoke-machine <machine-id>`. `<provider>` is an issuer's slug; the `<issuer>` of the second
  form must be that provider's issuer URL (it is checked, as the configuration canonicalises it),
  so a line copied from a refusal cannot name the wrong provider. Exit 0, 1 on failure, 2 on a usage
  error. `list` also shows the users no entry admits (signed up while `open`, or disallowed), with
  their `(iss, sub)`, since `disallow` needs that form for them. In the bundle:
  `docker compose exec control lem-control admin allow google alice@example.org`, as the image's
  user (`exec`'s default; never `--user root`, which could leave root-owned `-wal`/`-shm` files).
- **R2.2. Entries.** Keyed by the provider's issuer URL, not its slug (a slug is configuration and
  can be renamed; the issuer is the identity's `iss`). An `(iss, sub)` entry has its subject from
  the start. An email entry holds the address with ASCII letters lower-cased and nothing else
  changed (no Unicode case mapping, which folds characters such as the Kelvin sign onto ASCII
  letters); the command takes only an ASCII address with a dotted domain, and anything else (an
  internationalised address) takes the `(iss, sub)` form. `allow` refuses an email entry at a
  provider not marked `email_verified_trusted`, and the sign-in path ignores one there anyway (a
  flag removed later). No domain or `hd` entries: not asked for in the alpha (ADR-0007 §3.1's `hd`
  caveat applies if they are added).
- **R2.3. Where it is enforced.** Inside the transaction of `store.SignInUser`, before any row is
  written: a refused identity writes no user, tenant, membership, session or binding. The match is
  `(issuer, subject)` first; else, at a trusted issuer whose claim says verified, the conditional
  update `… SET subject = ? WHERE issuer = ? AND email = ? AND subject IS NULL` binds an email
  entry, once, to the first identity that matches it. An email that sanitising changed is stored
  unverified (ADR-0007 notes N14), so it never matches. The step-up is not gated: it needs a live
  session of an active user already.
- **R2.4. The refusal.** The callback answers 403 with a plain page, "Not invited yet" (no
  script, no style, `default-src 'none'`, a link back to `/`), and changes no cookie: a session the
  browser already holds, another user's, stays as it was (unlike a successful sign-in, which
  replaces it). A disabled user's sign-in ends on the same page, worded "No access" (it was a JSON
  `bad_request` before). Signing out is never gated.
- **R2.5. `disallow`** removes the identity's entries (the email entry, or the entries bound to
  that `(iss, sub)`) and disables its user, in one transaction, audited. It does not revoke the
  sessions itself: a separate process cannot reach the server's hub, so a revocation it wrote would
  skip the fan-out. The user's next request is unauthenticated at once (`Authenticate` checks the
  status); the server's sweep (every minute) revokes the sessions with reason `user_disabled` and
  tells the live side, which closes the signaling sockets and sends `policy.revoke`; and the lease
  check ends any connection at its next tick, as §7.2 says. A server that is not running sweeps when
  it starts. In `open` mode, `disallow` of a user who has no entry is a ban. An enrollment the user
  approved before the `disallow` is not confirmed after it: the confirm's transaction checks that
  the approver is still active, and the engine gets `access_denied` (review signup-allowlist-1, S3).
  `disallow <provider> <email>` that disables nobody (the entry was unbound, or there is none) lists
  the accounts at that issuer whose stored address it is, each with the
  `lem-control admin disallow <provider> <issuer> <subject>` line to run; display only, never a
  match (exit 1 when nothing was removed).
- **R2.6. A user's status changes only in the operator's commands** (*revised after review
  signup-allowlist-1, M1*). `disallow` disables; `allow <provider> <issuer> <subject>` re-enables,
  in its own transaction; sign-in never changes a status, and an email entry never binds to a
  disabled user (nor re-enables one). So no entry left over, added later, or meant for someone else
  whose address the account takes can undo a `disallow`: the account comes back only by its
  `(iss, sub)`, which `list` shows, with its machines. (The first revision re-enabled at sign-in on
  any matching entry, which a stale unbound email entry turned into an undo.) Entries are consulted
  in both modes; `open` changes only what happens when none matches. ADR-0007's "`disallow` plus
  `allow`" for an account recreated with a new `sub` works unchanged: the new account has no user
  yet and binds the fresh entry. A deployment switched from `open` to `allowlist` keeps its users'
  live sessions (and they can always sign out), but each one's next sign-in is refused until it is
  allowed; `list` shows them.
- **R2.7. The restore commands write the database directly** and the running server is not told:
  after `revoke-sessions --all` its connections end at the lease check (within about 120 s) and the
  sessions are refused at once; after `revoke-machine`, the machine's connections end at the lease
  check and its engine is refused at its next connect; after `raise-epochs`, a connected engine keeps
  the epoch it got at authentication until it next connects (up to the 24 h session close), and
  open connections keep running. Each command says so in its output (`raise-epochs` since review
  signup-allowlist-1, S1). §9.1 runs them with the services masked, which is what they are for; on
  a live server the dashboard's Remove and `disallow` act at once.
- **R2.8. Audit.** New events: `allowlist.added` (reason `email` or `subject`), `allowlist.removed`,
  `allowlist.bound`, `signup.refused` (reason `not_invited`, the client address), `user.disabled`,
  `user.enabled` (by `allow <provider> <issuer> <subject>` only), and `machine.epoch_raised` (one
  per machine); a confirm refused for a disabled approver records `enrollment.confirm_refused`
  with reason `approver_disabled`; `revoke-sessions --all` records
  `session.revoked` with reason `admin_all`, `revoke-machine` `machine.revoked` with reason `admin`.
  Events name an entry by its id (`al_…`, a new `allowlist_id` column); no email reaches the audit
  table. **Bounded:** `signup.refused` events are kept to the newest 1,000, deleted in the
  refusal's own transaction, so strangers cannot grow the table whatever the sign-in rate. The
  refused `(iss, sub)` goes to the log at Info (provider, issuer, subject, whether the email was
  verified; never the email), which is what the owner copies into `allow`.
- **R2.9. Bootstrap.** Two ways, both tested: `allow <provider> <owner's email>` before the first
  sign-in (the command creates and migrates the database if the server has not run yet), or §10
  step 6 as written: sign in, be refused, copy the `(iss, sub)` from the log.
- **R2.10. Schema and concurrency.** Migration 6: the `allowlist` table (unique on
  `(issuer, email)` and on `(issuer, subject)`), `audit_events.allowlist_id`, and an index on
  `audit_events (type, id)` for the trim. Because the command opens the file beside the server,
  either may migrate first: each migration step now re-reads `schema_migrations` inside its own
  write-locked transaction and skips a step another process applied, and `store.Open` retries a
  busy first contact for up to 5 s (switching a new file to WAL is not covered by the busy
  timeout; two processes opening a fresh file at once hit it).
- **R2.11. Configuration.** `signup` is a JSON-file setting only (no `LEM_` variable), required,
  `"allowlist"` or `"open"`; the example and both harness configurations say `"allowlist"`. The Go
  test harness (`cptest`) runs `open` unless a test asks for the allowlist.
- **R2.12. Tests,** with `SECURE:`/`[secure]` assertions; for each control, the control was removed
  in a test build and the named test seen to fail (18 plants, 2026-11-28):
  `TestR2RefusedSignUpWritesNothing` (refused at three providers, no rows, the browser's session
  kept), `TestR2AllowAdmits`, `TestA01AllowlistBinding` (ADR-0007's A-01: per provider, trusted
  issuers only, binding survives an email change and refuses a new account with the old address,
  unverified and sanitised addresses, eight concurrent first sign-ins bind once),
  `TestR2Disallow`, `TestOpenSignUpAndBan`, `TestSignUpRefusalsAreBounded`, `TestRestoreCommands`
  (`internal/cp/admin`); `TestR2DisallowEndsConnections` (`internal/cp/live`: `policy.revoke` and the
  connection closed after a `disallow` from outside the process); `TestSignUpIsRequired` and
  `TestRefusesToStartWithoutSignUp` (a missing `signup` refuses startup);
  `TestConcurrentOpensMigrateOnce`. After review signup-allowlist-1, each seen to fail against the
  first revision or with its control removed: `TestM1DisallowSticks` (allowed by email and by
  `(iss, sub)` in both orders, disallowed by `(iss, sub)`, then refused; a disallowed user whose
  address becomes another unbound entry's is refused and the entry stays its owner's; a disallow by
  email names the account admitted by its `(iss, sub)`), `TestR2Disallow` (an email entry no longer
  brings the account back; `allow` by `(iss, sub)` does), `TestApprovalOfADisallowedUserCannotBeConfirmed`
  (S3) and `TestEmailNormalisationIsASCIIOnly` (S2: the Kelvin sign does not match `k`; fails with
  `strings.ToLower`); and, without a security control, `TestAllowBeforeTheServerRuns`
  and `TestAdminBesideARunningServer`. In the harness, `scripts/e2e.sh` allows the fake users with the
  real command in the control container, and `e2e/tests/specs/signup.spec.ts` checks, in all three
  engines, that an identity without an entry (carol at the OIDC fake) and one whose entry is for an
  address the provider has not verified (bob-gh) get the page and no session, that allowed ones sign
  in at both providers, and that a refusal leaves the browser's session alone.

Left for the deployment itself: §7.2's manual check before DNS is published (step 7) and the
runbook text (R-1), which should carry R2.1's commands. *Both are in `docs/operations/deploy.md`
"First start" since R-1; the bundle test runs the check automatically (§16, R1.20).*

## 16. Implementation notes: R-1 (2026-11-29, branch `feat/deploy-bundle`)

What was built for R-1 with the owner's decisions of 2026-11-28/29 (Lightsail us-west-2, the two
instances of Q3 (a), `app.lem.gg`, `turn.lem.gg`, `signup: allowlist`, Google and GitHub, Q7's RPO
and RTO, no off-host audit log), and the choices made where the text above is silent. The files:
`deploy/control/compose.yaml`, `deploy/turn/compose.yaml`, `deploy/nginx/`, `deploy/control/`
(Dockerfile, `control.json.template`, issuer snippets), `deploy/turn/coturn-entrypoint.sh`,
`deploy/aws/route53-acme-policy.json.template`, `deploy/bin/` (the host scripts),
`deploy/host/` (provisioning, units, nftables, the restore launch script), `deploy/lem.env.example`;
the runbooks in `docs/operations/` (`deploy.md`, `lightsail.md`, `backup-restore.md`,
`upgrade.md`, `self-host.md`).

- **R1.1. One variables file.** `/etc/lem/lem.env` holds every per-deployment value (names, ACME
  server and email, providers and client ids, the zone id, the TURN addresses and quota, the byte
  stop, the maintenance window); the host scripts check each value by pattern before anything
  starts, and compose reads it after `deploy/pins.env`. No secret is in it. Templates are filled
  from it: nginx's by the image's own `envsubst` (only `LEM_` names), coturn's by its entrypoint,
  `control.json` and the IAM policy by `deploy/bin/lem-render`. A third provider kind, `oidc`, lets
  a self-hoster (and the test) use any OIDC issuer without editing a template.
- **R1.2. lem-control's image is not in the pin file.** It is built from the tag by
  `deploy/bin/lem-build-image` (`deploy/control/Dockerfile`, from the Go, Node and Debian digests
  that `deploy/pins.env` now pins), carried by `docker save | docker load`, and named by its image
  id in lem.env (`LEM_CONTROL_IMAGE=sha256:…`, the id `docker load` prints on the instance, which
  another image store may give differently: the identity compared across machines is the tar's
  SHA-256, first deployment 2026-11-29; a registry `repo@sha256:` form works once ADR-0005
  publishes one): an image's digest cannot be written into the commit it is built from. The scripts
  refuse a bare tag. The image installs `ca-certificates` (the slim base has none, and lem-control
  must verify Google's and GitHub's TLS).
- **R1.3. Deviation from §3.3: coturn keeps `NET_BIND_SERVICE`.** The pinned image's `turnserver`
  carries `cap_net_bind_service+ep` as a file capability; with every capability dropped the kernel
  refuses to execute it ("operation not permitted", measured). So coturn runs `cap_drop: [ALL]`,
  `cap_add: [NET_BIND_SERVICE]`, the one capability the upstream image intends, and `NET_RAW`, the
  one §3.3 names, is dropped. The §3.3 text "(it binds only ports above 1024)" predates `turns:`
  on 443.

  **Corrected after the first deployment (2026-11-29; review first-deploy-1).**
  - **The earlier claim was wrong.** It said the file capability "with `no-new-privileges` is
    still granted". Under `no-new-privileges` the kernel applies no file capability at exec.
  - **The bundle test hid it.** coturn had its own network namespace there, where Docker sets
    `ip_unprivileged_port_start=0`.
  - **What the host showed.** On the host's network the host's floor applies (Ubuntu's 1024). On
    Lightsail (Ubuntu 24.04, Docker 29.10.1) coturn ran with NoNewPrivs 1, CapEff 0 and CapBnd
    0x400, and logged "Cannot bind TLS/TCP listener socket ... :443: Permission denied".

  **The two options.**
  1. `security_opt: ["no-new-privileges:false"]` on coturn alone. An empty list leaves the
     daemon's default `true` in force. Measured on the host: CapEff 0x400, 443 bound. This was
     branch `fix/first-deploy-findings`'s first fix.
     - The cost: the image's setuid and setgid programs then elevate at exec. They are, listed from
       the pinned image: setuid `su`, `passwd`, `mount`, `umount`, `chsh`, `chfn`, `gpasswd`,
       `newgrp`; setgid `expiry`, `chage`, `unix_chkpwd`.
     - Capabilities stay bounded to `NET_BIND_SERVICE`, so running code as uid 0 needs a second bug
       in one of those programs.
     - With uid 0 in the host's network namespace an attacker would reach the metadata service,
       since the nftables rule matches uid 64534 only, and the host's abstract UNIX sockets.
  2. On the TURN host only, `net.ipv4.ip_unprivileged_port_start=443`, written by `provision.sh`
     to `/etc/sysctl.d/60-lem-turn.conf` and applied. coturn keeps the common hardening,
     `no-new-privileges:true`, and binds 443 with no capability in effect. `NET_BIND_SERVICE` stays
     in the bounding set only so that the binary can be executed.
     - The cost: any uid on that one host may bind 443-1023. The TURN host runs nothing else
       there: sshd is on 22, and lego's published 80 is root's docker-proxy. That is no more than
       coturn's `NET_BIND_SERVICE` granted anyway.

  **Chosen: the sysctl** (owner and reviewer, 2026-11-29). The security argument outranks the house
  rule that `provision.sh` changes no sysctl. The CP host still gets none, since nginx's low ports
  are its own namespace's (R1.4).
  - `provision.sh` reports the sysctl among its changes, and lists it as missing if the live value
    is above 443.
  - `lem-up` on the TURN role refuses, naming the value, if the floor is above 443, rather than
    leaving coturn looping on bind errors.
  - Also rejected: running coturn as uid 0 (always uid 0, the same exposure without any bug), and
    an nftables redirect of 443 to an unprivileged port (host-firewall NAT that no container test
    can show).

  **The bundle test.**
  - `deploy/test/turn.yaml` gives coturn's namespace the provisioned host's floor, 443.
  - It checks that `turns:` on 443 presents the certificate, and NoNewPrivs 1, CapEff 0, CapBnd
    0x400.
  - Planted with Ubuntu's 1024 back, 443 is refused.
  - `lem-up`'s refusal is planted too.
  - The hardening check requires `no-new-privileges:true` on every service, with no exception, and
    also refuses a list that holds both forms.
  - **The same class elsewhere:** only coturn uses host networking. nginx (CP), the warning
    listener and lego run on bridge networks in their own namespaces. nginx's floor of 80 is its
    own compose sysctl, in production as in the test (it worked on the host). The warning listener
    is on 9201, lego (TURN) on 8080 behind the published 80, and lem-control on 8082: none needs a
    port under 1024 in its own namespace. The test's only other such difference is `LEGO_NO_RANDOM_SLEEP`
    on both lego services: a timer's renewal may sleep at random in production, which `lem-renew
    --fresh` (R1.32) avoids for the first issuance.
- **R1.4. nginx binds 80 and 443 as uid 101** with no capability: `net.ipv4.ip_unprivileged_port_start=80`
  is set on its container only (a namespaced sysctl). lego (TURN) listens on 8080 behind the
  published port 80.
- **R1.5. Networks.** CP: `public` (nginx's published ports, `enable_ip_masquerade=false`: nginx
  cannot open a connection out), `edge` (internal: nginx and lem-control only), `outbound`
  (lem-control alone: the providers), `acme` (lego). lem-control listens on `0.0.0.0:8082` inside its
  own network namespace, which is unpublished and on `edge` and `outbound` only: the meaning of §3.1's
  "binds loopback, never 0.0.0.0" for a container. nginx resolves `control` through Docker's DNS
  every 10 s, so a recreated container's new address is picked up without a reload.
- **R1.6. Secrets and their readers.** A directory per reader (`/etc/lem/secrets/control`, `lego`,
  `turn`), 0700 and owned by the reader's uid, each file 0600. lego runs as the uid of the container
  that serves its certificate (101 on the CP, 65534 on the TURN instance), so the key it writes
  (lego writes every file 0600: measured) is readable by nginx or coturn and nobody else; nginx and
  coturn mount `certificates/` only, never lego's account key or the Route 53 key.
- **R1.7. Renewal** (lego 5.7.0). `lego run` both issues and renews (about a third of the lifetime
  left, or when ARI says so). `lem-renew` compares the certificate's digest before and after and only
  then sends nginx SIGHUP or coturn SIGUSR2; `worker_shutdown_timeout 24h` keeps old WebSockets on old
  workers. The timer runs twice a day with up to two hours' random delay. lego's Route 53 calls, as
  the test's fake recorded them: `ChangeResourceRecordSets` (one UPSERT, one DELETE per name),
  `GetChange`, `ListResourceRecordSets`; with `AWS_HOSTED_ZONE_ID` set it never calls
  `ListHostedZonesByName`, so the policy no longer allows it (R1.22, a narrowing of §4.2). ACME accounts are
  registered first (`lem-acme-account`, lego's `accounts register`), so CAA with `accounturi` can be
  published before the first certificate, as step 6 orders.
- **R1.8. The restore gate** (§9.1 step 1). `/etc/lem/enabled` is a directory that every
  long-running container bind-mounts with `create_host_path: false`; the restore launch script
  (`deploy/host/restore-user-data.yaml`, `cloud-init-per instance` in `bootcmd`, before Docker
  starts) removes it, so Docker cannot start nginx or lem-control from the snapshot, and `lem-up`,
  `lem-renew`, `lem-selfcheck` and `lem-maintenance` refuse to act. `lem-restore` runs §9.1's steps
  2-5 through a separate `admin` service (the server's image and data, no network, no gate) and
  opens the gate at the end.
- **R1.9. Two admin commands added** (`internal/cp/admin`, tested): `new-permit-key` writes a fresh
  key file beside the old one and renames it over (the next start withdraws the old key, L21), and
  `check` runs `PRAGMA integrity_check` on an existing database (it refuses to create one). With
  them the restore needs neither `openssl` nor `sqlite3`.
- **R1.10. The self-check's signals.** CP: a flag file in nginx's tmpfs, written with `docker compose
  exec` (no host mount); `/healthz` then answers 503. TURN: the warning listener is its own small
  nginx container on 9201, stopped while a warning holds. A warning is a certificate expiring within
  14 days, a root file system over 80 %, or `NTPSynchronized` not `yes`.
- **R1.11. The byte stop.** The default route's interface counters (rx + tx) added per UTC month in
  `/var/lib/lem/selfcheck`, a counter below its last value read as a reboot; at
  `LEM_BYTE_STOP_GB` × 10⁹ bytes (900) coturn is stopped and a marker kept, which `lem-up` honours;
  under the limit again (a new month, or the limit raised) the marker goes and coturn starts.
  `lem-selfcheck seed <GB>` seeds a rebuilt instance from Lightsail's console figure.
- **R1.12. Logs.** `json-file`, 20 MB × 10 per container: §9.3's "14 days" is approximate, as
  json-file rotates by size only. nginx's access log is JSON with the path alone (`$uri`), no query
  string and no Referer; its error log is at `error` level, whose lines still carry the request line
  (an authorization code there is single-use and bound to Lem's PKCE verifier: accepted).
- **R1.13. nginx.** Mozilla's intermediate TLS profile, HTTP/2, `ssl_reject_handshake` for names it
  does not serve, port 80 answering the dashboard's name only (301; anything else 444), HSTS
  `max-age=31536000` on the dashboard and label hosts, `large_client_header_buffers 2 1m` (R1.28),
  `limit_req` 30 r/s with bursts of 600 (R1.28) per address on the dashboard's and label hosts' static paths
  (not on `/auth/`, `/v1/`, `/__lem/`), every §4.3 row met; §4.3's "Harness today" column is the
  e2e template's, unchanged. `worker_processes 2`, not `auto`: on a 128-CPU host a reload (old
  workers kept, new ones started) took nginx past its 256-process limit and the container was
  killed (found by the bundle test); the instances have 2 vCPUs.
- **R1.14. Host.** No swap (silent here; every container has a memory limit). No host sysctl.
  Provisioning is a script run over SSH (`deploy/host/provision.sh`, idempotent), not a launch
  script: nothing secret may be in user data, and the only launch script is the restore flag.
  Docker from Docker's repository (fingerprint checked), `live-restore`, `no-new-privileges` by
  default; unattended upgrades take Ubuntu's security pocket and Docker's repository, never
  reboot; `lem-maintenance` reboots in the window when `/var/run/reboot-required` exists. The
  nftables table is Lem's own (`inet lem_host`), never a `flush ruleset`, applied on both
  instances; it also drops containers' traffic to the metadata service, as do IMDSv2 with hop
  limit 1.
- **R1.15. AWS** (`docs/operations/lightsail.md`, nothing created): bundles `micro_3_0` and
  `nano_3_0` in us-west-2a, IPv4 only (no AAAA, no IPv6 firewall), automatic snapshots at 09:00
  UTC (Lightsail keeps 7), health checks every 30 s with 3 failures, CloudWatch alarms 2 of 2
  minutes, `NetworkOut` alarms at 1 GB (CP) and 3 GB (TURN) per 5 minutes, 2 of 3 periods, a $30
  budget at 100 % actual and forecast. About $16.50-19.30 a month (the HTTPS check is an optional
  feature, +$1-2).
- **R1.16. Self-hosting** (`docs/operations/self-host.md`): the same bundle and lem.env; a DNS
  provider other than Route 53 by `LEM_ACME_DNS` and lego's dotenv file in the lego secrets
  directory; addresses by lem.env off AWS; `lem-backup`, which never copies the permit key, for
  backups. Not covered: a port other than 443 (R-7), a LAN-only CA.
- **R1.17. TURN URLs and coturn.** `control.json` lists `stun:` and `turn:` on UDP 3478 and `turns:`
  on TCP 443 (coturn.md's production list). The entrypoint fills the template's CHANGE lines from
  the environment and the secret file at every start (a rebuilt instance's new private address),
  writes the result with the secret to tmpfs 0600, and fails on any line it could not fill.
- **R1.18. `deploy/pins.env`** gains nginx 1.30.8 (alpine-slim), lego 5.7.0 and the three base
  images, beside R-6's coturn line; only its header comment changed otherwise.
- **R1.19. Not built:** a co-located variant (Q3 (b)), R-7's non-443 lane, stage 2's meter.
- **R1.20. Tests** (`scripts/bundle-test.sh`, `deploy/test/`, CI `bundle.yml`): the two
  production compose files and the host scripts in containers, on an internal network, against
  fakes: `internal/deploytest/fakeaws` (the zone's DNS and a Route 53 API that decides every call by
  the rendered IAM policy, evaluated as IAM does), pebble, the fake OIDC provider, two machines and
  the probe (`e2e/probe/bundle_test.go`, `TestBundle*`, plus the baseline tests). Each
  security-relevant setting's defect is planted in a container and its check seen to fail, then to
  pass once restored; the table is in `deploy/test/out/plants.txt` and the run's report. What it
  cannot test (the host's provisioning, nftables, units, the gate's bind mount, IMDS, masquerade
  off) is checked on the instance (step 7, the drill).

Changes after review deploy-bundle-1 (2026-11-29):

- **R1.21. The shared account** (owner decision: Lem stays in the existing account for the alpha;
  nothing else there is touched). Everything is `lem-*` and tagged `project=lem` where the service
  takes tags; the budget is filtered to that cost-allocation tag (automatic snapshots, which keep
  no tags, and the shared zone are outside it); Lightsail's one email contact per region is shared
  and checked first; snapshots hold every Lem secret and anyone with Lightsail rights in the
  account can read or delete them. A dedicated member account is recommended before sign-up opens
  (§11.3). `lightsail.md` step 0 saves the zone and stops if any of Lem's names exists, and every
  Lem record is made with `CREATE`, so nothing is replaced.
- **R1.22. The Route 53 key, narrower than §4.2:** no `ListHostedZonesByName` (it lists every zone
  in the account), `GetChange` on `change/*` only, and every statement only from the CP's static IP
  (`aws:SourceIp`, `LEM_CP_PUBLIC_IP`; it moves with the IP on a restore). The fake evaluates
  `IpAddress` with the caller's address; the source and the listing are planted. Route 53's own
  page on IAM conditions documents `aws:SourceIp` (review deploy-bundle-2; `lightsail.md` step 6
  cites it); a wrong address shows as AccessDenied on the first staging renewal.
- **R1.23. Backups (§9.1) as Lightsail has them:** the restore uses automatic snapshots
  (`create-instances-from-snapshot --source-instance-name lem-cp
  --use-latest-restorable-auto-snapshot` or `--restore-date`); because automatic snapshots are
  deleted with their instance, a weekly `copy-snapshot` to a manual one (the owner's calendar, 4
  kept), and `lem-cp` is never deleted before that copy exists.
- **R1.24. The gate fails closed without the launch script** (§9.1 step 1). `provision.sh`
  records the instance id; `lem-gate.service` (before `docker.service`, after
  `cloud-init-local.service`) removes the gate whenever cloud-init's id differs, so a snapshot
  restored without user data still cannot serve; `lem-restore` records the new id. The launch
  script stays as a second barrier. Tested in the bundle test with a volume subpath standing in
  for the bind mount, and planted.
- **R1.25. TURN rebuilds and CAA:** the ACME account keys of both instances are copied off the
  host `age`-encrypted after registration and restored before a rebuilt TURN instance asks for a
  certificate (otherwise replacing `turn.lem.gg`'s CAA is an explicit step); `lem-acme-account
  --print`/`--route53-batch` derive the CAA values from the accounts lego holds, which the bundle
  test checks statically (pebble checks no CAA); the drill relay has its own name,
  `turn-drill.lem.gg`, as HTTP-01 for `turn.lem.gg` reaches production.
- **R1.26. The self-check fails loud:** it counts and enforces the byte stop before asking the
  metadata (stopping coturn by its labels needs no compose interpolation), keeps the last
  addresses for the boot, and `OnFailure=` runs `lem-signal-failure`, which raises the warning
  signal without reading lem.env. Planted.
- **R1.27. Host details:** dedicated uids 10001, 64101 (nginx, CP lego) and 64534 (coturn, TURN
  lego), which `provision.sh` refuses to share with a host account; it refuses Ubuntu's
  `docker.io` and an existing `daemon.json` that differs; nftables drops only `LEM_PRIVATE_DROP`
  (Lightsail us-west-2: 172.26.0.0/16; a self-hoster's LAN and Tailscale must not be in it) and
  drops coturn's uid's traffic to the metadata service in `output` (host networking escapes the hop
  limit); nginx cuts slow headers at 10 s and limits requests at once per address against the 1
  MB header allowance (both planted; the limit's shape is R1.28); off-host copies of `lem-backup`
  are `age`-encrypted.

Notes from review deploy-bundle-2 (2026-11-29):

- **R1.28. Requests at once, by protocol.** nginx counts every concurrent HTTP/2 request as a
  connection, and a browser coalesces the dashboard and every label host onto one HTTP/2
  connection, so round 1's single 64 refused one person's page load (the bundle test's
  `TestBundlePageLoad` shows it with 64 planted back). Two zones keyed by `$http2`: HTTP/1.1
  connections (the WebSockets, held for hours, each with up to the 1 MB lem-control accepts) 64
  per address, 128 MB of held headers, under nginx's 192 MB; HTTP/2 requests 512 per address with
  `http2_max_concurrent_streams 128` (four browsers behind one address). Short HTTP/2 requests
  held by a client that stops reading could still push nginx to its memory limit; that is an
  out-of-memory restart, like any flood one instance cannot absorb (reasoned). The static paths'
  burst went from 300 to 600: the dashboard and ten frames, loaded twice, from one address, see no
  429. All three planted. Review 3 (N5): `large_client_header_buffers 2 1m` in place of `4 1m`, so a
  request holds at most 2 MB of header buffers by configuration rather than by lem-control's 1 MB
  limit; O-20's 700 KB Cookie and nearly 1 MB of headers on two lines still pass over HTTP/1.1 and
  HTTP/2 (`big-cookie-*`, `big-headers-*`), and so does the page load.
- **R1.29. Cost guards that work in the shared account.** The guard is a budget filtered by
  service (Amazon Lightsail), after a check that nothing else in the account, in any region, uses
  Lightsail (if anything does, stop and ask the owner), plus Cost Anomaly Detection on the
  account's AWS-services monitor with a daily email (free; 10 days of history; no Route 53). The
  tag budget is a report, made a day after tagged resources exist. Unverified: whether Lightsail's
  transfer-overage line items carry the instance's tags.
- **R1.30. The gate's ordering and false closures.** `lem-gate.service` is also ordered after
  cloud-init's network stage (`cloud-init.service`, `cloud-init-network.service`), which writes the
  instance id when the datasource is found only there. A gate closed on the instance it was opened
  on (cloud-init's data lost) is reopened by `lem-gate-boot --same-instance`, which asks the
  metadata service (IMDSv2) and reopens only when it names exactly the recorded id; a snapshot's
  new instance has another id, so it cannot skip a restore. Tested with a stand-in for the
  metadata service, and planted.
- **R1.31. The production image is the signed release's.** `lem-build-image --release DIR`, in a
  clean checkout of the release's tag, builds `deploy/control/Dockerfile.release`: `lem-release
  verify -pinned` (the checkout's pinned key set) over the release directory, then the release's own
  `lem-control_V_linux_amd64.tar.gz` unpacked into the image (labels and
  `/usr/share/doc/lem-control/RELEASE` record version, commit and manifest hash). The source build
  (`deploy/control/Dockerfile`) stays as the documented fallback, recorded in the release notes as
  not the signed artifact; it is the only path until the first signed release (the key ceremony was
  done on 2026-11-29, key ID `7203A5CFE7822481`). The bundle test runs its CP
  on an image made this way from a test release signed by a throwaway key its ceremony tree pins,
  and an unsigned, altered or wrongly signed release is refused (the verification planted out:
  the unsigned one is accepted). It also refuses unless the tag `v<version>` names the manifest's
  commit (review deploy-bundle-3 N4): the pinned key set comes from the release's own tag; planted.

Notes from the first deployment (2026-11-29, trunk bfd3984):

- **R1.32. What the real hosts showed, and the fixes.**
  - **coturn and 443:** R1.3, corrected: the TURN host's port floor 443 (`provision.sh`), coturn
    under `no-new-privileges` with no capability in effect, `lem-up` refusing a higher floor, and
    the host's abstract UNIX sockets checked at first start (`deploy.md`).
  - **`lem-acme-account` on the TURN host** did not fill the relay's addresses that the compose
    file interpolates for every service. It now calls `lem_turn_addresses`, as `lem-renew` and
    `lem-up` do. The bundle test runs it with both addresses empty and a stand-in for the metadata
    service (planted).
  - **Staging, then production:** lego sends the staging certificate as ARI's `replaces`, which
    production refuses, and may first sleep at random.
    - What `lem-renew --fresh` does: it moves this instance's certificate files to
      `certificates.replaced/` and issues as for a first certificate.
    - An EXIT trap, with HUP, INT and TERM turned into exits, moves them back unless a new
      certificate is in place and parses. It then checks that they are back, and says loudly if
      not.
    - `certificates.replaced/` is removed only after that check. A leftover from an earlier run is
      put back first, and never deleted.
    - Every `lem-renew` takes a `flock`, so the timer cannot run during a hand-run `--fresh`.
    - `lem-renew` exits non-zero whenever lego fails, and then reloads nothing.
    - Planted three ways (review first-deploy-1): the trap's restore removed (lego failing), the
      leftover's restore removed (a stranded `certificates.replaced/`), and the trap removed (a run
      killed by SIGTERM while lego waits on a CA that never answers).
    - **Review first-deploy-2 (F1):** nothing ends the trap early. Its first line ignores HUP, INT
      and TERM (a second Ctrl-C), and it runs with `set +e`, so its check and its message always
      run even when the restore itself fails. The restore moves the `.crt` last, so that an
      interrupted restore stays a leftover the next `--fresh` recognises. `cert_ok` also requires
      the `.key`. A first-ever `--fresh` that fails no longer claims a previous certificate (F5).
      Planted: the trap's `set +e` removed, with every `docker compose` call failing once lego is
      in flight, loses the "NOT back … by hand" message.
    - **F6:** the self-check also warns on the TURN host when the port floor is above 443, because
      coturn at boot is started by Docker's restart policy, not by `lem-up`. The warning listener
      closes. Planted.
  - **The image's identity** across machines is the tar's SHA-256: the classic and containerd
    image stores give the same image different ids. `lem.env` pins the id `docker load` prints on
    the instance (R1.2). An id that is stable across stores is not verified.
  - **`lem-stack.service`** is `Type=oneshot`, `RemainAfterExit=yes`, enabled by `provision.sh` but
    not started. After a hand-run `lem-up` it stays inactive until the next boot or `systemctl
    start`; `deploy.md` says so. `systemctl start` is a no-op once the unit is active, so the
    runbooks run `lem-up` to bring the stack up after a change.
  - **Runbook corrections:** Lightsail's key-pair fingerprint is the MD5 of the DER public key;
    the Lightsail budget is $45 and also counts the account's other Lightsail instance (owner,
    2026-11-29); the first source build needs `LEM_ALLOW_UNTAGGED=1`.

## 17. Implementation notes: R-8 (2026-11-30, branch `feat/relay-allowance`)

What was built for Appendix C, stage 2 of §3.6, and every place the build differs from the text,
with the reason. The files: `internal/cp/relay` (the CP's ledger: reports, the mint decision,
fail-closed, `GET /v1/relay/usage`), `internal/cp/relaymeter` (`lem-control relay-meter`: the log
grammar, the tailer, the session map, the reports, the CLI client), `internal/cp/store/relay.go`
and migration 7 (`relay_handles`, `relay_usage`, `relay_meter`), `internal/cp/live/api.go` (the
mint), `internal/cp/config` (`turn.allowance`), the wire contract (`relay` in
`connection.create.response`, `relay.usage.response`, the problem `relay_exhausted`), the
dashboard (`runtime/connection.ts` step 12, `components/RelayUsage.tsx`), the bundle
(`deploy/turn/compose.yaml` `meter`, `coturn-entrypoint.sh`, `lem-up`, `lem-selfcheck`,
`lem-maintenance`, the CP's nginx template, `control.json.template`, `lem.env.example`,
`provision.sh`), the harness (`e2e/compose.yaml` `meter`, the `allowance` lane) and
`docs/operations/deploy.md` ("The relay allowance").

- **R8.1. The value.** `turn.allowance` in `control.json` (`"7GB"`, `"50MB"` or bytes; absent or
  empty: unlimited, no meter, no route), filled from `LEM_TURN_ALLOWANCE` in `lem.env` on both
  instances (the TURN instance reads it to run the meter). Hosted: **7 GB** (owner, 2026-11-30, with
  each delivered byte charged once, R8.20; it was 20 GB counted in and out at both ends) (10^9 bytes, as Lightsail
  counts). `relay.Ledger.Decide` reads it for every user; a per-user value waits for a plan field
  (C.1). Under an allowance `turn.ttl` above 2m is refused at start; the bundle now renders `1m`
  for every deployment, metered or not: expiry is checked once per session (H3), so a short TTL
  costs nothing.
- **R8.2. Deviation: the signature covers the exact body.** C.5 signs `boot ‖ seq ‖ body`; the body
  already carries `coturn_boot` and `seq`, so the meter signs the body's bytes alone
  (`X-Lem-Relay-Signature`, unpadded base64url of HMAC-SHA256(K_m, body)), which has no
  concatenation to get wrong. The CP accepts only the body's canonical encoding (re-encoding the
  decoded report must give the same bytes), so no duplicate, case-folded or unknown member, and no
  other spelling of a number, passes even when signed. The report is not in the wire catalogue: the
  meter and the CP are one binary, and `internal/cp/relay/report.go` is the contract.
- **R8.3. Deviation: the mint trigger is an alert, not a fail-closed.** C.7's "≥ 5 mints in 5
  minutes with `allocs` = 0" is read with `allocs` = the `allocation new` lines in the report's
  interval (a gauge of open allocations reads 0 between short connections), and with only
  **relay-only** mints counted: the host end of a relay-only connection always allocates (the engine
  is given the relay alone), while a browser on an `auto` connection that goes direct need not (the
  first harness run counted every mint, and the WebKit lane failed closed twice in 10 minutes with
  no meter fault). Mints count only once older than 30 s. **It refuses no one** (review
  relay-allowance-1 B-2; owner's decision, 2026-11-30): one signed-in user could trip it with five
  relay-only requests that never reach the offer, and with open sign-up accounts are free, so a
  distinct-users threshold would not hold either. It is logged at Warn (`relay: alert`) and sent to
  the meter (`alert` in the answer), whose status then warns, so the TURN warning listener closes
  and the operator is paged. What remains for a meter blind to allocations: the unmapped trigger on
  relayed bytes (R8.16), the alert, and the byte stop.
- **R8.4. Deviation: the CLI password is not hashed.** It is its own secret file, as §6 says
  (`/etc/lem/secrets/turn/turn-cli-password`, 0600 64534, read by coturn's entrypoint and the meter
  only), and coturn's entrypoint writes it in clear into the rendered configuration, the tmpfs file
  (0600) that already holds the TURN secret in clear. Hashing needs `turnadmin -P -p <password>`,
  the password on a command line, and protects nothing that file's TURN secret does not already
  give away. The CLI binds coturn's default 127.0.0.1:5766; `TestRelayAllowanceCut` sees `cs` work.
- **R8.5. Deviation: the TURN warning comes from the meter.** C.7 has the CP close the TURN
  warning listener on fail-closed; the CP cannot reach the TURN host. The CP logs every change at
  Warn (`relay: fail closed`, `relay: open again`) and puts the reason in its answer
  (`fail_closed`); the meter writes `warn <reason>` to its status file, as it does once its own
  reports go unacknowledged for 60 s; `lem-selfcheck` raises the warning (the listener closes) for
  a status that is not `ok` or is over 2 minutes old (a dead meter). A dead CP is the CP's own
  health check.
- **R8.6. Reports in flight.** The meter persists `{inode, offset, boot, seq, map, queue, over}`
  at every report it cuts and every acknowledgement; the position and map are those of the last
  cut, so a restarted meter re-reads what it had read but not cut, and its unacknowledged reports
  go first, unchanged. While a report is unacknowledged no new one is cut (the next one gathers
  everything since), so an outage of the CP does not queue a report per 10 s; at a `Coturn Version`
  banner the old boot's usage is cut at once. The CP counts a `(coturn_boot, seq)` once and only
  above its stream's last seq; a replay is acknowledged, counts nothing, and is no sign of life. A
  meter whose state file is lost starts a new boot from the current file's start and charges its
  contents again: over-charging, never under; the state lives in `/var/lib/lem/meter`.
- **R8.7. The clamp.** A user's charge in one report is at most R × max(time since the previous
  counted report, the span the report says it covers, F), R = 16 × 2 × `max-bps` = 20 MB/s (two
  charged directions per allocation, R8.20). The
  signed report carries `span_ms` (since the meter's previous cut, capped by the meter at 10 minutes,
  the most the CP accepts, R8.19): the report
  cut after a CP outage covers the outage but arrives one step after the queued one, so the
  arrival spacing alone under-charged it (review relay-allowance-1 S-2); the excess is logged at Warn and not
  counted. Whether coturn's `rb` counts packets `max-bps` drops is not measured (H8): if it does, a
  saturating user is under-charged by the clamp, never over-charged.
- **R8.8. Unknown handles.** Usage of a handle no mint recorded is charged to no one and logged at
  Warn. Only a holder of the TURN secret, a credential minted before this migration, or one minted
  after a restored snapshot was taken can produce one; it is not counted toward the unmapped
  trigger (the harness's own self-minted credentials would trip it).
- **R8.9. The grammar, hardened.** Beyond C.3: a line of 1,023 bytes or more is refused whole
  (coturn renders a record into 1,024 bytes, so its end may be a client's text); the timestamp
  prefix is the ISO form the pinned coturn writes; the realm is the configured one; a usage or
  closed line acts on a mapped session only if its username is the one the session's `allocation
  new` named (else unmapped, or ignored). Golden lines: `internal/cp/relaymeter/testdata/
  golden-4.19.2.log`, from the harness's coturn; re-captured at every coturn bump (§3.7).
- **R8.10. Kill cadence.** The meter reads the log every second, so a new session of an over user
  is ended about a second after coturn logs it; a session still mapped 5 s after its `cs` is sent
  `cs` again. With reports unacknowledged for 60 s every mapped session is ended, and every new one,
  until a report is acknowledged.
- **R8.11. What the user sees.** `connection.create.response` carries `relay: "exhausted"` or
  `"unavailable"` when it holds no TURN entry; the dashboard's connection says "Direct only: relay
  allowance used up." (or "Direct only: the relay is unavailable right now."), and does not fall
  back to the relay (§3.6, step 11, needs one). A relay-only request is refused `relay_exhausted`
  (403) or `unavailable` (503, which the dashboard waits out as an outage). The machine list shows
  "Relay this month: 3.2 of 7 GB, resets 1 December", or the warning "Direct only: relay allowance
  used up. It resets 1 December."; `GET /v1/relay/usage` answers `not_found` without an allowance,
  and the line is not shown.
- **R8.12. Deployment.** `meter` (profile `meter`) runs the CP's image as coturn's uid in the host's
  network namespace, with coturn's log directory read-only, its state directory, and two files
  read-only: the CLI password and `turn-meter-key`, K_m itself, which the operator derives on the
  workstation (`lem-control relay-meter-key`); the meter never holds the TURN secret, with which it
  could mint relay credentials (review relay-allowance-1 N-1); `lem-up` starts it when `LEM_TURN_ALLOWANCE` is set, also while the byte stop holds.
  coturn, with `LEM_TURN_METER=1`, adds `verbose`, `cli` and `cli-password` and logs to
  `/var/log/lem-coturn/turn.log`; `lem-maintenance` rotates it weekly and `lem-selfcheck` whenever
  it passes 200 MB (rename, SIGHUP; review S-3: `verbose` turns a flood of small requests into
  disk), so the two files hold about 400 MB at most. The CP's
  nginx passes `/v1/relay/report` from `LEM_TURN_REPORT_FROM` only. The operator steps are in
  `docs/operations/deploy.md`, "The relay allowance". Not run on AWS.
- **R8.13. Tests.** `SECURE:` unit tests, each seen failing with its control removed (the PR lists
  the plants): `internal/cp/live/relay_test.go` (over the allowance: no TURN entry, relay-only
  refused, direct created, another user unaffected; signature, Origin, Fetch Metadata, cookie and
  canonical-body refusals count nothing and keep nothing alive; a replayed or stale `(boot, seq)`
  counts once; the clamp, with the report's span and its cap; each fail-closed trigger; one
  user's relay-only mints alerting without closing relay for anyone; the handle recorded before the
  credential leaves; the TTL cap) and `internal/cp/relaymeter/meter_test.go` (golden lines; usernames with
  `>`, `,`, `=`, an `ERROR wrong username:` line with a forged `allocation new`, another realm or
  level, a truncated line: charge no one; a session without `allocation new`, or after a coturn
  restart reusing an old ID: unmapped; a TLS `allocation new` mapped; `cs` for an over user's
  sessions and its new ones; `cs` for all after 60 s unacknowledged; an unauthenticated session's
  client bytes never unmapped; a refusing CLI and a missing log warning; a line written late to
  the rotated file counted; resume and rotation). `scripts/harness-test.sh` checks the log's size
  bound. Harness:
  every lane runs with the meter and a 20 GB allowance (the forced-relay specs included); a fifth
  lane, `allowance` (`control-allowance.json`, 50 MB), runs `TestRelayAllowanceCut` (a relayed
  download cut within 15 s of the CP counting the user over; auto then direct only, relay-only
  refused, a fresh credential's session ended on sight; the report path refused by nginx from
  anywhere but coturn's address) and `TestRelayAllowanceMeterDown` (the meter stopped: fail-closed
  within 60-90 s; back: open within two intervals). The stage-1 probe tests poll with self-minted
  10-minute credentials, as the CP's TTL is now 1 minute.
- **R8.14. Deviation: two intervals of grace after a CP start.** C.7 gives one. The meter's next
  report can come a full interval after the CP is back (the harness saw the fail-closed Warn at
  every start, the first report following within a second), so the grace is two intervals: 20 s in
  which a CP that has just started, with no fresh report, still mints relay credentials. The meter
  also sends its first report as soon as it starts.
- **R8.15. Open.** H8 (the meter against the byte-stop counter), H9 (overshoot and time to kill
  under 16 hostile allocations at 1,500 B and 64 KB) and H10 (mint to first allocation; `cs` from
  the meter measured only as the allowance lane's cut; final usage at SIGTERM) are not measured; the
  50 MB lane logs its cut time (`MEASURE H9`). Appendix C's numbers still assume `user-quota` 8 in
  places (§11.1, R-6 "Left"). The relay cost for unverified accounts (§3.6, "Sign-up abuse") is not
  part of R-8 and stays open before sign-up opens.
- **R8.16. Unmapped means relayed bytes (review relay-allowance-1 B-1).** coturn logs client-side
  usage for every TCP or TLS session, authenticated or not, counting each message before it parses
  it, and its username field is empty or the client's choice; a stranger could push 50 MB of it in
  5 minutes and close relay for everyone. The meter now counts toward `unmapped` only the `peer
  usage` bytes of a session it cannot attribute: coturn counts peer bytes only on a relay endpoint,
  which only an authenticated Allocate makes. A client-side usage line of an unmapped session is
  dropped. A meter blind to `allocation new` still sees relayed bytes on unmapped sessions and still
  trips the trigger.
- **R8.17. The meter's own failures are seen (review relay-allowance-1 S-1, S-4, S-5).** The meter
  logs in to coturn's CLI once an interval when it ended nothing meanwhile; a refused password or a
  silent CLI turns its status to `warn coturn cli: …` until a login works, so a password rotated on
  one of coturn and the meter alone pages. A missing log file turns it to `warn coturn's log file …
  is missing`. At rotation the tailer reads the old file to its end once more after it sees the new
  one, so a line coturn writes between the meter's last read and its look at the name is not lost.
  The deployed nginx restriction has its own bundle check and plant
  (`TestBundleHeaders/relay-report-turn-only`, S-6).
- **R8.18. What is charged (review relay-allowance-2 S-8).** coturn counts a datagram that reaches
  a relay port as the allocation's peer-side received bytes before it checks the permission
  (`ns_turn_server.c:5546`, the check at `:5560`), so anyone spraying UDP at 49160-49999 would bill
  whoever holds the port, and could burn a user's allowance. A user is therefore charged, per
  allocation, the client side's received and sent bytes (what the user's own client sends, and
  what coturn sends it: relayed data only from permitted peers, `:4884`) and the peer side's sent
  bytes (what coturn relays out for the client, after the permission check, `:3375`, `:4660`),
  never the peer side's received bytes. (That first fix charged a byte relayed through both ends
  3 times; R8.20 supersedes it with each delivered byte once.) The unmapped trigger counts only the
  peer side's sent bytes, so the spray cannot trip it either.
- **R8.19. The meter cannot be wedged by a refused report (review relay-allowance-2 B-4).** The
  meter caps a report's span at `MaxSpan`, which the CP refuses past: after a CP outage longer than
  10 minutes the catch-up report was refused, re-sent unchanged and refused for good, every later
  report stuck behind it, relay failed closed for everyone. More generally a report the CP refuses
  as such (400, 413) is dropped, not re-sent: its usage is lost (under-charged), and the meter's
  status warns for an hour. 401, 403, 404 and 5xx are the deployment's to fix and the same report
  is sent again.
- **R8.20. Each delivered byte charged once (owner, 2026-11-30).** The allowance measures the
  user's own data. Per allocation the meter charges (1) the peer side's sent bytes, what coturn
  relays out to a permitted peer for the client, payload only; and (2) the client side's sent
  bytes, what coturn delivers to the client from permitted peers, unless every peer the session
  permits is coturn's own relay address (its relay-ip and external-ip): then the bytes
  came from another allocation on this server and were charged on their way out, as (1). It never
  charges the peer side's received bytes (R8.18) nor the client side's received bytes (what the
  client sends to a peer is (1); what it sends to coturn itself relays nothing). The session's
  permitted peers come from coturn's `peer <address> lifetime updated` lines, logged for every
  permission before data from that peer can reach the client (`ns_turn_server.c:1034`, from
  CreatePermission `:3409` and ChannelBind `:1056`). A session is internal only while every
  permission it has had is the relay address; one elsewhere, ever, and it is external for good; no
  permission yet counts as external. So a 1 MB transfer charges 1 MB when both ends are relayed
  (the sender's peer-side sb), when only the sender is (its peer-side sb), and when only the
  receiver is (its client-side sb). **Exactness:** (1) is payload exactly; (2) also counts coturn's
  framing to the client (a 4-byte ChannelData header, padded to 4 on TCP and TLS, or a ~36-byte
  Data indication) and its answers to the client's requests, so when only the receiver is relayed
  the charge is the payload plus about 0.3 % (channels, 1,200-byte packets) to 3 % (indications).
  coturn's counters give no payload-only figure for that direction except the peer side's
  received bytes, which strangers can inflate (R8.18). **The relay addresses come from coturn
  itself** (review relay-allowance-4 N-a): coturn's entrypoint writes the relay-ip and external-ip
  it gives coturn to `relay-ips` beside the log, at every start, and the meter reads that file at
  every step (`-relay-ips-file`). A flag of the meter's own could name an address coturn does not
  have, and traffic from it would go uncharged; now the two cannot disagree. A missing file makes
  no session internal: both ends charged, over, never under. An allocation's two charged
  directions make R = 20 MB/s. The unmapped trigger counts (1) only. Tests:
  `TestMeterChargesEachByteOnce` (each topology, 1 MB exactly), `SECURE:`
  `TestMeterInternalOnlyWhenEveryPeerIs`, `SECURE:` `TestMeterRelayIPsFromCoturnOnly`.
  **Residuals.** (a) An `auto` connection relayed at both ends (both browser and machine behind
  NATs that need the relay, before the 15 s fallback) is probably charged twice: the browser
  installs a permission for each remote candidate it checks, the machine's public server-reflexive
  address among them, which makes the receiving session external, so the byte is charged as the
  sender's peer-side sb and again as the receiver's client-side sb. Read from how browsers gather
  and check candidates (review relay-allowance-4 N-c), not measured; an over-charge, never an
  under-charge, but it shortens how far 7 GB goes for such users. Relay-only connections are not
  affected: both ends offer relay candidates only. (b) An internal session's client-side sb also
  carries coturn's own small answers from its listener (STUN replies), uncharged; they carry no
  content a client chooses and relay nothing (N-b).

---

## Appendix A. Sources (read 2026-11-28)

| Ref | Source |
|---|---|
| W1 | AWS Lightsail pricing: bundles; allowance (both directions count, only outbound overage is billed, at $0.09/GB); snapshots; half-allowance regions |
| W2-W5 | AWS pricing for EC2, VPC and Route 53; Holori and Economize (third parties) for t4g.small |
| W6-W9 | Let's Encrypt CAA; AWS Route 53 IAM conditions; lego Route 53 provider; hstspreload.org |
| W10-W12 | Google: discovery document, security bundle, OpenID Connect and brand verification |
| W13-W15 | Microsoft `consumers` discovery document and OIDC on Learn; GitLab discovery document |
| W16 | AWS: how Route 53 health checks behave |
| W17 | coturn 4.6.2 source: `netengine.c`, `ns_turn_server.c` and `mainrelay.c` read here; `ns_ioalib_engine_impl.c` and the image Dockerfile read by review 2 |
| W18 | Lightsail firewall and alarm documentation (reviews 1 and 2) |
| W19, W20 | Debian security tracker (coturn); Red Hat Bugzilla 2442659 |
| W21-W23 | Let's Encrypt: "From 90 to 45", end of expiry emails, DNS-PERSIST-01 (review 1) |
| W24-W26 | nginx `$host`; Google OAuth production readiness; Microsoft optional claims reference |
| W27 | coturn 4.19.2 source (tag `4.19.2`, `32d62f3`, the current release), with 4.18.0 and 4.6.2 compared: `userdb.c`, `ns_turn_server.c`, `ns_ioalib_engine_impl.c`, `prom_server.c`, `turn_admin_server.c`, `ns_turn_utils.c`, `README.turnserver` |
| W28 | Lightsail FAQ: allowance "aggregated for instances of the same bundle … in a region"; recreating an instance does not reset it |
| W29, W30 | Synapse `rest/client/voip.py` (`"%d:%s" % (expiry, user_id)`), `docs/setup/turn/coturn.md` (`user-quota=12`). Cloudflare Realtime TURN docs (`customIdentifier`, revoke, $0.05/GB past 1,000 GB); Twilio NTS API (TTL ≤ 24 h, no revoke); Tailscale `derpserver.go` (`PerClientRateLimitBytesPerSec`) |
| W31 | NSA press release of 2 December 2026 on an immediate transition to post-quantum cryptography, https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/ (it refused an automated read on 2026-12-03; its content here as the secondary source quotes it): hybrid key exchange, X25519MLKEM768 acceptable; the inventory guidance flags every elliptic curve but P-384 and P-521. Secondary: F. Valsorda, https://words.filippo.io/nsa-advisory/ (read 2026-12-03; his reading that the curve list hints at a classical weakness of 256-bit curves is unconfirmed) |
| W32 | AWS, Route 53 Developer Guide, "Values that you specify when you create or update health checks" (read 2026-12-03): "If you choose HTTPS, the endpoint must support TLS v1.0, v1.1, or v1.2." |

## Appendix B. Responses to reviews 1 and 2

**Review 1:** every must- and should-change finding accepted (S14 reworded, S12's stopgap dropped).
**Review 2:** everything accepted (M1 → §7.1, step 3a, Q2; M2 → §3.6, H6, H7; M3 → §9.1; M4 → step
8), and every listed cut made. **Review 3:** M1-M3 and the notes → Appendix C, §6, §9.3; its
option (d), stage 1 now, is the default (§3.6, Q6); `turn.go:122`.

## Appendix C. Stage 2: the per-user monthly allowance (R-8)

*Amended 2026-12-04 ([ADR-0011](0011-publishing-apps.md) §10.2-§10.3):* each user gets a second relay handle and pool for visitors to their publications (5 GB a month on the free plan), metered by the same meter; a grantee on a share relays on the grantee's own allowance (§3.6, unchanged). Every allowance is read through `entitlements.For(user)`.
*Withdrawn in part 2026-12-08 with ADR-0011:* there is no visitor handle or pool; a user's own allowance is read through `entitlements.For(user)` (built), and a grantee relays on the grantee's own.

Ready to build; it answers `adr-0006-3.md` M1-M3 and its notes. coturn 4.19.2 [W27]: usage deltas
every 4,096 packets and at close, none skipped under `no-tcp-relay`
(`ns_ioalib_engine_impl.c:4916-4997`); `allocation new` plain or TLS (`:4785-4797`); `closed (2nd
stage)` after the final usage (`ns_turn_server.c:4690`, `:4769-4772`); session IDs restart with
coturn (`:860-861`, `:5676`); USERNAME stored before the integrity check, and unauthenticated
packets counted (`:3815-3827`, `:5149-5152`); usernames without spaces
(`ns_turn_utils.c:1106-1127`); `cs <session>` (`turn_admin_server.c:590-594`). Golden lines are the
contract (the format changed after 4.6.2).

1. **Config and mint.** `turn.allowance` (absent: unlimited, no meter; hosted: 7 GB, §17 R8.1) is what
   `relay.Allowance(user)` returns until a plan field does. With it, `turn.ttl` ≤ 2m (hosted: 1m),
   as Lem never restarts ICE [V] (H10). Tables `relay_handles(handle, user_id)` (written at mint),
   `relay_usage(user_id, month, bytes)` and `relay_meter(coturn_boot, seq, seen_at)`.
2. **Meter**: `lem-control relay-meter`, the CP image, in coturn's network namespace (host). It
   reads coturn's `log-file` from a volume coturn writes and it mounts read-only; weekly rotation by
   rename plus SIGHUP (`ns_turn_utils.c:578-591`); it follows the inode and drains the old file.
3. **Grammar.** A line counts only if it is the pinned prefix and level `INFO` [A: the golden lines
   fix it], then exactly one of `Coturn Version …`; `allocation new, realm=<R>,
   username=<\d+:([a-z2-7]{16})>, lifetime=\d+(, cipher=\S+, method=\S+)?`; `(peer )?usage:
   realm=<R>, username=<[^ ]*>, rp=\d+, rb=(\d+), sp=\d+, sb=(\d+)`; `closed \(2nd stage\), …`, each
   ending `\(session (\d{18})\)$`. Usernames hold no space, so no field after one can be forged.
4. **Map** session → handle, for the current coturn process only: reset at the `Coturn Version`
   banner, which starts a new `coturn_boot`; added by `allocation new`, deleted at `closed`. Usage of
   a mapped session adds `rb + sb` to its handle; of an unmapped one, to `unmapped`, charging no one.
5. **Report.** The meter persists `{offset, map, coturn_boot, seq}`, then every F = 10 s, even empty,
   POSTs `/v1/relay/report` `{coturn_boot, seq, allocs, unmapped, usage: [{handle, bytes}]}` until
   acknowledged, signed HMAC-SHA256(K_m, boot ‖ seq ‖ body), K_m = HMAC(TURN secret, "lem relay
   meter v1"). nginx allows the path only from the TURN address; the CP refuses an `Origin`, adds
   each `(coturn_boot, seq)` once in the UTC month of receipt, clamps a user's delta to R × the time
   since the last report (excess at Warn), and answers with the users over their allowance.
6. **Kill**: `cs` over the CLI for every session of an over user, new ones on sight; after 60 s
   without an acknowledged report, every mapped session.
7. **Refuse.** Over the allowance: STUN only, `relay: "exhausted"` in `connection.create.response`,
   and `relay_exhausted` for relay-only. **Fail closed** (`relay: "unavailable"`, Warn, the TURN
   warning listener closed) on: no report for 60 s (`seen_at` persisted; one interval of grace after
   a CP start); ≥ 5 mints in 5 minutes with `allocs` = 0; `unmapped` over 50 MB in 5 minutes.

**Numbers.** 7 GB per user per month (owner, 2026-11-30), each byte the relay delivers charged
once (as built: §17 R8.20). With R = 16 × 2 × `max-bps` = 20 MB/s (§17 R8.7), the overshoot
O ≤ (F + TTL) × R + 16 × 4,095 × P is 1.4 + 0.1 ≈ 1.5 GB at P = 1,500 B and 1.4 + 4.3 ≈ 5.7 GB at
64 KB [A]; a legitimate user is cut within F, under 0.2 GB over. N × 12.7 GB fits under the stop for
N ≤ 70, as the TURN bundle's 1 TB does not pool [W28]. The user sees "Relay this month: 3.2 of 7 GB,
resets 1 December" (`GET /v1/relay/usage`), then "Direct only: relay allowance used up". Cloudflare
and Twilio meter per user without a cap; DERP caps rate [W30].

**Residuals and deployment.** A dead meter leaves running sessions unmetered and unkilled, bounded
only by the stop. Fail-closed periods (reboots, restarts, blips) refuse relay to users behind
symmetric NAT or CGNAT, often iOS on cellular. The **CLI password** (32 random bytes, hashed in
`turnserver.conf`, 0600 for the meter, §6) grants `stop`, `cc`/`tc` quota changes and `ps`, not just
`cs`; only coturn and the meter share the namespace, and lego runs on a bridge network with :80
published. Self-hosters without an allowance keep `no-cli`. A compromised TURN host can mark every
user over, or none; the stop and the alarms bound it. `unmapped` is also a flood lever.

**Tests.** `SECURE:`, each failing without its control: over the allowance, no TURN entry and
relay-only refused, direct still created; a bad signature or an `Origin` counts nothing; a replayed
`(boot, seq)` counts once; each fail-closed trigger; a session without `allocation new`, or (**after
a coturn restart**) an unauthenticated one reusing an old ID, charges no one; a TLS `allocation new`
is mapped; usernames with `>`, `,`, `=`, and an `ERROR wrong username:` line carrying a forged
`allocation new`, charge no one; `cs` for an over user, and for all after 60 s unacknowledged. Golden
lines re-captured at every coturn bump (§3.7). Harness: the forced-relay lanes run with allowance and
meter on; a 50 MB lane cuts a relayed transfer within 15 s while direct opens. About 1,500 lines [E].
