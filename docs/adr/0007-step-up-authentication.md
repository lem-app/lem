# ADR-0007: Sign-in and re-authentication

- **Status:** **Accepted** 2026-11-28 by the owner, with every default: Q1 Google and GitHub at
  launch (Microsoft or any OIDC issuer by configuration); Q2 no email sign-in now; Q3 a 10-minute
  re-authentication window before approving or replacing a machine; Q4 sessions stay 7 days idle
  and 30 days absolute; and §6's three decisions (removal needs only a live session, a GitHub App
  rather than an OAuth App, GitHub marked email-trusted). Revision 4 (revision 3 with review 3's
  changes). The owner's direction replaced revision 2: no mandatory passkey, no operator setup
  codes; revision 2's passkey design is kept, compressed, in Appendix A. ADR-0002 and ADR-0006 are
  amended as §5 lists, by supersession marks in their text that point here.
- **Date:** 2026-11-28 (proposed and accepted)
- **Evidence marks:** **[V path:line]** read in this tree; **[Pn]** a primary source in Appendix B,
  read 2026-11-28; **[A]** assumed or not verified.

## 1. Context

ADR-0002 §4 requires step-up before approving an enrollment and replacing a machine, and fails
closed unless the provider returns a fresh `auth_time` [V `internal/cp/auth/auth.go:285-291`,
`idtoken.go:147-157`]. Google "does not support Google Account reauth requests" and sends
`auth_time` only to published, verified apps that ask for it [P15]. Microsoft documents
`prompt=login`, not `max_age`, and does not mark `auth_time` for personal accounts [P16, P17]. The
requirement cannot be met with the providers most users have. Revision 2 replaced it with a
Lem-held passkey that gated every session. The owner asked for the widely used practice instead:
several familiar sign-in buttons, the account's security delegated to the provider, and an
optional extra factor. Revision 2's bar came from ADR-0002 and its review, not from him.

## 2. What comparable products do

| Product | Sign-in methods | Own second factor | Re-asked before sensitive actions |
|---|---|---|---|
| Tailscale | Apple, Google, GitHub, Microsoft, Okta, OneLogin, any OIDC; passkeys. "There are no Tailscale passwords"; no email sign-up [P1] | None: "relies on your existing identity provider … including MFA" [P2] | SSH *check mode*: sign in again with the IdP, 12 h default [P4]. Adding a device is itself an IdP sign-in on that device, usually silent. Optional device approval by an admin [P3]; opt-in *Tailnet Lock*: a new node's key "requires a signature from a Tailnet Lock key" [P28] |
| ngrok | Email and password, GitHub, Google, enterprise SSO [P5] | TOTP, optional; admins can require it [P5] | None documented; sessions expire after an admin-set 8 h to 7 d [P5] |
| Cloudflare (dashboard, Zero Trust, Tunnel) | Dashboard: email and password, SSO, Apple, Google, GitHub [P6]. Access apps: any IdP, or an emailed one-time PIN, single use, 10 min [P29] | Optional security key, TOTP or email code, on top of social login [P6, P7] | Some operations need a password [P7, A]. Access apps may add Independent MFA [P8] |
| ZeroTier Central (**unverified**) | Email and password, Google, Microsoft, GitHub [A] | Own 2FA for password logins only [P9: a forum reply; A] | None found [A] |
| Coder (self-hosted) | Password (default), GitHub, any OIDC [P10] | None: "your responsibility to ensure the auth provider enforces MFA" [P10] | None documented |
| GitHub, Codespaces | Password, passkey, social login [P11; A for which providers] | 2FA mandatory for code contributors since 2023 [P12] | *Sudo mode*: passkey, security key, Mobile, TOTP, password, or an emailed code for social-login users; 2 h, renewed by each action [P11] |
| VS Code Remote Tunnels | GitHub or Microsoft; "the same GitHub or Microsoft account on each end" [P13] | None | None documented |
| NetBird | Google, Microsoft, GitHub, email and password (cloud); IdPs self-hosted [P14] | Optional TOTP, "primarily for users with email / password login" [P14] | None documented |
| Headscale | Any OIDC; filters on verified email, domain or group [P18] | None (the IdP) | None documented |

**Conclusion: the owner's premise holds.** Every product signs users in with several familiar
providers and delegates the account's security to them; an own factor, where one exists, is
optional and mainly protects password accounts. Re-authentication before sensitive actions is the
exception (GitHub's sudo mode, Tailscale's check mode). Nobody re-asks before adding a device *by
default*: Tailscale's device approval and Tailnet Lock are opt-in. "Email" among these products
means email and password, which Lem will not hold. Cloudflare Access offers an emailed one-time PIN
to app users, but none offers it for the product's own console.

## 3. Decision

### 3.1 Sign-in: several providers, no single required one

