# ADR-0006: Deployment: the hosted service and self-hosting

- **Status:** Proposed, revision 2. It answers `adr-0006-review-1.md`; Appendix B gives the
  disposition of every finding. This is a design only: nothing here is built or deployed.
- **Date:** 2026-11-28 · **Deciders:** project owner, architect thread
- **Depends on:** PLAN P7 (gate: "clean self-host with upstream domains blocked") and YAGNI;
  ADR-0001; ADR-0002 §3, §4, §7, §10-§12, Q1, Q6; ADR-0003 §7, §8, §11.2, §12; ADR-0004 §9; ADR-0005
  (proposed, branch `adr/0005-install-release`). ADR-0005 §4.1 defines the release artifacts deployed
  here: `lem-control_V_*.tar.gz`, `ghcr.io/lem-app/lem-control:V` and the signed manifest. How they
  are built and signed, and how the agent is installed, is ADR-0005's subject.

Scope: a **closed alpha** for a handful of allowlisted users. Whatever serves only public sign-up is
collected in one deferred list (§11.3).

Evidence marks: **[V path:line]** read at trunk `06a6ad8`; **[W n]** a public source read on
2026-11-28 (Appendix A); **[E]** an estimate; **[A]** assumed, and measured in §10 or listed as work
in §11.

## 1. Context

Nothing is deployed; only the e2e harness wires the whole system together. The code fixes these
points for any deployment:

- **One process, plain HTTP.** `lem-control` runs behind a TLS terminator that passes `Host` and,
  with `trust_proxy_headers`, overwrites `X-Real-IP` [V `cmd/lem-control/main.go:22-26`,
  `internal/cp/httpx/httpx.go:148-157`]. It routes by Host [V `internal/cp/server/server.go:235-259`].
- **One SQLite file**, in WAL mode with `synchronous(FULL)` [V `internal/cp/store/store.go:76-79`].
  Migrations are forward-only, and an older binary refuses a newer database (L22).
- **The hub's live state is in memory**, so a restart loses it [V `internal/cp/live/hub.go:22-25`].
- **Keys.** There is no session key: cookies are stored as hashes. The permit key is a file, and a
  different file withdraws the old key and raises every epoch (L19-L21).
- **Health and logs.** `/healthz` checks nothing [V `server.go:228-241`]. Request lines are logged at
  debug level only [V `main.go:152-162`].
- **Sign-up is open**: any authenticated identity gets a user and a tenant
  [V `internal/cp/auth/auth.go:474-483`].

A first deployment unblocks what the harness cannot test: Safari and iOS, real NATs and cross-site
partitioning (ADR-0003 B-4, B-6, B-8).

## 2. Decision (summary)

1. **Two small Lightsail instances run the bundle a self-hoster runs.** The CP instance runs nginx,
   `lem-control` and lego; the TURN instance runs coturn and lego. There is no load balancer, managed
   edge, managed database or container service (§3).
2. **coturn has its own instance.** Co-located, a TURN compromise becomes a CP compromise, against
   ADR-0002 §3 and §12. Two instances cost the same as one 2 GB instance (§3.3, Q3).
3. **One CP process.** SQLite and the in-memory hub allow only one (§3.4).
4. **About $16-20 a month** (§3.5). An automatic monthly stop of coturn bounds relayed bytes; coturn's
   rate settings only decide admission (§3.6).
5. **coturn ≥ 4.18.0**, and a monthly patch policy for every pinned image (§3.7).
6. **Names and certificates.** `app.lem.gg` is permanent from the first enrollment, `*.u.lem.gg` is
   replaceable, and `turn.lem.gg` is the relay. Let's Encrypt issues by DNS-01, using per-instance
   Route 53 keys that can write only their own `_acme-challenge` TXT records. CAA pins the ACME
   accounts. HSTS without preload (§4).
7. **The second domain is not decided.** The suffix stays replaceable, and a throwaway lab measures
   B-4, B-6 and B-8 cross-site (§5).
8. **OIDC for the alpha defaults to Microsoft personal accounts** (Q2). Google cannot meet ADR-0002's
   step-up without app verification and code work (§7).
9. **A sign-up allowlist** is checked on every sign-in, held in the database, changed without a
   restart, and in force before DNS is published (§7.2).
10. **A restore** revokes every session, raises every epoch by 1000 and re-applies removals from an
    off-host log (§9.1). **No infrastructure-as-code tool** is used (§10.1).

## 3. Topology

### 3.1 What runs where

```
CP instance   Lightsail 1 GB, static IPv4, Ubuntu LTS, Docker (live-restore)
  nginx        :443 app.lem.gg + *.u.lem.gg; :80 redirect for app.lem.gg only
               → lem-control 127.0.0.1:8082 (plain HTTP, trust_proxy_headers: true)
  lem-control  /var/lib/lem-control (SQLite, permit key); logs → CloudWatch Logs (§9.3)
  lego         host systemd timer; app.lem.gg + *.u.lem.gg
TURN instance Lightsail 512 MB, static IPv4
  coturn       network_mode: host; UDP 3478, TLS 5349, UDP 49160-49999; hardened (§3.3)
  lego         turn.lem.gg
Route 53 zone lem.gg (assumed to be in the owner's account: Q1)
```

- **Firewalls.** The CP instance opens TCP 80 and 443. The TURN instance opens UDP 3478, TCP 5349
  and UDP 49160-49999.
- **SSH** is open only from the owner's IPv4 address. Lightsail's IPv4 and IPv6 firewalls are
  separate, and its Ubuntu default opens port 22 to everyone on both [W18], so port 22 is closed on
  IPv6 explicitly. Lightsail's browser SSH is the way back in if the owner's address changes [A].
- **Egress.** Lightsail does not filter egress [W18]; any egress rule is host nftables.
- **coturn's addresses.** The entrypoint derives `external-ip` (and `allowed-peer-ip`, if §4.5 needs
  it) from instance metadata at boot [A], because a rebuilt instance has a new private address.

### 3.2 Why VMs, and why Lightsail

coturn needs UDP, a stable address and a relay port range; SQLite needs a local disk.

