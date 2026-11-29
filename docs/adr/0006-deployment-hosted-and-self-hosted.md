# ADR-0006: Deployment: the hosted service and self-hosting

- **Status:** Proposed, revision 4, for owner decision: §3.6 and Q6 now give each user a relay
  allowance (owner, 2026-11-28). Revision 3 answered reviews 1 and 2 (Appendix B). Design only.
- **Date:** 2026-11-28 · **Deciders:** project owner, architect thread
- **Depends on:** PLAN P7 (gate: "clean self-host with upstream domains blocked") and YAGNI;
  ADR-0001; ADR-0002 §3, §4, §7, §10-§12, Q1, Q6; ADR-0003 §7, §8, §11.2, §12; ADR-0004 §9; ADR-0005
  (proposed, branch `adr/0005-install-release`). ADR-0005 §4.1 defines the release artifacts deployed
  here: `lem-control_V_*.tar.gz`, `ghcr.io/lem-app/lem-control:V` and the signed manifest. How they
  are built and signed, and how the agent is installed, is ADR-0005's subject.

Scope: a **closed alpha** for a handful of allowlisted users. Anything that serves only public
sign-up is collected in §11.3.

Evidence marks:

- **[V path:line]** read at trunk `06a6ad8`.
- **[W n]** a public source read on 2026-11-28 (Appendix A).
- **[E]** an estimate.
- **[A]** assumed; each one is measured in §10 or listed as work in §11.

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
4. **About $16-19 a month** (§3.5). Each user has a monthly relay allowance, metered from coturn's
   log and enforced by the CP; a server-wide byte stop is the backstop (§3.6). Nothing bounds the
   CP's own egress beyond an alarm and rate limits (§9.3).
5. **coturn 4.19.2** (current; ≥ 4.18.0), and a monthly patch policy for every pinned image (§3.7).
6. **Names and certificates.** `app.lem.gg` is permanent from the first enrollment, `*.u.lem.gg` is
   replaceable, `turn.lem.gg` is the relay. Let's Encrypt: DNS-01 on the CP instance with a Route 53
   key limited to its `_acme-challenge` TXT records; HTTP-01 on the TURN instance, which holds no AWS
   key. CAA pins the ACME accounts. HSTS, never preloaded (§4).
7. **The second domain is not decided.** The suffix stays replaceable; a throwaway lab measures B-4,
   B-6 and B-8 cross-site (§5).
8. **OIDC: neither candidate is proven for step-up.** One sign-in per candidate, measured before
   anything is registered for real, decides; Microsoft if both pass (§7.1, Q2).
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
**coturn's addresses.** The entrypoint derives `external-ip` (and `allowed-peer-ip`, if §4.4 needs
it) from instance metadata at boot [A], because a rebuilt instance has a new private address.

### 3.2 Why VMs, and why Lightsail

coturn needs UDP, a stable address and a relay port range; SQLite needs a local disk.

| Option | Verdict |
|---|---|
| **Lightsail, one bundle per instance** | **Chosen.** UDP port ranges in the firewall [W1, W18]; static IPv4 and transfer allowance included [W1]; snapshots; the same artifact as a self-host |
| EC2 | Equal technically, and an instance role would replace the static Route 53 key of §4.2. But IPv4 costs $0.005/h [W4] and only 100 GB of egress a month is free [W2], so relayed bytes are billed from the start (Q4). The migration is a snapshot restore plus DNS |
| ECS/Fargate, App Runner, Lambda, EKS, Beanstalk | No relay port range behind a stable address, or no UDP. SQLite on EFS is unsafe under WAL |
| ALB, CloudFront, any managed TLS edge | A TLS terminator is CP-equivalent (ADR-0002 §3). PLAN rules out a public edge |
| RDS | The code is SQLite-only (L22) |

### 3.3 coturn and the trust model