- **Providers:** Google and GitHub as the hosted alpha's defaults (Q1), and any OIDC issuer by
  configuration (Microsoft, a self-hoster's IdP). The CP already takes several issuers [V
  `internal/cp/config/config.go:120-121`] and starts a sign-in at `/auth/login?issuer=<slug>` [V
  `auth.go:301-310`]. The provider list (slug, display name) is spliced into `index.html` as the CP
  already splices configuration [V `internal/cp/serve/serve.go:151-158`]; the dashboard shows one
  button per entry. No new endpoint.
- **GitHub adapter.** GitHub is OAuth 2.0, not OIDC (no ID token, `nonce` or `iss`). An issuer gains
  `kind: "oidc" | "github"`. **A GitHub App, not an OAuth App** (decided here): it uses the same
  web flow and endpoints, with `state` and PKCE S256 [P30]; its user token "only has permissions
  that both the user and the app have", and the app requests only *Email addresses: read*, so the
  token cannot reach repositories whatever is asked; and expiring user tokens (8 h) are available
  [P30]. An OAuth App's tokens are "long-lived by default" [P19]. GitHub recommends Apps [P19]. The
  cost is the same code. The CP calls `GET /user` for the numeric `id`, login and name [A: field
  names not re-read] and `GET /user/emails` for the address marked primary and verified [P20], then
  **revokes the token** (`DELETE /applications/{client_id}/token`) [A]. Identity:
  `(iss = "https://github.com", sub = decimal id)`, stable across login renames. About 200 lines
  and tests [A]; whether sign-in needs the App installed is unverified [A].
- **Accounts are keyed by `(iss, sub)`** [V `internal/cp/store/migrations.go:46-56`]; email is
  display data refreshed at each sign-in [V `internal/cp/store/store.go:282`]. **No automatic
  linking by email**: Google and GitHub sign-ins with the same address are two accounts and two
  tenants. Linking by email would let whichever provider asserts an address take the account, and
  Cloudflare's email matching locks out a user who changes their GitHub primary email [P6].
  Explicit linking from a signed-in session is LATER.
- **Allowlist (ADR-0006 R-2), several providers.** The operator writes `allow <provider> <email>`,
  or `allow <provider> <iss> <sub>` copied from a refusal. An email entry matches only at an issuer
  marked `email_verified_trusted` **and** only when that issuer's claim says verified (Google
  `email_verified`; GitHub primary-and-verified), never at another provider. At the first match it
  is **bound** to the `(iss, sub)` by a conditional update (`WHERE bound_sub IS NULL`), so two
  concurrent first sign-ins bind once; later sign-ins match the `(iss, sub)` only. `admin
  disallow` and a fresh `allow` handle an account recreated with a new `sub`. Pitfalls:
  - Microsoft personal accounts carry no `email_verified` (ADR-0006 §7.1): `(iss, sub)` entries
    only. A single-tenant Entra issuer must **never** be marked trusted, because its `email` claim
    is tenant-controlled [P31]; the multi-tenant issuer is templated and fails Lem's exact `iss`
    check.
  - Google says the email "may not be unique to this account and could change over time" and to
    use `hd` for domain membership [P15]. A consumer account opened under a company address can
    assert it; since accounts never link, a wrong match admits someone only into their own empty
    tenant. An entry meant for a Workspace domain requires `hd`.
  - **GitHub is marked email-trusted** in the example config (decided here): an address stays
    "verified" at GitHub after its owner loses the mailbox, which also feeds engines'
    `--expect-account` matching (ADR-0002 note L2). Accepted for the alpha's known users.

### 3.2 Email sign-in: not now