| Option | Verdict |
|---|---|
| **Lightsail, one bundle per instance** | **Chosen.** UDP port ranges in the firewall [W1, W18]; static IPv4 and transfer allowance included [W1]; snapshots; the same artifact as a self-host |
| EC2 | Equal technically, and instance roles would replace the static keys of §4.2 and §9.3. But IPv4 costs $0.005/h [W4] and only 100 GB of egress a month is free [W2], so relayed bytes are billed from the start (Q4). The migration is a snapshot restore plus DNS |
| ECS/Fargate, App Runner, Lambda, EKS, Beanstalk | No relay port range behind a stable address, or no UDP. SQLite on EFS is unsafe under WAL |
| ALB, CloudFront, any managed TLS edge | A TLS terminator is CP-equivalent (ADR-0002 §3). PLAN rules out a public edge |
| RDS | The code is SQLite-only (L22) |

### 3.3 coturn and the trust model

ADR-0002 §3 counts the TURN path as a signaling-only attacker: one that can drop, delay and observe
(§12). That holds only if coturn shares nothing with the CP. Co-located with host networking, it
does not hold:

- With Docker's default `NET_RAW` capability, code execution in coturn can capture the plain-HTTP
  hop between nginx and `lem-control`. That hop carries every session cookie and every agent's
  control channel. This is a control-channel position, which ADR-0002 §3 treats as a CP compromise,
  and it needs no container escape.
- Without `NET_RAW`, coturn can still reach the CP and forge `X-Real-IP`.
- An escape from the container reads the permit key, the database and every TLS key.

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
| HTTPS check on `app.lem.gg`, TCP check on `turn.lem.gg:5349` | 2.00-3.50 | [W5]; AWS or non-AWS endpoint rate is unclear |
| CloudWatch Logs, alarms, SNS | < 1 | [A] |
| Relayed bytes beyond the allowance | 0 while the stop works | §3.6 |
| **Total** | **≈ 16-20** | |

Co-located on one 2 GB instance (Q3), the cost is the same $12 for the same 3 TB. EC2 comes to about
$19 before egress [W2-W4; E].

### 3.6 Relay: what coturn's limits do, and the byte stop

What coturn's code does [W17: `netengine.c:109-140`, `ns_turn_server.c:198-202`, `:1223-1233`]:

- **`bps-capacity` is admission control.** Each allocation reserves `max-bps` from it. The last
  allocation admitted gets whatever remains, and after that coturn answers 486.
- **A reservation is freed only with its allocation.** For a tab that closes without deallocating,
  that is at lifetime expiry, 600 s by default.
- **A relayed connection holds up to 4 allocations**: 2 ends × 2 relay URLs (L41). Only the selected
  pair carries data.
- **Credential lifetime.** PLAN measured that coturn 4.6.2 checks it only at the first allocation, so
  a refreshing credential holds its allocations indefinitely.

The rate settings therefore bound throughput and admission, never bytes. The deployment's values:

| Setting | Value | Meaning |
|---|---|---|
| `max-bps` | 625,000 B/s (5 Mbit/s) per allocation | Ample for terminals and app UIs; a relayed 100 MB takes ~160 s |
| `total-quota` | 12 = 4 × N, with **N = 3** concurrent relayed connections | A fourth is refused |
| `bps-capacity` | 7,500,000 B/s = `max-bps` × `total-quota` | Admits exactly those 12 |
| `user-quota` | 4 (template) | One credential holds one connection |

**The byte stop is the cost bound.** The TURN instance's self-check (§9.4) runs every 5 minutes. It
keeps the month's received plus transmitted bytes in a file, so the count survives reboots;
Lightsail counts both directions against the allowance [W1]. At **900 GB, 90 % of the 1 TB
allowance**, it stops coturn and fails the TURN health check. Relayed connections then fail, direct
ones keep working, and the owner restarts coturn by hand.

**A relayed 2 GB download** is 2 GB in and 2 GB out, plus up to 4 GB more if both ends relay through
coturn and the hairpin is counted [A, step 8]. That is 4-8 GB of the allowance, so $0; beyond the
allowance it would cost $0.18-0.36 [W1]. **Users pay nothing; the owner pays everything.**

**If the stop fails:** 3 connections × 2 sending allocations × 0.625 MB/s ≈ 3.75 MB/s out, or
324 GB a day. The allowance is gone in about 1.5 days, and after that the bill runs at about
**$29 a day**, about $830 for the month [E]. That is why the stop acts on its own. A Lightsail `NetworkOut` alarm (5-minute points, "M of N"
[W18]) and AWS Budgets at $30 are the second line.

**Residual, accepted for a closed alpha.** An allowlisted user's hostile app can harvest credentials
(ADR-0003 §7), up to 60 per 10 minutes [V `internal/cp/turn/turn.go:50`]. Three of them, kept
refreshing, hold all 12 allocations and deny relay to everyone. It shows as long-lived allocations in
coturn's log. The response is to rotate the secret and restart coturn (§6).

**Measured in the harness, on the upgraded coturn with these values, before acceptance (R-6):**

