# ADR-0007: Sign-in and re-authentication

- **Status:** Proposed, revision 3. The owner's direction replaces revision 2: no mandatory
  passkey, no operator setup codes. Revision 2's passkey design is kept, compressed, in Appendix A.
  Amends ADR-0002 §4, §11, Q1, Q3, Q6 and notes L8; amends ADR-0006 §7, §7.2 (R-2), §8.1, Q2, R-3
  and step 3a. Neither ADR is edited here; §5 lists the cross-references.
- **Date:** 2026-11-28
- **Evidence marks:** **[V path:line]** read in this tree; **[Pn]** a primary source in Appendix B,
  read 2026-11-28; **[A]** assumed or not verified.

## 1. Context

ADR-0002 §4 requires step-up before approving an enrollment and replacing a machine, and fails
closed unless the provider returns a fresh `auth_time` [V `internal/cp/auth/auth.go:285-291`,
`idtoken.go:147-157`]. Google "does not support Google Account reauth requests" and sends
`auth_time` only to published, verified apps that ask for it [P15]; Microsoft documents
`prompt=login` but not `max_age`, and does not mark `auth_time` for personal accounts [P16, P17].
So the requirement is unmeetable with the providers most users have. Revision 2 replaced it with
a Lem-held passkey that gated every session. The owner asked for the widely used practice instead:
several familiar sign-in buttons, the account's security delegated to the provider, and an
optional extra factor. Revision 2's bar came from ADR-0002 and from its own review, not from him.

## 2. What comparable products do

| Product | Sign-in methods | Own second factor | Re-asked before sensitive actions |
|---|---|---|---|
| Tailscale | Apple, Google, GitHub, Microsoft, Okta, OneLogin, any OIDC; passkeys. "There are no Tailscale passwords"; no email sign-up [P1] | None: "relies on your existing identity provider … including MFA" [P2] | Tailscale SSH *check mode*: sign in again with the IdP, 12 h default [P4]. Device approval: optional, by an admin, no re-auth [P3] |
| ngrok | Email and password, GitHub, Google, enterprise SSO [P5] | TOTP, optional; admins can require it [P5] | None documented; sessions expire after an admin-set 8 h to 7 d [P5] |
| Cloudflare (dashboard, Zero Trust, Tunnel) | Email and password, SSO, Apple, Google, GitHub [P6] | Optional security key, TOTP or email code, applied on top of social login [P6, P7] | Some operations require setting a password [P7, A]. Access apps may add Independent MFA [P8] |
| ZeroTier Central | Email and password, Google, Microsoft, GitHub [A] | Own 2FA for password logins only; social logins rely on the provider's [P9, a forum reply: A] | None found [A] |
| Coder (self-hosted) | Password (default), GitHub, any OIDC [P10] | None: "your responsibility to ensure the auth provider enforces MFA" [P10] | None documented |
| GitHub, Codespaces | Password, passkey, social login [P11, A for which providers] | 2FA mandatory for code contributors since 2023 [P12] | *Sudo mode*: passkey, security key, Mobile, TOTP, password, or an emailed code for social-login users; 2 h, renewed by each action [P11] |
| VS Code Remote Tunnels | GitHub or Microsoft; "the same GitHub or Microsoft account on each end" [P13] | None | None documented |
| NetBird | Google, Microsoft, GitHub, email and password (cloud); IdPs when self-hosted [P14] | Optional TOTP, "primarily for users with email / password login"; SSO users rely on the provider [P14] | None documented |
| Headscale | Any OIDC; filters on verified email, domain or group [P18] | None (the IdP) | None documented |

**Conclusion: the owner's premise holds.**

- Every product signs users in with several familiar providers, and every one delegates the
  account's security to the provider. An own factor, where it exists (ngrok, Cloudflare, NetBird,
  ZeroTier), is optional and mainly protects password accounts.
- Re-authentication before sensitive actions is the exception. Only GitHub (sudo mode) and
  Tailscale SSH (check mode) do it, and both re-ask whatever the account already uses.
- Nobody re-asks before adding or removing a device. Tailscale's device approval is an admin
  approving, not a re-authentication.
- "Email" among these peers means email and password, which Lem will not hold. No product here
  offers magic links or codes as sign-in.

## 3. Decision

### 3.1 Sign-in: several providers, no single required one

- **Providers.** Google and GitHub are the hosted alpha's defaults (Q1). Any OIDC issuer can be
  added by configuration: Microsoft, or a self-hoster's own IdP. The CP already takes several
  issuers [V `internal/cp/config/config.go:120-121`] and already starts a sign-in at
  `/auth/login?issuer=<slug>` [V `auth.go:301-310`]. The dashboard shows one button per configured
  issuer, from a new public `GET /auth/providers` (slug and display name).
