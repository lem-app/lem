# ADR-0006: Deployment: the hosted service and self-hosting

- **Status:** Proposed. Design only: nothing here is built or deployed.
- **Date:** 2026-11-28
- **Deciders:** project owner, architect thread
- **Depends on:**
  - [`PLAN.md`](../reorientation/PLAN.md): P7 ("Self-host and AWS deployment, backups, signed
    releases"; exit gate "clean self-host with upstream domains blocked"); YAGNI (no public edge,
    no own IdP);
  - ADR-0001 (coturn as the relay; defect 3);
  - ADR-0002: §3 (a TLS terminator in front of the CP is CP-equivalent), §4 (sessions, step-up),
    §7 (control channel), §11 (signing keys), §12 (threats), Q1 and Q6;
  - ADR-0003: §8 (domains, DNS, TLS, the second-domain question), §8.3 (self-host minimum), §11.2
    (B-4, B-6, B-8), §12 (PSL listing);
  - ADR-0004 §9 (version negotiation);
  - ADR-0005 (proposed, branch `adr/0005-install-release`): the release artifacts this ADR deploys
    (§4.1: `lem-control_V_*.tar.gz`, `ghcr.io/lem-app/lem-control:V`, the signed manifest). How
    they are built, signed and how the agent is installed is ADR-0005's, not this ADR's.

Evidence marks:

- **[V path:line]** read in this repository at trunk `06a6ad8`.
- **[W n]** read in public documentation or pricing on 2026-11-28; sources in Appendix A.
- **[E]** an estimate, with its basis.
- **[A]** assumed, not checked. Each one that matters is a rollout measurement (§10) or a required
  work item (§11).

## 1. Context

Nothing is deployed. The only place the whole system is wired together is the end-to-end harness
(`e2e/compose.yaml`): nginx terminating TLS in front of `lem-control`, coturn from the shipped
template, a fake OIDC provider, two agent machines, on an `internal` network with no route out.

What the code fixes for any deployment:

- **`lem-control` is one process serving plain HTTP behind a TLS terminator**, which must pass
  `Host` and, with `trust_proxy_headers`, overwrite `X-Real-IP` [V `cmd/lem-control/main.go:22-26`,
  `internal/cp/config/config.go:104-106`, `internal/cp/httpx/httpx.go:148-157`]. It routes by Host:
  the public host gets the API and dashboard, label hosts the frame runtime, anything else the
  refusal page [V `internal/cp/server/server.go:235-259`].
- **The store is one SQLite file** (WAL, `synchronous(FULL)`) [V `internal/cp/store/store.go:76-79`],
  with forward-only checksummed migrations: an older binary refuses a newer database (ADR-0002
  notes L22).
- **The live side is in memory**: which agent is connected, which signaling socket opened which
  `cid`, operation routes, queued revocations, rate-limit windows [V `internal/cp/live/hub.go:22-25`,
  `:132-150`]. A restart loses it.
- **There is no server-side session key.** The session cookie is 32 random bytes; the database
  keeps its SHA-256 (ADR-0002 §4).
- **The permit-signing key** is a PKCS#8 file, generated on first start of an empty database; a
  different file withdraws the old key and raises every machine's epoch (ADR-0002 notes L19-L21).
- **`/healthz`** answers `ok` on any host and checks nothing [V `internal/cp/server/server.go:228-241`].
  There is no metrics endpoint (L38). Request logs are written at debug level only
  [V `cmd/lem-control/main.go:152-162`].
- **Sign-up is open**: any identity a configured issuer authenticates gets a user and a personal
  tenant [V `internal/cp/auth/auth.go:474-483`]. There is no allowlist.

A first real deployment is what unblocks the checks the harness cannot do: Safari and iOS, real
NATs, and third-party storage partitioning on a separate app domain (ADR-0003 B-4, B-6, B-8), which
decide ADR-0003's open owner question.

## 2. Decision (summary)

1. **One small VM runs the same Compose file a self-hoster runs**: nginx (TLS), `lem-control`,
   coturn and an ACME client. On AWS the VM is a **Lightsail** instance (2 GB plan) with a static
   IPv4 address. No load balancer, no managed TLS edge, no managed database, no containers
   service (§3).
2. **Single instance is a property of the design, not only of cost**: SQLite and the in-memory hub
   allow one process. Availability is "restart in seconds, restore in tens of minutes" (§3.3, §9).
3. **Rough cost: about $15-18 a month**, with relayed traffic inside the plan's transfer allowance
   and bounded by coturn's caps and an alarm (§3.4, §3.5).
4. **Names:** `app.lem.gg` (dashboard, `cp_origin`, permanent from the first enrollment),
   `*.u.lem.gg` (resource origins, replaceable), `turn.lem.gg`. Certificates from Let's Encrypt by
   DNS-01 through Route 53 with a credential that can write only the three `_acme-challenge` TXT
   records, and CAA pinned to the ACME account and DNS-01. HSTS without preload (§4).
5. **TURN:** UDP 3478 and TLS on 5349. Not 443 until measured (§4.5).
6. **Second domain:** not decided here. The first deployment keeps the suffix replaceable and
   stands up a cross-site lab instance to run B-4, B-6 and B-8 on real devices (§5).
7. **OIDC: Google first**, which needs code work and Google app verification before enrollment
   approval can work at all, because Google honours neither `max_age` nor a forced
   re-authentication (§7). A **sign-up allowlist** is required before the service is reachable.
8. **Self-host recipe** = a domain with wildcard DNS, a host with a public IP and UDP, an OIDC
   provider that returns `auth_time` on `max_age`. "Upstream blocked" is tested by a harness lane
   on the release artifacts and by one real self-host behind a sinkholing resolver (§8).
9. **No infrastructure-as-code tool** for the first deployment: a committed runbook, cloud-init
   script and Compose bundle (§10.1).

## 3. Topology

### 3.1 What runs where

```
Lightsail instance (Ubuntu LTS, Docker Engine + Compose), one static IPv4
├── nginx            :443 (app.lem.gg, *.u.lem.gg), :80 (redirect for app.lem.gg only)
│   └── → lem-control 127.0.0.1:8082   (plain HTTP, trust_proxy_headers: true)
├── lem-control      SQLite and permit key on /var/lib/lem-control (host volume)
├── coturn           network_mode: host; UDP 3478, TCP/TLS 5349, UDP 49160-49999
└── lego             one-shot, daily timer: renew, then reload nginx and coturn
Route 53 (existing lem.gg zone): records §4.1, health checks §9.4
```