| | Measures |
|---|---|
| H1 | Allocations per relayed connection; that 3 concurrent forced-relay connections succeed and a 4th fails cleanly; what the dashboard shows when it does |
| H2 | Whether a closed tab frees its reservations at once or at expiry |
| H3 | Whether expiry is checked at Refresh (PLAN's 4.6.2 measurement, redone) |
| H4 | The throughput of one relayed connection, which sizes the relayed specs' timeouts |
| H5 | What rotating the secret without a restart ends |

If H3 finds expiry checked at Refresh, every relayed session fails at `turn.ttl`, and the renewal
item open in `0002-implementation-notes.md` blocks relay.

### 3.7 Versions and patching

**coturn ≥ 4.18.0.** Debian lists 19 open CVEs against 4.6.1, all fixed in 4.18.0-1 [W19]. One of
them is CVE-2026-27624, "IPv4-mapped IPv6 bypasses denied-peer-ip ACL", fixed in 4.9.0 [W20]. It
undermines the control that keeps a harvested credential from reaching inward. Whether the template's
`::ffff:` deny line mitigates it is unknown. The harness pins 4.6.2 [V `e2e/images/Dockerfile:106`],
and R-6 upgrades it.

**One pin file**, read by both the harness and the bundle, holds the digests of nginx, coturn, lego,
the base images and `lem-control`. The coturn version is a visible line in it and in the release
notes.

**Patch policy.** The maintainer bumps every digest monthly, and within 7 days of a CVE in an exposed
component (coturn, nginx, the Go toolchain). Each bump passes `scripts/e2e.sh` before deploy;
Dependabot can open the PRs [A]. OS updates never patch images.

**The OS.** Unattended security updates install without reboots. Docker runs with
`live-restore: true`, so a `docker-ce` upgrade keeps containers running. The instance reboots in a
weekly window when `/var/run/reboot-required` exists (Q7).

## 4. DNS and TLS

### 4.1 Records (zone `lem.gg`)

| Name | Type | Value |
|---|---|---|
| `app.lem.gg`, `*.u.lem.gg` | A (AAAA if dual-stack) | The CP instance; TTL 300 during the alpha |
| `turn.lem.gg` | A | The TURN instance; IPv4 only at first |
| `app.lem.gg`, `u.lem.gg`, `turn.lem.gg` | CAA | `0 issue "letsencrypt.org;validationmethods=dns-01;accounturi=<account>"`, once for the owning instance's production ACME account and once for its staging account; `issuewild` for both at `u.lem.gg` [W6] |
| `_acme-challenge.{app,u,turn}.lem.gg` | TXT | lego only |

CAA sits on these names, not the apex, so nothing else on `lem.gg` is affected. CAA values are
additive [W6], so the first issuance can be rehearsed on staging. Drills never run lego (§9.1). MX and
SPF are untouched.

### 4.2 Certificates

**Issuance.** Let's Encrypt by DNS-01, the only method for a wildcard (ADR-0003 §8.1), through lego's
Route 53 provider [W8]. Each instance issues its own certificates, so coturn never holds a key that
can impersonate the dashboard.

**Renewal.**

- A host systemd timer runs the lego container. When a certificate has changed, and only then, a host
  script reloads nginx or sends coturn SIGUSR2, which reloads its certificate without dropping
  sessions [W17 `mainrelay.c:3216`]. Nothing is restarted, and lego never gets the Docker socket.
  nginx reloads keep WebSockets on the old workers, so `worker_shutdown_timeout` must not be set low.
- Certificates renew when a third of their lifetime remains (lego's dynamic renewal or ARI [A]).
  Lifetimes drop to 64 days on 2027-02-10 and 45 days on 2028-02-16 [W21]. Expiry emails ended
  2025-06-04 [W22], so §9.4 checks expiry.

**DNS credential.** Lightsail has no instance roles, so each instance holds a static key of its own
IAM user, in a 0600 file that only lego reads. The policy [W7, W8] allows:

- `route53:ChangeResourceRecordSets` on the zone, restricted with `ForAllValues:StringEquals` to that
  instance's `_acme-challenge` names (`…NormalizedRecordNames`), `TXT` (`…RecordTypes`) and
  `UPSERT`/`DELETE` (`…Actions`);
- `ListResourceRecordSets` on the zone, `GetChange` and `ListHostedZonesByName`.

The key cannot touch A, CAA or NS records. With CAA `accounturi`, it cannot get a certificate issued
without the ACME account key. It is rotated every 90 days. LATER: DNS-PERSIST-01 would take the key
off the hosts, but its production status and lego support are unconfirmed [W23].

### 4.3 HSTS

nginx adds `Strict-Transport-Security: max-age=31536000` on `app.lem.gg` and the label hosts; the CP
sends none [V: no occurrence in `internal/`]. There is no preload and no `includeSubDomains` on the
apex: preloading commits every subdomain of `lem.gg` and takes months to undo [W9] (Q11). A second app
domain can be preloaded whole.

### 4.4 What the CP requires of the TLS terminator

The terminator is inside the CP's trust boundary (ADR-0002 §3), so it runs on the CP instance. Its
template derives from `e2e/config/nginx.conf.template`.

| Requirement | Why | Harness today |
|---|---|---|
| Pass the full Host, port included: `proxy_set_header Host $http_host` | The CP matches the whole Host and the label host's port [V `server.go:243`, `:265-279`] | **No.** `$host` drops the port [V `nginx.conf.template:26`, W24]. Harmless on 443, broken on any other port |
| Overwrite `X-Real-IP`; only then set `trust_proxy_headers` | Rate limits, enrollment networks [V `httpx.go:148-157`] | Yes |
| Pass `Origin`, `Referer`, `Sec-Fetch-*`, `Service-Worker` and the dashboard's `Cookie` unchanged; never add `Origin` | The Origin and Fetch Metadata rules [V `server.go:322-338`]; L37; L28 | Yes |
| Upgrade WebSockets on `/v1/signaling` and `/v1/agent/control`, with a read timeout well over 90 s | 24 h control sessions (ADR-0002 §7.1) | Yes |
| Accept 1 MB of request headers, including a ~700 KB `Cookie`, over HTTP/1.1 and HTTP/2 | ADR-0003 §8.1; the CP accepts 1 MB [V `main.go:94-96`] | **No.** `8 64k` caps a line at 64 KB [V `nginx.conf.template:21`]; O-20 is open |
| Strip `Cookie` on label hosts | ADR-0003 §8.3 | **No** |
| Leave response headers alone except for adding HSTS; no cache; no `X-Frame-Options` | ADR-0003 §9.2-§9.3 | Yes, without HSTS |
| Write the access log without query strings | `/auth/callback/*` carries the code in its query [V `main.go:152-154`] | No |

### 4.5 TURN over TLS

- **Listed:** `stun:` and `turn:` on UDP 3478, and `turns:` on TCP 5349. Networks that pass only TCP
  443 cannot relay. Port 443 waits for step 9's measurements; on a dedicated instance it is free, so
  adding it is configuration only.
- **TLS is untested today.** The harness lists only UDP `turn:` [V `e2e/config/control.json`]; R-6
  adds TLS.
- **Hairpinning.** With both ends relayed through one coturn behind Lightsail's 1:1 NAT, step 8 first
  checks whether hairpinning to the public address works as is. If
  `allowed-peer-ip=<private address>` is needed, it exposes every host UDP listener to relay clients.
  So `ss -ulpn` must first show only coturn's sockets and loopback-bound ones.

## 5. The second registrable domain

### 5.1 What it buys

ADR-0003 §8.2, drawing on §7 and §8.1. With app frames cross-site to the dashboard:

- the session cookie is not sent on requests that apps make;
- an app's `Domain=` cookies can neither reach the dashboard nor evict `__Host-lem_session`;
- desktop Chromium and Firefox put apps in separate processes;
- an app's `about:blank` popup lands in an empty partition.

The cost is that every resource frame becomes third-party. If B-4 (a worker in a cross-site frame),
B-6 (persistence and ITP) or B-8 (private and strict modes, Brave) fails on a supported engine, apps
break there.

### 5.2 What is fixed now, and what stays replaceable

**`cp_origin` (`https://app.lem.gg`) is permanent from the first enrollment.** It is signed into
`M_confirm`, `M_auth`, `M_host` and every permit's `iss`, and it is stored in each agent's
`enrollment.json` (ADR-0002 §3, §5). Both answers to the domain question keep it.

**The suffix can change without touching any agent.** Agents get it in `hello_ack` and do not persist
it (ADR-0002 notes N.1), and the label `core` does not include it (ADR-0003 §3). Nothing bookmarkable
lives on a label host: a label host at top level shows the refusal page (ADR-0003 §6.1), and
dashboard routes name IDs, not hosts [V `web/dashboard/src/App.tsx:147-151`].

**A suffix move therefore costs app storage only.** Every app frame starts empty. The old data is
inert, since `lem.origins.v1` records `{user_id, core}`, not hosts. What keeps a move cheap:

- the suffix has its own certificate;
- only configuration names `u.lem.gg`;
- `lem.gg` is neither preloaded nor on the PSL;
- alpha users are told that app data may be reset once.

### 5.3 The measurement that decides

A **throwaway lab instance**, never production, runs its own bundle: `cp_origin`
`https://lab.lem.gg`, suffix `u.<candidate domain>`, its own coturn and one test machine. It costs
cents a day, is deleted afterwards, and doubles as the real self-host of §8.2.

**What is run:** B-1, B-4, B-6, B-8 and B-9, in profile S (production) and in profile X (lab). The
browsers are Safari on macOS, Safari and one other browser on iOS, Chrome with third-party cookies
blocked, Firefox Strict, and Brave.

**What the results decide:**

- If X passes wherever S does, move the suffix before sign-up opens.
- If X fails where S passes on a supported engine, stay on `*.u.lem.gg` and publish ADR-0003
  §7/§8.1's same-site residuals as accepted.
- If the results are mixed, the owner trades those residuals against the list of supported
  browsers.

### 5.4 What becomes costly after public sign-up

| Change | Before | After |
|---|---|---|
| `cp_origin` | Re-enroll the alpha machines | Every user re-enrolls every machine |
| Suffix | Alpha app data | Every user's app data |
| A new OIDC client registration | Alpha users sign in again | Users keyed by `(iss, sub)` are stranded; Microsoft's `sub` is pairwise per application [A] |
| HSTS preload, PSL listing | — | Months to undo [W9]; a PSL listing also resets app storage (ADR-0003 §12) |

## 6. Secrets and keys

| Secret | Where | Rotation | What a compromise allows |
|---|---|---|---|
| **Permit-signing key** | CP, `/var/lib/lem-control`, mode 0600; in snapshots | No schedule. Withdrawn by a new file and a restart (L21): every epoch rises and every connection ends | Minting permits, not delivering them. With a control-channel position as well, full owner authority (ADR-0002 §12) |
| Session cookies | Not held; the database keeps hashes | `lem-control admin revoke-sessions` (R-2) | Reading the database gives hashes; write access is a CP compromise |
| **OIDC client secret** | `client_secret_file`, mode 0600 | Add a second secret at the provider, switch, restart, delete the old one [A]. Microsoft secrets expire within 2 years [A] | Phishing under Lem's client name. No sign-in to Lem: codes are bound to Lem's PKCE verifier |
| **TURN shared secret** | coturn config (TURN) and `turn.secret_file` (CP), mode 0600 | Change both, then restart coturn. That ends every relayed session, as a leak requires. Rotation without a restart is H5 | Unlimited relay credentials within §3.6's bounds. No inward reach (§3.7), no plaintext (DTLS) |
| TLS keys | lego's directory per instance, mode 0600; a new key at each renewal | Each renewal; revoked via ACME on suspicion | `app.lem.gg` or the wildcard, used on-path, is CP-equivalent (ADR-0002 §3). `turn.lem.gg` impersonates a relay that only ever sees DTLS |
| ACME account keys | lego's directory | Rarely; update CAA when they change | Issuance, together with the DNS key |
| Route 53 key, one per instance | Mode 0600, read by lego only | Every 90 days | TXT records at that instance's challenge names |
| CloudWatch Logs key | dockerd's environment on the CP | Every 90 days | Writing to one log group |
| AWS account, SSH keys | The owner, with MFA | — | Everything |
| Release and device keys | Never on a server (ADR-0005 §5, ADR-0002 §3) | — | — |

**ADR-0002's "no key rotation in v1", operationally:**

- **Machine keys never rotate.** A suspect or reinstalled machine is re-enrolled as "replaces
  machine X", which needs step-up (§7). Its `machine_id` and app origins are kept (ADR-0002 §11).
- **The permit key has no schedule.** Its withdrawal costs one full disconnect and is the emergency
  runbook.
- **A lost permit key file is recoverable.** A missing file refuses startup (L20), but a new file
  withdraws the old key (L21), so the key is not copied off-host.

## 7. OIDC for the closed alpha

### 7.1 What each provider requires

The CP requests step-up with `max_age=0` only [V `auth.go:360-363`]. It fails closed without
`auth_time` [V `idtoken.go:147-157`, `auth.go:282-291`] (ADR-0002 Q6). Approving an enrollment and
replacing a machine both need step-up.

| | Google | Microsoft personal accounts (`consumers`) |
|---|---|---|
| `auth_time` | Only through `claims`, with "Session age claims" enabled, for a **published, verified** app [W11] | In `claims_supported` [W13] |
| Forced re-authentication | None: `prompt` is `none`, `consent` or `select_account` [W12], and Google "does not support Google Account reauth requests" [W11]. `max_age=0` is undocumented [A] | `prompt=login` is documented [W14]; `max_age` is undocumented [A] |
| Issuer | `https://accounts.google.com` | Fixed: `https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0` [W13]. The `common` issuer is templated and fails Lem's exact check |
| `email_verified` | Yes (`email_verified_trusted: true`, L2) | **Not listed** [W13]. So the allowlist uses `(iss, sub)`, `email_verified_trusted` is false, and `lem enroll --expect-account` cannot match: enrollments are interactive |
| Owner work | Cloud project; branding; a **homepage and privacy policy on a verified domain**; Search Console TXT on `lem.gg`; a web client; publishing and brand verification (minutes, or 2-3 business days when manual [W12]) | A free Azure account [A], an app registration, a client secret, the redirect URI |
| Code (R-3) | The `claims` request | `prompt=login` |
| What the user does at an approval | Signs out of Google and back in, so that the Google sign-in is under 10 minutes old | Answers a password or passkey prompt |

Redirect URIs must match exactly: `https://app.lem.gg/auth/callback/<slug>` [V `config.go:158-161`].

**The default is Microsoft personal accounts** (Q2), because it reaches step 8 soonest without
weakening Q6. Google follows before sign-up opens (§11.3).

**Not registered:**

- GitHub, which is not OIDC (ADR-0002 Q1);
- GitLab.com, which lists no `auth_time` [W15];
- Apple, which needs a JWT client secret and a `form_post` callback [A].

**Measured at step 8:** whether `max_age=0` (with `prompt=login`) forces re-authentication and
returns a fresh `auth_time`. If it does not, approvals fail and Q2 reopens.

### 7.2 The sign-up gate (R-2)

With open sign-up, anyone with an account at the provider could create a tenant, enroll machines and
relay at the owner's cost. Google's "Testing" status does not prevent that: with basic scopes, "any
user can access without being on the allowlist" [W25].

**The gate:**

- **Mode.** `signup: "allowlist" | "open"` is required and has no default; the CP refuses to start
  without it. The hosted service uses `allowlist`.
- **Entries** are `(issuer, subject)` pairs, or verified emails at an `email_verified_trusted`
  issuer. They live in the database. `lem-control admin allow|disallow` changes them alongside the
  running process (`docker compose exec`; SQLite allows a second writer), so no restart is needed.
- **Every sign-in is checked** before `SignInUser` writes a row. A refusal is audited, and the refused
  `(iss, sub)` is logged so that the owner can copy it into `allow`.
- **`disallow`** disables the user and revokes their sessions. `Authenticate` and the lease checks
  already honour a disabled user [V `auth.go:263-265`, `store.go:522`].

**Tests** (`SECURE:`/`[secure]`), each of which fails without its control:

- a non-listed identity is refused, and no `users` row is written;
- a disallowed user gets 401, and their connection ends;
- a missing `signup` value refuses startup.

**Before DNS is published (step 7).** The CP runs `allowlist` from its first start. A non-listed
account is shown to be refused, through `curl --resolve` and a browser with a hosts entry.
Certificate Transparency publishes the names at issuance, before this point.

## 8. Self-hosting

### 8.1 What a self-hoster brings

Self-hosting uses the same bundle and release images; only `.env` and the config file differ. The
self-hoster brings:

- **A domain:** a dashboard name and a wildcard one level below a dedicated suffix
  (`app.example.org`, `*.u.example.org`), with DNS that lego can drive for DNS-01, or manual
  renewals (ADR-0003 §8.3).
- **A Linux host:** amd64 or arm64, 1-2 GB of RAM, Docker with Compose, a public IPv4 address, and
  inbound TCP 443 and 5349, UDP 3478 and the relay range.
- **An OIDC provider:** a confidential client that returns `auth_time` on `max_age=0` and
  re-authenticates (Q6).
- **For LAN-only use:** their own CA, plus `LEM_CA_FILE` on the agents
  [V `internal/agent/tlstrust/tlstrust.go:34`].

Co-locating coturn is the self-hoster's choice; the runbook states the consequence and §3.3's
hardening. Without a `turn` section, relay-only connections are refused. Ports other than 443 work,
because the template passes `$http_host`.

**Configurable:** everything in `internal/cp/config` [V `config.go:86-122`], plus `signup`. Nothing
defaults to a domain [V `config.go:27-31`, `cmd/lem/enroll.go:40`].

**Fixed in code:** the rate limits, lifetimes, step-up window and label scheme.

### 8.2 "Upstream domains blocked"

"Upstream" means the names the project runs or depends on at run time: `lem.gg` and its subdomains,
`bitba.ng`, `cdn.jsdelivr.net`, `github.com` and `ghcr.io`. Installing and updating use the release
host (ADR-0005 §4.4); the gate covers running only.

1. **A `selfhost` harness lane (R-7).** It runs the bundle, with images from the pin file, under a
   neutral test domain. It keeps the harness's containment and `TestZZEgress`, and adds a list of
   upstream names that must never appear in either resolver's log. Its phases are enroll, baseline,
   revoke and egress.
2. **One real self-host, on the lab instance of §5.3.** Host nftables let out only the OIDC
   provider, ACME and a local logging resolver that sinkholes the list. The machines' and the phone's
   resolvers sinkhole it too, and the phone has encrypted DNS and iCloud Private Relay off. It passes
   when both machines are reachable from the phone and no listed name appears in any log.

P7's gate is both.

## 9. Operations for the alpha

### 9.1 Backups, restore and the drill

**Backups.** The CP instance is snapshotted daily (7 kept) and before every upgrade. Snapshots are
crash-consistent, which SQLite in WAL mode with `FULL` sync is built to survive [A: the drill checks
this]. A snapshot holds the database, the keys and the secrets. The TURN instance holds only its
secret and certificate, and is rebuilt rather than restored.

**The off-host record.** Every audit event goes to CloudWatch Logs as it happens (§9.3). That
includes `session.revoked`, `machine.revoked`, `machine.key_replaced`, `signing_key.withdrawn` and
`machine.enrolled`.

**Restore.** Restore onto a new instance from the snapshot, using R-2's `lem-control admin`:

1. Boot with the services masked (the cloud-init restore flag).
2. Run `revoke-sessions --all`.
3. Run `raise-epochs --by 1000`. A raise of 1 is not enough. Agents refuse epochs below the highest
   they have seen [V `internal/agent/resources/admit.go:43`], and the CP raises an epoch by 1 per
   removal, replacement or key withdrawal [V `store.go:670`, `:944`, `:1043`]. A CP restored from
   before such an event would sign below some machine's floor. 1000 exceeds any day's raises.
4. Run `revoke-machine` for each removal that CloudWatch shows after the snapshot time.
5. Unmask the services, and move the static IP.

Machines enrolled after the snapshot get 4001 and must re-enroll. Every machine raises an expected
`machine.clone_or_rollback` (ADR-0002 §7.2).

**The drill**, at step 10 and then quarterly:

1. Restore with the flag set and run the steps above.
2. Run `PRAGMA integrity_check`, then `/healthz` with the right `Host`.
3. Rebuild a throwaway TURN instance from cloud-init and make one `turnutils_uclient` allocation,
   which checks the boot-time `external-ip`.
4. Delete both instances, and check that they are gone.

A drill never runs lego and never touches DNS: the restored lego account and Route 53 key would race
production's renewals.

### 9.2 Restarts and upgrades

**A CP restart today:**

1. `Hub.Close` sends 4000 to every socket [V `main.go:106-111`, `hub.go:281-299`].
2. The dashboard's `onclose` synthesizes `connection.closed{failed}` for every `cid` at once
   [V `web/dashboard/src/api/signaling.ts:73-80`].
3. Each connection posts `close` to its frame, which tears down the peer connection
   [V `web/dashboard/src/runtime/connection.ts:312-321`, `:381-388`;
   `internal/control/web/lem-frame.js:280-283`].
4. Each connection spends its one capped automatic reconnect while the CP is down, and that reconnect
   fails.

**So every open terminal and app tab drops at once and needs a click.** tmux keeps the shell, and
agents reconnect with backoff. This contradicts ADR-0002 notes L32/R2-5 and §12's "CP outage" row:
the CP keeps leases across a blip, and the dashboard ends them anyway. It is defect **D-1** (§11.2);
this ADR changes no code. Backgrounding an iOS tab has the same effect, and step 9 records it.

**Also lost in a restart:**

- in-flight operation results (a retry with the same key returns them, ADR-0004 §3.4);
- queued revocations (dropped at 300 s anyway [V `hub.go:318-328`]);
- rate windows (L11);
- handshakes in progress.

**Upgrade:**

1. In the maintenance window (Q7), verify the image against the ADR-0005 manifest.
2. Take a snapshot.
3. Run `docker compose up -d lem-control` with a `stop_grace_period` of at least 20 s. The CP needs
   10 s for HTTP and 5 s for its socket handlers [V `main.go:55-56`, `hub.go:274`].

The CP upgrades first, and agents may lag one release (ADR-0005 §4.2). Rolling back past a migration
means restoring the pre-upgrade snapshot (L22), so release notes say whether a release migrates.

### 9.3 Logs and audit

- **`lem-control`'s JSON log** goes to CloudWatch Logs through Docker's `awslogs` driver. The key can
  only `CreateLogStream` and `PutLogEvents` on one group, and the group keeps 90 days.
- **nginx's access log** (without queries) **and coturn's log** stay in local `json-file` rotation for
  14 days.
- **The audit trail** stays in `audit_events` (L24). Every event is also logged, alert-class events at
  Warn (R-4); that is §9.1's off-host record. There is no read path, and ADR-0002 §7.2's banner is
  deferred.

### 9.4 Monitoring and alerting

Alerts go by SNS email.

1. **Route 53 health checks:** HTTPS on `https://app.lem.gg/healthz` (with SNI), and TCP on
   `turn.lem.gg:5349`, each with an alarm.
2. **A host self-check timer** runs every 5 minutes on each instance. It fails its instance's check
   when the certificate expires within 14 days (Route 53 does not validate certificates [W16]), when
   the disk is over 80 % full, when the clock is unsynchronised (permit times are CP time, ADR-0002
   §7.3), and, on the TURN instance, when the byte stop fires. A failed check means nginx answers 503
   on `/healthz`, or coturn is stopped.
3. **Cost alarms:** a Lightsail `NetworkOut` alarm on the TURN instance, and AWS Budgets at $30.

### 9.5 Abuse controls

**In code, all held in memory (L11):**

- sign-in: 20 attempts per address (L6);
- enrollment limits (L11);
- handshakes: 30 a minute per /64 and 120 per /24 or /48, applied before the global cap of 256
  [V `agent.go:104-114`, `hub.go:97-99`];
- caps on connections, operations, messages and sockets [V `hub.go:92-101`];
- TURN credential mints [V `turn.go:50`] and coturn's quotas (§3.6).

**For the closed alpha, the allowlist is the control that matters.** A handshake lasts at most 60 s,
so one /64 holds about 30-60 of the 256 slots and three /48s fill them. PLAN's per-prefix share stays
open (§11.3).

## 10. Rollout

**Rev.** = reversible; **Owner** = needs the owner's money, accounts or DNS.

| # | Step | Rev. | Owner |
|---|---|---|---|
| 1 | Land §11.1, with H1-H5, and a tagged release (ADR-0005) or an image built from a tagged commit | Yes | No |
| 2 | Answer §14; confirm the zone (Q1); AWS root MFA, a daily-use identity with MFA, Budgets | Yes | **Yes** |
| 3 | Register the OIDC client (Q2). For Google, also the homepage, privacy policy, Search Console and verification, which take lead time | Mostly | **Yes** |
| 4 | Create both instances and static IPs; set the firewalls of §3.1 on both IP families | Yes | **Yes** |
| 5 | Create the IAM users and policies (two for Route 53, one for CloudWatch Logs); place the keys on the hosts | Yes | **Yes** |
| 6 | Run cloud-init; start the CP with `allowlist`, the owner allowed; set CAA for the staging and production accounts; run lego against staging, then production | Yes | **Yes** (DNS) |
| 7 | **Before adding A records**, via `curl --resolve` and a hosts entry: §4.4 (O-20 on HTTP/1.1 and HTTP/2, Origin refusal, Host routing); **a non-listed account refused**; the `docs/operations/coturn.md` checks; `ss -ulpn`. Then publish the A records | Yes | **Yes** (DNS) |
| 8 | Enroll two machines on different real NATs, interactively. **Measure step-up** (§7.1), both ends relayed through one coturn (§4.5), and the bytes counted. **From here `app.lem.gg` is baked into the machines** | Re-enroll two machines | Yes |
| 9 | Phone, iOS Safari on cellular and on Wi-Fi: a terminal and the app on each machine; the path each network takes; backgrounding; B-1, B-4, B-6 and B-8 in profile S | Yes | Yes |
| 10 | Monitoring (§9.4); the first restore drill (§9.1) | Yes | No |
| 11 | The lab with the candidate domain: profile X and the decision (§5.3), the real self-host (§8.2), then deletion | Yes | **Yes** (domain) |

### 10.1 Infrastructure as code

None, for about fifteen AWS objects in one environment. The CP instance is rebuilt from snapshots,
and the TURN instance from cloud-init. The runbook in `docs/operations/` records the exact AWS CLI
commands, next to the committed cloud-init script and bundle that self-hosters use too. A tool such as
OpenTofu or CloudFormation [A] earns its state and credentials once there is a second environment or
a second operator.

## 11. Required work

### 11.1 Before the first enrollment (step 8)

- **R-1. The deployment bundle** in `deploy/`:
  - a `compose.yaml` per instance;
  - the nginx template that meets §4.4;
  - coturn's values (§3.6), hardening (§3.3) and boot-time addressing (§3.1);
  - the shared pin file (§3.7);
  - lego timers and reload-on-change, without the Docker socket;
  - the self-check, including the byte stop (§9.4);
  - `live-restore`, unattended-upgrades without reboots, and `awslogs`;
  - the examples, cloud-init with a restore flag, and the runbook;
  - a Unix-socket listener for the CP, if Q3 is answered "co-locate".
- **R-2. `lem-control admin` and the sign-up gate.** The `signup` mode and the database allowlist; the
  `allow`, `disallow`, `revoke-sessions --all`, `raise-epochs --by N` and `revoke-machine` commands;
  and §7.2's tests. The first restore drill also needs it.
- **R-3. Step-up for the chosen provider:** `prompt=login` (Microsoft, the default), or the `claims`
  request (Google).
- **R-4. Every audit event logged**, with identifiers only; alert-class events at Warn.
- **R-5. Terminator conformance tests** against the production template: §4.4's table, O-20 over
  HTTP/1.1 and HTTP/2, and a non-443 port.
- **R-6. coturn ≥ 4.18.0 in the harness**, run with the deployment values:
  - H1-H5 (§3.6), which include PLAN's credential-lifetime measurement;
  - a `turns:` relay path;
  - the forced-relay lanes.

### 11.2 Code defect recorded for scheduling

**D-1.** The dashboard ends every connection as soon as signaling closes, and it spends its automatic
reconnect while signaling is still down [V `signaling.ts:73-80`, `connection.ts:312-321`]. This
contradicts ADR-0002 notes L32/R2-5 and the §12 "CP outage" row; either the dashboard or the notes
must change.

A fix to consider: reconnect signaling with backoff, and keep connections (or spend the reconnect)
only once signaling is open again. CP upgrades would then cost seconds and no click.

### 11.3 Later

**For P7's gate:** R-7, the `selfhost` lane (§8.2).

**Before sign-up opens beyond the allowlist:**

- PLAN's per-prefix share of the handshake cap;
- per-tenant caps and per-user relay accounting;
- audit and session retention;
- off-account backups;
- the clone-alert banner;
- Google as a provider;
- TURN on 443;
- a readiness endpoint;
- the AGPL source link and `lem-control version` (ADR-0005 §11);
- the suffix move, if §5.3 decides for it.

## 12. Tensions with ADR-0001 to ADR-0004

- **ADR-0002 Q1 against Q6 for Google.** Google meets Q6's step-up only with app verification and the
  `claims` request, and it never re-authenticates on demand [W11]. ADR-0002 §4 should record which
  issuers can do step-up, and how (R-3).
- **ADR-0002 §3/§12 assume coturn shares nothing with the CP.** Co-location breaks that assumption
  (§3.3).
- **ADR-0002 notes L32/R2-5 and §12 against the dashboard:** D-1.
- **ADR-0003 §8.1/§8.3 against the harness terminator:** 64 KB header lines, no `Cookie` stripping,
  and `$host` drops the port (§4.4).
- **ADR-0003 §12's PSL listing against the startup check** that refuses a public suffix (L4,
  [V `config.go:489-492`]). The list is compiled in via `x/net`, so a listing breaks startup only at
  the first release after an `x/net` bump.
- **Stale text, not changed here.** `docs/operations/coturn.md`'s open item and the head of
  `0002-implementation-notes.md` predate PLAN's 4.6.2 measurement, which H3 redoes. The template's
  `bps-capacity` comment omits its admission role.
- **ADR-0003 §12's "CDN for the runtime host"** could serve script to every app frame. It needs a
  threat row before it is built.

## 13. Alternatives rejected

| Alternative | Why rejected |
|---|---|
| coturn on the CP instance (revision 1) | A TURN compromise becomes a CP compromise (§3.3), and it saves no compute. It remains open to the owner as Q3 |
| EC2, ECS/Fargate, App Runner, Lambda, a managed edge, RDS | §3.2 |
| `bps-capacity` as a cost cap (revision 1) | It is admission control: 2.5 MB/s admitted two allocations, fewer than one connection needs (§3.6) |
| A cost alarm that only sends email | About $29 a day accrues while nobody reads it; the byte stop acts by itself |
| TLS in the CP, or Caddy | The CP has no TLS, and Go's autocert has no DNS-01. Caddy needs a third-party DNS module. nginx is the terminator the harness already tests |
| The allowlist in the config file | Every change would need a restart, which drops every connection (§9.2) |
| Google's Testing status as the allowlist | It does not limit basic scopes [W25] |
| HSTS preload, Litestream, hourly backups, IaC now | §4.3, §9.1, §10.1 |

## 14. Owner questions

Each question gives the default this ADR assumes, and what changes otherwise.

1. **Is `lem.gg` a Route 53 hosted zone in your AWS account?** Nobody has checked. *Default:* yes.
   *Otherwise:* create a small Route 53 zone (for example `acme.lem.gg`, delegated by NS) and CNAME
   each `_acme-challenge` name into it, which lego follows [A]. The A and CAA records stay at your
   DNS host, and §4.2's scoping still holds.
2. **Which OIDC provider for the closed alpha?**
   - **(a) Microsoft personal accounts.** You need a free Azure account and an app registration, and
     nothing else: no verification, homepage or privacy policy. R-3 adds `prompt=login`. Alpha users
     need Microsoft accounts. They are allowlisted by `(iss, sub)`, copied from the refusal log, and
     their enrollments are interactive.
   - **(b) Google.** You need a homepage and privacy policy on `lem.gg`, Search Console, publication,
     brand verification (days of lead time) and the session-age setting. R-3 adds the `claims`
     request. Every approval needs a Google sign-in less than 10 minutes old, and whether
     `max_age=0` does anything is unknown until step 8.
   - **(c) A weaker step-up** for issuers without `auth_time`: a fresh round trip for the same
     `(iss, sub)`. It defeats a stolen Lem cookie, but not someone at an unlocked browser, and it
     deviates from ADR-0002 Q6.

   *Default:* (a). *Otherwise:* (b) adds step 3's Google work and delays step 8 by the verification
   time; (c) requires amending ADR-0002 first.
3. **Where does coturn run?** (a) On its own $5 instance: the same compute cost, and one more host to
   patch. (b) On the CP instance, hardened: one host, but a coturn code-execution bug plus a container
   escape, or a missed `NET_RAW` drop, is a CP compromise. *Default:* (a). *Otherwise:* one 2 GB
   instance; R-1 adds the Unix-socket listener, and ADR-0002 §12 gains a row.
4. **Lightsail, at about $16-20 a month, with a $30 budget alert and static AWS keys on the hosts?**
   *Default:* yes. *Otherwise:* EC2 with instance roles: no static keys, about $5-8 a month more, and
   egress billed beyond 100 GB.
5. **Region?** *Default:* the Lightsail region nearest you and your test machines, outside the
   half-allowance regions (Mumbai, Sydney, Jakarta, Malaysia, Hong Kong, São Paulo [W1]).
   *Otherwise:* only latency changes.
6. **Relay limits:** 3 concurrent relayed connections, 5 Mbit/s per allocation, and coturn stopped
   automatically at 900 GB a month. *Default:* these values, revised by H1-H4. *Otherwise:* raising N
   or `max-bps` raises the exposure if the stop fails, in proportion (§3.6).
7. **Availability:** RPO 24 h and RTO about 30 minutes; every CP restart drops open tabs until D-1 is
   fixed; a weekly window for upgrades and reboots (for example Sunday 03:00 your time).
   *Default:* accept, with the window you name. *Otherwise:* D-1 becomes blocking, or Litestream
   comes forward.
8. **When does sign-up open beyond the allowlist?** *Default:* not before §11.3's "before sign-up
   opens" items are done and the domain question is decided. *Otherwise:* those items move into
   §11.1.
9. **Should you buy a candidate second domain now**, for the lab measurement, for about one year's
   registration? *Default:* yes, a name you would keep; let it lapse if B-4, B-6 or B-8 rules it out.
   *Otherwise:* step 11 waits, and the decision with it.
10. **Is `app.lem.gg` the permanent dashboard name?** The first enrollment fixes it. *Default:* yes.
    *Otherwise:* choose the name before step 8.
11. **HSTS preload for `lem.gg`?** *Default:* no. *Otherwise:* every subdomain is committed to HTTPS
    for months (§4.3).

---

## Appendix A. Sources (read 2026-11-28)

| Ref | Source | Supports |
|---|---|---|
| W1 | AWS Lightsail pricing | Bundles, the allowance (both directions counted, only outbound overage billed, $0.09/GB), snapshots, half-allowance regions |
| W2 | AWS EC2 pricing | 100 GB of free egress |
| W3 | Holori, Economize (third party) | t4g.small at $0.0168/h |
| W4 | AWS VPC pricing | IPv4 at $0.005/h |
| W5 | AWS Route 53 pricing | Route 53 prices |
| W6 | Let's Encrypt, CAA | `accounturi`, `validationmethods`, additive records |
| W7 | AWS, Route 53 IAM conditions | The condition keys |
| W8 | lego, Route 53 provider | Its least-privilege policy |
| W9 | hstspreload.org | Preload requirements and removal |
| W10 | Google discovery document | No `auth_time` |
| W11 | Google security bundle | `auth_time` via `claims` for verified apps; no reauth requests |
| W12 | Google OpenID Connect and brand-verification pages | `prompt` values; verification requirements |
| W13 | Microsoft `consumers` discovery document | Fixed issuer, `auth_time`, no `email_verified` |
| W14 | Microsoft Learn, OIDC | `prompt=login` |
| W15 | GitLab discovery document | No `auth_time` |
| W16 | AWS, Route 53 health checks | HTTPS checks do not validate certificates |
| W17 | coturn 4.6.2 source (`netengine.c`, `ns_turn_server.c`, `mainrelay.c`) | Admission control, 486, release on free, SIGUSR2 |
| W18 | Lightsail firewall and alarm docs, as read by review 1 | Separate IPv4 and IPv6 firewalls, SSH defaults, no egress control, UDP ranges, 5-minute "M of N" alarms |
| W19 | Debian security tracker, coturn | 19 open CVEs against 4.6.1, fixed in 4.18.0-1 |
| W20 | Red Hat Bugzilla 2442659 | CVE-2026-27624, fixed in 4.9.0 |
| W21 | Let's Encrypt, "From 90 to 45" (review 1) | Lifetime schedule |
| W22 | Let's Encrypt, end of expiry emails (review 1) | Emails ended 2025-06-04 |
| W23 | Let's Encrypt, DNS-PERSIST-01 (review 1) | Production status unconfirmed |
| W24 | nginx, `$host` | Drops the port |
| W25 | Google OAuth production readiness | Testing mode does not limit basic scopes |

## Appendix B. Response to review 1

| Finding | Disposition |
|---|---|
| M1 | Accepted, after checking coturn's source. §3.6 rewritten: admission semantics, values derived from N, the byte stop, corrected arithmetic, H1-H5 |
| M2 | Accepted, after rereading the Debian and Red Hat entries. §3.7 (coturn ≥ 4.18.0, pin file, patch policy) and R-6 |
| M3 | Accepted, and stronger: with the default `NET_RAW`, a compromised coturn can capture the hop from nginx to the CP without any escape. The default is now a separate instance (§3.3, Q3) |
| M4 | Accepted. R-2 absorbs R-10 and comes before steps 8 and 10. The raise of 1000 epochs is mandatory. CloudWatch Logs is the off-host record |
| M5 | Accepted, after rereading the dashboard code. §9.2 corrected; D-1 recorded, no code changed |
| M6 | Accepted, after rereading Google's text. §7.2 and R-2 rewritten; the Testing assumption removed |
| S1, S2, S4-S6, S8-S12, S15 | Accepted. S12's `limit_conn` stopgap dropped |
| S3 | Accepted as Q2, with Microsoft as the default |
| S7 | Added as a LATER item (§4.2) and folded into Q4 |
| S13 | Accepted: §14 rewritten, with defaults |
| S14 | Price caveat accepted. The TCP check stays, because coturn now has its own instance |
| N1-N8 | N1, N2, N3, N6, N7 and N8 folded in; N4 and N5 resolve two [A]s |