- **GitHub adapter.** GitHub is OAuth 2.0, not OIDC: there is no ID token, `nonce` or `iss`. An
  issuer entry gains `kind: "oidc" | "github"`.
  - The `github` kind uses the web flow with `state` and PKCE S256, which GitHub supports [P19],
    and scope `user:email`.
  - It exchanges the code, calls `GET /user` for the numeric `id`, login and name [A: field names
    not re-read], and `GET /user/emails` for the address marked primary and verified [P20]. Then it
    **discards the token**.
  - The stored identity is `(iss = "https://github.com", sub = decimal id)`. The id is stable
    across login renames; the email is display and allowlist data only.
  - `email_verified` is true only for the primary, verified address, and only if the operator
    marks the issuer `email_verified_trusted` (ADR-0002 note L2).
  - The per-issuer callback path already prevents mix-up; GitHub sends no RFC 9207 `iss`.
  - Size: about 200 lines and their tests [A]. A GitHub App would do equally well; an OAuth app is
    simpler, though GitHub suggests Apps for new work [P19].
- **Accounts are keyed by `(iss, sub)`** [V `internal/cp/store/migrations.go:46-56`].
  - **No automatic linking by email.** Google and GitHub sign-ins with the same address are two
    accounts with two tenants. Linking by email would let whichever provider asserts an address
    take over the account. Cloudflare's email matching shows the trouble: changing the GitHub
    primary email locks the user out [P6].
  - Linking two identities explicitly from a signed-in session is LATER.
- **Allowlist (ADR-0006 R-2), several providers.**
  - The operator writes what they know: `allow <provider> <verified email>`, or
    `allow <provider> <iss> <sub>` copied from a refusal.
  - An email entry matches only that provider's verified email (Google `email_verified`, GitHub
    primary-and-verified), never another provider's. At the first match it is **bound** to the
    `(iss, sub)` and stored that way, so a later email change neither locks the user out nor admits
    whoever takes the address.
  - Pitfalls: Microsoft personal accounts carry no `email_verified` (ADR-0006 §7.1), so they need
    `(iss, sub)` entries. A Google address may be a Workspace account or a consumer account under a
    non-Gmail address; the entry trusts Google's `email_verified` either way. A GitHub user's
    primary address is whatever they set it to.

### 3.2 Email sign-in: not now

A typed one-time code (not a link) would be a third button.

- **Cost.** A sending subdomain of `lem.gg` with SPF, DKIM and DMARC [P21]. SES out of its sandbox,
  which allows verified recipients only and 200 messages a day, with review "within 96 hours"
  [P22]; sending costs $0.10 per 1,000 [P23]. Bounce and complaint handling, which SES requires. A
  code of 6–8 digits that lives 10 minutes, with attempt and per-address send limits against mail
  bombing. An SMTP setting and a deliverability burden for every self-hoster.
- **Why a code rather than a link.** Corporate link scanners may open, and so spend, a single-use
  link [A].
- **Size:** about 4–5 days of code plus the DNS and SES lead time [A].
- **What it is.** Lem would authenticate the person itself, with the mailbox as the credential and
  the recovery path. That crosses PLAN's "no own IdP" line: not an IdP for others, but Lem's own
  authenticator. NIST also rules out email for out-of-band authentication [P24 §3.1.3.1].
- **Recommendation.** Do not bend the line for the alpha: its allowlisted users all have Google or
  GitHub. Revisit before public sign-up, if people without either ask (Q2). If built, an email
  account is `(iss = "lem-email", sub = normalised address)`, a separate account under the
  no-linking rule.

### 3.3 Re-authentication for approving or replacing a machine ("sudo mode")

- **Trigger.** Approval (a new machine or a replacement) needs the session's last authentication
  to be less than N old (Q3: 10 minutes, as today).
- **What counts as an authentication.** The session records `auth_time` as the provider's value
  when present, **else the time of the CP's own callback**. Today a missing `auth_time` means
  never fresh [V `auth.go:285-291`].
- **Otherwise** the CP answers `reauth_required` and the dashboard sends the user through
  `/auth/step-up`. That is a fresh round trip to the same issuer, bound to the same session, which
  must return the same `(iss, sub)`. These checks exist today [V `auth.go:525-556`].
- **Best effort at the provider.** OIDC issuers get `max_age=0` [P25]; Google is assumed to ignore it rather than refuse it [A, tested by the first real sign-in]. If the ID token carries
  `auth_time`, it must be within N: a provider that reports a stale authentication is believed. If
  `auth_time` is absent, the round trip itself counts. GitHub gets a plain round trip. ADR-0002 §4
  claim check 6 (`auth_time` required when `max_age` is sent) and Q6 (fail closed) are
  **dropped**.
