# ADR-0011: Publishing apps at public and custom URLs

- **Status:** Proposed, revision 1, for owner decision (§17). Design only; nothing is built.
- **Date:** 2026-12-04 · **Deciders:** project owner, architect thread
- **Depends on:** [`PLAN.md`](../reorientation/PLAN.md) (decision 8 and the YAGNI line, both
  amended here, §2); ADR-0002 (permits, peer binding, trust levels); ADR-0003 (origins, worker
  rules, domains); ADR-0004 (admission, upstream pinning, stream limits); ADR-0006 (deployment,
  relay allowance); ADR-0007 (re-authentication). **Coordinates with** ADR-0010 (sharing between Lem
  users, proposed in parallel), which owns the grant model (§13). ADR-0009 is the post-quantum draft
  (PR #169); 0011 is the next free number after it and ADR-0010.
- **UX:** [`docs/design/publishing.md`](../design/publishing.md) draws the dialogs and the visitor's
  pages.

Evidence marks: **[V path]** read in this tree at `3485b20`; **[U n]** read in the upstream
checkouts (`~/dev/lem-upstream`, MIT); **[S-x]**, **[T-x]**, **[P-x]**, **[L-x]** a public source in
§19 (standards, tunnel products, prices, legal), read on 2026-12-04; **[E]** an estimate;
**[A]** assumed, not verified.

## 1. Context

Today an app is a fixed loopback port on a machine (ADR-0004 §3.3, §4.2). Only its signed-in owner
can open it: the dashboard asks the control plane for a connection permit naming one resource, the
browser's frame on the app's own origin `a<core>.u.lem.gg` opens a WebRTC connection to the
engine, and a service worker carries the app's HTTP over the data channel (ADR-0002 §8-§9,
ADR-0003 §4). The engine admits only its owner (ADR-0004 §6.3). No app byte passes through Lem's
servers except as relayed DTLS ciphertext through coturn, which is capped per user at 7 GB a month
(ADR-0006 §3.6, Appendix C). The hosted service is two small Lightsail instances, about $16-19 a
month (ADR-0006 §3.5). Sign-up has been open since 2026-12-02; designs assume a public launch.

The owner now asks for **publishing**: "sharing apps to custom urls", following standard practice,
reusing well-credentialed tooling, minding cost, with limits on free accounts and room for paid
accounts later. This ADR covers making an app reachable by people who are **not** signed-in Lem users:
anyone on the internet, anyone holding a link, or a list of people who prove an email address, at a
Lem-provided hostname and at the user's own domain. Sharing with other Lem users is ADR-0010's.

A visitor with a plain browser and no Lem session cannot do today's permit dance: there is no
session to authorise the permit, and the frame lives under the dashboard. Something has to accept
anonymous traffic on Lem's behalf. That is a public edge.

## 2. The reversal of "no public edge", and its bounds

PLAN.md's YAGNI line reads "no scheduler, plugin system, public edge, native QUIC, or own IdP", and
ADR-0006 §3.2 rejected any managed TLS edge partly because "PLAN rules out a public edge". **This ADR
reverses that line for publishing.** It is justified now because:

- the owner has asked for the feature, which is the core of every product in its market (§3), so
  it is no longer speculative;
- the WebRTC design lets the edge stay thin: in phases 1-2 it serves a bootstrap page, signaling and
  a warning page, never an app's plaintext (§5);
- what an edge costs in abuse handling has to be designed before public sign-up grows, not after.

**Bounds,** each enforced by configuration or code rather than by intent:

1. **A separate domain** (§7.1) and a separate `server` block with its own rate limits: nothing a
   publication does can reach `app.lem.gg`'s cookies, reputation or capacity budget.
2. **No app plaintext through Lem in phases 1-2.** The phase-3 edge is opt-in per publication,
   labelled in the dialog, metered and capped, on its own instance (§14).
3. **No CDN, cache, WAF product, anycast or DDoS scrubbing** is built or bought; AWS's included
   protections, nginx limits and caps are the whole defence, and the kill switch is the last one (§12.6).
4. **The engine stays the final authority**: a publication exists only in the engine's own state,
   made by an owner operation (§8.2).
5. **One switch** turns publishing off service-wide (`lem-control admin publishing off`), and
   publishing is off unless `control.json` enables it, so self-hosters opt in.
6. **Free-tier limits are enforced in code from day one** (§10), with a plan field that billing can
   later set.

`CLAUDE.md`'s closing YAGNI line and PLAN.md's must be edited to "no scheduler, plugin system, native
QUIC or own IdP; a public edge only as ADR-0011 bounds it" **when the owner accepts this ADR**, not
before.

## 3. What comparable products do

Read on 2026-12-04 from each vendor's own documentation or pricing page (§19). "Sees plaintext"
means the provider's servers can read HTTP request and response bodies.

### 3.1 Tunnels and publish-a-port products

| Product | Where visitor TLS ends | Provider sees plaintext | Visitor auth | Free limits | Cheapest with a custom domain | Warning page |
|---|---|---|---|---|---|---|
| ngrok [T-ngrok] | ngrok's edge, for HTTPS endpoints | Yes | OAuth (8 providers), OIDC/SAML, policy rules; free: 3 monthly users | 1 GB out, 20,000 requests, 3 endpoints, one `*.ngrok-free.app` dev domain, a month | Pay-as-you-go: $20/month base plus $0.01 per active hour per domain; Hobbyist ($10) has no own domains; $0.10/GB past 5 GB | **Yes on free**: browser GETs only, 7-day cookie, removed on paid |
| Cloudflare Tunnel + Access [T-cloudflared, S-cfaccess] | Cloudflare's edge | Yes | IdPs, emailed one-time PIN; signed `Cf-Access-Jwt-Assertion` to the origin | Zero Trust free for 50 users; no bandwidth figure published | $0, but the zone must be on Cloudflare | No |
| TryCloudflare quick tunnels [T-trycf] | Cloudflare's edge | Yes | None | 200 in-flight requests, no SSE, random name per run, no uptime guarantee | — | No |
| Tailscale Funnel [T-funnel] | **The user's node**; relays route by SNI | **No** ("Tailscale Funnel is not doing any TLS termination"; CT-checkable) | None, no identity headers | All plans; ports 443, 8443, 10000; "non-configurable bandwidth limits" (no figure); beta | No custom domains (`*.ts.net`) | No |
| Tailscale Serve [T-serve] | Node | No | Tailnet identity, `Tailscale-User-*` headers, spoofed copies stripped | Tailnet members only | — | — |
| Microsoft dev tunnels / VS Code [T-devtunnels] | Microsoft ingress | Yes | Private, Entra tenant, GitHub org, anonymous; 24 h tunnel tokens | 5 GB/user/month, 10 tunnels, 10 ports each, 1,000 connections and 1,500 requests/min per port, 20 MB/s, 16 MB bodies, expiry after 30 days idle | No custom domains | **Yes** for browsers; skipped for non-GET or non-HTML |
| GitHub Codespaces ports [T-codespaces] | GitHub's forwarding service | Yes [A] | Private (3 h auth cookie), organization, public | Codespaces billing | No | Not documented by GitHub (a secondary report says yes) |
| Ona (Gitpod) [T-ona] | Ona gateway | Yes | creator only, organization, everyone | — | — | Access-denied page |
| Coder [T-coder] | coderd (self-hosted) | The operator | owner, authenticated, organization, public | Self-hosted | Self-hosted | No |
| zrok.io (OpenZiti) [T-zrok] | Public frontend | Yes (public shares) | Basic auth; OAuth with email pattern, identity headers | 5 GB/day, 50 shares | No public price | **Yes**, one-week cookie |
| localtunnel [T-lt] | Operator's proxy | Yes | IP-derived password | None published | Self-host | Yes ("Friendly Reminder", after phishing got `loca.lt` flagged; secondary) |
| Pinggy [T-pinggy] | Pinggy (HTTP) or the user (TLS mode) | Yes / no | Basic, bearer, IP allowlist | 60-minute tunnels, random names | $3/month | Not documented |
| localhost.run [T-lhr] | Edge (passthrough on paid) | Yes on free | None | Names rotate after a few hours; one shared bandwidth pool | $9/month (annual) | No |
| frp [T-frp] | frps (http), or the user's machine (`https` routes by SNI without decrypting; `https2http` on frpc) | Operator's choice | Basic auth (http type) | Self-hosted | Self-hosted | No |
| sish [T-sish] | sish, or SNI passthrough | Configurable | SSH keys for publishers | Self-hosted | Self-hosted | No |
| inlets [T-inlets] | The user's exit server, or inlets cloud | The operator | OAuth (Pro), IP allowlist | No free tier | $25/month | No |
| Pangolin [T-pangolin] | Traefik on the operator's node | The operator | SSO, PIN, passcode, email OTP, share links | Cloud: 5 users, 5 sites | $4/user/month | No |
| Expose [T-expose] | Not documented | Not documented | Password (Pro) | Per-connection time limit | $79/user/year | "No warning page on any plan" |
| Gradio share links [T-gradio] | Gradio's share servers (an frp fork) | Yes | `auth=` user and password | **Links expire after 1 week** (the frp fork's README still says 72 h) | Self-hosted share server | No |
| Streamlit Community Cloud [T-streamlit] | Streamlit | Yes (hosting) | Email invitations with Google or a one-time link | One private app; sleeps after 12 h idle | — | No |
| Vercel [T-vercel] | Vercel (hosting) | Yes | Vercel sign-in (all plans); password $20/project/month on Pro | Hobby: no password | Pro | No |
| Netlify [T-netlify] | Netlify (hosting) | Yes | Password (Pro), team login (Enterprise) | 300 credits; ≈ $0.13/GB | Pro $20/month for passwords | No |
| Glitch [T-glitch] | — | — | — | **Project hosting shut down on 2025-07-08**, citing cost and "bad actors try to misuse the platform" | — | — |
| Fly.io, Render (hosting, contrast) [P-fly, T-render] | Provider | Yes | The app's own | Fly: credit; Render: 5 GB then $0.15/GB, free services sleep after 15 min | Fly: first 10 certificates free, then $0.10/month | No |

### 3.2 Peer-to-peer prior art for option (c)

