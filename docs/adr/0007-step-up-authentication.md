# ADR-0007: Step-up authentication: a Lem-held passkey per sensitive action

- **Status:** Proposed. Amends ADR-0002 §4 (step-up), Q3 and Q6, and the step-up parts of §6, §11
  and notes L8/L10. Removes ADR-0006's step-up constraint on the provider choice (§7.1, Q2, R-3).
- **Date:** 2026-11-28
- **Depends on:** ADR-0002 (identity is `(iss, sub)`; sessions; enrollment; replacement and
  removal), ADR-0003 (`D` is the only origin that holds the cookie; resource frames are cross-origin
  and are denied WebAuthn, §10), ADR-0006 §7 (what Google and Microsoft provide).

Evidence marks as in ADR-0002: **[V path:line]** read in this tree; **[Sn]** a primary source in
Appendix A, read 2026-11-28; **[A]** assumed or not verified.

## 1. Context

ADR-0002 §4 requires step-up before approving an enrollment and replacing a machine; the
integration added machine removal. Today the CP sends the browser back to the user's issuer with
`max_age=0` [V `internal/cp/auth/auth.go:361-363`], requires `auth_time` in the returned ID token
[V `idtoken.go:147-157`] and calls the session fresh for 10 minutes
[V `auth.go:285-291`]. Approval and removal refuse with `reauth_required` otherwise
[V `internal/cp/enroll/enroll.go:525`, `internal/cp/live/api.go:346`].

That design delegates "is the person here now?" to the provider, and the providers do not answer:

- **Google:** "Google does not support Google Account reauth requests" [S7]. `prompt` takes only
  `none`, `consent` and `select_account` [S6]. `auth_time` arrives only if requested through
  `claims` and the app is "published, verified, and security bundle features enabled" [S6, S7],
  and it is the last sign-in *on that browser*, which Lem cannot force [S7].
- **Microsoft:** `prompt=login` "forces the user to enter their credentials" [S9]; `max_age` is not
  mentioned there. `auth_time` is an optional claim whose "User Type" column is blank, where MSA
  support is marked for other claims [S8].
- OIDC Core makes `auth_time` mandatory with `max_age` and says `max_age=0` equals `prompt=login`
  [S10], but neither large consumer provider documents honouring that.

The CP already accepts several issuers [V `internal/cp/config/config.go:120-121`], so picking a
provider does not fix this. The question is how Lem proves that the account's owner is present for
a sensitive action.

**What is at stake.** A session that passes step-up can: approve an attacker's machine into the
victim's tenant (a foothold the victim may later type secrets into, ADR-0002 §12); **replace**
machine X with an attacker's key, so the victim's browsers open terminals on the attacker's host
under X's name and alias (ADR-0002 §11); and remove machines, which cannot be undone.