ADR-0002 §3 counts the TURN path as a signaling-only attacker: one that can drop, delay and observe
(§12). That holds only if coturn shares nothing with the CP. Co-located with host networking, it
does not hold: Docker's default set includes `NET_RAW`, and with host networking a packet socket
sees the host's loopback and bridges. Code execution in coturn **plus root inside the container**
can then capture the plain-HTTP hop between nginx and `lem-control`, which carries every session
cookie and every agent's control channel: a control-channel position, CP-equivalent under ADR-0002
§3. The upstream image runs `turnserver` as `nobody` with only `CAP_NET_BIND_SERVICE` [W17], so
in-container root is needed first, which is easier than an escape. Without `NET_RAW`, coturn can
still reach the CP and forge `X-Real-IP`. An escape from the container reads the permit key, the
database and every TLS key.

coturn is a C daemon on 840+ UDP ports, with 19 CVEs open against 4.6.x (§3.7). **coturn therefore
runs on its own instance** (Q3).

On either instance (R-1), coturn runs as non-root, with `cap_drop: [ALL]` (it binds only ports
above 1024), `read_only`, `no-new-privileges` and the default seccomp profile. It mounts only its own
certificate, key and secret, read-only. No container ever gets the Docker socket. Co-located, the CP
would also have to listen on a Unix socket, which needs code.

### 3.4 One CP process

HA would need a shared database **and** a shared hub, because an agent's control socket and a
browser's signaling socket must meet in one process. Neither exists. A restart drops every live
connection at once (§9.2). Losing the instance means a restore (§9.1), with an RPO of 24 h or less and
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
| Relayed bytes beyond the allowance | 0 while the meter or the stop works | §3.6 |
| **Total** | **≈ 16-19** | |

Co-located on one 2 GB instance (Q3), the cost is the same $12 for the same 3 TB. EC2 comes to about
$19 before egress [W2-W4; E].

### 3.6 Relay: a monthly allowance per user, with the byte stop as backstop

Owner decision, 2026-11-28. `relay.Allowance(user)` reads `turn.allowance` until a plan field
exists; billing is out of scope. What coturn 4.19.2 does [W27]:

- **Quota per user.** Under `use-auth-secret`, `user-quota` is keyed on the username minus its
  numeric timestamp (`userdb.c:368-397`, `:687-727`; so in 4.6.2). The CP mints `<expiry>:<cid>`
  [V `turn.go:113`], a quota per connection. **`<expiry>:<user_id>`**, as Synapse mints [W29], makes
  it per user, across every credential the user's apps could harvest.
- **Expiry is checked once per session**: a REST key is looked up only while none is cached
  (`ns_turn_server.c:3933`), Refresh renews up to `max-allocate-lifetime` with no total (`:2055`),
  and only OAuth bounds a session (`:84-95`). `turn.ttl` bounds new allocations only. A running one
  ends through the CLI's `cs <session>` (`turn_admin_server.c:187`, `:590`), or a restart.
- **Byte counts.** With `verbose`, each session logs `usage:`/`peer usage:` deltas every 4,096
  packets and at close (`ns_ioalib_engine_impl.c:4916-4997`), after an `allocation new` line with
  its username (`:4794`); lines end `(session S)` since 4.18.0 (4.6.2 starts with it). Prometheus
  and Redis are rejected in §13. **But** a session logs the USERNAME it sent before the integrity
  check (`ns_turn_server.c:3815-3827`), and its packets count (`:5149-5152`, `:5634`).

**The design.** coturn caps each user's concurrency; a meter counts bytes and kills; the CP decides:

1. **Mint** `<expiry>:<user_id>`. With an allowance, `turn.ttl` must be ≤ 2m (hosted: 1m): only
   first allocations need it, and Lem never restarts ICE [V: no `restartIce`].
2. **Meter**: `lem-control relay-meter`, the CP image, on the TURN instance. It follows coturn's
   `log-file` (rotated weekly by rename plus SIGHUP, `ns_turn_utils.c:578-591`), maps session → user
   from `allocation new` lines only, adds `rb + sb` of both usage lines to that user, and drops all
   other lines. Its state file keeps the offset, the map, a boot ID and a sequence number.