Images are pinned by digest: `ghcr.io/lem-app/lem-control` from the ADR-0005 manifest;
`coturn/coturn:4.6.2` (the version whose credential behaviour PLAN measured), nginx and lego at the
digests the harness or the release pins. coturn uses host networking because publishing 840 UDP
ports through Docker's proxy is slow and fragile [A].

The firewall opens TCP 80, 443, 5349, UDP 3478 and 49160-49999, and SSH from the owner only. The
CP is never exposed directly.

### 3.2 Why one VM, and why Lightsail

coturn needs UDP, a stable public address that its `external-ip` names, and a contiguous relay port
range. That rules out most managed platforms; SQLite rules out the rest.

| Option | Verdict |
|---|---|
| **Lightsail instance, one Compose file** | **Chosen.** UDP and port ranges in its firewall [A]; static IPv4 included; **3 TB of transfer included** in the $12 plan [W1], which is the cost risk that matters (§3.5); daily automatic snapshots; the same artifact as a self-host |
| EC2 t4g.small, one Compose file | Equal technically, and better on credentials (an instance role instead of a static key for DNS-01, §4.2). Rejected on cost: public IPv4 is billed separately ($0.005/h [W4]) and only 100 GB/month of egress is free [W2], so relayed traffic costs from the first large transfer. The move to EC2 later is a snapshot restore and three A records: nothing pins an address |
| ECS on Fargate | A task's public IP changes on restart; a stable address needs an NLB, which has one listener per port, so not a relay range [A]; SQLite would sit on EFS, where WAL locking is unsafe. Rejected |
| ECS on EC2, EKS, Elastic Beanstalk | The VM above plus an orchestrator. YAGNI |
| App Runner, Lambda, API Gateway | No UDP; no long-lived process for the hub. Rejected |
| ALB, CloudFront or another managed TLS edge in front of the CP | ADR-0002 §3: a TLS terminator is equivalent to a compromised CP, so this adds AWS's edge to the CP's trust base and closes ADR-0002 §14's TLS-exporter seam. Also ~$16+/month [A]. Rejected; PLAN already says no public edge |
| RDS or another managed database | The code speaks SQLite only (L22). Rejected |
| coturn on a second VM | Separates relay load and its blast radius, at a second bill and a second address. Not needed at alpha load; the split is config only (`turn.urls`) |

### 3.3 The store, and what single-instance implies

- **One writer, one file.** HA would need a shared database **and** a shared hub, because an
  agent's control socket and a browser's signaling socket must land on the same process to be
  routed. Neither exists; both are code. Not in scope.
- **Restart** costs seconds of unavailability and ends live connections (§9.2).
- **Loss of the instance** costs a restore from the last snapshot (§9.1): RPO ≤ 24 h with daily
  snapshots, RTO about 30 minutes [E].
- **What a restore resurrects**, because SQLite holds all of it: sessions revoked after the
  backup point, machines removed after it, enrollments after it are gone (those agents get 4001
  until re-enrolled), and every machine that authenticated since raises
  `machine.clone_or_rollback` (ADR-0002 §7.2: a stale `cur` token, accepted with an alert). §9.1
  gives the procedure.

### 3.4 Cost

| Item | $/month | Basis |
|---|---|---|
| Lightsail Linux instance, 2 GB RAM, 2 vCPU, 60 GB SSD, static IPv4, 3 TB transfer | 12.00 | [W1] |
| Automatic snapshots (daily, 7 kept) | 1-3 | $0.05/GB-month [W1]; billed size [E] |
| Route 53: `lem.gg` hosted zone (probably already paid), queries | 0.50 + < 0.10 | [W5] |
| Health checks: HTTPS on `app.lem.gg` (0.50 + 1.00 for HTTPS), TCP on `turn.lem.gg:5349` (0.50) | 2.00 | [W5], at the AWS-endpoint rate [A] |
| Two CloudWatch alarms, SNS email | ~0.20 | [A] |
| Relayed transfer beyond the allowance | 0 expected | §3.5 |
| **Total** | **≈ 15-18** | |