**Threats (ADR-0002's list):** T1 a stolen Lem session cookie; T2 someone at an unlocked browser
where Lem and the IdP are both signed in; T3 a compromised IdP account; T4 phishing, including a
real-time proxy of Lem or the IdP; T5 a lost device and recovery.

## 2. Options

| | T1 stolen cookie | T2 unlocked browser | T3 IdP account | T4 phishing | T5 lost device | Needs |
|---|---|---|---|---|---|---|
| (a) IdP `max_age`/`auth_time` | Google: fails closed or needs a Google sign-out. MS: **yes** if `auth_time` appears. Keycloak-class: yes | Google: no. MS: yes (re-prompt) | **No** | Only as good as the IdP's method | IdP recovery | Google verification; per-provider code (R-3); a measurement that may fail |
| (b) Lem passkey, UV required | **Yes** | **Yes** (biometric or device PIN) | **Yes** once registered | **Yes**: origin-bound [S1] | Second passkey, synced passkey, or operator reset | A table, 6 endpoints, one screen |
| (c) Email code or link | Yes | **No**: the mailbox is usually open in that browser | **No** for Google users (Gmail is the IdP account) | **No**: codes are phishable [S11 §3.2.5] | Mailbox recovery | Sending domain, SES or SMTP, bounces |
| (d) Fresh OIDC round trip, no `auth_time` | Yes | **No**: silent IdP SSO | No | No | IdP recovery | Almost nothing |
| (e) Lem TOTP | Yes | Yes | Yes | **No** [S11 §3.2.5] | Recovery codes | Authenticator app; secret at rest |

### (a) Status quo, per provider

It works only where the operator chooses an issuer that honours `max_age=0` and returns
`auth_time`: self-hosted Keycloak-class IdPs [A], and Microsoft only if ADR-0006 step 3a sees
`auth_time` for personal accounts. With Google, the only way to pass is to sign out of Google and
back in, and a Google session under 10 minutes old passes T2 silently. Even where it works it
defends T1 and T2 only: whoever controls the IdP account (T3) passes step-up by definition, and
the factor is whatever the IdP accepts. It keeps the provider choice hostage to step-up.

### (b) Lem-held passkey as the step-up factor

Sign-in stays OIDC with any issuer. Each user also registers one or more WebAuthn credentials with
the CP, and every sensitive action carries an assertion made with `userVerification: "required"`;
the CP refuses unless the UV flag is set [S1: "1 means the user is verified"; the RP fails the
ceremony otherwise; "the client MUST return an error if user verification cannot be performed"].

- **T1:** the cookie thief has no private key. **T2:** UV needs the device's biometric or PIN, not
  just an open screen; a person who knows the device PIN remains a residual. **T3:** an attacker
  who owns the IdP account gets a Lem session, but not an assertion. Synced passkeys in Google
  Password Manager are end-to-end encrypted and a new device needs the GPM PIN or a screen lock
  [S5], so owning the Google account alone should not yield the passkey [A]. **T4:** the browser
  will not make an assertion for RP ID `app.lem.gg` from any other origin [S1, RP ID rules], so a
  proxy on a look-alike domain that captured the OIDC sign-in still cannot act. Not covered, as
  before: a victim talked into typing an attacker's `user_code` approves willingly (ADR-0002 §6),
  and a compromised bootstrap origin can ask for assertions (ADR-0002 §12).
- **First registration (the bootstrap).** A user with no passkey can approve nothing. The OIDC
  callback, and only it, sets a **registration grant** on the new session when the user has no
  active passkey: single use, 10 minutes, bound to that `sid`. A stolen cookie from any older
  session carries no grant, and a thief cannot make one without the IdP account. What remains is
  trust on first use: T3, or a thief who races the owner inside those 10 minutes, can register
  first while the account has no passkey. The race leaves a trace: the owner's own registration
  fails ("a passkey was already added"), and every registration is audited and listed. A second
  passkey needs an assertion from an existing one; the last passkey cannot be removed by the user.
- **Recovery (T5).** Prompt for a second passkey after the first; synced passkeys (iCloud
  Keychain, GPM, password managers) survive the loss of one device [S3]. If every passkey is lost,
  the operator runs `lem-control admin passkeys reset <user>`: it removes the passkeys, revokes the
  user's sessions and audits; the next sign-in carries a grant. Machines are untouched, as they
  hold no user authority. The same trust-on-first-use race reopens until the user signs in again,
  so the operator resets only when the user is ready to sign in. This is Cloudflare's model: an
  admin deletes the authenticators and the user enrols a new one on next access; "MFA verification
  is not required when a user enrolls their first authenticator" [S13]. Self-service recovery for
  public sign-up is Q2.
- **RP ID** is the dashboard host exactly, taken from `public_origin`: `app.lem.gg` hosted,
  `app.example.org` self-hosted; no new setting. **Not** the registrable domain: the RP ID may be any
  registrable suffix of the origin [S1], and every resource origin `*.u.lem.gg` sits under `lem.gg`,
  so RP ID `lem.gg` would let a resource origin run ceremonies for Lem's credentials. With the host,
  resource origins cannot use them at all, and the Permissions-Policy denial in frames (ADR-0003
  §10; the default allowlist is `'self'` [S1 §5.9]) becomes a second layer. What the host pins:
  renaming the dashboard invalidates every passkey (all users re-bootstrap through a reset), which
  enrollment already makes costly (ADR-0006 Q10). Related Origin Requests [S1 §5.11] could carry
  credentials across a rename later; not built.
- **Platforms** [S3, S4, S5]. Synced passkeys: iOS/iPadOS 16+ and macOS 13+ (iCloud Keychain, Safari
  included), Android 9+, ChromeOS 129+; Chrome on Windows, macOS and Linux saves passkeys to Google
  Password Manager. **Linux** has no platform authenticator of its own: Chrome or Edge use GPM, a
  phone (hybrid) or a security key; Firefox uses a security key or a password-manager extension
  (1Password, Bitwarden) [S3]; Firefox's hybrid support was not checked [A]. Windows: Windows Hello,
  and hybrid from 23H2 [S3].
- **Hybrid is a sufficient fallback, not a universal one.** It is phishing-resistant because the
  phone must receive a BLE advertisement from the computer [S2 §11.5.1], so it needs Bluetooth on the
  computer. A desktop without Bluetooth, platform authenticator or GPM uses a security key, or the
  user approves **from the phone's browser**: approval is a dashboard page and need not run on the
  machine being enrolled (the agent only shows the code).
- **Accept synced passkeys** (backup-eligible `BE=1`). NIST 800-63B-4 allows syncable
  authenticators up to AAL2 and forbids them only at AAL3 [S11 §2.3.2]. No attestation, no AAGUID
  allowlist. `signCount` is stored; a regression of a non-zero counter raises an alert and never
  refuses, the same rule as ADR-0002 §7.2's clone signals (synced passkeys may always report 0).
- **"Own IdP".** This does not cross PLAN's line: accounts still exist only through an external
  issuer, the passkey hangs off the `(iss, sub)` user row, Lem issues no identity to anyone and
  holds no password, and recovery is the operator. It does give Lem a credential lifecycle
  (register, list, remove, reset), which is the price. **Passkey-only sign-in would cross the
  line** (Tailscale's passkey users are a Tailscale-run identity, invite-only [S15]); it is not
  proposed.

### (c) Email: magic link or one-time code

**Needs:** a sending domain with SPF or DKIM, PTR and TLS for any sender, and DMARC once past 5,000
messages a day to Gmail [S16]; SES or another relay (SES starts in a sandbox that only sends to
verified addresses, 200 a day, and lifting it takes a review answered "within 96 hours" [S17];
$0.10 per 1,000 [S18]); bounce and complaint handling; rate limits against mail bombing; and an
SMTP setting for every self-hoster. Link scanners in corporate mail may open single-use links [A].

**Proves:** control of a mailbox at that moment. NIST: "Email SHALL NOT be used for out-of-band
authentication" [S11 §3.1.3.2]. For Google sign-in it proves nothing independent: the mailbox is the
IdP account (T3) and is usually open in the same browser (T2). Codes are phishable (T4).

**As sign-in** it is worse than OIDC: Lem would authenticate people itself, the identity becomes an
email address (ADR-0002 §4 never links accounts by email), and recovery is the mailbox. That
crosses PLAN's "own IdP" line in substance, and it adds the infrastructure above. It is the only
option that *adds* an outside dependency. **Rejected** for both uses. GitHub's sudo mode does
offer an emailed code to social-login users [S12]: as a fallback beside stronger methods, not as
the method.

### (d) Fresh OIDC round trip for the same `(iss, sub)`, no `auth_time`

ADR-0006 Q2(c). It defeats T1 only, and T2 passes through the IdP's silent SSO. It weakens ADR-0002
Q6 without replacing it. In this design it survives in one place: **every** OIDC sign-in is such a
round trip, and only a sign-in can mint the registration grant (§3.1).

### Other standard practice

- **GitHub sudo mode** [S12]: passkey, security key, GitHub Mobile, TOTP or password; an emailed
  code for social-login users; a 2-hour window renewed by each action. It is (b) with fallbacks and
  a longer window.
- **Cloudflare Access "Independent MFA"** [S13]: MFA enforced "directly in Access without relying
  on your identity provider" (TOTP, security keys, platform biometrics), admin reset for recovery,
  and an optional skip when the IdP's `amr` already shows MFA. The closest precedent for (b).
- **Tailscale SSH check mode** [S14]: re-authenticate with the IdP, valid for 12 h by default. It
  is (a)/(d), and inherits the same provider dependence.
- **TOTP (e):** works everywhere, but is phishable, needs an app, and puts a shared secret in the
  database. A possible later fallback for users without WebAuthn; not in the alpha.
- **IdP-native step-up** (`acr_values`, Entra authentication contexts [S8, `acrs`]): enterprise
  tenants only, and still (a).

## 3. Decision

**(b): a passkey, held by Lem and verified by the CP, signs each sensitive action. Sign-in stays
OIDC, with Google as the default issuer and any other issuer by configuration.** Step-up no longer
depends on `max_age`, `prompt` or `auth_time`, so the provider choice is no longer constrained.

### 3.1 Rules

1. **Sensitive actions:** enrollment approval (new machine or replacement), machine removal, adding
   a passkey, removing a passkey.
2. **Per action, no freshness window.** The assertion's challenge is bound to the session and the
   action: the CP issues a 32-byte random challenge for `(sid, purpose, binding)`, where `binding`
   is SHA-256 over the action's fields in ADR-0002 §5's `str16` encoding (for approval:
   `enrollment_id`, `tenant_id`, and `replaces_machine_id` or `alias`; for removal: `machine_id`).
   One outstanding challenge per session, single use, 5 minutes; any verification attempt consumes
   it. The action's request carries the assertion, and the CP recomputes `binding` from the request
   body. This is ADR-0002 §8.2's operation binding applied to the human: a step-up authorises
   exactly one request, and there is no window in which a stolen cookie inherits it. One touch per
   action (Q1).
3. **Verification**, each check Lem's own and each tested alone (§3.4): `type` is `webauthn.get`;
   the challenge is the stored one; `origin` equals `public_origin` exactly and `crossOrigin` is
   absent or false; `rpIdHash` is SHA-256 of the dashboard host; UP and UV are set; the credential
   belongs to this user and is active; the signature verifies (ES256, EdDSA or RS256). Failures
   are one `reauth_required` problem, audited with a reason.
4. **Registration** needs either the session's registration grant (§2(b): minted only by the OIDC
   callback while the user has no active passkey) or, to add another, a grant minted by an
   assertion with purpose `passkey.add` (2 minutes). Attestation `none`; UV required at creation;
   `residentKey: "preferred"`; credential IDs unique across all users. A successful first
   registration does not count as a step-up.
5. **`max_age` is never sent and `/auth/step-up` is deleted.** ADR-0002 §4 claim check 6 becomes
   moot; `auth_time` is still stored when present, for display and audit only.
6. **Ceremonies run only on `D`, top-level.** `D`'s `Permissions-Policy` gains
   `publickey-credentials-get=(self), publickey-credentials-create=(self)` to state it; resource
   frames stay denied.

### 3.2 What changes

- **Config:** nothing new. RP ID and origin come from `public_origin`; `signup` and `issuers` are
  unchanged. ADR-0006 §8.1's requirement that a self-hoster's IdP return `auth_time` on `max_age=0`
  is dropped.
- **Database** (one forward-only migration):
  `passkeys(id, user_id, credential_id UNIQUE, public_key, alg, sign_count, backup_eligible,
  transports, label, created_at, last_used_at, removed_at)`;
  `passkey_challenges(sid PRIMARY KEY, purpose, binding, challenge_hash, expires_at)`;
  `sessions.passkey_grant_until`. Applied migrations are not edited; `login_attempts.step_up_sid`
  stays, unused.
- **Endpoints** (cookie, exact `Origin`, contract in `docs/protocol/messages.md` and
  `internal/protocol/wire`):
  `POST /v1/step-up/challenge {purpose, …binding fields}` → request options;
  `GET /v1/passkeys`; `POST /v1/passkeys/options` (needs a grant) → creation options;
  `POST /v1/passkeys` (attestation); `POST /v1/passkeys/grant {step_up}`;
  `POST /v1/passkeys/{id}/remove {step_up}`.
  `enrollment.approve.request` and `machine.revoke.request` gain a required `step_up` object
  (`credential_id`, `client_data_json`, `authenticator_data`, `signature`, base64url). Removed:
  `GET /auth/step-up`. `me.response` replaces `step_up_fresh` with `passkeys` (count) and
  `passkey_registration_open`.
- **Dashboard:** a Passkeys screen (list with label, created, last used; add; remove). After sign-in
  with no passkey, a card "Create a passkey to approve machines" (and, after the first, "Add a
  second passkey or a security key"). On `EnrollPage` and `MachineView`, "Confirm it is you" becomes
  a button that runs `navigator.credentials.get` in place, so the chosen replaced machine is no
  longer lost to a navigation. A cancelled or failed ceremony says how to use a phone or a security
  key, or to approve from the phone. WebAuthn's JSON is converted by hand: no new dependency.
- **Enrollment approval flow:** lookup → review → challenge for exactly what is shown → assertion →
  approve. The agent side (`yes`, `--expect-issuer`, `--expect-account`, `M_confirm`) is unchanged.
- **CP code:** `internal/cp/passkey` (registration, challenges, verification) on
  `github.com/go-webauthn/webauthn` (BSD-3-Clause [S20]) pinned, with Lem's checks run on top as in
  N-01; its transitive dependencies are reviewed and recorded before it lands [A]. Remove
  `StepUp`, `finishStepUp`, `StepUpFresh` and the `max_age` path from `internal/cp/auth`.
  `lem-control admin passkeys list|reset` joins ADR-0006 R-2's `admin` command.
- **Audit:** `passkey.registered`, `passkey.removed`, `passkey.reset`, `passkey.counter_regressed`,
  and `step_up.succeeded`/`step_up.failed` with the purpose.

### 3.3 What in ADR-0002 and ADR-0006 is superseded

- **ADR-0002 §4** "Step-up" paragraph (10-minute `auth_time`, `max_age=0`, same `(iss, sub)`): by
  §3.1. Claim check 6: moot. The sequence diagram's "max_age for step-up": deleted. Session
  `auth_time`: informational.
- **ADR-0002 §6** ("sign in (step-up)"), **§11** (replacement and removal "need step-up"): read as
  §3.1. **Q3**'s "step-up after 10 min for approvals" and **Q6**: superseded. **N-05**: replaced by
  P-01 to P-12. **§14** sharing's "step-up for shell-capable shares": would use §3.1.
- **Notes L8** (step-up keeps `sid`, rotates the cookie): void, as step-up no longer touches the
  session. **L10:** `/auth/step-up` leaves the document-route list. **0003 notes:** `step_up_fresh`
  and the `/auth/step-up` route.
- **ADR-0006:** §2 item 8, §7.1's step-up rows and "the measurement", step 3a, R-3, §8.1's IdP
  requirement, §12's "Q1 against Q6" tension, and Q2's step-up framing. Q2 becomes a sign-in choice
  only (Q3 below).

### 3.4 Tests (each fails without its control; `SECURE:` in Go, `[secure]` in Playwright)

| ID | Attack, expected result | Control |
|---|---|---|
| P-01 | Approve, replace or remove with no assertion, and with a sign-in seconds old but no assertion → `reauth_required` | The passkey is the gate; the old path authorises nothing |
| P-02 | Assertion with UV=0; with UP=0 → refused | UV and UP flags |
| P-03 | `origin` a resource origin, the registrable domain, or `http://`; `crossOrigin: true`; `type: webauthn.create`; `rpIdHash` of `lem.gg` → refused | Origin, type, RP ID |
| P-04 | Replayed challenge; another session's; expired; issued for approving enrollment A and used for B, for another tenant, for a replacement instead of a new machine, or for a removal → refused | Single use; session and action binding |
| P-05 | Another user's credential, a removed one, an unknown one, a bad signature → one identical refusal | Credential ownership; signature |
| P-06 | Registration from a session without a grant (an older session's stolen cookie), with an expired grant, a grant used twice, another session's grant, or a second passkey without a `passkey.add` assertion → refused | Registration grant |
| P-07 | Removing the last passkey; removing any without an assertion → refused | Last-passkey rule |
| P-08 | Non-zero counter regresses → alert, accepted. Counter always 0 → no alert (misfire test) | Counter as alert only |
| P-09 | `admin passkeys reset` → passkeys gone, sessions revoked, the next sign-in carries a grant, audited | Recovery |
| P-10 | With the library's verification replaced by a permissive stub, each of P-02 to P-05's defects is still refused | Lem's own checks |
| P-11 | `[secure]` A resource frame calls `navigator.credentials.get`/`create` → `NotAllowedError` | Permissions-Policy, RP ID scope |
| P-12 | `[secure]` Chromium with a CDP virtual authenticator: first sign-in, register, approve, remove. The authenticator with `isUserVerified: false` → approval refused. The cookie copied into a context with no authenticator → no registration, no approval | End to end |

The Go probe (`e2e/probe`) signs assertions with its own P-256 key, as any non-browser client
can; the CP's checks are what it exercises. Playwright's `credentials` API (1.61+, the repo pins
1.65) overrides `navigator.credentials` in the page [S19], so on the Firefox and WebKit lanes it
covers the flow only and is not security evidence; whether it sets UV is unverified [A]. Manual
checks join PLAN's real-browser list: Safari on macOS and iOS (iCloud Keychain), Chrome on Linux
(GPM, and hybrid with a phone), Firefox on Linux with a security key.

### 3.5 Size

About 1.5 to 2 weeks for one implementer [A]: CP package, migration, wire contract and vectors (~4
days); dashboard screen, card and in-place ceremony (~3 days); Go, probe and Playwright tests
(~3 days); adversarial review and fixes per PLAN's protocol (~2 days). It removes ADR-0006 step 3a,
R-3 and Google's verification lead time from the alpha's critical path.

## 4. Owner questions

1. **One passkey touch per sensitive action, no window?** *Default:* yes; approvals and removals are
   rare. *Otherwise:* a 10-minute window after one assertion (GitHub uses 2 h [S12]): it adds
   `sessions.step_up_at` and cookie rotation back, and a cookie stolen inside the window inherits
   it.
2. **Recovery in the alpha by the operator only** (`admin passkeys reset`), with a prompt to add a
   second passkey? *Default:* yes. *Otherwise:* ten single-use recovery codes, stored hashed: a
   table, a screen and a code path to test. Required before public sign-up either way.
3. **Sign-in: Google as the only issuer in the alpha?** *Default:* yes. Without `auth_time`, basic
   scopes need neither publication nor brand verification [A; ADR-0006 R-2 already relies on
   basic scopes working in Testing]. *Otherwise:* add Microsoft or others in config; no code.
4. **Does machine removal need a passkey?** *Default:* yes, as ADR-0002 §11: a stolen cookie must not
   remove machines, and removal cannot be undone. *Otherwise:* removal with the session alone, which
   is faster to contain a compromised machine and lets a stolen cookie remove every machine.
5. **Accept synced passkeys?** *Default:* yes (NIST AAL2 [S11]). *Otherwise:* device-bound only,
   which in practice means a security key for most iPhone and Mac users.
6. **No email infrastructure in the alpha?** *Default:* none. *Otherwise:* a sending domain, SES out
   of the sandbox, bounce handling and an SMTP setting for self-hosters, for a factor that adds
   little against T2 to T4 (§2(c)).

---

## Appendix A. Sources (read 2026-11-28)

| Ref | Source |
|---|---|
| S1 | W3C, Web Authentication Level 3, Recommendation 25 August 2026: RP ID, UV/BE/BS flags, §5.9, §5.11, hybrid — https://www.w3.org/TR/webauthn-3/ |
| S2 | FIDO CTAP 2.2, §11.5.1 (BLE proof of proximity) — https://fidoalliance.org/specs/fido-v2.2-ps-20250714/fido-client-to-authenticator-protocol-v2.2-ps-20250714.html |
| S3 | passkeys.dev device support matrix (updated 21 Sep 2026) — https://passkeys.dev/device-support/ |
| S4 | Google, passkey support on Android and Chrome — https://developers.google.com/identity/passkeys/supported-environments |
| S5 | Chrome, passkeys in Google Password Manager on desktop — https://developer.chrome.com/blog/passkeys-gpm-desktop |
| S6 | Google, OpenID Connect — https://developers.google.com/identity/openid-connect/openid-connect |
| S7 | Google, Sign in with Google security bundle — https://developers.google.com/identity/siwg/security-bundle |
| S8 | Microsoft, optional claims reference — https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference |
| S9 | Microsoft, OIDC on the identity platform — https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc |
| S10 | OpenID Connect Core 1.0 §3.1.2.1 — https://openid.net/specs/openid-connect-core-1_0.html |
| S11 | NIST SP 800-63B-4 — https://pages.nist.gov/800-63-4/sp800-63b.html |
| S12 | GitHub, sudo mode — https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode |
| S13 | Cloudflare, Independent MFA — https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/ |
| S14 | Tailscale SSH, check mode — https://tailscale.com/kb/1193/tailscale-ssh |
| S15 | Tailscale, passkeys — https://www.tailscale.com/docs/integrations/identity/passkeys |
| S16 | Google, email sender guidelines — https://support.google.com/a/answer/81126 |
| S17 | Amazon SES, leaving the sandbox — https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html |
| S18 | Amazon SES pricing — https://aws.amazon.com/ses/pricing/ |
| S19 | Playwright, `Credentials` — https://playwright.dev/docs/api/class-credentials |
| S20 | go-webauthn/webauthn — https://github.com/go-webauthn/webauthn |