3. **Report** every F = 10 s, also when empty: `POST /v1/relay/report` `{boot, seq, usage: [{user,
   bytes}]}`, bearer HMAC-SHA256(TURN secret, "lem relay meter v1"), so no new secret. The CP adds
   each `(boot, seq)` once to `relay_usage(user_id, month)` (UTC) and answers with the users over.
   **Kill:** the meter ends each of their sessions, new ones too, by `cs` on `127.0.0.1`.
4. **Refuse.** Over the allowance, TURN entries are withheld and STUN kept, so connections go direct;
   `connection.create.response` gains `relay: "exhausted"`; relay-only gets `relay_exhausted`. **Fail
   closed:** with an allowance and no report for 60 s, no TURN entries (`relay: "unavailable"`).

**Metered** is every byte into and out of the relay, both sockets, both ends: what Lightsail counts
[W1]; a relayed 1 GB download counts 2 GB, or 4 GB if both ends relay. **The user sees** "Relay this
month: 3.2 of 20 GB, resets 1 December" (`GET /v1/relay/usage`); used up, the tab's path reads
"Direct only: relay allowance used up", and "Relay only" is disabled. Direct paths never touch coturn.

**Overshoot per user.** `max-bps` limits each socket's reads and writes per second
(`ns_ioalib_engine_impl.c:990-1050`), so R = 8 allocations × 4 × `max-bps` = 20 MB/s. With F = 10 s,
TTL = 60 s and packet size P: O ≤ (F + TTL) × R + 8 × 4,095 × P: **1.45 GB** at P = 1,500 B, **3.6
GB** at 64 KB [A]. The TTL term needs an attacker who re-allocates after each kill; a legitimate user
is cut within F, under 0.1 GB over (H9).

| Setting | Value | Meaning |
|---|---|---|
| `user-quota` / `total-quota` | 8 / 24 | 2 relayed connections per user (H1); 3 users at full concurrency, so one cannot deny the rest |
| `max-bps` | 625,000 B/s (5 Mbit/s) | Ample for terminals and app UIs; a relayed 100 MB takes about 160 s |
| `max-allocate-lifetime` | 120-300 s, by H2 | How long an abandoned allocation holds its user's quota |
| `verbose`, `log-file`, `simple-log`, `cli-ip`, `cli-password` | set, replacing `no-cli` | The meter's inputs; `denied-peer-ip` keeps peers off loopback |

**Arithmetic.** The TURN bundle's 1 TB is its own: Lightsail pools only one bundle's instances
[W28]. N × (20 + 3.6) GB stays under the stop for N ≤ 38; ~10 alpha users can use 236 GB, at $0.
Past the allowance, a used-up free user costs $0.90 (10 GB out × $0.09 [W1]). Cloudflare and Twilio
meter per user without a cap; Tailscale's DERP caps each client's rate, not its volume [W30].

**The byte stop stays**: every 5 minutes the self-check adds the instance's bytes in and out to a
file that survives reboots, per Lightsail month (UTC [A]). At **900 GB** it stops coturn and fails
the TURN health check. It also covers unauthenticated floods and a meter that under-counts [E]:

| Failure | Worst case |
|---|---|
| None | Each user ≤ allowance + 3.6 GB. Three users' hostile apps can hold all 24 allocations |
| Byte stop, or meter | $0: the meter still caps every user; or, without it, no credentials after 60 s and the stop ends the rest |
| Both | Until `NetworkOut` and Budgets ($30) alarms are acted on: one hostile user (10 MB/s out) ~$2,300 a month, three ~$7,000 |

**Sign-up abuse.** A per-user cap is worth what an account costs: in the alpha, the owner's `allow`
(§7.2), so N is the allowlist and the figures hold for N ≤ 38. Before sign-up opens (§11.3), relay
must cost more than an OIDC account: a pool for new accounts, an allowance after an account age or
a verified email at a trusted issuer, or payment.

**Measurements** (R-6, R-8) on the pinned coturn; H7 at step 8, the rest in the harness. They
**gate step 8 and Q6**:

| | Measures |
|---|---|
| H1 | Allocations per relayed connection; one user's 2 forced-relay connections work, a 3rd fails cleanly, another user's works; a CP restart with 3 relayed tabs |
| H2 | Whether a closed tab frees its allocations at once or at expiry, under each `max-allocate-lifetime` |
| H3 | Expiry checked only at the first allocation, on the pinned version (PLAN's 4.6.2 result). If at Refresh, relayed sessions fail at `turn.ttl` and renewal blocks relay |
| H4 | The throughput of one relayed connection, which sizes the timeouts in the relayed specs |
| H5 | What rotating the secret without a restart ends |
| H6 | One user's harvested credentials: ≤ 8 allocations together, 4 × `max-bps` each, by `turnutils_uclient` both ways |
| H7 | Step 8: the byte-stop counter compared with Lightsail's own transfer figure over the same days |
| H8 | The meter against the byte-stop counter for a forced-relay 100 MB transfer |
| H9 | Overshoot and time to kill: 8 hostile allocations against a 1 GB allowance, at 1,500 B and 64 KB |
| H10 | Mint to each end's first allocation (sizes `turn.ttl`); `cs` from the meter |

### 3.7 Versions and patching

**coturn 4.19.2.** Debian lists 19 open CVEs against 4.6.1, all fixed in its 4.18.0-1 package
[W19]. Upstream tags 4.18.0 and 4.19.2 exist (4.19.2 is current [W27]); R-6 pins its digest. One,
CVE-2026-27624 ("IPv4-mapped IPv6 bypasses denied-peer-ip ACL", fixed in 4.9.0 [W20]), undermines
the control that keeps a harvested credential from reaching inward. Whether the template's `::ffff:`
deny line mitigates it is unknown. The harness pins 4.6.2 [V `e2e/images/Dockerfile:106`].

**One pin file**, read by both the harness and the bundle, holds the digests of nginx, coturn, lego,
the base images and `lem-control`. The coturn version is a visible line in it and in release notes.

**Patching.** The maintainer bumps every digest monthly, and within 7 days of a CVE in an exposed
component (coturn, nginx, the Go toolchain). Each bump passes `scripts/e2e.sh` before deploy;
Dependabot can open the PRs [A]. OS updates never patch images. Unattended security updates install
without reboots; Docker runs with `live-restore: true`, so a `docker-ce` upgrade keeps containers
running. The instance reboots in a weekly window when `/var/run/reboot-required` exists (Q7).

## 4. DNS and TLS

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

### 4.3 What the CP requires of the TLS terminator

The terminator is inside the CP's trust boundary (ADR-0002 §3), so it runs on the CP instance. Its
template derives from `e2e/config/nginx.conf.template`.

| Requirement | Why | Harness today |
|---|---|---|
| Pass the full Host, port included: `proxy_set_header Host $http_host` | The CP matches the whole Host, including the label host's port [V `server.go:243`, `:265-279`] | **No.** `$host` drops the port [V `nginx.conf.template:26`, W24]: harmless on 443, broken on any other port |
| Overwrite `X-Real-IP`; set `trust_proxy_headers` only then | Rate limits and enrollment networks [V `httpx.go:148-157`] | Yes |
| Pass `Origin`, `Referer`, `Sec-Fetch-*`, `Service-Worker` and the dashboard's `Cookie` unchanged; never add `Origin` | The Origin and Fetch Metadata rules [V `server.go:322-338`]; L37; L28 | Yes |
| Upgrade WebSockets on `/v1/signaling` and `/v1/agent/control`, with a read timeout well over 90 s | Control sessions last 24 h (ADR-0002 §7.1) | Yes |
| Accept 1 MB of request headers, including a ~700 KB `Cookie`, over HTTP/1.1 and HTTP/2 | ADR-0003 §8.1; the CP accepts 1 MB [V `main.go:94-96`] | **No.** `8 64k` caps a line at 64 KB [V `nginx.conf.template:21`]; O-20 is open |
| Strip `Cookie` on label hosts | ADR-0003 §8.3 | **No** |
| Leave response headers unchanged apart from adding HSTS; no cache; no `X-Frame-Options` | ADR-0003 §9.2-§9.3 | Yes, without HSTS |
| Log access without query strings | `/auth/callback/*` carries the authorization code in its query [V `main.go:152-154`] | No |

### 4.4 TURN over TLS

From day one the relay offers `stun:` and `turn:` on UDP 3478, and `turns:` on **TCP 443** (free on a
dedicated instance, and the TLS port restrictive networks pass); there is no port 5349. Step 9 records
which path each network takes. The harness lists only UDP `turn:` [V `e2e/config/control.json`]; R-6
adds the TLS path. Both ends may relay through one coturn behind Lightsail's 1:1 NAT. Step 8 first checks whether
hairpinning to the public address works as configured. If `allowed-peer-ip=<private address>` is
needed, it exposes every UDP listener on the host to relay clients, so `ss -ulpn` must first show
only coturn's sockets and loopback-bound ones.

## 5. The second registrable domain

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
`M_confirm`, `M_auth`, `M_host` and every permit's `iss`, and stored in each agent's
`enrollment.json` (ADR-0002 §3, §5). Both answers to the domain question keep it.

**The suffix can change without touching an agent.** Agents get it in `hello_ack` and do not persist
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
| **TURN shared secret** | coturn config (TURN) and `turn.secret_file` (CP), 0600, copied by SSH | Change both and restart coturn, which ends every relayed session, as a leak needs. H5 covers rotation without a restart | Relay credentials for any user, and inflated usage reports (§3.6). No inward reach (§3.7), no plaintext (DTLS) |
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
are not registered: GitHub, which is not OIDC (ADR-0002 Q1); GitLab.com, which lists no `auth_time`
[W15]; and Apple, which needs a JWT client secret and a `form_post` callback [A].

### 7.2 The sign-up gate (R-2)

With open sign-up, anyone with an account at the provider could create a tenant, enroll machines and
relay at the owner's cost. Google's "Testing" status does not prevent that: with basic scopes, "any
user can access without being on the allowlist" [W25].

**Mode.** `signup: "allowlist" | "open"` is required and has no default: the CP refuses to start
without it. That breaks `e2e/config/control.json` and every existing config until each is updated,
which is intended. The hosted service runs `allowlist`.

**Entries** are `(issuer, subject)` pairs, or verified emails at an `email_verified_trusted` issuer.
They live in the database and are changed by `lem-control admin allow|disallow` beside the running
process (`docker compose exec`). That is safe because the store uses `busy_timeout` and immediate
transactions [V `store.go:77-80`].

**Every sign-in is checked** before `SignInUser` writes a row. A refusal is audited, and the refused
`(iss, sub)` is logged so that the owner can copy it into `allow`. That is also how the owner
bootstraps: the first sign-in is refused, then `allow`. Any account at the provider can write refusal
rows, bounded by the per-address sign-in limit.

**`disallow`** disables the user and revokes their sessions. `Authenticate` and the lease checks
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
confidential client returns `auth_time` on `max_age=0` and re-authenticates (Q6). **For a LAN-only
setup**, their own CA, plus `LEM_CA_FILE` on the agents [V
`internal/agent/tlstrust/tlstrust.go:34`].

Co-locating coturn is the self-hoster's choice; the runbook states the consequence and §3.3's
hardening. Without a `turn` section, relay-only connections are refused. Ports other than 443 work,
because the template passes `$http_host`; R-7 tests that.

**Configurable:** everything in `internal/cp/config` [V `config.go:86-122`], plus `signup`. Nothing
defaults to a domain [V `config.go:27-31`, `cmd/lem/enroll.go:40`]. **Fixed in code:** rate limits,
lifetimes, the step-up window and the label scheme.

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
is not enough: agents refuse epochs below the highest they have seen [V
`internal/agent/resources/admit.go:43`]; the CP raises by 1 per removal, replacement or withdrawal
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

**A CP restart today:** (1) `Hub.Close` sends 4000 to every socket [V `main.go:106-111`,
`hub.go:281-299`]. (2) The dashboard's `onclose` synthesizes `connection.closed{failed}` for every
`cid` at once [V `web/dashboard/src/api/signaling.ts:73-80`]. (3) Each connection posts `close` to
its frame, which tears down the peer connection [V
`web/dashboard/src/runtime/connection.ts:312-321`, `:381-388`;
`internal/control/web/lem-frame.js:280-283`]. (4) Each connection spends its one capped automatic
reconnect while the CP is still down, and that reconnect fails.

**Every open terminal and app tab therefore drops at once and needs a click.** tmux keeps the shell,
and agents reconnect with backoff. This is defect **D-1** (§11.2). Backgrounding an iOS tab has the
same effect, and step 9 records it.

Also lost in a restart: in-flight operation results (a retry with the same key returns them,
ADR-0004 §3.4); queued revocations, which are dropped at 300 s anyway [V `hub.go:318-328`];
rate-limit windows (L11); handshakes in progress.

**Upgrade**, in the maintenance window (Q7): (1) Verify the image against the ADR-0005 manifest. (2)
Take a snapshot. (3) Run `docker compose up -d lem-control`, with a `stop_grace_period` of at least
20 s [V `main.go:55-56`, `hub.go:274`].

The CP upgrades first; agents may lag one release (ADR-0005 §4.2). Rolling back past a migration
means restoring the pre-upgrade snapshot (L22).

### 9.3 Logs, audit, monitoring and alerting

**Logs and audit.** `lem-control`'s JSON log, nginx's access log (no query strings) and coturn's log
stay local, in `json-file` rotation for 14 days. The audit trail stays in `audit_events` (L24).
Every event is also logged, with alert-class events at Warn (R-4). There is no read path, and
ADR-0002 §7.2's banner is deferred.

**Monitoring.** Alerts go by SNS email. Three Route 53 health checks, each with an alarm, watch:
HTTPS on `https://app.lem.gg/healthz`, with SNI; TCP on `turn.lem.gg:443`; TCP on a dummy warning
listener on the TURN instance.

**The host self-check** runs every 5 minutes on each instance. It raises a warning for a certificate
expiring within 14 days (Route 53 does not validate certificates [W16]), a disk over 80 % full, or
an unsynchronised clock (permit times are CP time, ADR-0002 §7.3).

On the CP, a warning makes nginx answer 503 on `/healthz`. On TURN, a warning closes the warning
listener. **Only the byte stop stops coturn.**

**Cost alarms.** Lightsail `NetworkOut` alarms cover both instances, and AWS Budgets alerts at $30.
nginx `limit_req` covers the static dashboard and runtime paths. The CP's own egress has no byte
bound; §2 item 4 bounds relayed bytes only.

**Abuse controls.** Already in code, all in memory (L11): sign-in attempts, 20 per address (L6);
enrollment limits (L11); handshakes, 30 a minute per /64 and 120 per /24 or /48, ahead of a global
256 [V `agent.go:104-114`, `hub.go:97-99`]; connection, operation, message and socket caps [V
`hub.go:92-101`]; TURN mints [V `turn.go:50`], coturn's quotas and the relay allowance (§3.6).

For the closed alpha, the allowlist is the control that matters. One /64 holds about 30-60 of the
256 handshake slots, so three /48s fill them; PLAN's per-prefix share stays open (§11.3).

## 10. Rollout

**Rev.** = reversible; **Owner** = needs the owner's money, accounts or DNS.

| # | Step | Rev. | Owner |
|---|---|---|---|
| 1 | Land §11.1, and a tagged release (ADR-0005) or an image built from a tagged commit | Yes | No |
| 2 | Answer §14; confirm the zone (Q1); AWS root MFA, a daily-use identity with MFA, Budgets | Yes | **Yes** |
| 3a | **Measure step-up**: one throwaway sign-in per candidate provider (§7.1), no deployment needed | Yes | **Yes** (accounts) |
| 3 | Register the chosen OIDC client (Q2). For Google, also the homepage, privacy policy, Search Console and verification, all of which take time | Mostly | **Yes** |
| 4 | Create both instances and their static IPs; set the firewalls and the CP's nftables (§3.1) on both IP families | Yes | **Yes** |
| 5 | Create the IAM user and policy for the CP's DNS-01; copy that key and the shared secrets in by SSH | Yes | **Yes** |
| 6 | Run cloud-init. Start the CP in `allowlist` mode: the owner signs in, is refused, and runs `allow`. Add CAA for staging and production; run lego on staging, then production | Yes | **Yes** (DNS) |
| 7 | **Before adding A records**, through `curl --resolve` and a hosts entry: §4.3 (O-20 on HTTP/1.1 and HTTP/2, Origin refusal, Host routing); **a non-listed account refused, and no `users` row written**; the `docs/operations/coturn.md` checks; `ss -ulpn`. Then publish the A records | Yes | **Yes** (DNS) |
| 8 | **Gated by H1-H6 and H8-H10.** Enroll two machines on different real NATs, interactively. Check step-up live, both ends relaying through one coturn (§4.4), and H7. **From here `app.lem.gg` is baked into the machines** | Re-enroll two machines | Yes |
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

- **R-1. The deployment bundle** in `deploy/`. It contains:
  - one `compose.yaml` per instance;
  - the nginx template for §4.3, with `limit_req`;
  - coturn's values, hardening and boot-time addressing;
  - the pin file;
  - lego timers and reload-on-change, without the Docker socket;
  - the self-check, with the byte stop and the warning listener; the relay meter and log rotation;
  - the CP's nftables;
  - `live-restore`, and unattended upgrades without automatic reboots;
  - cloud-init with a restore flag;
  - the runbook;
  - if Q3 is "co-locate", a Unix-socket listener for the CP.
- **R-2. `lem-control admin` and the sign-up gate.** It needs the `signup` mode (with the harness
  configs updated), the allowlist in the database, the commands `allow`, `disallow`,
  `revoke-sessions --all`, `raise-epochs --by N` and `revoke-machine`, and the tests of §7.2. The
  first drill needs it too.
- **R-3. Step-up for the provider Q2 chooses:** `prompt=login` for Microsoft, `claims` for Google.
- **R-4. Every audit event logged**, with identifiers only; alert-class events at Warn.
- **R-5. Terminator conformance tests:** the table in §4.3, plus O-20 over HTTP/1.1 and HTTP/2.
- **R-6. coturn 4.19.2 in the harness**, with the deployment values: H1-H6, H8-H10, `turns:` on
  port 443, and the forced-relay lanes.
- **R-8. The relay allowance (§3.6)**, about 1,500 lines with tests [E]. CP: tables `relay_usage`
  and `relay_meter(boot, seq, seen_at)`, `turn.allowance`, the username, the two endpoints, the
  `relay` field and `relay_exhausted` (`docs/protocol/messages.md`); the meter; the dashboard texts.
  `SECURE:` unit tests: the username names the user; over the allowance no TURN entry, relay-only
  refused, direct still created; a bad bearer or an `Origin` counts nothing; a replayed `(boot,
  seq)` counts once; no report for 60 s, no TURN entry; a session without `allocation new` charges
  no one; an over user's session gets `cs`; golden lines of the pinned coturn. Harness (50 MB
  allowance): a relayed transfer cut within 15 s while direct still opens; a user's 9th allocation
  refused while another allocates; a stopped meter ends minting; a forged USERNAME charges nobody.