The EC2 equivalent is about $19 before transfer: t4g.small $12.26 [W3, a third-party price list;
AWS's own table was not readable], public IPv4 $3.65 [W4], 20 GB gp3 and snapshots ~$3 [E], then
egress beyond 100 GB at about $0.09/GB [W2 free tier; the rate is from [W1]'s example, A for EC2].

Verified: Lightsail bundles and allowance rules, snapshot rate, public IPv4 rate, the 100 GB free
egress, Route 53 zone, query and health-check prices. Estimated: snapshot billed size, alarm cost,
the EC2 instance price.

### 3.5 Relayed traffic: who pays, and what limits it

Direct connections never touch AWS: only signaling does, which is kilobytes. A **relayed** 2 GB
download enters coturn from the agent (2 GB) and leaves to the browser (2 GB). With `trn=relay`
both ends relay through the same coturn, so the bytes may also cross its public address once more
[A; measured in §10 step 8].

- **Lightsail** counts inbound and outbound against the allowance and bills only outbound beyond it
  [W1]: 4-8 GB of 3,000 GB, so **$0**; beyond the allowance, $0.18-0.36 at $0.09/GB [W1].
- **EC2** would bill the outbound 2-4 GB at once after the 100 GB free tier: $0.18-0.36.
- **The user pays nothing; the owner pays everything.** Nothing accounts relayed bytes per user.

What protects the owner, in order:

1. **Who can mint credentials:** only signed-in users (`POST /v1/connections`), 60 per user and 120
   per machine per 10 minutes [V `internal/cp/turn/turn.go:50`, `:83`]. With open sign-up that is
   anyone with a Google account, so the **sign-up allowlist** (§7.3) is the first control.
2. **coturn's rate caps** (`docs/operations/coturn.md`): `max-bps` 1.25 MB/s per session (a 2 GB
   transfer takes at least 27 minutes) and `bps-capacity` for the whole server. The template's
   `bps-capacity` of 125 MB/s is far too high for a cost-sensitive host; the deployment sets
   **2.5 MB/s (20 Mbit/s)**. At that cap a saturated day is 216 GB out [E], a saturated month
   ~6.5 TB, roughly $900 beyond the allowance [E]: the worst case if nobody acts.
3. **An alarm** on the instance's `NetworkOut` (Lightsail metric alarm) at about 4 GB in an hour, or
   the nearest period Lightsail offers [A], and an AWS Budgets alert at $30/month. The response is to
   stop coturn: relayed connections fail, direct ones keep working.

Per-user relay quotas are missing work (§9.5), not alpha work.

## 4. DNS and TLS

### 4.1 Records (Route 53, zone `lem.gg`)

| Name | Type | Value |
|---|---|---|
| `app.lem.gg` | A (AAAA if the instance is dual-stack) | the static IP; TTL 300 during the alpha |
| `*.u.lem.gg` | A (AAAA) | the same |
| `turn.lem.gg` | A | the same; IPv4 only at first (coturn's IPv6 relay is not configured) |
| `app.lem.gg`, `u.lem.gg`, `turn.lem.gg` | CAA | `0 issue "letsencrypt.org;validationmethods=dns-01;accounturi=<the lego account URI>"`, and `0 issuewild` with the same value at `u.lem.gg` [W6] |
| `_acme-challenge.{app,u,turn}.lem.gg` | TXT | written and removed by lego only |
| `lem.gg` | TXT | Google Search Console verification (§7.1) |
| `lem.gg` | A | only if the owner hosts the homepage and privacy policy here (§7.1, Q4) |

CAA sits on the three names, not the apex, so that nothing else the owner runs on `lem.gg` (mail,
a website) is constrained. A CAA lookup for `*.u.lem.gg` starts at `u.lem.gg`. Existing MX and SPF
records are untouched.

### 4.2 Certificates

- **Issuer and method:** Let's Encrypt, ACME DNS-01 (the only method for a wildcard; ADR-0003 §8.1),
  by **lego** with its Route 53 provider [W8].
- **Two certificates:** one for `app.lem.gg` + `*.u.lem.gg` (nginx), one for `turn.lem.gg` (coturn).
  coturn then never holds the key that can impersonate the dashboard.
- **Renewal:** a daily systemd timer runs `lego renew` (renews 30 days before expiry), then reloads
  nginx and sends coturn the signal to re-read its certificate, or restarts it [A]. Let's Encrypt no
  longer emails expiry warnings [A], so §9.4 checks expiry. Use the staging endpoint for drills, so
  that restore tests do not spend production rate limits.
- **DNS credential, and its scope.** Lightsail has no instance role, so lego uses a static access key
  of a dedicated IAM user, in a 0600 file read only by the lego container. Its policy [W7, W8]:
  - `route53:ChangeResourceRecordSets` on the `lem.gg` zone only, with
    `ForAllValues:StringEquals` on `route53:ChangeResourceRecordSetsNormalizedRecordNames` =
    the three `_acme-challenge` names, `…RecordTypes` = `TXT`, `…Actions` = `UPSERT`, `DELETE`;
  - `route53:ListResourceRecordSets` on that zone, `route53:GetChange` on changes,
    `route53:ListHostedZonesByName` (lego's least-privilege example keeps it [W8]).

  It cannot change A, CAA or NS records. With CAA's `accounturi`, the key alone cannot get a
  certificate issued: the ACME account key is needed too. Rotate the access key every 90 days and
  on any suspicion. (On EC2 this would be an instance role, with the same policy.)

### 4.3 HSTS

nginx adds `Strict-Transport-Security: max-age=31536000` on `app.lem.gg` and the label hosts. The CP
sends no HSTS header today [V: no occurrence in `internal/`]; adding a response header is something
the terminator may do (§4.4).

**No `includeSubDomains` on the apex and no preload.** Preloading requires `includeSubDomains` on
`lem.gg` itself, commits every present and future subdomain to HTTPS, and is slow to undo: months,
with no guarantee outside Chrome [W9]. It buys first-visit protection for `app.lem.gg` only. If a
second registrable domain is bought for app content, that domain can be preloaded whole at little
cost; `lem.gg` should not be.

### 4.4 What the control plane requires of the TLS terminator

The terminator is inside the CP's trust boundary (ADR-0002 §3), so it runs on the same host,
under the same operator. `e2e/config/nginx.conf.template` is the starting point; the production
template must differ where marked.

| Requirement | Why | Harness today |
|---|---|---|
| Pass `Host` unchanged, port included | Host routing and the label regex with the configured port [V `server.go:243-279`] | Yes |
| **Overwrite** `X-Real-IP` with the peer address; set `trust_proxy_headers: true` only then | Rate limits and enrollment start networks key on it [V `httpx.go:148-157`] | Yes |
| Pass `Origin`, `Referer`, `Sec-Fetch-Site`, `Sec-Fetch-Dest`, `Sec-Fetch-Mode`, `Service-Worker`, `Cookie` (dashboard host) unchanged; **never add** `Origin` | The exact-Origin rule and Fetch Metadata checks [V `server.go:322-338`]; entry pages need `Sec-Fetch-Dest: iframe` (L37); the agent control channel refuses any `Origin` (L28) | Yes |
| Upgrade WebSockets on `/v1/signaling` and `/v1/agent/control` (`Upgrade`, `Connection`), read timeout well above the agent's 90 s idle deadline | Control sessions last up to 24 h (ADR-0002 §7.1) | Yes (3600 s) |
| Accept **1 MB** of request headers, one `Cookie` line of ~700 KB included | ADR-0003 §8.1 cookie flooding; the CP accepts 1 MB [V `main.go:94-96`] | **No**: `large_client_header_buffers 8 64k` [V `nginx.conf.template:21`] caps one line at 64 KB. O-20 is still open (ADR-0003 notes F) |
| Strip `Cookie` on label hosts | ADR-0003 §8.3. The CP ignores it there anyway; this keeps flooded cookies off the upstream hop | **No** |
| Pass every response header unchanged (CSP, COOP, CORP, `Service-Worker-Allowed`, `Clear-Site-Data`, `Origin-Agent-Cluster`, `Cache-Control`, `ETag`); add only HSTS; no proxy cache; no `X-Frame-Options` | ADR-0003 §9.2-§9.3 | Yes, no HSTS |
| Access log **without query strings** | `/auth/callback/*` carries the authorization code in the query; the CP itself never logs queries [V `main.go:152-154`] | Not set (nginx's default logs `$request`) |
| TLS 1.2+, HTTP/2 allowed; WebSockets stay HTTP/1.1 upstream | — | Yes |

### 4.5 TURN over TLS

- **Listed:** `stun:` and `turn:` on UDP 3478, `turns:` on TCP 5349 (`example.json` already has this
  shape). Restrictive networks that pass only TCP 443 then fail to relay.
- **Not 443 yet.** nginx holds 443, and Lightsail gives one static IP per instance [A]. Serving
  `turns:` on 443 means SNI routing in nginx's `stream` module in front of both (with the PROXY
  protocol to keep client addresses), or a second instance. Decide from measurements: §10 step 9
  records which path each test network takes.
- **Untested today:** the harness lists only `turn:` over UDP [V `e2e/config/control.json`]. A
  `turns:` relay is required work (§11 R-8).
- coturn's `denied-peer-ip` already covers the VPC's private range, the metadata address and
  loopback. Behind Lightsail's 1:1 NAT, a both-ends-relayed connection may need
  `allowed-peer-ip=<the instance's private address>` (`docs/operations/coturn.md`, "If both ends may
  relay through the same server"): measured in §10 step 8.

## 5. The second registrable domain

### 5.1 What it buys

ADR-0003 §8.2, with its reasons in §7 and §8.1: app frames become cross-site to the dashboard, so

- the `SameSite=Lax` session cookie is no longer sent on requests apps make to `app.lem.gg`;
- an app's `Domain=` cookies cannot reach the dashboard, and cannot evict `__Host-lem_session`
  (the sign-out denial of service of §8.1, whose only fix this is);
- desktop Chromium and Firefox separate app processes from the dashboard's (§7);
- top-level and embedded storage become different partitions, so an app's `about:blank` popup can no
  longer write back what sign-out cleared (§7).

The cost (§8.2): every resource frame becomes third-party, and partitioned service workers and
storage in a third-party frame have not been measured on any engine. If B-4 (worker registration and
control in a cross-site frame), B-6 (jar and IndexedDB persistence, ITP) or B-8 (private and strict
modes, Brave) fails on an engine Lem supports, the second domain breaks apps there.

### 5.2 What the first deployment fixes, and what it keeps replaceable

- **`cp_origin = https://app.lem.gg` is permanent from the first enrollment.** It is signed into
  `M_confirm`, `M_auth`, `M_host` and every permit's `iss`, and stored in each agent's
  `enrollment.json` (ADR-0002 §3, §5). Changing it means re-enrolling every machine. Both answers to
  the second-domain question keep the dashboard here.
- **The origin suffix stays replaceable without touching an agent.** Agents receive it in
  `hello_ack` and do not persist it (ADR-0002 notes N.1); the label `core` does not include it
  (ADR-0003 §3). Changing `LEM_ORIGIN_SUFFIX` changes CSP `frame-src`, DNS and one certificate.
- **Nothing bookmarkable lives on a label host**: a top-level load gets the refusal page (ADR-0003
  §6.1). Users bookmark dashboard URLs, which name resource IDs, not hosts [A: check the dashboard's
  routes].
- **So the cost of moving the suffix is app storage only:** every app's jar, IndexedDB, Cache and
  `localStorage` start empty under the new origins (ADR-0003 §2.2). The dashboard's
  `lem.origins.v1` records `{user_id, core}`, not hosts (§9.4), so sign-out will not clear the old
  origins' data afterwards; it is inert.
- **To keep it cheap:** the suffix's certificate is separate (§4.2); nothing outside configuration
  names `u.lem.gg`; `lem.gg` is not preloaded (§4.3) or PSL-listed; the alpha tells users that app
  data in frames may be reset once.

### 5.3 The measurement that decides

A **lab instance** on the same VM, as a second Compose project with its own database: `cp_origin`
`https://lab.lem.gg`, suffix `u.<candidate domain>`, its own certificates, one test machine enrolled
into it. That is ADR-0003's profile X on public names and a public CA, on real devices.

Run B-4, B-6 and B-8 (ADR-0003 §11.2), plus B-1 (WebCrypto Ed25519) and B-9, in **both** layouts
(production is profile S), on: Safari on macOS, Safari and one other browser on iOS, Chrome with
third-party cookies blocked, Firefox Strict, Brave.

**The evidence that decides:**

- if profile X passes B-4, B-6 and B-8 on every engine that profile S passes: buy (or keep) the
  domain and move the suffix before public sign-up;
- if profile X fails where profile S passes on an engine Lem supports: stay on `*.u.lem.gg`, and
  publish the same-site residuals of ADR-0003 §7 and §8.1 as accepted;
- partial results (for example only Brave or only private modes fail) are an owner trade-off between
  those residuals and the supported-browser list.

### 5.4 What becomes costly after public sign-up

| Change | Cost before public sign-up | After |
|---|---|---|
| `cp_origin` (`app.lem.gg`) | Re-enrol the owner's machines | Every user re-enrols every machine |
| The origin suffix | The owner's app data | Every user's app data in every browser |
| Dropping or re-registering an OIDC client | The owner signs in again | Users keyed by `(iss, sub)` are stranded; Microsoft's `sub` is pairwise per application [A], so a new registration strands everyone |
| HSTS preload, PSL listing | None if not done | Months to undo [W9]; a PSL listing also resets app storage (ADR-0003 §12) |
| Permit key, TURN name or secret, region, IP | One restart | One restart (§6) |

## 6. Secrets and keys

| Secret | Where | Rotation | A compromise allows (ADR-0002 §12) |
|---|---|---|---|
| **Permit-signing key** (Ed25519 PKCS#8) | `/var/lib/lem-control/permit-signing.key`, 0600, on the instance volume (so in snapshots) | No schedule. Withdrawal: replace the file and restart (L21): the old `kid` is withdrawn, every machine's epoch rises, every connection ends, agents get the new anchor at their next `auth.ok` | Minting permits, but not delivering them; with a control-channel position, full owner authority on every machine |
| **Session cookies** | None held: 32 random bytes per browser, SHA-256 in the database | Nothing to rotate. "Rotate" means revoking sessions (required work R-10) | A database read gives hashes only; database write is CP compromise |
| **OIDC client secret** (per issuer) | `client_secret_file`, 0600 | At the provider: add a second secret, switch the file, restart, delete the old one [A: Google allows two]. Microsoft secrets expire (at most two years [A]): calendar it | Acting as Lem's client at the provider (phishing under Lem's name). Not a sign-in to Lem: codes are bound to Lem's PKCE verifier |
| **TURN shared secret** | coturn's `static-auth-secret` and the CP's `turn.secret_file`, both 0600 | Change both, restart both. Relayed sessions may drop at their next refresh [A] | Unlimited relay credentials: bandwidth at the owner's cost, bounded by `bps-capacity` and `total-quota`. No inward reach (`denied-peer-ip`), no plaintext (DTLS) |
| **TLS private keys** | lego's directory, 0600; new key at each renewal | Every renewal; revoke through ACME on suspicion | An on-path attacker with the `app.lem.gg` key is a TLS terminator: CP-equivalent (ADR-0002 §3). The wildcard key gives the same on resource origins |
| **ACME account key** | lego's directory | Rarely; changing it means updating the CAA `accounturi` | With the DNS credential, certificate issuance |
| **Route 53 credential** for DNS-01 | A 0600 file read by lego | 90 days | TXT writes at three names. With CAA `accounturi`, no issuance without the account key |
| **AWS account (root, owner's user)** | The owner, with MFA | — | Everything: DNS, the instance, snapshots holding the database and keys |
| **SSH key** | The owner's machine | On suspicion | Root on the host: everything above |
| Release signing keys, device keys | Never on the server (ADR-0005 §5; ADR-0002 §3) | — | — |

**"No key rotation in v1" (ADR-0002 §2 item 3, §11), operationally:**

- **Machine keys never rotate.** A machine whose key may be exposed, or that is reinstalled, is
  re-enrolled with "replaces machine X", which needs step-up (§7.1) and keeps `machine_id`, so its
  app origins and their storage survive (ADR-0002 §11, ADR-0003 §3).
- **The permit-signing key has no schedule**, only the withdrawal above, which costs one full
  disconnect of every connection. It is the emergency runbook, not a routine.
- **A lost permit key file** is not a lost deployment: a missing file on a used database refuses to
  start (L20), but an operator-generated new key file starts and withdraws the old one (L21). So the
  key is not copied off-host separately.
- The other secrets above are not ADR-0002 keys; they rotate as listed.

## 7. OIDC providers for the hosted service

### 7.1 Google first, and the step-up gap

ADR-0002 Q1 names Google. What Google actually supports [W10, W11, W12]:

- the discovery document lists no `auth_time` claim and no `max_age`; `prompt` is only `none`,
  `consent` or `select_account`;
- `auth_time` is returned only if requested through the `claims` parameter, with "Session age claims"
  enabled in the Google Auth Platform settings, **and the app is published and verified**;
- "Google does not support Google Account reauth requests."

The CP asks for step-up with `max_age=0` only [V `internal/cp/auth/auth.go:360-363`] and fails closed
when `auth_time` is absent [V `internal/cp/auth/idtoken.go:147-156`, `auth.go:282-291`] (ADR-0002
Q6). So **with Google and today's code, no session is ever fresh, and enrollment approval and machine
replacement are impossible.** With the `claims` request added (R-3), step-up succeeds only when the
user's Google sign-in is less than 10 minutes old: a user who has been signed in to Google for a
week must sign out of Google and back in to approve a machine. That is an owner question (Q3).

What registering Google requires of the owner:

1. A Google Cloud project; in Google Auth Platform: audience **External**, branding (name, support
   email, **homepage and privacy policy on a verified domain**: a login-only page does not qualify),
   scopes `openid email profile` only [W12].
2. `lem.gg` verified in Google Search Console (a TXT record at the apex, §4.1).
3. A **Web application** client with exactly `https://app.lem.gg/auth/callback/google` as its
   redirect URI (`RedirectURI` [V `config.go:158-161`]).
4. Publish, submit brand verification (minutes if automatic, 2-3 business days if manual [W12]), and
   enable "Session age claims" [W11].
5. CP configuration as `example.json`, with `email_verified_trusted: true` (ADR-0002 notes L2).

### 7.2 Others

- **Microsoft personal accounts** are the fallback if Q3 is answered "not acceptable": a fixed issuer
  (`https://login.microsoftonline.com/9188040d-6c67-4c5b-b112-36a304b66dad/v2.0` for the `consumers`
  tenant), `auth_time` in `claims_supported`, and `prompt=login` documented [W13, W14]. Whether it
  honours `max_age=0` is not documented [A]; R-3 lets an issuer use `prompt=login` instead. The
  `common` tenant's issuer is a template, which Lem's exact `iss` check refuses: use `consumers`.
- **GitHub** is not OIDC (ADR-0002 Q1). **GitLab.com** is OIDC but lists no `auth_time` [W15], so
  approvals would fail (Q6). **Apple** needs a client secret that is itself a short-lived signed JWT
  and a `form_post` callback [A]; the CP takes a static secret and a GET callback. Neither is
  registered.

### 7.3 Sign-up gate

Open sign-up (§1) means anyone with a Google account can create a tenant, enrol machines and relay
traffic at the owner's cost. Google's "Testing" status would cap users at the IdP [A], but it is
incompatible with the verified app that `auth_time` needs. **Required before the service is
reachable:** an allowlist in the CP configuration, checked before the user is created (R-2).

## 8. Self-hosting

### 8.1 What a self-hoster brings

The same Compose bundle (R-1) and the same release images; only `.env` and the config file differ.

- **A domain** with a dashboard name and a wildcard one level below a dedicated suffix
  (`app.example.org`, `*.u.example.org`), both pointing at the host, and a DNS provider lego can
  drive for DNS-01, or manual DNS-01 renewals (ADR-0003 §8.3).
- **A Linux host** (amd64 or arm64, ADR-0005 §9) with 1-2 GB of RAM, Docker Engine and Compose, a
  public IPv4 address, inbound TCP 443 and 5349, UDP 3478 and the relay range. Without relay
  (`turn` section absent), relay-only connections are refused and others go direct or fail
  (`docs/operations/coturn.md`).
- **An OIDC provider** with a confidential client, redirect URI `https://<dashboard>/auth/callback/
  <slug>`, which returns `auth_time` when `max_age` is sent (otherwise approvals fail, ADR-0002 Q6).
- **LAN-only** deployments use their own CA, and the agents' `LEM_CA_FILE`
  [V `internal/agent/tlstrust/tlstrust.go:34`] (ADR-0003 §8.3; ADR-0005 §11 for the unit drop-in).

### 8.2 What is configurable

Everything in `internal/cp/config` [V `config.go:86-122`]: public origin, origin suffix and port,
database and key paths, session lifetimes, `trust_proxy_headers`, listen address, log level,
dashboard and runtime directories, TURN URLs, secret and lifetime, and the issuers (slug, URL,
client, secret, `email_verified_trusted`, display name). Nothing has a default domain
[V `config.go:27-31`], and `lem enroll --cp` has no default [V `cmd/lem/enroll.go:40`].

Fixed in code: the rate limits and caps (§9.5), the 300 s lease and 60 s permits, the 10-minute
step-up window, the label scheme, the coturn quotas in the template (configurable there).

### 8.3 "Upstream domains blocked"

"Upstream" means every name Lem's project operates or depends on at run time: `lem.gg` and its
subdomains, BitBang's (`bitba.ng`), CDNs (`cdn.jsdelivr.net`), and the release hosts (`github.com`,
`ghcr.io`). Installing and updating use the release host (ADR-0005 §4.4); the gate covers running,
not installing.

1. **Harness lane `selfhost`** (R-7): the release's Compose bundle and images by digest, pulled
   while images build (the only networked step, as today), not the e2e images built from the
   checkout; names under a neutral test domain with no `lem.` label; the existing containment
   (`internal` network, no upstream resolver, `TestZZEgress`). Added: an explicit list of upstream
   names that must never appear in either resolver's log. Phases: enroll, baseline, revoke, egress.
   This is the harness's existing method; what changes is that it runs the shipped artifacts and
   the shipped configuration.
2. **One real self-host** on the lab domain (§5.3), on a host whose egress firewall allows only the
   OIDC provider, ACME and a local logging resolver; that resolver, and the resolvers of the two
   machines and the phone's network, sinkhole the upstream list. Pass: the §10 milestone (two
   machines enrolled and reachable from a phone) with zero queries for listed names in the logs.

P7's gate is both passing.

## 9. Operations for an alpha

### 9.1 Backups and a tested restore

- **Backups:** Lightsail automatic daily snapshots, 7 kept, plus a manual snapshot before every
  upgrade. A snapshot is a crash-consistent image of the volume; SQLite in WAL with
  `synchronous(FULL)` is built to recover from one [A: the drill proves it]. It contains the
  database, the permit key, TLS keys and secrets, so snapshots are as sensitive as the host.
- **Off-account copies:** none for the alpha. Before public sign-up, a logical backup
  (`VACUUM INTO` or the SQLite online backup) shipped off-account, without the permit key (§6).
- **Restore procedure:** create an instance from the snapshot; attach the static IP (or update the
  A records); before the CP accepts traffic, revoke every session (R-10) so that sessions revoked
  after the backup point stay dead; start; re-revoke any machine removed after the backup point
  (the owner's memory or the logs, §9.3); re-enrol machines enrolled after it. Expect a
  `machine.clone_or_rollback` alert per machine that authenticated since (§3.3).
- **Drill**, before the milestone and then quarterly: restore the latest snapshot into a new
  instance with only SSH open; `PRAGMA integrity_check`; start the CP and query `/healthz` with
  the right `Host`; check the migration history is accepted; delete the instance. Cost: cents.

### 9.2 Upgrading the control plane with agents connected

Procedure: verify the new image against the ADR-0005 manifest; manual snapshot;
`docker compose up -d lem-control`. Control planes upgrade first and agents may lag one release
(ADR-0005 §4.2, ADR-0004 §9). Set the container's `stop_grace_period` to at least 20 s: the CP's
own shutdown takes up to 10 s for HTTP plus 5 s for socket handlers [V `main.go:55-56`, `hub.go:274`].

What happens [V `main.go:106-111`, `hub.go:281-299`, ADR-0002 notes L27, L32]:

- every agent and browser socket gets **4000** ("control plane restarting"); agents reconnect with
  1 s × 2 backoff up to 60 s, ±20 % jitter (ADR-0002 §7.1);
- **every live terminal and app connection ends within 300 s**, although its data path never
  touched the CP: the new process has no connection records, so nobody sends `lease.extend`, and
  the host closes at lease end. The new process cannot relay that `connection.closed` (it does not
  know the `cid`), and a frame's `state: closed` never triggers a reconnect (ADR-0003 §5), so **the
  user clicks to reconnect**. tmux keeps the shell (ADR-0004 §4.1);
- lost with the process: in-flight operation results (the operation finishes on the agent; a retry
  with the same key returns it, ADR-0004 §3.4), queued revocations for offline machines (harmless:
  they are dropped at 300 s anyway [V `hub.go:318-328`]), rate-limit windows (L11), handshakes in
  progress;
- kept in the database: users, sessions, machines, enrollments in progress, epochs, audit.

**Rollback:** migrations are forward-only and an older binary refuses a newer database (L22), so a
rollback after a migrating release is the pre-upgrade snapshot plus the old image, losing what
changed in between. Release notes must say whether a release migrates.

The OS gets unattended security updates; a reboot is the same as an upgrade for users.

### 9.3 Logs and the audit trail

- **Logs:** the CP's JSON on stderr at `info` (no request lines at that level), nginx's access log
  without query strings (§4.4), coturn's `simple-log`. Docker's `json-file` driver with size
  rotation, about 14 days. Not shipped off the host in the alpha.
- **Audit:** `audit_events` in SQLite, written in the same transaction as the state change (L24),
  backed up with the snapshots. There is **no read path** (no endpoint, no banner) and no retention.
  The owner reads it with `sqlite3` on the host. ADR-0002 §7.2's dashboard banner for clone alerts is
  not built; until it is, alert-class events must at least be logged at Warn (R-4).

### 9.4 Minimum monitoring and alerting

All alerts go by SNS email to the owner.

1. **Route 53 HTTPS health check** on `https://app.lem.gg/healthz` with SNI, and a **TCP check** on
   `turn.lem.gg:5349`, each with a CloudWatch alarm.
2. **A host self-check timer** (daily, and every 5 minutes for the cheap parts) that makes nginx
   answer `/healthz` with 503 when: the served certificate expires within 14 days (Route 53 HTTPS
   checks do not validate certificates [W16]), the disk is over 80 % full, coturn is not running,
   or the clock is unsynchronised (permit times are CP time, ADR-0002 §7.3). One flag file, one
   alarm path.
3. **Lightsail metric alarm** on `NetworkOut` (§3.5) and on the instance status check.
4. **AWS Budgets** alert at $30/month, actual and forecast.

`/healthz` checks liveness only (it does not touch the database). A readiness check is LATER.

### 9.5 Abuse controls: present and missing

**In the code today:** sign-in attempts 20 live per IPv4 address or IPv6 /64 (L6); enrollment
starts 10/h per address and 100/h per /48, 3 pending per address, wrong user codes 10 per user per
10 minutes, global flood alerts with a 1 s delay (L11 as revised); control-channel handshakes 30/min
per address, 120/min per /24 or /48, 256 in progress in all [V `hub.go:97-99`]; connections 12 per
user and resource per 5 minutes, 30 per user and 60 per machine per minute; operations 60 per user
per minute; 1,200 messages per socket per minute, 8 sockets per session [V `hub.go:92-101`]; TURN
mints 60 per user and 120 per machine per 10 minutes; coturn's `user-quota`, `total-quota`,
`max-bps`, `bps-capacity` and peer denials. All the CP's counters are in memory and reset on
restart (L11).

**Missing:**

- **a sign-up gate** (§7.3): blocking for the first deployment;
- **a per-prefix share of the 256 in-progress handshakes** (PLAN): one /64 can hold all 256 slots
  for up to 60 s each [V `hub.go:97-99`, L28], which after a CP restart also delays every legitimate
  agent. Until fixed, nginx's `limit_conn` per address on `/v1/agent/control` is a stopgap;
- per-tenant caps on machines, resources and enrollments;
- per-user relay accounting or quota (§3.5);
- retention for `audit_events` and sessions (unbounded growth);
- a way to disable a user: `users` has a status [V `auth.go:484`] but no operator path sets it.

## 10. Rollout

From nothing to "two real machines enrolled and reachable from a phone". **Rev.** = reversible;
**Owner** = needs the owner (money, accounts, DNS).

| # | Step | Rev. | Owner |
|---|---|---|---|
| 1 | Land the blocking work: R-1 (bundle), R-2 (allowlist), R-3 (Google step-up), R-4 (alert logs), R-5 (terminator template); a tagged release per ADR-0005, or until then an image built from a tagged commit | Yes | No |
| 2 | AWS account hygiene: root MFA, a daily-use identity with MFA, the $30 budget alert; pick the region (Q2) | Yes | **Yes** |
| 3 | Google: project, branding, Search Console TXT on `lem.gg`, homepage and privacy policy published (Q4), Web client, publish and submit brand verification, enable session age claims. Start early: it has lead time | Mostly (the verification record stays) | **Yes** |
| 4 | Create the Lightsail instance (2 GB) and static IP; firewall as §3.1 | Yes (delete) | **Yes** (billing starts) |
| 5 | Create the IAM user and policy for DNS-01 (§4.2); key onto the host | Yes | **Yes** |
| 6 | Install with the cloud-init script; lego against Let's Encrypt **staging**, then production; DNS A records (TTL 300) and, once the ACME account exists, CAA | Yes (CAA mistakes only block issuance) | **Yes** (DNS) |
| 7 | Smoke: `/healthz`; the §4.4 header table with `curl` (Host routing, Origin refusal, 700 KB cookie line = O-20); coturn's checks from `docs/operations/coturn.md` (allocation, expired credential refused, denied peers); sign-in as the owner | Yes | No |
| 8 | Enrol machine 1 (owner's network) and machine 2 (a different real NAT), agent installed per ADR-0005. **Measure step-up against Google here.** Forced relay with both ends on this coturn (1:1 NAT, `allowed-peer-ip`, §4.5); relayed byte counts against the allowance (§3.5). **From here `app.lem.gg` is baked into enrolled machines** | Re-enrolling two machines | Yes (step-up) |
| 9 | Phone: iOS Safari over cellular and over Wi-Fi: sign in, a terminal on each machine, the test app on each; record path (direct or relay, UDP or TLS) per network; B-1, B-4, B-6, B-8 in profile S | Yes | Yes (devices) |
| 10 | Monitoring §9.4; first restore drill §9.1 | Yes | No |
| 11 | Lab instance with the candidate second domain (§5.3); B-4, B-6, B-8 in profile X; decision | Yes (the domain can lapse) | **Yes** (purchase) |
| 12 | Self-host gate §8.3 (harness lane and the real self-host on the lab domain) | Yes | No |

### 10.1 Infrastructure as code

**None for the first deployment.** There is one instance, rebuilt from a snapshot rather than from
code, and about a dozen AWS objects (instance, static IP, firewall rules, IAM user and policy, DNS
records, health checks, alarms, budget). They are recorded as a runbook in
`docs/operations/` with the exact AWS CLI commands, next to the committed cloud-init script and
Compose bundle, which are the same files a self-hoster uses. A tool (OpenTofu or CloudFormation,
both of which cover Lightsail [A]) is worth its state and credentials when there is a second
environment or a second operator.

## 11. Required work

Blocking for step 8 of §10:

- **R-1. Deployment bundle** in `deploy/`: `compose.yaml` (nginx, lem-control, coturn on host
  networking, lego), the production nginx template meeting §4.4, the coturn template's deployment
  values (`bps-capacity`, `external-ip`, `allowed-peer-ip`), the lego renew-and-reload timer, the
  host self-check (§9.4), `.env` and config examples, the cloud-init script, and the runbook.
- **R-2. Sign-up allowlist** in the CP configuration (issuer and subject, or verified email at an
  `email_verified_trusted` issuer), refused before `SignInUser` creates a user; audited.
- **R-3. Per-issuer step-up parameters:** request `auth_time` through the `claims` parameter
  (Google), send `prompt=login` where the issuer supports it (Microsoft), keep `max_age=0`; the
  dashboard explains what the user must do when step-up comes back stale.
- **R-4. Alert-class audit events at Warn** in the log (`machine.clone_or_rollback`,
  `machine.duplicate_session`, the two flood alerts, `signing_key.withdrawn`).
- **R-5. Terminator conformance tests:** O-20 (1 MB headers, a 700 KB cookie line) and the §4.4
  table, run against the production template in the harness.

Before public sign-up:

- **R-6.** Per-prefix share of the handshake cap (PLAN); per-tenant caps; audit and session
  retention; a way to disable a user (§9.5).
- **R-7.** The `selfhost` harness lane on release artifacts (§8.3).
- **R-8.** A `turns:` (TLS) relay path in the harness: only UDP `turn:` is tested
  [V `e2e/config/control.json`].
- **R-9.** A link to the running version's source from the dashboard (AGPL §13; ADR-0005 §11), and
  `lem-control version` (ADR-0005 §4.2) so an upgrade can be checked.
- **R-10.** An offline admin command that revokes every session (and optionally raises every epoch),
  for restores (§9.1).
- **R-11.** Off-account logical backups (§9.1).

LATER: a readiness endpoint; keeping connections across a CP restart (persisted connection records,
or letting the dashboard reconnect after a signaling 4000); per-user relay quotas; TURN on 443;
shipping logs off-host.

## 12. Consequences, and tensions with ADR-0001 to ADR-0004

- **ADR-0002 Q1 and Q6 conflict for Google.** Q1 picks Google; Q6 fails step-up closed without
  `auth_time`; Google gives `auth_time` only on request to a verified app and never re-authenticates
  on demand [W11]. Enrollment approval is impossible on Google with today's code (§7.1). R-3 and Q3
  resolve it; ADR-0002 §4 should record which issuers can satisfy step-up and how.
- **ADR-0003 §8.1 and §8.3 are not met by the harness's terminator**: 64 KB header lines and no
  `Cookie` stripping on label hosts [V `nginx.conf.template:21`]. The production template must meet
  them (R-1, R-5).
- **ADR-0003 §12's PSL listing conflicts with the CP's startup check**, which refuses a suffix that
  is a public suffix (L4) [V `config.go:489-492`]. Listing would also need that check changed.
- **ADR-0002 §7.2's dashboard banner** for clone alerts does not exist; audit has no read path
  (§9.3).
- **The hub's "a restart ends every connection within its lease and nothing else"**
  [V `hub.go:22-25`] is true, but each user must also reconnect by hand (§9.2). Accepted for the
  alpha.
- **`docs/operations/coturn.md`'s open item is stale**: PLAN records that coturn 4.6.2 checks a
  credential's lifetime only at the first allocation, so relayed sessions outlive it. The doc and
  the open item at the top of `0002-implementation-notes.md` should say so (not changed here).
- **ADR-0002 §3 rules out any managed TLS edge** in front of the CP, which rules out a CDN for the
  dashboard. ADR-0003 §12's "CDN for the runtime host" would sit in front of resource origins only,
  but it could serve script to every app frame: it would need its own threat row before it is built.
- The hosted service and a self-host are one bundle with two configurations, so every deployment
  change is exercised by the `selfhost` lane.

## 13. Alternatives rejected

| Alternative | Why rejected |
|---|---|
| EC2 instead of Lightsail | Same design, higher cost from relayed egress and the IPv4 charge (§3.2). Kept as the migration target if Lightsail's limits bite |
| ECS/Fargate, App Runner, Lambda, EKS, Beanstalk | No UDP relay range or no stable address; SQLite on EFS; orchestration for one process (§3.2) |
| ALB, NLB with TLS, CloudFront, Cloudflare in front of the CP | CP-equivalent third party (ADR-0002 §3), cost, and PLAN's "no public edge" |
| The CP terminating TLS itself | Not built (plain HTTP only); Go's autocert does no DNS-01, so no wildcard. The harness's nginx is the tested terminator |
| Caddy as terminator | A wildcard needs a third-party DNS module and a custom build; nginx is what the harness runs |
| One certificate for every name | coturn would hold the key that can impersonate the dashboard (§4.2) |
| HSTS preload of `lem.gg` | Commits every subdomain for months, for first-visit protection of one host (§4.3) |
| Managed database, Postgres | The code is SQLite-only; one process cannot use HA anyway (§3.3) |
| Litestream or hourly backups now | Off-host credentials and a second moving part for one user's data; revisit before public sign-up (R-11) |
| Terraform/OpenTofu/CDK now | State and credentials for a dozen objects in one environment (§10.1) |
| Google's "Testing" status as the allowlist | Incompatible with the verified app that `auth_time` needs (§7.3) |

## 14. Open questions for the owner

1. **Hosting and budget.** Lightsail 2 GB at about $15-18/month, a $30 budget alert.
   *Recommend:* yes.
2. **Region.** *Recommend:* the Lightsail region nearest you and your test machines, outside the
   regions where the transfer allowance is halved (Mumbai, Sydney, Jakarta, Malaysia, Hong Kong,
   São Paulo [W1]).
3. **Step-up with Google.** Google cannot force re-authentication. Accept "to approve a machine,
   your Google sign-in must be under 10 minutes old (sign out of Google and back in)", or make
   Microsoft personal accounts the approval provider, or lengthen the 10-minute window.
   *Recommend:* accept for the alpha with R-3, measure in §10 step 8, and register Microsoft only
   if the measurement shows it is unusable. Do not lengthen the window.
4. **Homepage and privacy policy** on `lem.gg` for Google's verification: who writes the policy and
   where it is served. *Recommend:* a static page on `lem.gg` from the same nginx (one more name and
   certificate), with a privacy policy that states what the CP stores (§6, ADR-0002 §3).
5. **Sign-up.** Closed alpha with an allowlist, or open. *Recommend:* closed until R-6 and the
   second-domain decision are done.
6. **The candidate second domain.** Buy it now (about the price of one registration year [A]) for the
   lab measurement, choosing a name you would keep. *Recommend:* yes; let it lapse if B-4, B-6 or B-8
   rule it out.
7. **`app.lem.gg` as the permanent dashboard name.** It is fixed by the first enrollment.
   *Recommend:* confirm it.
8. **Relay spending.** `bps-capacity` 20 Mbit/s, the hourly `NetworkOut` alarm, stopping coturn as
   the response. *Recommend:* yes; raise the cap only with measured need.
9. **HSTS preload of `lem.gg`.** *Recommend:* no.

---

## Appendix A. Sources (read 2026-11-28)

| # | Source | Used for |
|---|---|---|
| W1 | AWS, Amazon Lightsail pricing, `aws.amazon.com/lightsail/pricing/` | Bundles, allowance counting both directions, outbound-only overage, $0.09/GB example, $0.05/GB-month snapshots, half-allowance regions |
| W2 | AWS, EC2 on-demand pricing, `aws.amazon.com/ec2/pricing/on-demand/` | 100 GB/month free egress (the per-GB table did not render) |
| W3 | Holori and Economize price lists for t4g.small, us-east-1 | $0.0168/h; third party, AWS's table not readable |
| W4 | AWS, VPC pricing, `aws.amazon.com/vpc/pricing/` | $0.005/h per public IPv4, in use or idle, Elastic IPs included |
| W5 | AWS, Route 53 pricing, `aws.amazon.com/route53/pricing/` | $0.50 per zone, $0.40 per million queries, health checks $0.50 plus $1.00 for HTTPS |
| W6 | Let's Encrypt, CAA, `letsencrypt.org/docs/caa/` | `accounturi` and `validationmethods` supported |
| W7 | AWS, Route 53 developer guide, "Using IAM policy conditions for fine-grained access control" | `ChangeResourceRecordSetsNormalizedRecordNames`, `…RecordTypes`, `…Actions` |
| W8 | lego, Route 53 provider, `go-acme.github.io/lego/dns/route53/` | Least-privilege policy, credential sources |
| W9 | `hstspreload.org` | Preload requirements; removal takes months |
| W10 | Google, `accounts.google.com/.well-known/openid-configuration` | No `auth_time` claim listed; RS256; PKCE S256 |
| W11 | Google, Sign in with Google security bundle, `developers.google.com/identity/siwg/security-bundle` | `auth_time` via `claims`, needs a published, verified app and the setting; "does not support Google Account reauth requests" |
| W12 | Google, OpenID Connect, `developers.google.com/identity/openid-connect/openid-connect`; brand verification pages | `prompt` values; exact redirect URIs; homepage, privacy policy, domain verification; review time |
| W13 | Microsoft, `login.microsoftonline.com/consumers/v2.0/.well-known/openid-configuration` | Fixed consumer issuer; `auth_time` listed |
| W14 | Microsoft Learn, OIDC on the Microsoft identity platform | `prompt=login`; tenant values |
| W15 | GitLab, `gitlab.com/.well-known/openid-configuration` | No `auth_time` listed |
| W16 | AWS, Route 53 developer guide, "How Route 53 determines whether a health check is healthy" | HTTPS checks do not validate certificates |