- **Removal needs a live session only.** No peer re-asks for it. Removing a machine destroys but
  gives no foothold, and containment should stay one click away.
- **What it stops:**
  - a stolen Lem cookie without the provider's session: **yes**;
  - someone at an unlocked browser with a live provider session: **no**, because the IdP's single
    sign-on answers silently;
  - a compromised provider account: **no**;
  - a real-time phishing proxy, which relays the round trip: **no**;
  - an infostealer that took the provider's cookies too: **no** [A: typical of infostealers].

  This matches GitHub's sudo mode and Tailscale's check mode in kind. It exceeds every other
  product surveyed, which re-ask nothing before adding a device.

### 3.4 What Lem does itself

The account's security is **delegated to the provider's own MFA**. That is an accepted position,
stated on the sign-in page ("Turn on two-step verification at Google or GitHub"). What matters
more for this product, and what Lem controls:

- **The human check at enrollment** (ADR-0002 §6). The agent shows the approver, issuer and
  tenant, and needs a local `yes`. The approval page shows the hints, the key fingerprint and the
  start network. A stolen account cannot silently take a machine the owner is enrolling.
- **Session lifetime.** Today 7 days idle and 30 days absolute [V `config.go:54-55`],
  configurable. Peers range from ngrok's 8 hours to 7 days [P5]. Keep them for the alpha (Q4),
  because a session cookie reaches shells.
- **Sign out everywhere** (new): `POST /auth/logout-all` revokes every session of the user. Their
  connections end through the existing revocation path within seconds (ADR-0002 N-27).
- **Recent sign-ins** (new): `GET /v1/sessions` lists live sessions with sign-in time, provider
  and network (IPv4 /24 or IPv6 /48, as enrollment lookup shows). Each can be revoked. Needs
  `sessions.created_network`.
- **A notice when a machine is added** (new): a dashboard banner on every session for 14 days,
  "Machine X approved DATE from NETWORK", plus the existing machine list. There is no email
  channel.

### 3.5 Risk accepted, stated plainly

This design accepts more risk than revision 2. Whoever controls the user's Google or GitHub
account, or relays a sign-in through a real-time phishing proxy, gets a Lem session. A Lem session
reaches a shell on every one of the user's machines [V `internal/cp/live/hub.go:211-213`], and,
after a silent round trip, can approve or replace machines. The only defences are the provider's
own MFA and the human comparison at enrollment. Every product surveyed accepts the same risk:
Tailscale, Coder, NetBird, Headscale, VS Code tunnels and Codespaces have the same reach, and
GitHub, Cloudflare and ngrok only offer an extra factor as an option. Lem matches them, with
somewhat more at approval time. The optional passkey (Appendix A) is the upgrade path for users
who want more.

### 3.6 Passkeys: optional, later

A user can turn on a passkey as a second factor; this is not in the alpha. Appendix A keeps
revision 2's design and the review findings any implementation must honour. The default has no
pending sessions, no setup codes and no operator handover.

## 4. Changes relative to trunk

- **Config:** issuers gain `kind` (`oidc` by default, or `github`), with a fixed issuer URL for
  `github`. The example config lists Google and GitHub. No other new setting.
- **`internal/cp/auth`:**
  - `StepUpFresh` uses `auth_time`, or the callback time where there is none.
  - The step-up callback refuses a stale `auth_time` but accepts an absent one, and check 6 goes.
  - New: the GitHub flow, `GET /auth/providers`, `POST /auth/logout-all`, `GET /v1/sessions` and
    revoking one session.
  - Removed: the step-up check in `revokeMachine` [V `internal/cp/live/api.go:346`].
- **Store:** one migration adding `sessions.created_network`. R-2's allowlist table gains the
  provider and the bound `(iss, sub)`.
- **Dashboard:** a sign-in page with one button per provider and the two-step-verification hint; a
  Sessions list with "Sign out everywhere"; the machine-added banner. `MachineView` drops its
  step-up.
- **Harness:** a fake GitHub endpoint beside `e2e/fakeoidc`; the specs sign in through both fakes.

### 4.1 Tests (each fails without its control; `SECURE:` in Go, `[secure]` in Playwright)