### 11.2 Code defect recorded for scheduling

**D-1.** On a signaling close, the dashboard ends every connection at once, and spends its automatic
reconnect while signaling is still down [V `signaling.ts:73-80`, `connection.ts:312-321`].

The CP keeps no connection across the close either: it forgets the connections of a closed socket
[V `hub.go:356-360`], and a restarted CP holds no records at all. Keeping a connection would need a
CP change, such as leases tied to the session or adoption of a `cid`. The cheap fix is in the
dashboard: reconnect signaling with backoff, and spend the reconnect only once
signaling is open again. ADR-0002 notes L32/R2-5 then need to say "within 300 s" for the CP side, as
opposed to "at once".

### 11.3 Later

**For P7's gate:** R-7, the `selfhost` lane, including the non-443 port test (§8.2).

**Before sign-up opens beyond the allowlist:** PLAN's per-prefix share of the handshake cap;
per-tenant caps; relay cost for unverified accounts (§3.6); audit and session retention;
off-account backups; the clone-alert banner; Google, if it was not chosen; a readiness endpoint; the
AGPL source link and `lem-control version` (ADR-0005 §11); the suffix move, if §5.3 calls for it.

## 12. Tensions with ADR-0001 to ADR-0004

**ADR-0002 Q1 against Q6.** Google satisfies Q6's step-up only with verification and the `claims`
request, and never re-authenticates on demand [W11]. Microsoft's personal accounts are not
documented to carry `auth_time` [W26]. ADR-0002 §4 should record which issuers can do step-up, and
how (R-3). **ADR-0002 §3/§12 assume coturn shares nothing with the CP.** Co-location breaks that
(§3.3). **ADR-0002 notes L32/R2-5 against the dashboard:** D-1. **ADR-0003 §8.1/§8.3 against the
harness terminator:** 64 KB header lines, no `Cookie` stripping, and `$host` drops the port (§4.3).
**ADR-0003 §12's PSL listing against the startup check** that refuses a public suffix (L4, [V
`config.go:489-492`]). The list is compiled in via `x/net`, so a listing breaks startup only at the
first release after an `x/net` bump. **Stale text, not changed here:** `docs/operations/coturn.md`'s
open item and the head of `0002-implementation-notes.md` predate PLAN's 4.6.2 measurement (H3
redoes it), and the template's `bps-capacity` comment omits its admission role. **ADR-0001 defect 3 and
`TestTURNCredentials`** say one credential per connection; §3.6 names the user instead.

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
2. **Which OIDC provider for the closed alpha?** Neither is proven to give step-up. Step 3a measures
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
6. **The relay allowance per user.** *Default:* **20 GB of relay traffic per user per UTC month**,
   bytes into and out of the relay at both ends (a relayed 1 GB download counts 2-4 GB); 2 relayed
   connections at once per user; 5 Mbit/s per socket and direction; 24 allocations server-wide; the
   900 GB byte stop as backstop. Used up, relay is withheld and relayed sessions are cut within
   about 10 s; direct connections are never affected. Self-hosters default to unlimited. Provisional
   until H1-H10. **You accept:** an overshoot of about 1.5 GB per user (3.6 GB with crafted
   packets); three users' hostile apps together can deny relay to everyone; abuse costs money only
   if the meter and the stop both fail, about $2,300 a month per hostile user. *Otherwise:* (a) 10 or
   50 GB, so the stop carries 66 or 16 users; (b) also a per-user override, `lem-control admin
   relay-allowance` (say, for yourself), the column a plan would later write; (c) no allowance:
   revision 3's server-wide limits and residuals.