A typed one-time code (not a link: corporate link scanners may open, and so spend, a single-use
link [A]) would be a third button. **Cost:** a sending subdomain of `lem.gg` with SPF, DKIM and
DMARC [P21]; SES out of its sandbox (verified recipients only, 200 a day; reviewed "within 96
hours" [P22]; $0.10 per 1,000 [P23]); bounce and complaint handling, which SES requires; a 6–8
digit code living 10 minutes with attempt and per-address send limits; an SMTP setting and a
deliverability burden for every self-hoster. **Size:** about 4–5 days plus DNS and SES lead time
[A]. **What it is:** Lem would authenticate the person itself, with the mailbox as credential and
recovery. That crosses PLAN's "no own IdP" line: not an IdP for others, but Lem's own
authenticator; NIST rules out email for out-of-band authentication [P24 §3.1.3.1]. **Recommendation:**
do not bend the line for the alpha, whose allowlisted users have Google or GitHub; revisit before
public sign-up if people without either ask (Q2). If built, an email account is
`(iss = "lem-email", sub = normalised address)`, separate under the no-linking rule.

### 3.3 Re-authentication for approving or replacing a machine ("sudo mode")

- **Rule.** Approval (new machine or replacement) needs the session's **last successful callback**
  (its sign-in, or a later step-up) to be less than N old (Q3: 10 minutes, as today). Otherwise the
  CP answers `reauth_required`, and the dashboard sends the user through `/auth/step-up`: a fresh
  round trip to the same issuer, bound to the same session, returning the same `(iss, sub)`, and
  rotating the cookie (these checks exist [V `auth.go:525-556`]).
- **`auth_time` is display and audit only.** A stale or absent `auth_time` neither blocks nor
  grants anything. An issuer that sends `auth_time` but ignores `max_age=0` (Microsoft with the
  optional claim) would otherwise never re-authenticate. The round trip proves the same thing
  whatever `auth_time` says: that the browser holding this cookie can complete a sign-in at that
  issuer for that identity now. OIDC issuers still get `max_age=0` [P25], so those that honour it
  (Keycloak-class) re-prompt; Google is assumed to ignore it rather than refuse it [A, checked by
  the first real sign-in]. GitHub documents only `prompt=select_account`, so its round trip is
  silent [P19]. ADR-0002 §4 claim check 6 and Q6 are dropped. A per-issuer `reauth_param` (for
  example `prompt=login` for Microsoft) can come later.
- **Removal is ungated** (decided here, a change from ADR-0002 §11's integration ruling): a live
  session suffices. No peer re-asks for it; it gives no foothold; containment should stay one click
  away. The cost is in §3.5.
- **What it stops:** a stolen Lem cookie without the provider's session: **yes**. Someone at an
  unlocked browser with a live provider session: **no** (silent SSO). A compromised provider
  account: **no**. A real-time phishing proxy, which relays the round trip: **no**. An infostealer
  that also took the provider's cookies: **no** [A: typical of infostealers]. This matches GitHub's
  sudo mode and Tailscale's check mode in kind, and exceeds the other products surveyed.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.2, §6.6, §8.2; [ADR-0011](0011-publishing-apps.md) §8.2):* the same rule gates every `share.grant`: confirming a share, a "Can type" invitation, publishing, and every change to a publication. A grantee connecting to a "Can type" terminal needs a sign-in or step-up within 12 hours (Tailscale's check mode). Visitor sign-in for a "specific people" publication reuses the Google and GitHub clients without creating a Lem user, and only an email-trusted issuer's verified email counts (§3.1).
*Withdrawn in part 2026-12-08 with ADR-0011:* the rule gates every `share.grant` for a share and the 12-hour rule for "Can type" stands; publishing, changes to a publication and visitor sign-in are not planned.

### 3.4 What Lem does itself

The account's security is **delegated to the provider's own MFA**, an accepted position. (The
sign-in page stated it until 2026-12, as "turn on two-step verification there"; the hosted
service's sign-in page now names its Terms and Privacy Policy instead.) What Lem controls:

- **The human check at enrollment** (ADR-0002 §6): the engine shows the approver, issuer and
  tenant and needs a local `yes`; the approval page shows hints, key fingerprint and start network.
  It protects an owner enrolling their own machine from a code thief. It is **not** a defence
  against someone holding the account: they run the engine, type `yes` and approve their own
  machine, or replace machine X.
- **Session lifetime:** today 7 days idle and 30 days absolute [V `config.go:54-55`], configurable.
  Kept for the alpha (Q4).
- **Sign out everywhere** (new): `POST /auth/logout-all` revokes every session of the user; their
  connections end within seconds (ADR-0002 N-27); the current tab then runs ADR-0003 §9.4's
  sign-out teardown, and other browsers get signaling close 4001.
- **Recent sign-ins** (new): `GET /v1/sessions` lists live sessions by their public `sd_`
  discriminator (never the `sid`, which permits carry), with sign-in time, provider, network
  (IPv4 /24 or IPv6 /48), a browser and OS summary, and "this session". Needs
  `sessions.created_network`. Per-session revoke is cut: the list plus sign-out everywhere is the
  containment.
- **A notice for every machine added or re-keyed** (new): a banner on every session for 14 days,
  "Machine X approved DATE from NETWORK" or "Machine X re-keyed DATE from NETWORK" (ADR-0002 App.
  B already says the owner is notified on every replacement), plus the machine list. There is no
  email channel. *Amended 2026-12-02 (N17):* the banner is one line ("Machine X approved DATE from
  NETWORK. Not you?", or "N machine changes: …") with **Review** (the sign-ins page) and
  **Dismiss**. Dismissing is an acknowledgement, as GitHub's and Google's new-sign-in alerts are:
  recorded on the CP per user (every device, survives cleared storage), through the newest notice
  shown (by its audit sequence number, so two machines confirmed in one second stay two) and never
  past the newest confirmation that exists; a machine added or re-keyed afterwards shows again.
  Open tabs re-read the notices on focus. The sign-ins page keeps the full list for 90 days,
  dismissed or not.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §8.3):* every new grant, a share or a publication, raises the same 14-day notice on every owner session ("*build* on *laptop* shared with Bob (can type) DATE from NETWORK. Not you?"), and sign out everywhere offers to stop the grants made in the last 14 days. There is still no email channel: a takedown notice is in-app too.
*Withdrawn in part 2026-12-08 with ADR-0011:* a grant is a share; there are no publications or publication takedowns.

### 3.5 Risk accepted, stated plainly

This design accepts more risk than revision 2. Whoever controls the user's Google or GitHub
account, or relays a sign-in through a real-time phishing proxy, gets a Lem session. That session
reaches a shell on every one of the user's machines [V `internal/cp/live/hub.go:211-213`] and,
after a silent round trip, can approve its own machine or replace machine X, so that the owner's
later terminals under X's name run on the attacker's host (ADR-0002 §11). The defences are the
provider's own MFA beforehand and, after the fact, the banner and the machine list; the enrollment
check does not help here. A stolen cookie alone can also remove every machine (denial of service,
§3.3). Every product surveyed accepts the same account risk: Tailscale, Coder, NetBird, Headscale,
VS Code tunnels and Codespaces have the same reach, and GitHub, Cloudflare and ngrok offer an extra
factor only as an option. Lem matches them, with somewhat more at approval time. The optional
passkey (Appendix A) is the upgrade path.

### 3.6 Passkeys: optional, later

A user can later turn on a passkey as a second factor; not in the alpha. The default has no
pending sessions, no setup codes and no operator handover.

## 4. Changes relative to trunk

- **Config:** issuers gain `kind` (`oidc` default, or `github`). The example lists Google and
  GitHub, both `email_verified_trusted`. The config documentation carries §3.1's Entra warning.
- **`internal/cp/auth`:** `StepUpFresh` uses the session's last callback time; the step-up callback
  no longer checks `auth_time`, and check 6 goes. New: the GitHub flow, `POST /auth/logout-all`,
  `GET /v1/sessions`. Removed: the step-up check in `revokeMachine` [V `internal/cp/live/api.go:346`].
- **Store:** one migration: `sessions.created_network` and `sessions.last_auth_at` (the callback
  time). R-2's allowlist table gains the provider and the bound `(iss, sub)`.
- **Serve:** the provider list spliced into `index.html`.
- **Dashboard:** provider buttons (the two-step hint, since removed); a Sessions list with "Sign out
  everywhere"; the added/re-keyed banner. `MachineView` drops its step-up.
- **Harness:** a fake GitHub beside `e2e/fakeoidc`; specs sign in through both fakes.

**Implementer notes** (from review 3):

- GitHub token: revoked right after `/user/emails`; G-02 asserts it is dead at the fake.
- GitHub has no ID token, so ADR-0002 §4's claim checks and N-01 apply to OIDC issuers only. The
  GitHub controls are `state` bound to the preauth cookie, PKCE S256, the per-issuer callback path,
  and Lem's own code exchange with the client secret; no discovery call is made.
- Endpoint overrides for the `github` kind are accepted only with an explicit non-`github.com`
  issuer (for example `https://github.fake` in the harness), so that no production config can point
  `github.com`'s identity at other endpoints.
- The GitHub step-up rotates the cookie exactly as the OIDC one does (L8); tested for both kinds.
- Email entries match only at trusted issuers, never at Entra; the binding is a conditional
  update; `disallow` plus `allow` re-binds.
- The sessions list uses the `sd_` discriminator, never the `sid`.

### 4.1 Tests (each fails without its control; `SECURE:` in Go, `[secure]` in Playwright)

| ID | Attack, expected result | Control |
|---|---|---|
| R-01 | Approve or replace with a last callback older than N → `reauth_required`; inside N → allowed | Freshness window |
| R-02 | Step-up returning another `(iss, sub)`, or completing for another session → refused, and the session is not refreshed (today's N-05) | Same identity, same session |
| R-03 | A step-up callback with a stale or absent `auth_time` refreshes the session; its cookie value changes, for the OIDC and the GitHub kind | Callback time is freshness; rotation |
| G-01 | GitHub callback with a wrong or reused `state`, or on the Google slug → refused. The authorize URL carries `code_challenge_method=S256` and the token request the verifier. No primary verified email → `email_verified` false, no email entry matches | Flow binding; PKCE sent; verified-email rule |
| G-02 | The same GitHub `id` with a new login and a new primary email → the same user. The token is revoked at the fake and absent from the database and logs. A `github` issuer with endpoint overrides and `iss = https://github.com` → startup refused | `sub` is the id; token revoked; override rule |
| A-01 | `allow github alice@x` does not admit a Google account asserting `alice@x`; an email entry at an issuer not marked trusted matches nothing; after binding, a GitHub primary-email change still signs in and a new account given the old address is refused; two concurrent first sign-ins bind once | Per-provider, trusted-issuer entries; conditional binding |
| A-02 | Google and GitHub sign-ins with the same verified email → two users, two tenants (regression guard) | No linking by email |
| S-01 | `logout-all` → every session of the user revoked and its connections closed within 5 s; another user's untouched | Sign out everywhere |
| B-01 | An approval and a replacement each raise the banner on another live session of the owner | Notice |
| B-02 | After the banner is dismissed, a machine added later raises it again, one confirmed in the same second included; an acknowledgement naming a future seq hides nothing added after it; another user's acknowledgement hides nothing | Acknowledgement by audit seq, bounded by the tenant's newest confirmation, per user (N17) |

### 4.2 Size

About 7 working days for one implementer [A]: GitHub adapter and its fake, 2; re-auth relaxation,
1; provider buttons, half a day; sessions list, sign-out everywhere and banner, 1.5; allowlist
binding, half a day if R-2 is not yet built (otherwise part of R-2); review, 1. The minimum to
unblock an alpha with Google alone is the re-auth relaxation: about 1 day.

## 5. Superseded text (cross-references for the coordinator)

- **ADR-0002:** §2 item 1, §4's sequence diagram, claim checks and N-01 read "OIDC issuers"; the
  GitHub kind has its own controls (§4). §4 "Providers": plus GitHub. §4 claim check 6: dropped. §4
  "Step-up": by §3.3 (callback-time freshness). §11: replacement as §3.3; removal needs a live
  session. Q1 "GitHub is not OIDC and is excluded": superseded. Q3: the window stays (Q3 here). Q6:
  dropped. N-05: becomes R-02 and R-03. Note L2: GitHub may be email-trusted, with §3.1's caveat.
  Note L8: "a session whose provider never sent `auth_time` is never fresh (Q6)" is void; its
  rotation rule stays. Notes N.10: "step-up is checked before the machine is looked at" and
  `TestMachineRevokeChecks`'s step-up case go with ungated removal.
- **`docs/protocol/messages.md`:** `machine.revoke.request` loses "step-up"; `me.response`'s
  `step_up_fresh` stays.
- **ADR-0006:** §2 item 8, §7.1's step-up rows and "the measurement", step 3a and R-3: void. §7.1
  "These are not registered: GitHub, which is not OIDC": superseded. §7.2 (R-2): entries per
  provider at trusted issuers, bound at first match. §8.1: a self-hoster's IdP no longer needs
  `auth_time`; "fixed in code: … the step-up window" is unchanged. §12 "Q1 against Q6": resolved.
  Q2: becomes Q1 here.
- **ADR-0003 notes:** `/auth/step-up` stays. **Code:** the probe's `StepUp` [V
  `e2e/probe/browser.go:172-173`] keeps working.

Applied 2026-11-28 at acceptance: each passage listed above carries a mark "*Superseded by ADR-0007
…*" in place; the superseded text itself is kept.

## 6. Owner questions

Decided in the text, without a question: removal ungated (§3.3), a GitHub App rather than an OAuth
App (§3.1), GitHub marked email-trusted (§3.1). Each can be reversed on request.

1. **Which providers at launch?** *Default:* Google and GitHub, with Microsoft addable by config.
   *Otherwise:* Google only, which saves the GitHub adapter (about 2 days) and leaves users without
   a Google account out.
2. **Email sign-in now, or before public sign-up?** *Default:* not now; decide before public
   sign-up, by whether people without Google or GitHub ask for it. *Otherwise:* now, which costs
   about 4–5 days, a sending domain on `lem.gg`, SES production access and SMTP for self-hosters,
   and makes Lem an authenticator in its own right.
3. **Re-authentication window N for approving or replacing a machine?** *Default:* 10 minutes.
   *Otherwise:* GitHub's 2 hours, which means fewer round trips and a longer window for a stolen
   cookie; or none, which drops §3.3 and matches most peers.
4. **Session lifetime: keep 7 days idle and 30 days absolute?** *Default:* yes. *Otherwise:*
   shorter (for example 1 day idle, 14 days absolute; NIST AAL2's overall timeout "SHOULD be no
   more than 24 hours" [P24 §2.2.3]), which means more sign-ins and a shorter life for a stolen
   cookie, which reaches shells.

## 7. Implementation notes (branch `feat/sign-in`, 2026-11-28)

Choices made where the text above is silent, and what was checked.

- **N1. Migration 4** adds `sessions.last_auth_at`, `created_network` and `created_agent`.
  Existing sessions get `last_auth_at = created_at`, their sign-in time: never later than their
  true last callback, so no session becomes fresher than it was. The column's default, 0, is never
  fresh. `created_agent` is added beside §3.4's `created_network`: the browser and OS summary
  cannot be computed later for another session. It holds a name from a fixed vocabulary
  (`auth.AgentSummary`), never the `User-Agent`. Both are `''` for sessions made before the step.
- **N2. Freshness** is `0 ≤ now − last_auth_at ≤ 10 min` on the CP's own clock, with no leeway.
  `auth_time` is still parsed when present (a malformed one is refused, as any malformed
  NumericDate), stored on the session, and summarised in the `session.step_up` audit event's
  reason: `auth_time.fresh`, `auth_time.stale` or `auth_time.absent`. That reason is how an
  operator sees an issuer that ignores `max_age=0`.
- **N3. Removal** lost its step-up check; the hub's `SetStepUp` hook went with it. The dashboard's
  removal page and `e2e/tests/specs/revoke.spec.ts` lost their step-up branch.

- **N4. GitHub App: the two [A]s of §3.1, checked in GitHub's documentation (2026-11-28).**
  Installation is not needed: "An app does not need to be installed in order for a user to
  authorize the app", and account permissions such as *Email addresses* are granted when the user
  authorizes ([P32]). Revocation works: `DELETE /applications/{client_id}/token` (basic auth with
  the client ID and secret, `{"access_token"}` in the body, 204) serves "both types of OAuth
  tokens", the OAuth App's `gho_` and the GitHub App's `ghu_` ([P33]). So the GitHub App stays;
  no fallback to an OAuth App. Also read there: PKCE S256 only ("the `plain` code challenge
  method is not supported", a 43-character challenge), the `redirect_uri` must match a
  registered callback URL, user tokens expire after 8 hours, and `GET /user` returns `id`
  (int64), `login` and `name` (nullable) ([P30], [P34]).
- **N5. The GitHub adapter** (`internal/cp/auth/github.go`). The authorization request carries
  `client_id`, `redirect_uri`, `state` and the S256 challenge; no scope (a GitHub App's
  permissions are the app's), no nonce, no `max_age`, no `prompt`. The code exchange is
  `golang.org/x/oauth2`'s, with the verifier and the client secret in the body. `sub` is the
  decimal `id`, `name` falls back to the `login`, the email is the address marked `primary`, with
  `verified` as GitHub says. If `/user` or `/user/emails` fails, the sign-in fails
  (`github.user`, `github.emails`: an app without *Email addresses: read* is a configuration
  error). The token is revoked in a `defer`, so it is revoked whether the sign-in succeeds or not;
  a failed revocation is logged at Warn without the token, and the sign-in still completes (the
  token would expire in 8 hours). The issuer of github.com sign-ins is `https://github.com`.
- **N6. Endpoint overrides** (`issuers[].endpoints.{authorize,token,api}`) are refused for an
  OIDC issuer and for a github issuer at `https://github.com`, and required (all three, https) for
  a github issuer at any other URL: a fake in the tests, or a GitHub Enterprise Server. Even
  without that check, `Issuer.GitHub()` returns github.com's own endpoints for that issuer URL.
- **N7. Sign out everywhere** (`POST /auth/logout-all`, `auth.logout_all.request`, empty body)
  is a cookie route: a live session and the exact `Origin`. It revokes every unrevoked session of
  the user in one transaction (audit reason `sign_out_everywhere`), then calls the revocation
  listener for each, which revokes their permits on the hosts and closes their signaling sockets
  with 4001. It sends no `Set-Cookie`, as a bound logout does not (ADR-0003 §9.4): the cookie it
  carried is revoked and inert, and a clearing header could end a sign-in this browser made
  meanwhile. The dashboard then runs its ordinary sign-out, whose bound logout finds the session
  revoked and answers 204. The button is on the sign-ins page only, behind a confirmation.
- **N8. Recent sign-ins** (`GET /v1/sessions`, `session.list.response`): live sessions, newest
  first, at most 100, each by `session_id` (the `sd_` discriminator), `signed_in_at`, `network`
  and `agent` (both omitted when unknown) and `current`; `provider` (the issuer's display name) is
  given once for the list, since every session of a user is at one issuer.
- **N9. The banner's data** is a new optional `notices` member of `me.response`, not an endpoint:
  the dashboard reads `me.response` on every load, so every session shows it without another
  request. A notice is a `machine.enrolled` audit event of the tenant in the last 14 days (newest
  first, at most 20), `rekeyed` when the same enrollment also recorded `machine.key_replaced`,
  with the machine's current alias, the confirmation time, and the network of the request that
  approved it (`enrollment.approved`'s client address as a /24 or /48). An approval that was never
  confirmed added nothing and shows nothing. The banner cannot be dismissed (§3.4 does not ask
  for it). *Superseded by N17: it can.* The harness checks an added machine end to end; a replacement only in Go
  (`TestB01MachineNotices`), since the harness never replaces a machine.
- **N10. The allowlist binding (§3.1, A-01) is not built.** ADR-0006 R-2, the sign-up allowlist it
  amends, is not on trunk, and this branch does not build R-2. `email_verified_trusted` stays a
  per-issuer configuration field, set on Google and GitHub in the example, ready for it. A-01 is
  R-2's test. *Built with R-2 on 2026-11-28 (branch `feat/signup-allowlist`): ADR-0006 §15, notes
  R2.2-R2.3; A-01 is `TestA01AllowlistBinding` in `internal/cp/admin`.*
- **N11. Review 2's session-state notes** (store-layer refusal of a not fully authenticated session,
  the routing registry) need a session state, which this design does not have; they apply again
  if the optional passkey (Appendix A) is built. Its rotation rule holds: every step-up, of either
  kind, rotates the cookie in the step-up's own transaction.

Changes after code review 1 (`sign-in-1.md`):

- **N12. Issuer URLs are canonicalised at load** (`config.CanonicalIssuerURL`): the host in lower
  case without a trailing dot or `:443`, the path kept for an OIDC issuer (its `iss` is compared
  exactly), an empty or `/` path dropped for a github issuer; `Validate` refuses a non-canonical
  value however the configuration was built. An issuer on `github.com` or any host below it must
  be exactly `https://github.com`, kind `github`, with no overrides: `https://github.com/`,
  `https://GitHub.com` and `:443` load as `https://github.com`; `www.github.com`,
  `api.github.com`, a path, or an OIDC issuer there are refused (S1).
- **N13. Provider calls are bounded** (`internal/cp/auth/client.go`): one client for discovery,
  keys, both kinds' code exchange, GitHub's API and revocation, with a 15 s deadline (the
  response headers and the whole call) and a 1 MiB cap on any answer (S3).
- **N14. Sanitising** of provider text is done once, for both kinds; an email that it changes is
  stored unverified (S5).
- **N15. The re-authentication window is configurable downward only:** `session.reauth_window`,
  1 minute to 10 minutes, default 10 (Q3). It cannot be lengthened, so ADR-0006 §8.1's "fixed in
  code" still bounds it. The harness sets 1 minute, so the revoke spec's stale-session wait is
  at most about a minute in a narrowed run; R-01 tests the 10-minute default with an injected
  clock.
- **N16.** At most 16 issuers (the dashboard's limit, now also the CP's). The notices query reads
  through a new index, `audit_events (tenant_id, type, at)` (migration 5), so `/v1/me` reads the
  14-day window only. Replacing a machine from the dashboard sends `replaces_machine_id` without
  `alias` (the contract takes one or the other; trunk sent both and was refused) and shows the
  name the machine keeps.

Changes after the alpha (2026-12-02):

- **N17. The banner can be dismissed.** A banner that cannot be dismissed sat on every page for
  14 days, above the terminal workspace too, and a permanent warning is soon ignored. It is now
  one line with **Review** and **Dismiss**.
  - **The cursor.** Each notice carries `seq`, the `audit_events.id` of its `machine.enrolled`
    event (AUTOINCREMENT, so it only grows). Times are whole seconds, so a time could not tell
    two confirmations in one second apart: dismissing a banner that showed the first would have
    hidden the second. Dismiss sends `POST /v1/notices/ack` (`notice.ack.request`, `{seq}`: the
    newest notice shown), a cookie route with a live session and the exact `Origin`, as
    `logout-all`. In one transaction the CP bounds `seq` by the tenant's newest
    `machine.enrolled` id at that moment (so a huge `seq` cannot cover confirmations that did not
    exist yet), stores it in `users.notices_seen_id` (migration 8) only if it moves forward, and
    records `user.notices_acknowledged`. `me.response`'s `notices` are the 14-day window's
    confirmations with a greater `seq`: anything added or re-keyed after the acknowledgement, in
    the same second included, brings the banner back. Per user, not per browser: it holds on
    every device and survives cleared storage.
  - **Truncation.** `notices` are at most the newest 20; `notices_more` says there were more, and
    the banner reads "20+ machine changes: ..., and more". Dismissing acknowledges through the
    newest returned, which also covers the older ones not returned: the banner said there were
    more, and the sign-ins page lists them. It never covers anything newer than what was
    returned. The history is likewise the newest 50, with `machine_changes_more`.
  - **Other tabs.** The banner re-reads `GET /v1/me` when its tab becomes visible or gains focus,
    at most every 30 s, so a dismissal in another tab, or a machine added meanwhile, shows without
    a reload.
  - **The record stays:** `session.list.response` gains `machine_changes`, every confirmation in
    the last 90 days (at most 50), dismissed or not, shown on the sign-ins page with the "Not
    you?" advice; the machine list is unchanged.
  - **Accepted:** whoever holds the session can dismiss the banner too, so an attacker who adds a
    machine can hide its banner from the owner. The banner is a prompt, not the record; the
    sign-ins page and the machine list are, and neither can be dismissed.
  - Tested by B-02 (`TestB02NoticeAck`, `TestNoticesTruncated`; each `SECURE:` assertion fails
    with its control removed). In the harness, `revoke.spec.ts` dismisses the banner, reloads,
    and the re-enrolled machine brings it back.

---

## Appendix A. Optional passkey (revision 2, compressed; not built)

**What it would add.** A user who turns it on registers a WebAuthn passkey (user verification
required). From then on a new session stays pending until one assertion, and approvals need their
own assertion bound to the action, which closes provider-account compromise and phishing proxies
for that user. Turning it on needs a fresh re-auth (§3.3); first use is trusted by the user's own
choice. Losing every passkey means an operator reset.

**Verifier on the Go standard library** (ES256 and RS256; no CBOR, no WebAuthn library), fed by
the browser's `getPublicKey()` (SPKI DER [P26]), `getPublicKeyAlgorithm()` and
`getAuthenticatorData()`: `clientDataJSON` has the expected `type`, a stored challenge, `origin`
equal to `public_origin`, `crossOrigin` false and no `topOrigin`; `authenticatorData` bytes 0–31
are SHA-256 of the RP ID, UP and UV are set, the counter is at 33–36, and at registration the
credential ID (length at 53–54) equals `rawId`; the signature over `authenticatorData ‖
SHA-256(clientDataJSON)` verifies with `ecdsa.VerifyASN1` or `rsa.VerifyPKCS1v15`.

**Review-1 findings any implementation must honour:** gate the session, not only actions (M1);
re-check registration preconditions inside the inserting transaction (M3); attestation `none`
proves nothing about the authenticator, so the gate is the ceremony that turns it on (M5); consume
challenges first, atomically, and test the concurrent case (M6); a restore re-applies passkey
resets made after the snapshot (M7); RP ID is the dashboard host, refusing a host that is the
origin suffix or its parent, or an IP literal (S1); `/.well-known/webauthn` answers 404 (S2);
challenges keyed by hash, a few per session (S4); a domain-tagged binding and
`excludeCredentials` (S5); some password-manager extensions assert UV from an unlocked vault (S7,
[P27]). Tailscale's Tailnet Lock [P28] is the nearest peer analogue.

## Appendix B. Sources (read 2026-11-28)

| Ref | Source |
|---|---|
| P1 | Tailscale, identity providers — https://tailscale.com/kb/1013/sso-providers |
| P2 | Tailscale, MFA — https://tailscale.com/kb/1075/multifactor-auth |
| P3 | Tailscale, device approval — https://tailscale.com/kb/1099/device-approval |
| P4 | Tailscale SSH, check mode — https://tailscale.com/kb/1193/tailscale-ssh |
| P5 | ngrok, users and authentication — https://ngrok.com/docs/iam/users |
| P6 | Cloudflare, log in — https://developers.cloudflare.com/fundamentals/user-profiles/login/ |
| P7 | Cloudflare, 2FA (via search excerpt) — https://developers.cloudflare.com/fundamentals/user-profiles/2fa/ |
| P8 | Cloudflare Access, Independent MFA — https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/ |
| P9 | ZeroTier forum (not official) — https://discuss.zerotier.com/t/after-setup-2fa-how-to-check-if-its-working-or-not/13226 |
| P10 | Coder, users and authentication — https://coder.com/docs/admin/users |
| P11 | GitHub, sudo mode — https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode |
| P12 | GitHub, mandatory 2FA — https://docs.github.com/en/authentication/securing-your-account-with-two-factor-authentication-2fa/about-mandatory-two-factor-authentication |
| P13 | VS Code Remote Tunnels — https://code.visualstudio.com/docs/remote/tunnels |
| P14 | NetBird, MFA — https://docs.netbird.io/manage/settings/multi-factor-authentication ; SSO — https://docs.netbird.io/manage/team/single-sign-on |
| P15 | Google, security bundle — https://developers.google.com/identity/siwg/security-bundle ; OIDC — https://developers.google.com/identity/openid-connect/openid-connect |
| P16 | Microsoft, OIDC — https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc |
| P17 | Microsoft, optional claims — https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference |
| P18 | Headscale, OIDC — https://headscale.net/stable/ref/oidc/ |
| P19 | GitHub, authorizing OAuth apps — https://docs.github.com/en/apps/oauth-apps/building-oauth-apps/authorizing-oauth-apps |
| P20 | GitHub REST, emails — https://docs.github.com/en/rest/users/emails |
| P21 | Google, email sender guidelines — https://support.google.com/a/answer/81126 |
| P22 | Amazon SES, leaving the sandbox — https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html |
| P23 | Amazon SES pricing — https://aws.amazon.com/ses/pricing/ |
| P24 | NIST SP 800-63B-4 — https://pages.nist.gov/800-63-4/sp800-63b.html |
| P25 | OpenID Connect Core 1.0 §3.1.2.1 — https://openid.net/specs/openid-connect-core-1_0.html |
| P26 | MDN, `getPublicKey()` — https://developer.mozilla.org/en-US/docs/Web/API/AuthenticatorAttestationResponse/getPublicKey |
| P27 | Bitwarden community, passkey UV — https://community.bitwarden.com/t/standards-compliant-passkey-user-verification/93163 |
| P28 | Tailscale, Tailnet Lock — https://tailscale.com/kb/1226/tailnet-lock |
| P29 | Cloudflare Access, one-time PIN — https://developers.cloudflare.com/cloudflare-one/integrations/identity-providers/one-time-pin/ |
| P30 | GitHub, user access tokens for a GitHub App — https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/generating-a-user-access-token-for-a-github-app |
| P31 | Microsoft, migrate off email claims for authorization (via review 3) — https://learn.microsoft.com/en-us/entra/identity-platform/migrate-off-email-claim-authorization |
| P32 | GitHub, authenticating with a GitHub App on behalf of a user — https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-with-a-github-app-on-behalf-of-a-user ; choosing permissions — https://docs.github.com/en/apps/creating-github-apps/registering-a-github-app/choosing-permissions-for-a-github-app |
| P33 | GitHub REST, OAuth authorizations ("Delete an app token") — https://docs.github.com/en/rest/apps/oauth-applications |
| P34 | GitHub REST, users ("Get the authenticated user") — https://docs.github.com/en/rest/users/users |