| ID | Attack, expected result | Control |
|---|---|---|
| R-01 | Approve or replace with a last authentication older than N → `reauth_required`; inside N → allowed | Freshness window |
| R-02 | Step-up returning another `(iss, sub)`, or completing for another session → refused (today's N-05, kept) | Same identity, same session |
| R-03 | Step-up ID token with `auth_time` older than N → refused. With none → accepted | Stale `auth_time` believed; absent accepted |
| G-01 | GitHub callback with a wrong or reused `state`, without the PKCE verifier, or on the Google slug → refused. No primary verified email → `email_verified` false, and no email allowlist entry matches | GitHub flow binding; verified-email rule |
| G-02 | The same GitHub `id` with a new login and a new primary email → the same user. The token is absent from the database and logs | `sub` is the numeric id; token discarded |
| A-01 | `allow github alice@x` does not admit a Google account asserting `alice@x`. After binding, the GitHub user changes primary email and still signs in; a new GitHub account given the old address is refused | Per-provider entries; binding |
| A-02 | Google and GitHub sign-ins with the same verified email → two users, two tenants | No linking by email |
| S-01 | `logout-all` → every session of the user revoked and its connections closed within 5 s; another user's untouched. Revoking a session by ID across users → `not_found` | Sign out everywhere; ownership |

### 4.2 Size

About 7–8 working days for one implementer [A]:

- GitHub adapter and its fake: 2 days.
- Re-auth relaxation and its tests: 1 day.
- Provider buttons and endpoint: 1 day.
- Sessions list, sign out everywhere and the machine banner: 2 days.
- Allowlist binding, if R-2 is not yet built (otherwise part of R-2): half a day.
- Review: 1 day.

The minimum to unblock the alpha with Google alone is the re-auth relaxation: about 1 day.

## 5. Superseded text (cross-references for the coordinator)

- **ADR-0002:**
  - §4 "Providers: Google plus any generic OIDC issuer": now plus GitHub via §3.1's adapter.
  - §4 claim check 6: dropped.
  - §4 "Step-up": by §3.3, best effort, and the session's `auth_time` falls back to callback time.
  - §11: replacement needs step-up as §3.3; removal (the integration ruling) needs a live session
    only.
  - Q1: "GitHub is not OIDC and is excluded" is superseded.
  - Q3: the 10-minute window stays as Q3 here.
  - Q6: dropped.
  - N-05: becomes R-02 and R-03.
  - Notes L2 (GitHub may be `email_verified_trusted`) and L8 (still applies).
- **ADR-0006:**
  - §2 item 8, §7.1's step-up rows and "the measurement", step 3a and R-3: void.
  - §7.2 (R-2): entries per provider, bound at first match.
  - §8.1: a self-hoster's IdP no longer needs `auth_time` on `max_age=0`.
  - §12's "Q1 against Q6": resolved.
  - Q2: becomes Q1 here.
- **ADR-0003 notes:** `step_up_fresh` and `/auth/step-up` stay.

## 6. Owner questions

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
   shorter (for example 1 day idle, 14 days absolute), which means more sign-ins and a shorter
   life for a stolen cookie, which reaches shells.

---

## Appendix A. Optional passkey (revision 2, compressed; not built)

**What it would add.** A user who turns it on registers a WebAuthn passkey (user verification
required). From then on a new session stays pending until one assertion, and approvals need their
own assertion bound to the action. This closes provider-account compromise and phishing proxies
for that user. Turning it on needs a fresh re-auth (§3.3); it is the user's own choice, so first
use is trusted by design. Losing every passkey means an operator reset. Users without it keep
§3's design.

**Verifier on the Go standard library** (ES256 and RS256; no CBOR, no WebAuthn library). The
browser sends `getPublicKey()` (SPKI DER [P26]), `getPublicKeyAlgorithm()` and
`getAuthenticatorData()`.

- `clientDataJSON`: `type`, a stored challenge, `origin` equal to `public_origin`, `crossOrigin`
  false, no `topOrigin`.
- `authenticatorData`: bytes 0–31 equal SHA-256 of the RP ID; UP and UV set; the counter at
  33–36; at registration the credential ID (length at 53–54) equals `rawId`.
- Signature over `authenticatorData ‖ SHA-256(clientDataJSON)`, by `ecdsa.VerifyASN1` or
  `rsa.VerifyPKCS1v15`.

**Review findings any implementation must honour (`adr-0007-review-1.md`):**

- **M1:** gate the session, not only actions, or the cookie still reaches shells.
- **M3:** re-check the registration's preconditions inside the inserting transaction.
- **M5:** attestation `none` proves nothing about the authenticator; the gate is the ceremony that
  turns the passkey on.
- **M6:** consume a challenge first, atomically (a conditional delete of one row); test the
  concurrent case.
- **M7:** a restore must re-apply passkey resets made after the snapshot.
- **S1:** RP ID is the dashboard host; refuse a host that is the origin suffix or its parent, or an
  IP literal.
- **S2:** `/.well-known/webauthn` answers 404.
- **S4:** challenges are keyed by their hash, a few per session.
- **S5:** a domain-tagged binding with a new/replace marker; `excludeCredentials`.
- **S7:** some password-manager extensions assert UV from an unlocked vault [P27].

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