7. **Availability.** RPO 24 h and RTO about 30 minutes. Every CP restart drops open tabs until D-1
   is fixed. Upgrades and reboots happen in a weekly window, for example Sunday 03:00 your time.
   *Default:* accept, with the window you name. *Otherwise:* D-1 becomes blocking, or Litestream
   comes forward.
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
| W28 | Lightsail FAQ: allowance "aggregated for instances of the same bundle … in a region" |
| W29, W30 | Synapse `rest/client/voip.py` (`"%d:%s" % (expiry, user_id)`), `docs/setup/turn/coturn.md` (`user-quota=12`). Cloudflare Realtime TURN docs (`customIdentifier`, revoke, $0.05/GB past 1,000 GB); Twilio NTS API (TTL ≤ 24 h, no revoke); Tailscale `derpserver.go` (`PerClientRateLimitBytesPerSec`) |

## Appendix B. Responses to reviews 1 and 2

**Review 1:** every must- and should-change finding accepted (S14 reworded, S12's stopgap dropped).
**Review 2:** everything accepted (M1 → §7.1, step 3a, Q2; M2 → §3.6, H6, H7; M3 → §9.1; M4 → step
8), and every listed cut made. Revision 4 keeps M2's per-socket rates and H6, H7 in the new §3.6.