| Project | What it does | What it reports |
|---|---|---|
| **BitBang** [U1] (MIT, Lem's upstream) | `https://bitba.ng/<uid>#<code>`: any browser connects to the device over WebRTC; a per-device origin and service worker proxy HTTP and WebSockets; the access code rides in the fragment; TURN for the rest | "Share the URL, and others can connect too"; ~75 % direct (its own figure); no stated limits on Safari, iOS or large files |
| **p2claw** [U2] (MIT machine software; edge and browser bootstrap closed) | `https://<app>-<alias>.p2claw.com/`: browsers over WebRTC, other p2claw machines over QUIC, `curl`/webhooks/uploads through "an HTTPS edge that tunnels to your machine"; optional OAuth gate adding `X-P2claw-*` identity headers, stripped from input | The edge necessarily handles plaintext HTTP (Lem's P0 review of its source); box-wide, not app-scoped, visitor JWTs |
| PeerProxy [T-peerproxy] (MS thesis, 2025) | Service worker, sandboxed iframe, WebRTC | ≈ 2.6 MB/s against 14 MB/s for a plain proxy (SCTP windows), ≈ 0.5-1 s extra setup, cookie and WebSocket gaps |
| web-p2p-tunnel, Smoke [T-p2p-misc] | Experiments | No TURN, Chromium-only parts |
| Holesail [T-holesail] | HyperDHT reverse proxy | The visitor must run a client: not browser-only |

**What the table says.** Every mainstream product that serves anonymous browsers **terminates TLS
at its edge and sees plaintext**; only Tailscale Funnel (passthrough, no visitor auth, no custom
domains, an unpublished bandwidth cap) and the peer-to-peer projects avoid it. Free tiers cap bytes
(1 GB at ngrok, 5 GB at dev tunnels), lifetime (Gradio a week, dev tunnels 30 days idle, Pinggy an
hour) or both. Warning pages are the standard free-tier abuse control (ngrok, dev tunnels, zrok,
localtunnel). Custom domains, passwords and SSO are what people pay for. Glitch shows the end state
of free hosting without abuse controls.

## 4. Decision

### 4.1 Summary

1. **Browsers reach a published app peer to peer, as the owner does (option c).** The published
   hostname serves a small Lem bootstrap page and service worker. The visitor's browser gets a
   **visitor permit** from the control plane, opens a WebRTC connection to the engine, and the
   worker carries the app's HTTP and WebSocket traffic over the data channel. Lem serves the
   bootstrap and signaling and, for the minority of visitors who need it, relays ciphertext through
   coturn. **Lem never sees a published app's plaintext in phases 1 and 2.**
2. **Non-browser clients come later, through an opt-in edge (option a), as phase 3.** `curl`,
   webhooks, API clients and link-preview robots cannot run the bootstrap. A separate edge instance
   terminates TLS and reaches the engine as a **headless visitor** over the same WebRTC protocol and
   the same visitor permits, so the engine needs nothing new for it. Traffic through the edge is
   plaintext to Lem; the publish dialog says so, it is off by default, metered and capped, and it
   is the first thing a paid plan would sell.
3. **SNI passthrough with certificates on the engine (option b) is rejected** (§5.4).
4. **Publications live on a new registrable domain, never on `lem.gg`**. Lem applies for its
   listing in the private section of the Public Suffix List at once, but nothing depends on the
   listing, which volunteers may refuse or delay for a young service (§7.2). Called `<pub>` below (for example `lem.page`; the name is the owner's choice, Q1).
5. **The engine is the final authority.** A publication is a record in the engine's own state,
   created and removed by signed owner operations. The engine admits a visitor permit only for an
   app it holds a live publication for, only for `http` and `websocket` streams, never for a
   terminal, and only within the publication's audience and expiry. A control-plane bug cannot
   publish anything.
6. **Safe by default.** The default audience is **anyone with the link** (a 128-bit token in the URL
   fragment), the link **expires** (7 days by default, 30 at most on the free plan), visitors see a
   **warning page** before a link or public publication opens, and Lem can take any publication down
   at once.
7. **Limits are entitlements, not billing.** One `entitlements` lookup returns each user's limits
   (publications, visitor relay bytes, custom domains, edge bytes); a `plan` column defaults to
   `free`. No billing is built (§10).
8. **Reuse, do not build, the TLS edge.** nginx and lego for the `*.<pub>` wildcard (as today for
   `*.u.lem.gg`); Caddy's on-demand TLS with an `ask` endpoint for custom domains (phase 2); pion,
   already in the engine, for the phase-3 edge (§11).

### 4.2 What changes in what Lem promises

| Promise today | Phases 1-2 | Phase 3, for publications that turn the edge on |
|---|---|---|
| App bytes never pass through Lem's servers except as relayed ciphertext | Unchanged | **Changed:** edge traffic is decrypted on Lem's edge instance, in memory, and not stored |
| Only the signed-in owner can reach an app | **Changed** for apps the owner publishes, to the audience the owner picks | Same |
| Lem serves no content to people without a Lem account | **Changed:** Lem serves a bootstrap page, a warning page and an abuse form to anyone on `<pub>` | Same, plus proxied app responses |
| The machine's IP address is seen only by the owner's browsers | **Changed:** visitors' browsers that connect directly see the machine's public address (never its LAN addresses); "Hide this machine's address" relays every visitor instead (§6.6) | Edge visitors see only Lem's edge |
| Whoever serves the dashboard's JavaScript can read what the page shows (ADR-0002 §12) | The same holds for the bootstrap Lem serves on `<pub>`: a compromised control plane could serve a bootstrap that reads what visitors see | Same |

## 5. The architecture decision

### 5.1 The options

- **(a) TLS-terminating reverse tunnel.** Lem's edge terminates the visitor's TLS and forwards HTTP
  to the engine over a connection the engine opened. This is ngrok, Cloudflare Tunnel, zrok, frp,
  localtunnel, VS Code dev tunnels and Codespaces.
- **(b) TLS passthrough by SNI.** Lem's edge reads the SNI, then splices the still-encrypted TCP
  stream to the engine, which holds the certificate and terminates TLS itself. This is Tailscale
  Funnel, sish and frp's `https` passthrough.
- **(c) Visitor-side WebRTC.** The published URL serves a bootstrap and a service worker. The
  visitor's browser connects to the engine peer to peer, as the owner's browser does today. This is
  BitBang's `bitba.ng/<uid>#<code>` links and p2claw's browser path.
- **(d) Hybrid.** (c) for browsers, (a) or (b) for everything else. This is p2claw: "Browsers reach
  your app over a WebRTC data channel straight to your machine; ... plain HTTP clients go through
  an HTTPS edge that tunnels to your machine" [U2].

### 5.2 Comparison

| | (a) TLS-terminating edge | (b) SNI passthrough | (c) Visitor WebRTC | (d) = (c) + (a) opt-in |
|---|---|---|---|---|
| What Lem's servers can read | Every request and response, in plaintext | Ciphertext, SNI, sizes, timing | Bootstrap requests (the top-level path of a navigation), signaling metadata, relayed ciphertext | (c) for browsers; (a) for edge traffic only |
| What Lem's servers can do | Read and rewrite all traffic | Mis-issue a certificate for a Lem hostname or a CNAMEd custom domain (Lem controls the DNS or the CNAME target), visible in CT logs | Serve a malicious bootstrap (the same trust the dashboard already has, ADR-0002 §12) | Both, separately per path |
| Bytes through Lem | All of them | All of them | Bootstrap (~0.3 MB per first visit [E]) and signaling; relayed visitors only (about one in five [W-webrtc]) | (c) plus edge traffic |
| Lem's marginal cost per GB served | $0.09 past the instance allowance (§9) | The same | About 0.2 × $0.09, capped by the visitor relay allowance | The same as (c), plus capped edge bytes |
| First load | One TLS handshake | One TLS handshake | Bootstrap, worker install, signaling, ICE and DTLS: 1-3 s direct, about 8 s when relay is needed (ADR-0006 §3.6 measured 8.1-8.4 s) [E] | (c) |
| Clients | Everything | Everything | Browsers with service workers and WebRTC: not `curl`, webhooks, API clients, link previews, crawlers; not a browser without service workers | Everything, the edge part opt-in |
| Visitor auth at Lem | Yes: anything, before a byte reaches the engine | No: only the engine can authenticate, so all of it (OIDC, passwords, warning page) would be engine code | Yes: the control plane gates the permit | Yes |
| Warning page and takedown on Lem's domain | Yes | Takedown by refusing the SNI; **no warning page** (Lem cannot inject into the TLS stream) | Yes: the bootstrap shows it; takedown refuses permits | Yes |
| Engine change | A tunnel client, or (as designed here) none beyond (c) | A public TLS server, ACME client and key store, and every visitor-auth feature, on every user's machine | Visitor admission, a visitor stream pool, candidate filtering (§6) | (c) |
| Fits "the engine is the final authority" | Yes, if the edge is a visitor with a permit (§8) | Yes | Yes | Yes |
| Prior art | ngrok, Cloudflare Tunnel, dev tunnels | Tailscale Funnel [T-funnel], sish, frp | BitBang [U1], p2claw (browsers) [U2] | p2claw [U2] |

### 5.3 Why (c) first, with (a) as the opt-in fallback

- **It keeps Lem's central property.** The product is "your machine, reachable from any browser,
  end to end encrypted". (c) extends it to visitors with no change in what Lem can read. Option (a)
  would make Lem a plaintext proxy for every publication, the posture ADR-0002 §3 counts as
  control-plane-equivalent, and would put every published byte on Lem's bill.
- **It costs Lem almost nothing per publication.** About four in five visitors connect directly
  [W-webrtc]; the rest relay through the coturn instance Lem already runs, charged to the
  publisher's **visitor relay allowance** (§10.2), which the existing meter (ADR-0006 Appendix C)
  already enforces. There is no per-GB exposure Lem has not already bounded.
- **It reuses what exists.** The browser runtime, the worker, the permit format, peer binding, the
  engine's admission and stream limits, the relay allowance. The new parts are a visitor principal,
  a bootstrap that runs at top level, and the publication record.
- **Its gaps are known and bounded.** No non-browser clients, a slower first load, no app content
  for link previews. Phase 3 closes the first and third for the publications that need it, at a
  price that is visible to the user and capped for Lem.
- **Its prior art works.** BitBang's whole product is (c): "Share the URL, and others can connect
  too. There is no account setup, nothing to install on the viewing side" [U1]. p2claw ships (d):
  browsers over WebRTC, an edge for the rest [U2]. Lem's runtime is a hardened fork of BitBang's.

### 5.4 Why not (b)

Tailscale Funnel keeps TLS on the node because every Tailscale node already terminates TLS for
its own names and Tailscale sells privacy from its own relays [T-funnel]. For Lem it buys
confidentiality for non-browser traffic only, at these costs:

- **The engine becomes an internet-facing TLS and HTTP server** on every publishing machine: an
  ACME client, a certificate store, an HTTP parser exposed to the internet, and every visitor-auth
  feature (link tokens, OIDC, the warning page) reimplemented in the engine and shipped in an engine
  release. Today the engine accepts nothing from the internet that has not passed a permit check.
- **Lem cannot interpose a warning page or an abuse block** on its own domain: it sees only
  ciphertext. A phishing page on `<pub>` would be served to the visitor untouched until the SNI is
  refused. The free tier's main abuse control is gone.
- **All bytes still transit Lem**, so the cost is (a)'s.
- **It does not remove trust in Lem.** Lem controls `<pub>`'s DNS and the CNAME targets of custom
  domains, so it could obtain a certificate for any published name. Certificate Transparency would
  show it; it would not prevent it.
- **The engine holds a certificate for a name under Lem's domain**, which a malicious owner can
  extract and use elsewhere until it expires.

If users later ask for end-to-end encryption on non-browser traffic, (b) can be added beside (a)
for custom domains only, where the user's own DNS and certificate make it meaningful. Not planned.

### 5.5 The residuals of (c), stated

- **Non-browser clients get a page, not the app** (phase 3 fixes it, opt-in).
- **A browser without service workers cannot open a publication.** The bootstrap detects it and
  says so. [B-sw] has the current status per browser.
- **The visitor's browser and the engine learn each other's public IP address** when they connect
  directly, as with any peer-to-peer connection. §6.6 bounds it.
- **Relayed visitors are slower:** coturn's `max-bps` gives about 4 Mbit/s per relayed connection
  (ADR-0006 §3.6, H4).
- **The app is framed by the bootstrap** (§6.2), on the same origin: apps that send
  `X-Frame-Options: DENY` work only because the worker rewrites it for that one same-origin frame
  (§6.2); apps that need `COOP`/`COEP` cross-origin isolation do not work in phase 1.
- **First load needs JavaScript** and takes seconds, not milliseconds.

## 6. How a visit works (phase 1)

### 6.1 Names

A publication has one Lem hostname, `<name>.<pub>`:

- `<name>` is 3-40 characters of `[a-z0-9-]`, not starting or ending with `-` and with no `--`.
  The default is generated (`brisk-otter-4821`); the owner may choose another that is free.
- Names are first come, first served, across all users. Refused: a reserved list (`www`, `app`,
  `api`, `admin`, `login`, `signin`, `auth`, `account`, `mail`, `status`, `support`, `security`,
  `abuse`, `lem`, anything starting `lem`, `cname`, `edge`, `custom`, `_*`) and a small list of
  impersonation-prone words (bank and payment brands, `paypal`, `google`, `apple`, `microsoft`,
  `github`, `metamask`, `wallet`, `verify`, `secure`, `update`); a takedown covers the rest.
- A released name is held for its owner for 30 days, then free. A name taken down is never reissued.
- **Names are not secrets.** They appear in DNS queries and SNI. With a wildcard certificate they do
  not appear in CT logs; per-host certificates would put them there (§7.3). Confidentiality comes
  from the audience (§6.4), never from the name.

### 6.2 Frames on the visitor's side

```
tab https://<name>.<pub>/<path>              P  bootstrap: warning page, visitor session,
│                                               signaling, the RTCPeerConnection, address-bar mirror
└─ iframe https://<name>.<pub>/<path>        P  content frame: the app's documents
   worker  /__lem/sw.js (scope /)               serves the content frame over the data channel;
                                                 lets top-level navigations and /__lem/* go to the network
```

- **Why a frame.** A service worker cannot hold an `RTCPeerConnection`; only a document can. If the
  app's own document held it, every navigation would drop the connection. So the top-level
  document is Lem's bootstrap, which holds the connection and stays put, and the app runs in a
  same-origin frame that navigates freely. BitBang does the same [U1].
- **One origin, unlike the owner's layout.** The owner's dashboard keeps the session on `D` and the
  connection on the app's origin (ADR-0003 §4). A visitor has no Lem session worth protecting: the
  visitor session grants this one publication only, which the app's own author already controls.
  So the bootstrap and the app share `https://<name>.<pub>`, which is what the address bar must show
  anyway. App script can therefore reach the connection and the bootstrap: the ADR-0003 §7
  residual, unchanged in kind.
- **Address bar.** The bootstrap mirrors the content frame's path into the top-level URL with
  `history.replaceState` (same origin, so it can read it), so reloads, bookmarks and shared links
  land on the same page. Top-level loads of any path serve the bootstrap, which frames that path:
  deep links and an app's own OAuth callbacks (`/callback?code=…`) work.
- **Worker rules (amending ADR-0003 §6 for `<pub>` only):**
  - a top-level navigation goes to the network, which serves the bootstrap (ADR-0003 §6.1 serves a
    refusal page instead; for `<pub>` the bootstrap **is** the network's answer);
  - `/__lem/*` always goes to the network and is never forwarded to the app;
  - the content frame's requests go over the data channel, with the jar's cookies (ADR-0003 §6.2,
    unchanged);
  - responses to the content frame have `X-Frame-Options` removed and any `frame-ancestors`
    replaced by `'self'`; the bootstrap itself sends `frame-ancestors 'none'`, so no other site can
    frame a publication.
- **Bootstrap headers:** `Content-Security-Policy` with `script-src 'self'`, `frame-ancestors 'none'`,
  `Referrer-Policy: no-referrer`, `Cache-Control: no-store` on the HTML and immutable hashed assets
  (as ADR-0003 §9.3), `X-Robots-Tag: noindex`, `Cross-Origin-Opener-Policy: same-origin`.

### 6.3 The sequence

```
visitor browser                    control plane (lem-control)              engine
GET https://<name>.<pub>/x  ─────▶ bootstrap HTML (warning page if due)
POST /__lem/v1/visit {token?} ───▶ checks audience, expiry, takedown;
                                   sets __Host-lem_visit (HttpOnly, Secure,
                                   SameSite=Strict, 24 h, bound to the token
                                   generation)
POST /__lem/v1/connect {fp_b} ───▶ rate limits; mints a visitor permit
                                   (§8.1) and TURN credentials on the
                                   publisher's visitor relay handle  ───────▶ connection.request
                                                                              checks the permit and
                                                                              its own publication
                                                                              record (§8.2)
WSS /__lem/v1/signal  ◀──────────▶ relays offer, answer, ICE  ◀────────────▶ host offer: srflx and
                                                                              relay candidates only
DTLS data channel  ◀════════════════════════════════════════════════════════▶ http/websocket SYNs,
                                                                              visitor stream pool
```

- The visitor's signaling is a separate WebSocket endpoint on the publication's origin, with its own
  per-IP and per-publication limits, kept apart from the dashboard's `/v1/signaling`.
- The visitor connection is bound to the visitor's DTLS certificate exactly as the owner's is
  (ADR-0002 §9, `cnf`).
- Leases: the control plane extends a visitor connection's lease while the visitor session and the
  publication are live (ADR-0002 §10), so an unpublish, a link rotation, an expiry or a takedown ends
  every visitor connection within one lease period (≤ 300 s), and at once through `policy.revoke`
  for the permits the control plane minted (§8.2, §12.2).

### 6.4 Audiences

| Audience | Who gets in | Where it is checked | Phase |
|---|---|---|---|
| **Anyone with the link** (default) | Whoever holds `https://<name>.<pub>/#lem=<token>`. The token is 128 random bits, base64url, stored hashed. The bootstrap reads it from the fragment, exchanges it for the visitor session, and removes it from the address bar | Control plane (token); engine (audience kind, expiry) | 1 |
| **Specific people** | Visitors who sign in with Google or GitHub (Lem's existing OIDC clients, ADR-0007) whose verified email is on the publication's list (up to 10 on the free plan). The sign-in runs at top level on `app.lem.gg`, never inside `<pub>`; no Lem account is created | Control plane (sign-in, list); engine (the permit's email is on its own copy of the list) | 1 |
| **Public** | Anyone with the bare URL | Engine (audience kind, expiry) | 1 |
| Any signed-in Lem user | Any Lem account | Control plane; engine | 2, if ADR-0010 wants it |
| Password | A shared password, Argon2id-hashed at the control plane | Control plane | 4, only on demand |
| Email one-time code | A code mailed to an address on the list | Control plane | 4, only on demand (needs mail sending, §18) |

**Why the token is in the fragment.** A fragment is not sent to any server, not written to Lem's
or a proxy's logs and not carried in `Referer`, which are the leaks the W3C TAG names for capability
URLs [S-capurl]. The bootstrap strips `lem=` and keeps the rest of the fragment, so apps with hash
routing still work. The link can be **rotated** (new token, old visitor sessions end) and has an
**expiry**. The cost: a link pasted without its fragment (some chat apps trim it) opens the "you need
the full link" page.

**Why "specific people" does not create Lem accounts.** A visitor is not a Lem user, needs no
tenant, and is not subject to the sign-up gate. The control plane verifies the ID token, compares the
verified email (lower-cased, no provider-specific folding) with the list, and records a visitor
session `{publication, issuer, sub, email}`. The session reaches the publication's origin the way
Cloudflare Access hands a sign-in from its team domain to an application: the callback on
`app.lem.gg` redirects to `https://<name>.<pub>/__lem/v1/visit/complete?code=…` with a single-use
code valid for 60 seconds, which the control plane exchanges for the `__Host-lem_visit` cookie. ADR-0010 may later let a Lem user see a shared app in
their own dashboard; that is sharing, not publishing (§13).

**What the app learns about the visitor.** For "specific people", the engine adds `Lem-Visitor-Email`
and `Lem-Visitor-Issuer` to each request and WebSocket open; for every audience, `X-Forwarded-Proto:
https` and `X-Forwarded-Host: <host>`. The engine **always strips** incoming `Lem-Visitor-*` and
`X-Forwarded-*` headers from the SYN first. These headers are trustworthy only because the upstream
is loopback-only (ADR-0004 §4.2); any other local process can send them too, and the publish dialog
says so. A signed assertion the app can verify, in the manner of IAP's `x-goog-iap-jwt-assertion` and
Cloudflare Access's `Cf-Access-Jwt-Assertion` [S-iap, S-cfaccess], is phase 4.

### 6.5 The warning page

Shown at top level by the bootstrap, before any connection, for **link and public** audiences on
the free plan: once per browser per publication, remembered for 7 days in a `__Host-` cookie on the
publication's origin. Not shown to "specific people" (they just signed in on `app.lem.gg`, which names
the publication), nor on a verified custom domain (Q5).

It says: this app runs on someone's own computer and was published with Lem; Lem has not reviewed
it; do not enter passwords or payment details unless you know who published it; the address; a
**Report abuse** link; **Continue**. It never shows the publisher's email or name (their privacy) and
never an app-supplied title (phishing text). ngrok shows such a page on its free plan (browser
GETs, a 7-day cookie), as do Microsoft dev tunnels for anonymous access and zrok [T-ngrok,
T-devtunnels, T-zrok].

### 6.6 The machine's address

- For visitor connections the engine sends **no host candidates**, only server-reflexive and relay
  candidates, so no visitor learns a machine's LAN addresses. (The owner's own connections are
  unchanged.)
- A direct visitor still sees the machine's public address, and the machine sees the visitor's, as
  with any web server. The publish dialog says so.
- **"Hide this machine's address"** (off by default; Q4) makes the engine send relay candidates only
  and close a visitor connection whose selected pair is not relayed, as `trn: "relay"` does today and
  as the v0.1.5 direct-only design does in the other direction. It is enforced from the engine's own
  publication record, not from the permit alone, and it spends the visitor relay allowance on every
  byte.

### 6.7 The engine's limits for visitors

ADR-0004 §6.5 bounds the owner's own apps. Visitors get a **separate pool** that can never refuse
the owner a stream, a terminal anything, or one publication another publication's share:

| Limit | Value (free plan) | Over it |
|---|---|---|
| Visitor connections per publication | 20 | permit refused at the engine (`busy`); the bootstrap says "This app is busy, try again shortly" |
| Visitor connections per engine | 50 | the same |
| Open streams per visitor connection | 32 | SYN refused (`busy`) |
| Open streams, all visitor connections | 256 | new visitor SYN refused |
| Received, not yet taken, all visitor connections | 32 MiB (hard 64 MiB) | as ADR-0004 §6.5 |

The connection counts come from the entitlement in the publication record (§10), so a paid plan can
raise them without an engine release.

## 7. Hostnames, origins and TLS

### 7.1 A separate registrable domain, not `lem.gg`

Publications go on a new domain `<pub>`, bought for this purpose, never under `lem.gg` and never
under the owner-only resource suffix (`*.u.lem.gg`, or the second domain ADR-0003 §8.2 and ADR-0006
§5 consider for it). Every reason is documented by someone who learned it the hard way:

- **Cookies.** A page on `x.lem.gg` can set `Domain=lem.gg` cookies that reach `app.lem.gg`. GitHub
  moved Pages to `github.io` in 2013 for exactly this: Pages sites could write `github.com` cookies,
  allowing session fixation and fixing a user's CSRF token [S-ghio]. ADR-0003 §8.1 already records
  that, on the same site, about 180 tossed cookies can evict `__Host-lem_session` (sign-out denial of
  service). A stranger's publication must not have that lever over the dashboard.
- **Phishing of Lem itself.** A page at `login-lem.lem.gg` imitating Lem's sign-in would carry Lem's
  domain. On `<pub>` it carries a domain Lem never signs in on, which the warning page and the
  docs say plainly.
- **Reputation blast radius.** Google Safe Browsing matches a URL against the exact host and up to
  four parent hostnames [S-gsb], so a listing of a parent covers its children; in 2025 Immich's
  production domain went "dangerous" because of one preview subdomain, and statichost.eu's whole
  domain was flagged for six hours because of customers' phishing sites; both moved user content to
  a separate domain [S-immich, S-statichost]. Corporate filters and mail filters behave the same way.
  If `<pub>` is ever blocked, `app.lem.gg`, `lem.gg` and owners' private apps keep working.
- **Google's own practice** is a separate sandbox domain for user content, and now a separate one
  on the PSL [S-gucc, S-webdev].

Not on `lem.gg` also means: no HSTS preload interaction with `lem.gg` (ADR-0006 §4.2 keeps it
unpreloaded), and no CAA on `lem.gg` needs to change.

**Choice of TLD.** A TLD on the HSTS preload list as a whole (Google Registry's `.app`, `.page`,
`.dev`) makes every publication HTTPS-only in browsers with no action of Lem's; that is what
publications need anyway. Q1.

### 7.2 The Public Suffix List: apply, but do not depend on it

Listing `<pub>` in the PSL's private section makes each `x.<pub>` its own site: browsers refuse
`Domain=<pub>` cookies, Chromium's site isolation separates publications, storage partitioning treats
them as cross-site, and Let's Encrypt counts each `x.<pub>` as its own registered domain for rate
limits [S-psl-learn, S-le-psl]. Google's current guidance for user content is exactly this
[S-webdev]; `github.io`, `vercel.app`, `netlify.app`, `pages.dev`, `trycloudflare.com`,
`ngrok-free.app` and `fly.dev` are all listed [S-psl-dat].

But the PSL is run by volunteers, has no service level ("there is no way to expedite"), "will
generally decline small projects or experimental / lab requests", declines entries that appear to
work around rate limits, and had a record 762 pull requests in 2026 with 495 closed unmerged
[S-psl-guide, S-psl-submit, S-ngrok-psl]. A pre-launch service is likely to wait or be refused. So:

- **Apply in phase 0** (the `_psl` TXT record; a registration more than two years out, as the
  guidelines require [S-psl-guide]), and re-apply once there is real use.
- **Design so nothing depends on it.** What (c) already isolates without the PSL:
  - *App cookies.* The app's cookies live in the worker's jar (ADR-0003 §6.2, BitBang's design
    [U1]), not in the browser's cookie store, so a `Domain=<pub>` cookie that one app's script sets
    with the native setter never reaches another app's requests: those go over the data channel with
    that app's own jar.
  - *Browser cookies Lem uses.* Only `__Host-lem_visit` and `__Host-lem_consent`, which cannot be set
    with `Domain` [S-mdn-cookie]. nginx strips every other `Cookie` on `<pub>` (ADR-0003 §8.3's rule
    for label hosts) and accepts 1 MB of headers, so a flood from another publication cannot break a
    publication's bootstrap.
  - *Storage, workers, `localStorage`* are per origin, and each publication is its own origin.
- **What only the PSL gives:** separate processes per publication (Spectre-class reads between
  publications), and a narrower Safe Browsing match if Google honours it (not documented [S-gsb]).
  Accepted until the listing lands.
- **Wildcard certificates still work after listing.** The Baseline Requirements tell CAs to
  consult only the PSL's ICANN section for the wildcard rule, and Let's Encrypt staff confirm it
  issues wildcards under private-section entries and uses that section only for rate limits
  [S-br, S-le-psl].

### 7.3 Certificates for `*.<pub>`

- **One wildcard, `*.<pub>` plus `<pub>`, by DNS-01** through lego and Route 53, exactly as
  `*.u.lem.gg` is issued today (ADR-0006 §4.2), with the IAM policy extended to
  `_acme-challenge.<pub>`. DNS-01 is the only challenge for a wildcard [S-le-chal].
- **Why a wildcard, not a certificate per publication:** no issuance on the publish path (instant
  publish, no rate limit: 50 new certificates per registered domain per week, 300 new orders per
  account per 3 hours [S-le-rl]); and names do not appear in Certificate Transparency logs, which
  scanners watch within minutes of issuance [S-ct-scan]. Names are still not secret (§6.1).
- **CAA** on `<pub>`: `issue` and `issuewild` for Let's Encrypt with `accounturi` and
  `validationmethods=dns-01` (RFC 8657), as ADR-0006 §4.1 does for `lem.gg` [S-caa]. From phase 2,
  custom-domain certificates are issued for the customers' names, which `<pub>`'s CAA does not
  govern.
- **Lifetimes** fall to 64 days in February 2027 and 45 days in February 2028 [S-le-45]; the
  renewal timer of ADR-0006 already renews at a third of the lifetime.
- **HSTS** `max-age=31536000` on every `<pub>` response; preloading follows from a preloaded TLD
  (Q1) and is otherwise not requested (it cannot easily be undone [S-hsts]).

### 7.4 Custom domains (phase 2)

The standard flow, as Cloudflare for SaaS, Vercel and Azure do it [S-cf-saas-prevalidate,
S-azure-takeover]:

1. The owner enters `notes.example.com` (subdomains only in phase 2).
2. Lem shows two records: TXT `_lem-verify.notes.example.com` = `lem-verify=<token>`, where the
   token is random and **bound to the account and the hostname**, and CNAME
   `notes.example.com` → `custom.<pub>`.
3. The control plane polls DNS (every minute for 48 hours, then on demand). When both are present it
   attaches the host to the publication (an `app.publication.update` adds it to the engine's host
   list for the Origin rule).
4. The first TLS handshake for the name makes **Caddy** obtain a certificate on demand, after its
   `ask` request to lem-control returns 2xx only for attached hostnames [S-caddy-od]; HTTP-01 or
   TLS-ALPN-01 complete at Caddy because the CNAME already points there.
5. Renewals are Caddy's. The TXT record stays: it is re-checked weekly, and a host whose TXT is gone
   is detached after 7 days' notice.

**Takeover and dangling DNS.** A CNAME left behind after unpublishing points at Lem. Without the
account-bound TXT anyone could attach the name and get a certificate for it; with it, no other
account can (Azure's `asuid` record works the same way [S-azure-takeover]). A removed host shows
"No app here" and the dialog tells the owner to delete the CNAME (MDN: "start deprovisioning by
removing DNS records first" [S-mdn-takeover]).

**Apex domains** need A/AAAA records (no CNAME at the apex) or a provider's ALIAS/flattening; they
tie the customer to Lem's static address. Phase 4, on demand.

**Not chosen:** Cloudflare for SaaS (100 hostnames free, then $0.10 each per month, on any plan
[S-cf-saas-plans]) puts Cloudflare in front of the bootstrap and is a second provider to operate;
CloudFront SaaS Manager (10 tenants free, $20 flat for 11-200, then $0.10 each [P-cloudfront]) is
an AWS-managed TLS edge, which ADR-0006 §3.2 rejected for the control plane and which brings
CloudFront's per-GB pricing for no gain to (c). Both are fallbacks if Caddy on the CP instance ever
becomes the bottleneck.

## 8. Engine, permits and wire

### 8.1 The visitor permit

A new permit type, so that no engine that predates it can mistake one for an owner's permit:

```json
header {"alg":"EdDSA","typ":"lem-visit+jwt","kid":…}
{"iss":"https://app.lem.gg","aud":"lem:machine:m_01J…","pub":"pub_01J…","res":"app_01J…",
 "act":"app.visit","who":"link","gen":3,"eml":"…"?,"vid":"<22-char visitor session id>",
 "jti":…,"cid":…,"iat":…,"nbf":…,"exp":…,"pev":…,"mkv":…,"trn":"auto",
 "cnf":{"x5t#S256":"…"},"pv":1}
```

- `sub`, `ten` and `sid` are absent: a visitor is not a principal of the tenant. `pub` names the
  publication, `vid` the visitor session (for revocation and the journal), `eml` the verified email
  for "specific people" only, `who` the audience kind
  (`public`, `link` or `people`) and `gen` the publication's link generation.
- `act` is exactly `app.visit`, which admits `http` and `websocket` streams to `res` and nothing
  else. It is not `app.open`, so no code path that admits the owner can admit a visitor by mistake.
- The claim rules, lifetimes and the `cnf` binding are ADR-0002 §8.1's. `trn` is `relay` when the
  publication hides the machine's address.

### 8.2 The publication record and the engine's checks

The engine stores publications in its state (ADR-0004 §8), created by the owner operation
`app.publish` and removed by `app.unpublish`, both through operation permits (ADR-0002 §8.2), with a
fresh re-authentication (ADR-0007) for `app.publish`, because it widens who can reach the machine:

```
pub_<ULID>  app: app_<ULID>  audience: public | link | people
            people: [email]        (people only, ≤ the entitlement)
            hosts: [<name>.<pub>, custom hosts]   (for the Origin rule, ADR-0004 §6.3)
            expires_at             (absent only if the entitlement allows no expiry)
            hide_address: bool
            limits: {connections, engine_connections}   (from the entitlement at publish time)
            generation: u32        (raised by a link rotation; permits carry it in "gen")
```

On `connection.request` with a visitor permit the engine checks, after ADR-0002 §8.3's signature,
time, audience-of-machine and epoch checks:

1. a publication `pub` exists, is for `res`, and `res` is an active app;
2. the publication has not expired by the engine's clock (ADR-0002 §7.3);
3. `who` equals the record's audience, and for `people`, `eml` is on the record's list;
4. `gen` equals the record's generation;
5. the visitor pool has room (§6.7).

Any failure is the uniform `rejected` (ADR-0002 §8.3). On every SYN: `act` is `app.visit`, the
stream is `http` or `websocket`, the resource is `res`, and the publication is still live
(ADR-0004 §6.3 step 1 and step 5, applied to the visitor principal). Unpublishing, an expiry and a
`policy.revoke` close every visitor stream of that publication at once.

**What this bounds.** A control plane with a bug, or one that mints the wrong permit, still cannot
open a terminal to a visitor, reach an app that is not published, reach it after expiry, or let in an
email the owner did not list. A **compromised** control plane can still do anything the owner can,
including publishing (ADR-0002 §12): unchanged.

### 8.3 Wire additions (sketch for `docs/protocol/messages.md`)

| Message | Direction | Content |
|---|---|---|
| `operation.request` kinds `app.publish`, `app.unpublish`, `app.publication.update` | cp→engine | the record of §8.2 (update: audience list, expiry, hide_address, generation) |
| `inventory.snapshot` | engine→cp | publications reported as an inventory item kind, so the dashboard shows them and the control plane can refuse permits for one the engine dropped |
| `connection.request` | cp→engine | unchanged envelope; `permit` may be a `lem-visit+jwt` |
| `hello.capabilities.has` | engine→cp | `"app.publish"`; the dashboard offers Publish only on engines that report it |
| HTTP on `<name>.<pub>` | browser↔cp | `POST /__lem/v1/visit`, `POST /__lem/v1/connect`, `WSS /__lem/v1/signal`, `POST /__lem/v1/report`, `GET /__lem/v1/consent` |
| HTTP on `app.lem.gg` | browser↔cp | `POST /v1/publications`, `GET /v1/publications`, `PATCH`/`DELETE /v1/publications/{id}`, `POST /v1/publications/{id}/rotate`, `GET /v1/entitlements`; `GET /visit/signin?pub=…` for "specific people" |
| `problem` codes | cp→browser | `limit_reached`, `name_taken`, `name_reserved`, `publication_expired`, `taken_down` |

`proto` rises by one for the new operation kinds and the inventory item; engines that do not report
`app.publish` are never sent them.

## 9. Cost

### 9.1 Prices (read 2026-12-04)

| Item | Price | Source |
|---|---|---|
| Lightsail Linux, with IPv4: 512 MB / 1 TB transfer; 1 GB / 2 TB; 2 GB / 3 TB; 4 GB / 4 TB | $5, $7, $12, $24 a month | [P-lightsail] |
| Lightsail transfer | Inbound **and** outbound count towards the allowance; inbound is never billed; outbound past the allowance $0.09/GB in us-west-2, us-east and the main EU regions | [P-lightsail-faq] |
| EC2 internet egress, first 10 TB | $0.09/GB (secondary; the primary table did not render); 100 GB a month free across AWS | [P-ec2] |
| Public IPv4 on EC2 | $0.005/hour | [P-vpc] |
| CloudFront pay-as-you-go | 1 TB free, then $0.085/GB (US); SaaS Manager: 10 tenants free, $20 for 11-200, then $0.10 each | [P-cloudfront] |
| CloudFront flat-rate plans (2025-11) | Free 100 GB, Pro $15 / 50 TB, no overage; **multi-tenant distributions not supported**, one apex domain per plan | [P-cf-flat] |
| Cloudflare Tunnel | Free; CDN terms reserve the right to limit "video or a disproportionate percentage of … large files" | [P-cf-tunnel, P-cf-terms] |
| Cloudflare for SaaS | 100 custom hostnames on any plan, then $0.10/hostname/month | [S-cf-saas-plans] |
| Cloudflare Realtime TURN | 1,000 GB free, then $0.05/GB | [P-cf-turn] |
| Twilio TURN | $0.40/GB (US) | [P-twilio] |
| Fly.io egress | $0.02/GB (North America, Europe) | [P-fly] |
| Hetzner Cloud | At least 20 TB included in the EU, 1 TB in the US; then €1/TB | [P-hetzner] |
| DigitalOcean | $6 droplet with 1,000 GiB; then $0.01/GiB | [P-do] |
| ngrok, as the market's price of a tunneled GB | $0.10/GB past 5 GB on paid plans | [T-ngrok] |
| Route 53 hosted zone | $0.50/month | ADR-0006 [W5] |
| Amazon SES (only if email codes are built) | $0.10 per 1,000 | [P-ses] |

### 9.2 Model

Assumptions [E]: a visit moves 5 MB of app traffic (light), 10 MB (typical) or 50 MB (heavy, media);
light = 100 visits a month, typical = 1,000, heavy = 10,000. The bootstrap is about 0.3 MB on a first
visit and 20 KB after (hashed assets cached), plus about 20 KB of signaling. **22 % of visitors need
TURN** (callstats.io's measured share of conferences, 2016, the best public figure [S-turn22]). A
relayed byte enters and leaves the relay, so it counts twice against a Lightsail allowance but is
billed once. Prices are the overage rate of $0.09/GB, i.e. the marginal cost once an instance's
allowance is used; inside the allowance the marginal cost is zero.

| Per publication per month | App GB | (a) Edge: GB out of Lem | (a) at $0.09 | (c) Relay GB out of Lem | (c) Bootstrap GB | (c) at $0.09 |
|---|---|---|---|---|---|---|
| Light | 0.5 | 0.5 | $0.05 | 0.11 | 0.03 | $0.01 |
| Typical | 10 | 10 | $0.90 | 2.2 | 0.3 | $0.23 |
| Heavy | 500 | 500 | $45.00 | 110, **capped at 5** by the visitor allowance | 3 | **$0.72** |

**How many publications an instance absorbs before overage.** The $7 CP instance's 2 TB counts
both directions; (c) puts only bootstrap and signaling on it: ≈ 6,000 typical publications. The TURN
instance ($7, 2 TB) holds ≈ 1 TB relayed a month, shared with owners' own relay, before its byte stop
(1,800 GB counted, ADR-0006). Under (a) a dedicated $7 edge would carry ≈ 1 TB: about 100 typical
publications or two heavy ones.

**Worst case: one abusive free account.**

| | (a), uncapped | (a), capped at 10 GB/publication | **(c), as designed** |
|---|---|---|---|
| Bytes Lem pays for | Unbounded; at the edge's line rate | 3 × 10 GB = 30 GB | Own relay 7 GB + visitor relay 5 GB, plus the meter's overshoot (≤ 1.5-5.7 GB per pool, ADR-0006 App. C) ≈ 12-24 GB |
| Cost a month | 20 MB/s ≈ 52 TB ≈ $4,700 | ≈ $2.70 | **≤ ≈ $2.20** |
| What it denies others | The edge instance | Little | Nothing beyond its own allowances; coturn `user-quota` per handle |

A **distributed flood** of bootstrap requests is the remaining unbounded item under (c), as it is for
`app.lem.gg` today: nginx limits per IP, the 900 GB CP-instance alarm and the $30 budget alarm
(ADR-0006 §9.3) bound the bill to the time until the operator acts; the kill switch ends it. A real
DDoS needs a CDN in front, which §2 rules out until there is evidence of need; CloudFront's
flat-rate plans (no overage, blocked traffic not counted) are the cheapest fit if that day comes,
but they do not support multi-tenant distributions [P-cf-flat].

### 9.3 Operating cost per phase

| Phase | New recurring cost | One-off | Notes |
|---|---|---|---|
| 0 | Zone $0.50/month; domain ≈ $1-3/month [E] | DMCA designation $6 (3 years) | Domain price depends on the TLD (Q1) |
| 1 | **$0** in instances | — | Visitor relay rides the TURN instance and its stop. When the sum of allowances in use nears the stop, the next step is the TURN instance's $12 bundle (3 TB) or Cloudflare's TURN (1 TB free, then $0.05/GB, a third of AWS's rate) |
| 2 | $0, or $5 to move the CP to the 2 GB bundle if Caddy and nginx `stream` crowd 1 GB [A] | — | Certificates free |
| 3 | $7-12 for `lem-edge`, plus egress past its allowance, capped per publication by entitlement | — | If edge traffic grows, the edge is the one component worth moving to a cheap-egress provider (Hetzner €1/TB, DigitalOcean $0.01/GiB): it holds no state and no AWS credential |

**Total in phase 1-2:** the current ≈ $16-19 a month plus ≈ $1-4. Phase 3 adds ≈ $7-12 plus capped
egress.

## 10. Limits and entitlements

### 10.1 Free-plan limits

| Limit | Free | How it is enforced | Where it shows |
|---|---|---|---|
| Active publications | 3 | Control plane at `POST /v1/publications` (`limit_reached`) | Dialog footer, Usage |
| Link lifetime | 7 days default, 30 days at most; renewable by the owner at any time | Control plane at create and extend; **engine** at every permit (`expires_at`) | Dialog, publication row |
| Visitors at once | 20 per publication, 50 per engine | **Engine** (§6.7), from the record's `limits` | "Visitors now" |
| Visitor relay | 5 GB per user per UTC month, separate from the user's own 7 GB | The relay meter, on the visitor handle (§10.2) | Dialog, Usage |
| People per publication | 10 | Control plane; engine checks membership | List editor |
| Permit mints | 600 per publication per hour, 30 per visitor IP per minute | Control plane rate limiter | Visitor's "busy" page |
| Custom hostnames (phase 2) | 1 (Q5) | Control plane | Usage |
| API and webhook access (phase 3) | Off (Q7) | Edge refuses unless entitled | Dialog |
| Warning page | On for link and public | Bootstrap | — |
| Publication creates | 20 per user per day | Control plane | Dialog |

Why these numbers: three publications covers "a demo, a tool for a friend, a personal page" while
keeping one free account from becoming a hosting farm; 20 concurrent visitors is a meeting, not a
launch; 5 GB of visitor relay is about 1,000 relayed page views of 5 MB [E]; 30 days matches the
longest free expiry among the products in §3 that expire links at all, and keeps forgotten
publications from living forever. All are entitlements, so an admin override or a future plan
changes them without a release.

### 10.2 Metering visitor relay with what exists

ADR-0006 stage 2 meters relayed bytes per **handle**, a keyed hash of the user ID, and refuses TURN
credentials past the allowance. Visitors get a second handle per publisher:
`h_v = base32(HMAC(K, "visit" ‖ user_id))[:16]`, mapped in `relay_handles` to `(user_id, pool =
visitor)`. `relay_usage` gains the pool in its key; the meter needs no change, because it already
charges bytes to handles. The control plane mints visitor TURN credentials on `h_v`, so:

- visitors never spend the owner's own allowance (a popular link cannot lock the owner out of their
  own machine from a phone on cellular);
- coturn's `user-quota` (16 allocations) applies per handle: about 8-16 relayed visitors at once per
  publisher, which sits under the 20-visitor limit and is shown as such;
- past the visitor allowance, visitors get STUN only and those behind hard NATs see "This app can't
  be reached from your network right now"; the owner sees "Visitor relay used up".

### 10.3 Entitlements without billing

The smallest thing that lets plans exist later:

```sql
ALTER TABLE users ADD COLUMN plan TEXT NOT NULL DEFAULT 'free';
CREATE TABLE entitlement_overrides (user_id TEXT NOT NULL, key TEXT NOT NULL,
  value INTEGER NOT NULL, set_at INTEGER NOT NULL, note TEXT NOT NULL,
  PRIMARY KEY (user_id, key));
```

- `entitlements.For(user) Entitlements` reads the plan's defaults from `control.json`
  (`plans.free.publications: 3`, …) and applies overrides. **Every** limit, the existing
  `relay.Allowance(user)` included (ADR-0006 Appendix C.1 anticipates "until a plan field does"),
  goes through it.
- `lem-control admin entitle <user> <key>=<value> --note "<why>"` sets an override (audited).
- `GET /v1/entitlements` returns limits and current use for the Usage panel.
- **Not built:** prices, checkout, invoices, a billing provider, plan changes by users, proration,
  trials. When billing comes, it writes `users.plan`; nothing else changes.

Self-hosters get `plans.free` with every limit absent (unlimited), as `turn.allowance` absent means
unlimited today.

### 10.4 What comparable products give free

From §3.1: ngrok's free plan gives 3 endpoints on one dev domain, 1 GB and 20,000 requests a month,
and its warning page; custom domains start at $20 a month [T-ngrok]. Cloudflare Tunnel is free with
no published byte cap but needs the zone on Cloudflare; quick tunnels allow 200 in-flight requests
[T-cloudflared, T-trycf]. Tailscale Funnel is free on its own `ts.net` names, three ports and an
unpublished bandwidth cap [T-funnel]. Microsoft dev tunnels give 5 GB a month, 10 tunnels and a
warning page for anonymous visitors, and expire after 30 idle days [T-devtunnels]. zrok gives 5 GB a
day and a warning page [T-zrok]. Gradio links last a week [T-gradio]. Vercel and Netlify sell
password protection on paid tiers [T-vercel, T-netlify]. What everyone charges for:
custom domains (ngrok), more bandwidth, removing the warning page, and access control beyond a link
(SSO, passwords). Lem's free tier above is in the same place, with two differences that its
architecture makes cheap: specific-people sign-in is free, and visitor bandwidth is free when direct.

## 11. Reuse, not build

Licences, age and adoption from each project's repository on 2026-12-04 [S-tools]. Memory figures
for a small VM are not published by any of them; ours will be measured in the bundle test [A].

| Need | Chosen | Why | Considered, not chosen |
|---|---|---|---|
| TLS for `*.<pub>` (phases 1-2) | **nginx + lego**, already in the bundle (ADR-0006) | Same wildcard-by-DNS-01 path as `*.u.lem.gg`; nothing new to operate | Caddy for everything: would replace a tested nginx configuration for no gain on a wildcard |
| SNI routing of custom hostnames (phase 2) | **nginx `stream` + `ssl_preread`** in front, PROXY protocol to the `http` blocks and to Caddy [S-nginx-preread] | Keeps every existing `server` block; routes by `$ssl_preread_server_name` without terminating TLS | Traefik `HostSNI` (MIT): a second proxy to learn for one rule; caddy-l4: "still in development, expect breaking changes" |
| On-demand certificates for custom hostnames (phase 2) | **Caddy** (Apache-2.0, ~80k stars, since 2015) with `on_demand_tls { ask … }` [S-caddy-od] | The reference implementation of the pattern, documented for "tens of thousands of sites", HTTP-01 and TLS-ALPN-01 built in, `ask` keeps it from issuing for arbitrary SNI | **certmagic** inside lem-control (the same engine as a Go library, Apache-2.0): fewer moving parts but ACME state and challenge serving inside the control plane process, which ADR-0006 keeps small; the fallback if a second container is unwelcome. Cloudflare for SaaS, CloudFront SaaS Manager: §7.4 |
| ACME client for the wildcard | **lego** (MIT), already used | — | acme.sh (GPL-3.0) |
| Visitor sign-in ("specific people") | **lem-control's existing OIDC code** (ADR-0007) with the existing Google and GitHub clients | One sign-in implementation, already reviewed; the visitor flow is a second callback mode, not a new IdP | **oauth2-proxy** (MIT) and **Pomerium** (Apache-2.0): excellent identity-aware proxies, but they sit in the HTTP path, which (c) does not have; worth reconsidering for the phase-3 edge only if its auth needs grow beyond permits |
| Visitor transport (phases 1-2) | **Lem's own runtime and engine** (the BitBang fork) | Already does exactly this for the owner [U1] | — |
| Edge to engine (phase 3) | **pion** (MIT), already the engine's WebRTC stack, as a headless visitor | No new tunnel protocol or engine listener; the engine admits the edge with the same visitor permit | frp (Apache-2.0, v2 incompatible with v1), sish (MIT), zrok/OpenZiti (Apache-2.0), inlets: each adds a second engine-side tunnel and its own authentication model next to permits |
| Signed identity for apps (phase 4) | A JWT like IAP's or Cloudflare Access's, keys published by lem-control | The pattern apps and libraries already verify [S-iap, S-cfaccess] | Unsigned headers alone (Pomerium's `X-Pomerium-Claim-*` are unsigned too, and it tells upstreams to block bypass [S-pomerium]) |
| Abuse intake | A form and an admin command in lem-control | Small; no vendor sees reports | A ticketing SaaS: later, with staff |

## 12. Abuse, safety and takedown

Hosting strangers' content on a domain is where free tiers go wrong: ngrok added its warning page
and HTML phishing detection "to eliminate bad actors using ngrok to host phishing attacks"
[T-ngrok-abuse]; Proofpoint tracked malware campaigns of up to tens of thousands of messages using
TryCloudflare because it needs no account [L-proofpoint]; phishing on Glitch rose 3.3-fold in four
months of 2025 and Glitch ended project hosting [L-netskope, T-glitch]; front-end hosting platforms'
share of malicious domains went from 5.3 % in 2023 to 16.3 % in 2025 [L-forescout]. Lem's design
assumes it will be abused and makes abuse cheap to stop.

### 12.1 Threats and controls

| Threat | Control |
|---|---|
| Phishing page on `<pub>` (including one imitating Lem's sign-in) | Separate domain (§7.1); Lem never signs anyone in on `<pub>` (visitor sign-in is top level on `app.lem.gg`); warning page on link and public publications (§6.5); impersonation-prone names refused (§6.1); report link on every page; takedown in seconds |
| Malware distribution | The same; downloads come only through the bootstrap, so a takedown stops them at once; Safe Browsing monitoring of `<pub>` |
| Throwaway accounts at scale | Publishing needs an enrolled machine running the engine and a re-authentication; 20 publication creates a day; the operator alert on first publications (Q8); Google or GitHub accounts as the only sign-up path (ADR-0007) |
| Open proxy or SSRF through a published app | The engine forwards only to the registered loopback port with the listener-UID check, refuses redirects to other ports and has no dynamic target (ADR-0004 §4.2, T16-T20). An app that is itself a proxy is the publisher's choice, named in the acceptable-use policy |
| Exposing the publisher's machine | The dialog's warning about apps without their own login (`docs/design/publishing.md` §2.2); `app.visit` cannot reach a terminal (P-02); no LAN candidates to visitors (P-08) |
| Visitor flooding the publisher's machine | Per-publication and per-engine visitor caps in the engine (§6.7); permit-mint rate limits at the control plane |
| Flooding Lem | nginx `limit_req` and `limit_conn` per IP on `<pub>` (429), separate zones from `app.lem.gg`; visitor signaling on its own limits; AWS's included network-layer protection [L-shield]; the CP instance's transfer alarm and budget; the kill switch |
| Burning Lem's relay | The visitor relay pool (§10.2) and the TURN byte stop |
| Cookie and storage attacks between publications | §7.2: app cookies in the worker's jar, `__Host-` cookies only, nginx strips the rest |
| Abuse of mail or SMS | Not built: no email codes in phases 1-3, and **never SMS** (pumping fraud [L-sms]) |

### 12.2 Takedown

- `lem-control admin takedown <host|pub_id> --reason <phishing|malware|csam|copyright|other>
  --note "…"`: marks the publication taken down, refuses every new visitor permit (410
  `taken_down`), sends `policy.revoke` for its live visitor permits so connections close within
  seconds, serves the "taken down" page, and records an audit event. The owner's own access to the
  app is untouched. The name is never reissued.
- The owner is told by email and in the dialog, with the reason category (the DSA's "statement of
  reasons", Art. 17 [L-dsa]) and an appeal address. `admin restore` reverses it.
- `admin suspend-publishing <user>` sets the user's publication entitlement to 0 and takes all their
  publications down; `admin publishing off` is the service-wide switch.
- Lem cannot delete content: it lives on the publisher's machine. Like Cloudflare for proxied sites
  [L-cf-abuse], Lem disconnects; unlike Cloudflare, it also controls the name.

### 12.3 Reports and reputation

- **Intake:** the report form on every publication (`/__lem/report`, no account, rate-limited) and
  `abuse@<pub>`. Reports are stored with the publication ID and alert the operator by the existing
  alarm mail. ngrok and Cloudflare run the same shape: a mailbox, a form, automated disabling
  [T-ngrok-abuse, L-cf-abuse].
- **Safe Browsing:** `<pub>` is registered in Google Search Console so the operator sees Security
  Issues and can request review (reviews take "a few days to a few weeks"; a repeat-offender status
  blocks review for 30 days) [L-gsb-review]. A whole-domain listing of `<pub>` takes down every
  publication's link at once; it cannot touch `lem.gg` (§7.1).
- **Corporate filters** will block `<pub>` as they block tunnel domains (ngrok documents being blocked
  by Fortinet [L-ngrok-fw]). Custom domains are the answer for publishers who need to reach such
  networks.

### 12.4 Logging and retention

| Record | Content | Retention |
|---|---|---|
| nginx on `<pub>` | Time, host, status, bytes, client IP truncated to /24 (IPv4) or /48 (IPv6); **no path or query** (top-level navigations carry the app's paths, which are the publisher's and visitors' business) | 14 days |
| Visitor permit audit | Publication, visitor session, time, /24 or /48, outcome; for "specific people" the email | 30 days |
| Engine journal | Each visitor session's admission and refusals (ADR-0004 §9, existing) | 30 days, on the publisher's machine |
| Abuse reports and takedowns | Everything in the report; the evidence the operator saved | 1 year; CSAM reports per §12.5 |

Lem logs no request or response content (it has none in phases 1-2) and no full IP addresses for
visitors. The privacy policy gains a "people who visit a published app" section stating this table.

### 12.5 Legal set-up (flags for counsel, not legal advice)

- **US DMCA §512:** register a designation in the Copyright Office's DMCA directory ($6, renewed every three
  years, or the safe harbour lapses), publish a notice-and-takedown and repeat-infringer policy
  [L-dmca].
- **CSAM:** a US provider that obtains actual knowledge must report to NCMEC's CyberTipline "as soon
  as reasonably possible" and preserve the reported material for one year; there is no duty to scan
  [L-2258a]. Lem holds no content, but a report or a takedown investigation can give it knowledge.
  `abuse.md` will say exactly what the operator does (report, preserve what was received, do not
  browse further), and a lawyer should confirm it before phase 1.
- **EU DSA:** whether Lem in (c) is a "mere conduit" or a "hosting" service is a legal judgment.
  Either way, a point of contact, terms, and, if hosting, Article 16 notice-and-action and Article 17
  statements of reasons, with no small-enterprise exemption for those; an EU legal representative is
  required for a non-EU provider offering services in the EU [L-dsa]. The report form and takedown
  notice above are designed to satisfy Articles 16-17.
- **UK Online Safety Act:** a tunnel to one's own app is probably not a user-to-user service, but
  publications that let visitors post content might make it one; a question for counsel [L-osa].
- **Terms:** an acceptable-use policy (no phishing, malware, illegal content, open proxies for
  others, impersonation), the right to take down without notice, and that publishers are responsible
  for their apps.

### 12.6 What Lem will not do

No content scanning (there is no plaintext in phases 1-2, and scanning edge traffic in phase 3 would
contradict its disclosure), no proactive crawling of publications, no CDN or WAF purchase, no SMS.
These are reconsidered only on evidence of abuse the controls above do not stop.

## 13. The seam with sharing (ADR-0010)

ADR-0010 owns grants between signed-in Lem users. Publishing needs these things from it, and adopts
its model wherever it has one:

1. **One grant shape with an audience field** that can say `user:<id>`, `email:<address>`,
   `link` and `anyone`. A publication is then a grant on one app with role **visitor** and audience
   `link`, `anyone` or a set of emails, plus a hostname binding. If ADR-0010 lands a different
   shape, the publication record of §8.2 stays and maps onto it.
2. **A role ladder in which "visitor" is the floor:** `app.visit` (http and websocket to one app,
   nothing else) is below anything a share grants, and no share role implies terminal access
   through a publication.
3. **Engine-held grants through signed owner operations** (ADR-0004 §6.4): the same store, the same
   inventory reporting, the same `policy.revoke` path. Publications must not invent a second one.
4. **A principal for non-members.** ADR-0002 permits assume `sub` and `ten`. Visitors need the
   `lem-visit+jwt` type of §8.1; if ADR-0010 defines a guest permit, the two should share claim rules
   and differ only in `typ` and `act`.
5. **One entitlements lookup** (§10) for both: shares and publications count against limits in the
   same table, and the dashboard shows them on one Usage panel.
6. **One dialog.** The app's **Share** dialog has the people the owner shares with (ADR-0010) above,
   and **Publish** ("General access") below, as Google Docs does with "Restricted / Anyone with the
   link". `docs/design/publishing.md` draws it.
7. **"Specific people" vs a share.** A share gives a Lem user the app in their own dashboard, under
   their own relay allowance. A "specific people" publication lets a person with no Lem account open a
   URL after signing in with Google or GitHub, under the publisher's visitor allowance. If ADR-0010
   adds email invitations for people who are not yet users, an invitee who later signs up can be
   moved from the publication's list to a share; the two must not be the same grant.

**Recommended free limits for shares (ADR-0010's decision; stated so the two plans agree):** shares
cost Lem almost nothing, because a guest relays on the guest's own allowance (ADR-0006 §3.6), so do
not cap them tightly: up to 10 people per resource and 25 pending invitations at once per account,
with a daily cap on invitation emails (anti-spam, not cost). Terminal shares need step-up
(ADR-0002 §14).

## 14. Phasing

Every phase ships behind `publishing.enabled` in `control.json` (absent: off) and a kill switch,
`lem-control admin publishing off`, which stops every new visitor permit at once and ends live
visitor connections within one lease.

### Phase 0: before any code (owner and operations)

| Item | Why | Cost |
|---|---|---|
| Choose and buy `<pub>` (Q1), at a registrar with DNSSEC; create its Route 53 zone | Separate domain (§7.1) | Domain ≈ $1-3/month [E]; zone $0.50/month |
| Submit `<pub>` to the PSL private section, with the `_psl` TXT record | Months of lead time; must precede the first publication (§7.2) | 0 |
| Register in the Copyright Office's DMCA directory; add an acceptable-use section and a takedown section to the terms; create `abuse@` | §12.5 | $6 per 3 years [L-dmca] |
| Google Search Console for `<pub>` | Safe Browsing reports and reviews (§12.3) | 0 |

### Phase 1: "Publish a link" (smallest valuable release)

**What the user gets:** Publish on any app; a `<name>.<pub>` address; audience link (default),
specific people (Google or GitHub) or public; an expiry; the warning page; unpublish and rotate;
limits shown on the dialog and a Usage panel.

| Area | Work |
|---|---|
| Wire and protocol | §8.3; `proto` + 1; `protocol/` vectors for `lem-visit+jwt` |
| Engine release | Publication record and operations; visitor admission (§8.2); visitor pool (§6.7); no host candidates for visitors, `hide_address` (§6.6); `X-Forwarded-*`, `Lem-Visitor-*` headers with stripping; the Origin rule with publication hosts; journal entries per visitor session |
| Control plane | Migration: `publications`, `publication_people`, `visitor_sessions`, `takedowns`, `abuse_reports`, `users.plan` and `entitlement_overrides`; host routing for `*.<pub>`; the `/__lem/v1/*` endpoints and visitor signaling; visitor relay handle and pool on the existing meter (§10.2); per-IP and per-publication rate limits; `lem-control admin takedown|restore|publishing|entitle` |
| Runtime | The bootstrap and its warning page; the worker's `<pub>` rules (§6.2); address-bar mirroring |
| Dashboard | Share/Publish dialog, publication list on the app and on a Publications page, Usage panel (`docs/design/publishing.md`) |
| Deploy bundle | `*.<pub>` in nginx (its own `server` block: `limit_req`, `limit_conn`, 1 MB headers, logs as §12.7); lego DNS-01 for `*.<pub>` and `<pub>`; the IAM policy extended to `_acme-challenge.<pub>`; CAA on `<pub>` |
| DNS | `<pub>` zone: apex and `*` A records to the CP instance; CAA; `_psl` TXT |
| Runbooks | `docs/operations/abuse.md` (reports, takedown, restore, evidence, NCMEC and DMCA steps), `publishing.md` (kill switch, rate limits, the PSL record) |
| Harness | A third Playwright context with no Lem session; a fake OIDC visitor; a fourth DNS name `*.pub.test`; the forced-relay lane for visitors |

**Operating cost:** no new instance. Domain and zone ≈ $1-3 a month; visitor relay bounded by the
allowance and the TURN byte stop (§9.3).

### Phase 2: "Use your own domain"

Custom hostnames (subdomains only, `app.example.com`): the owner adds a TXT record
`_lem-verify.app.example.com` with an account-bound token and a CNAME to `custom.<pub>`; the
control plane checks both; Caddy, beside nginx on the CP instance, obtains the certificate on demand
after asking lem-control (§7.4). Free plan: one custom hostname (Q5). No warning page on a verified
custom domain (Q5). Needs: no engine release (the host list is in the publication record and an
update operation already exists); a migration (`custom_hosts`); nginx `stream` with `ssl_preread` in
front, routing SNI outside `lem.gg` and `<pub>` to Caddy with the PROXY protocol; Caddy pinned and
in the bundle tests; runbook for custom-domain support and releases.

**Operating cost:** none new beyond about 50 MB of memory for Caddy [E]; certificates are free.

### Phase 3: "API and webhook access" (the opt-in edge)

A third Lightsail instance, `lem-edge`, takes over `*.<pub>` and custom hosts: Caddy terminates TLS,
a small Go service (`lem-edge`) serves the bootstrap for browser navigations and, for publications
with **API access** on, carries every other request to the engine as a headless visitor (pion, one
pooled connection per publication, visitor permits minted for the edge's own key). Requests with
`Sec-Fetch-Mode: navigate` and `Sec-Fetch-Dest: document` get the bootstrap; others get the app, or,
with API access off, a short explanation (406 for non-HTML clients). Link previews then see the
app's own `og:` tags.

Edge traffic is plaintext on the edge, metered per publication, capped by the entitlement (free:
off; Q7), and counted in the Usage panel. Needs: the edge service, an edge credential and a
`lem-edge` permit audience (no engine release: the edge holds a visitor permit like any browser),
the instance, DNS moved to it, alarms and a byte stop as on the TURN instance (ADR-0006 §3.6).

**Operating cost:** $7-12 a month for the instance [P-lightsail], plus egress past its allowance,
bounded per publication by the cap.

### Phase 4: on demand only

Password and email-code audiences; apex custom domains (A records to a static address); a signed
visitor assertion for apps; billing and paid plans; visitor counts per publication. None is
designed further here.

## 15. Tests that prove each control

Each is written to fail first with the control removed (CLAUDE.md), `SECURE:` in the Go probe and
`[secure]` in Playwright. P1 = phase 1.

| # | Control | Test (fails without the control) | Phase |
|---|---|---|---|
| P-01 | Engine admits visitors only to published apps | A control plane patched to mint a `lem-visit+jwt` for an unpublished app: `connection.request` is rejected, the upstream records zero accepts | P1 |
| P-02 | `app.visit` never reaches a terminal | A visitor permit naming a `trm_` resource, and a visitor SYN of type `terminal` on an admitted connection: both refused | P1 |
| P-03 | Expiry at the engine | Engine clock past `expires_at` with the control plane still minting: rejected; a live connection is closed at expiry | P1 |
| P-04 | "Specific people" at the engine | A permit whose `eml` is not on the engine's list: rejected even though the control plane signed it | P1 |
| P-05 | Link rotation | After a rotation, the old visitor session cannot mint; a permit with the old `gen` is rejected by the engine; live connections end within one lease | P1 |
| P-06 | Takedown | `admin takedown`: the next `/__lem/v1/connect` is 410 `taken_down`; live visitor connections close within 5 s through `policy.revoke`; the owner's own connection to that app keeps working | P1 |
| P-07 | Kill switch | `admin publishing off`: no visitor permit anywhere; owners unaffected | P1 |
| P-08 | No LAN addresses to visitors | The engine's offer to a visitor holds no `host` candidate (SDP inspected) while an owner connection on the same machine still gets them | P1 |
| P-09 | Hide address | With `hide_address`, only relay candidates are offered, and a visitor that forces a direct pair (planted remote host candidate) is closed by the engine | P1 |
| P-10 | Visitor pool isolation | 50 visitor connections saturating their pool: the owner still opens a terminal and an app stream; a second publication still admits its own visitors up to its share | P1 |
| P-11 | Header stripping | A visitor SYN carrying `Lem-Visitor-Email: owner@…` and `X-Forwarded-Host: evil`: the upstream receives only the engine's values | P1 |
| P-12 | Origin rule on `<pub>` | A POST with `Origin: https://evil.test` to a published app: 403 before the dial; the publication's own origin passes | P1 |
| P-13 | `/__lem/*` never reaches the app | The content frame fetches `/__lem/v1/connect` and `/__lem/x`: none reaches the upstream (a probe app records all paths) | P1 |
| P-14 | Visitor cookie | `__Host-lem_visit` is HttpOnly (app script reads nothing), and an app script that writes a cookie of the same name changes nothing the control plane accepts | P1 |
| P-15 | Separate site | A published app's script on `<name>.pub.test`: no request it makes carries the dashboard's session cookie; `Domain=pub.test` cookies are refused by the browser (the harness's PSL override) | P1 |
| P-16 | Warning page | First top-level visit to a link publication shows the warning page and opens no connection (no `/__lem/v1/connect`) until Continue | P1 |
| P-17 | Token stays out of logs and Referer | After a link visit, nginx's log and the upstream's request headers contain no token; the address bar has no `lem=` | P1 |
| P-18 | Visitor relay pool | Visitor relay traffic is charged to the visitor pool, never to the owner's own allowance; with the visitor pool exhausted visitors get no TURN entry while the owner still relays | P1 |
| P-19 | Entitlement | A fourth active publication on the free plan: 403 `limit_reached`; an expiry past 30 days: refused; an admin override lifts both | P1 |
| P-20 | Rate limits | Mints per IP and per publication past their limits get 429; the owner's dashboard is unaffected | P1 |
| P-21 | Startup checks | `lem-control` refuses to start when `<pub>` equals, contains or is contained in `cp_origin`'s host or `origin_suffix` | P1 |
| P-22 | Names | Reserved and impersonation-list names are refused; a taken-down name is never reissued | P1 |
| P-23 | Custom domain ownership | A hostname whose TXT carries another account's token, or none: not attached | P2 |
| P-24 | On-demand TLS `ask` | Caddy asks for an unknown SNI: lem-control answers no, and no ACME order is placed (the ACME fake records zero orders) | P2 |
| P-25 | Dangling custom domain | After unpublish, a second account cannot claim the hostname without its own TXT | P2 |
| P-26 | Edge only for opted-in publications | A `curl` to a publication with API access off gets the explanation and the upstream records zero requests | P3 |
| P-27 | Edge byte cap | Past the publication's edge allowance the edge answers 429 and the engine records nothing more | P3 |

## 16. What this reverses or extends

Each takes effect only when the owner accepts this ADR, as its own commit that changes nothing else.

| Document | Change | Kind |
|---|---|---|
| PLAN.md, YAGNI line; CLAUDE.md, last line | "public edge" removed from the list, with "only as ADR-0011 bounds it" (§2) | **Reversal** |
| PLAN.md decision 8 | Non-owner access arrives through two doors: shares (ADR-0010) and publications (this ADR); still enabled from the dashboard | Extension |
| ADR-0002 §8 | A third permit type, `lem-visit+jwt`, for a non-member principal; `act: "app.visit"` | Extension |
| ADR-0002 §3, §12 | New party: the visitor. New trust statement: the control plane authenticates visitors; the engine bounds them to published apps (§8.2). The bootstrap on `<pub>` joins "malicious bootstrap origin" | Extension |
| ADR-0003 §6.1 | On `<pub>`, a top-level navigation is answered with the bootstrap, not a refusal page; the worker sends `/__lem/*` to the network; `X-Frame-Options` and `frame-ancestors` rewritten for the one same-origin content frame (§6.2) | **Reversal for `<pub>` only**; `*.u.lem.gg` unchanged |
| ADR-0003 §4 | The visitor layout puts the connection and the app on one origin with no `D` (§6.2) | Extension |
| ADR-0003 §3 | Publication origins are named by the owner, not derived from IDs; the label regex never matches `<pub>`, and the CP refuses overlapping configuration (P-21) | Extension |
| ADR-0004 §6.3 | Step 2 admits a visitor principal for `app.visit` only; §6.4's audience field is the publication record | Extension |
| ADR-0004 §6.5 | A separate visitor pool (§6.7) | Extension |
| ADR-0004 §4.2 | `X-Forwarded-Proto`, `X-Forwarded-Host` and, for "specific people", `Lem-Visitor-*` headers, with stripping | Extension |
| ADR-0006 §3.2 | "PLAN rules out a public edge" no longer holds; the managed-edge rejection stands on its other grounds (a TLS terminator in front of the CP is CP-equivalent) | Reversal of a reason |
| ADR-0006 §3.6, App. C | A second relay pool per user, for visitors, metered by the same meter (§10.2) | Extension |
| ADR-0006 §4 | A second zone, its wildcard certificate, CAA, the IAM policy, the nginx `server` block; from phase 2, `stream` + Caddy | Extension |
| ADR-0007 | Re-authentication also before `app.publish`; visitor sign-in reuses the providers without creating users | Extension |

## 17. Owner questions, each with a recommendation

1. **The publication domain.** *Recommend:* buy a short new domain on a preloaded-HTTPS TLD
   (`.page` or `.app`), for publications only, separate from `lem.gg` and from any second domain for
   owner-only app frames (`lemhost.app` in ADR-0006 stays for that, if bought). Apply to the PSL at
   once.
2. **Approve option (c) now and (a) as phase 3, and the reversal of "no public edge" (§2).**
   *Recommend:* yes.
3. **Default audience and expiry.** *Recommend:* anyone with the link, 7 days by default, 30 days at
   most on the free plan; public and specific people one click away.
4. **The machine's address.** Direct visitors see the machine's public IP. *Recommend:* direct by
   default with the disclosure in the dialog; "Hide this machine's address" as an option that relays
   every visitor. The alternative, hiding by default, makes every visitor relayed: slower (≈4 Mbit/s)
   and a larger visitor relay allowance needed.
5. **Custom domains on the free plan, and the warning page there.** *Recommend:* one custom
   hostname free, with no warning page on a verified custom domain (the domain's owner is accountable
   for it, and the page defeats the purpose of a custom domain); more on a paid plan later.
6. **Free limits** (§10.1). *Recommend:* 3 active publications, 20 visitors at once per publication,
   5 GB of visitor relay a month, 10 people per publication, 1 custom hostname, no API access.
7. **API and webhook access (phase 3).** *Recommend:* build it only when users ask; then a paid
   feature or an admin-granted entitlement, never free by default, because it is the only part whose
   cost scales with visitors' bytes and the only part where Lem sees plaintext.
8. **Who may publish.** *Recommend:* any account, with a re-authentication at publish time; no
   account-age rule now, but the admin command can set a user's publications to 0, and a new
   account's first publication triggers an alert to the operator for the first months.
9. **Legal set-up** (§12.5). *Recommend:* register the DMCA designation, publish an acceptable-use policy
   and a takedown process before phase 1 ships, and get a lawyer's hour on CSAM reporting and the DSA.

## 18. Alternatives rejected

| Alternative | Why rejected |
|---|---|
| (a) for everything, now | Lem would read every published byte and pay for every one; the abusive worst case is unbounded without caps (§9.2). Kept as the opt-in phase 3 |
| (b) SNI passthrough to the engine | §5.4: a public TLS server on every machine, no warning page possible, the same bytes through Lem |
| Publications under `lem.gg` (`*.p.lem.gg`) | Cookie tossing and eviction against `app.lem.gg`, Lem-branded phishing, Safe Browsing blast radius to the product (§7.1) |
| Publications on the owner-only resource suffix (`*.u.lem.gg`, or its future second domain) | A Safe Browsing or filter listing caused by strangers would break owners' private apps |
| Unguessable hostnames instead of a link token | Names leak through DNS, SNI and (with per-host certificates) CT within minutes [S-ct-scan]; a name cannot be rotated without breaking the address |
| Token in the path or query | Lands in logs, history and `Referer` [S-capurl]; the fragment avoids all three |
| A certificate per publication | Puts every name in CT and an issuance on the publish path; the wildcard does neither (§7.3) |
| Cloudflare in front (Tunnel, for SaaS, or proxying `<pub>`) | Cloudflare would terminate TLS for the bootstrap and see signaling; its CDN terms limit large-file traffic [P-cf-terms]; a second provider to operate; no gain for (c), whose bytes do not pass the edge |
| CloudFront SaaS Manager | An AWS-managed TLS edge and per-GB pricing for a bootstrap; flat-rate plans exclude multi-tenant distributions [P-cf-flat] |
| Visitors as Lem users (accounts created at first visit) | Makes every visitor a tenant subject to sign-up rules and deletion duties; a visitor needs a session for one publication, nothing more |
| Passwords in phase 1 | Shared secrets that leak and cannot say who visited; "specific people" covers the private case better; added only on demand (phase 4) |
| Email one-time codes in phase 1 | Needs mail sending, bounce and complaint handling (SES pauses accounts at 0.5 % complaints [P-ses-enf]); Google and GitHub sign-in covers almost every visitor |
| An expiry-free free tier | Forgotten publications stay reachable forever; every link-sharing product that targets developers expires or idles them (§3.1) |
| Building billing now | YAGNI: the plan field and overrides are enough until there is something to sell (§10.3) |

## 19. Sources (all read 2026-12-04 unless dated otherwise)

**Upstream**

- [U1] BitBang, `~/dev/lem-upstream/bitbang/README.md`, `whitepaper.md`, `device-origins.md` (MIT);
  https://github.com/richlegrand/bitbang
- [U2] p2claw, the READMEs of its machine-side repository in `~/dev/lem-upstream/` (MIT), and Lem's
  P0 review `~/dev/lem-upstream/p0-reports/p2claw.md` (2026-11-27)

**Standards, browsers, TLS**

- [S-psl-guide] https://github.com/publicsuffix/list/wiki/Guidelines
- [S-psl-submit] https://publicsuffix.org/submit/
- [S-psl-learn] https://publicsuffix.org/learn/
- [S-psl-dat] https://publicsuffix.org/list/public_suffix_list.dat (version 2026-12-03)
- [S-ngrok-psl] https://ngrok.com/blog/public-suffix-list (2026-10-22)
- [S-ghio] https://blog.github.com/news-insights/product-news/new-github-pages-domain-github-io/ (2013-04-05)
- [S-gucc] https://security.googleblog.com/2012/08/content-hosting-for-modern-web.html (2012-08-29)
- [S-webdev] https://web.dev/articles/securely-hosting-user-data
- [S-mdn-cookie] https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Set-Cookie
- [S-gsb] https://developers.google.com/safe-browsing/v4/urls-hashing
- [S-immich] https://immich.app/blog/google-flags-immich-as-dangerous (2025-10-20)
- [S-statichost] https://www.statichost.eu/blog/google-safe-browsing/ (2025)
- [S-hsts] https://hstspreload.org/
- [S-caa] RFC 8659 https://www.rfc-editor.org/rfc/rfc8659.html; RFC 8657 https://www.rfc-editor.org/rfc/rfc8657.html
- [S-ct-scan] Scheitle et al., https://arxiv.org/abs/1809.08325; https://crt.sh/
- [S-br] CA/B Forum TLS Baseline Requirements §3.2.2.6, https://raw.githubusercontent.com/cabforum/servercert/main/docs/BR.md; Ballot 129, https://cabforum.org/2014/08/04/ballot-129-psl-in-br-11.1.3-passed/
- [S-le-psl] https://community.letsencrypt.org/t/what-happens-to-existing-wildcard-cert-when-domain-is-added-to-public-suffix-list/172552 (Let's Encrypt staff, 2022-02-23); https://community.letsencrypt.org/t/wildcard-certificates-and-public-suffix-list/100974
- [S-le-rl] https://letsencrypt.org/docs/rate-limits/
- [S-le-chal] https://letsencrypt.org/docs/challenge-types/
- [S-le-45] https://letsencrypt.org/2025/12/02/from-90-to-45.html
- [S-caddy-od] https://caddyserver.com/docs/automatic-https; https://caddyserver.com/docs/caddyfile/options
- [S-cf-saas-plans] https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/plans/
- [S-cf-saas-prevalidate] https://developers.cloudflare.com/cloudflare-for-platforms/cloudflare-for-saas/domain-support/hostname-validation/pre-validation/
- [S-azure-takeover] https://learn.microsoft.com/en-us/azure/security/fundamentals/subdomain-takeover
- [S-mdn-takeover] https://developer.mozilla.org/en-US/docs/Web/Security/Attacks/Subdomain_takeover
- [S-nginx-preread] https://nginx.org/en/docs/stream/ngx_stream_ssl_preread_module.html
- [S-tools] GitHub repositories of Caddy, caddy-l4, Traefik, nginx, HAProxy, Envoy, lego, acme.sh, Pomerium, oauth2-proxy, frp, sish, certmagic (licences and creation dates from api.github.com)
- [S-capurl] W3C TAG, Good Practices for Capability URLs, https://www.w3.org/TR/capability-urls/ (draft, 2014)
- [S-referrer] https://www.w3.org/TR/referrer-policy/
- [S-iap] https://docs.cloud.google.com/iap/docs/signed-headers-howto
- [S-cfaccess] https://developers.cloudflare.com/cloudflare-one/identity/authorization-cookie/validating-json/
- [S-pomerium] https://www.pomerium.com/docs/get-started/fundamentals/core/jwt-verification
- [B-sw] Service workers: https://developer.mozilla.org/en-US/docs/Web/API/Clients/claim; Firefox private browsing support since 139, https://bugzilla.mozilla.org/show_bug.cgi?id=1320796; WebKit's 7-day storage cap, https://webkit.org/blog/10218/full-third-party-cookie-blocking-and-more/; WebSockets are not intercepted (WPT `service-workers/service-worker/websocket.https.html`)
- [S-turn22] https://webrtchacks.com/usage-stats/ (callstats.io data, 2015-2016); [W-webrtc] the same source
- [S-webrtc-msg] RFC 8831 https://www.rfc-editor.org/rfc/rfc8831.html; RFC 8841 https://www.rfc-editor.org/rfc/rfc8841.html

**Products**

- [T-ngrok] https://ngrok.com/pricing; https://ngrok.com/docs/pricing-limits/free-plan-limits/; https://ngrok.com/docs/universal-gateway/tls-termination/; https://ngrok.com/docs/traffic-policy/actions/oauth/; https://ngrok.com/docs/errors/err_ngrok_6024/
- [T-ngrok-abuse] https://ngrok.com/blog/fighting-abuse-on-the-ngrok-platform (2022-06-21); https://ngrok.com/blog/how-ngrok-actively-combats-phishing-attacks (2023-02-28); https://ngrok.com/abuse
- [T-cloudflared] https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/; https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/routing-to-tunnel/dns/; https://www.cloudflare.com/plans/sase-zero-trust.md
- [T-trycf] https://developers.cloudflare.com/cloudflare-one/networks/connectors/cloudflare-tunnel/do-more-with-tunnels/trycloudflare/
- [T-funnel] https://tailscale.com/blog/introducing-tailscale-funnel (2022-11-17); https://tailscale.com/kb/1223/funnel
- [T-serve] https://tailscale.com/kb/1312/serve
- [T-devtunnels] https://learn.microsoft.com/en-us/azure/developer/dev-tunnels/security; https://learn.microsoft.com/en-us/azure/azure-resource-manager/management/azure-subscription-service-limits#dev-tunnels-limits; https://code.visualstudio.com/docs/debugtest/port-forwarding
- [T-codespaces] https://docs.github.com/en/codespaces/developing-in-a-codespace/forwarding-ports-in-your-codespace; https://docs.github.com/en/codespaces/reference/security-in-github-codespaces
- [T-ona] https://ona.com/docs/ona/integrations/ports
- [T-coder] https://coder.com/docs/admin/networking/port-forwarding
- [T-zrok] https://zrok.io/pricing/; https://netfoundry.io/docs/zrok/self-hosting/frontends/interstitial-page
- [T-lt] https://github.com/localtunnel/localtunnel (issues 366, 598: secondary)
- [T-pinggy] https://pinggy.io/; https://pinggy.io/docs/tls_tunnels/
- [T-lhr] https://localhost.run/; https://localhost.run/docs/faq
- [T-frp] https://github.com/fatedier/frp; https://raw.githubusercontent.com/fatedier/frp/dev/pkg/util/vhost/https.go
- [T-sish] https://github.com/antoniomika/sish; https://docs.ssi.sh/cli
- [T-inlets] https://inlets.dev/pricing/
- [T-pangolin] https://github.com/fosrl/pangolin
- [T-expose] https://expose.dev/
- [T-gradio] https://www.gradio.app/guides/sharing-your-app; https://github.com/huggingface/frp
- [T-streamlit] https://docs.streamlit.io/deploy/streamlit-community-cloud/share-your-app
- [T-vercel] https://vercel.com/docs/deployment-protection
- [T-netlify] https://docs.netlify.com/manage/security/secure-access-to-sites/password-protection/; https://www.netlify.com/pricing/
- [T-glitch] https://blog.glitch.com/post/changes-are-coming-to-glitch (2025-05-22)
- [T-render] https://render.com/pricing
- [T-peerproxy] https://nathanlee.info/thesis.pdf (2025)
- [T-p2p-misc] https://github.com/andrewmthomas87/web-p2p-tunnel; https://github.com/sinclairzx81/smoke
- [T-holesail] https://cdn.jsdelivr.net/npm/holesail@2.4.4/README.md

**Prices**

- [P-lightsail] https://aws.amazon.com/lightsail/pricing/
- [P-lightsail-faq] https://docs.aws.amazon.com/lightsail/latest/userguide/amazon-lightsail-faq-data-transfer-allowance.html
- [P-ec2] https://aws.amazon.com/ec2/pricing/on-demand/ (100 GB free; the $0.09 rate from https://builder.aws.com/content/3Jq0TTMWeD5JuwSCuR7symXaPy5/aws-data-transfer-cheat-sheet, secondary)
- [P-vpc] https://aws.amazon.com/vpc/pricing/
- [P-cloudfront] https://aws.amazon.com/cloudfront/pricing/pay-as-you-go/
- [P-cf-flat] https://aws.amazon.com/cloudfront/pricing/; https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/flat-rate-pricing-plan.html
- [P-cf-tunnel] https://blog.cloudflare.com/tunnel-for-everyone (2021-04-15)
- [P-cf-terms] https://blog.cloudflare.com/updated-tos/; https://www.cloudflare.com/service-specific-terms-application-services/
- [P-cf-turn] https://developers.cloudflare.com/realtime/turn/faq/
- [P-twilio] https://www.twilio.com/en-us/stun-turn/pricing
- [P-fly] https://docs.fly.io/about/pricing
- [P-hetzner] https://www.hetzner.com/cloud/regular-performance
- [P-do] https://www.digitalocean.com/pricing/droplets; https://docs.digitalocean.com/platform/billing/bandwidth/
- [P-ses] https://aws.amazon.com/ses/pricing/; [P-ses-enf] https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html

**Abuse and law** (flags, not legal advice)

- [L-proofpoint] https://www.proofpoint.com/us/blog/threat-insight/threat-actor-abuses-cloudflare-tunnels-deliver-rats (2024)
- [L-netskope] https://threatlabs.netskope.com/blog/2025/06/glitch-hosted-phishing-uses-telegram-fake-captchas-to-target-navy-federal-credit-union-customers
- [L-forescout] https://www.forescout.com/blog/revamped-phishing-techniques-how-telegram-and-front-end-hosting-platforms-scale-campaigns/ (2025-09-23)
- [L-cf-abuse] https://www.cloudflare.com/trust-hub/abuse-approach/; https://developers.cloudflare.com/fundamentals/reference/report-abuse/complaint-types/
- [L-gsb-review] https://support.google.com/webmasters/answer/9044101; https://developers.google.com/search/docs/advanced/security/safe-browsing-repeat-offenders
- [L-ngrok-fw] https://ngrok.com/docs/guides/running-behind-firewalls
- [L-shield] https://docs.aws.amazon.com/waf/latest/developerguide/ddos-overview.html (Shield Standard; its coverage of Lightsail is stated only in community answers)
- [L-dmca] https://www.copyright.gov/dmca-directory/faq.html; 37 CFR 201.38
- [L-2258a] 18 U.S.C. §2258A, https://www.law.cornell.edu/uscode/text/18/2258A
- [L-dsa] Regulation (EU) 2022/2065, https://eur-lex.europa.eu/legal-content/EN/TXT/?uri=CELEX:32022R2065 (read through a mirror; EUR-Lex returned empty pages)
- [L-osa] https://www.gov.uk/government/publications/online-safety-act-explainer/online-safety-act-explainer
- [L-sms] https://www.twilio.com/docs/glossary/what-is-sms-pumping-fraud

**Not established from primary sources:** Tailscale Funnel's bandwidth figure and the reason for it;
whether Codespaces shows visitors a warning page; ngrok's CNAME target and CA; whether a PSL listing
narrows a Safe Browsing listing; a current, large-scale figure for the share of WebRTC sessions that
need TURN (the 22 % is from 2015-2016); a median first-connection time for WebRTC; Lightsail's
coverage by Shield Standard (community answers only); memory footprints of Caddy and nginx on a
1 GB instance; the price of a `.page` or `.app` registration; PSL review times.
