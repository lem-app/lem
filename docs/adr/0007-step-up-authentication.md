# ADR-0007: Step-up authentication: a Lem-held passkey at sign-in and for approvals

- **Status:** Proposed, revision 2. It answers `adr-0007-review-1.md`; Appendix B has the
  disposition of every finding. Amends ADR-0002 §4 (step-up), Q3 and Q6, the step-up parts of §6
  and §11, and notes L8/L10. Removes ADR-0006's step-up constraint on the provider choice and adds
  a restore rule for ADR-0006 §9.1 (§3.2).
- **Date:** 2026-11-28
- **Depends on:** ADR-0002 (identity is `(iss, sub)`; sessions; enrollment; replacement and
  removal), ADR-0003 (`D` is the only origin that holds the cookie; resource frames are
  cross-origin and are denied WebAuthn, §10), ADR-0006 §7 and §9.1.

Evidence marks as in ADR-0002: **[V path:line]** read in this tree; **[Sn]** a primary source in
Appendix A, read 2026-11-28; **[A]** assumed or not verified.

## 1. Context

ADR-0002 §4 requires step-up before approving an enrollment and replacing a machine; the
integration added machine removal. Today the CP sends the browser back to the user's issuer with
`max_age=0` [V `internal/cp/auth/auth.go:361-363`], requires `auth_time` in the ID token
[V `idtoken.go:147-157`] and calls the session fresh for 10 minutes [V `auth.go:285-291`].
Approval and removal refuse otherwise [V `internal/cp/enroll/enroll.go:525`,
`internal/cp/live/api.go:346`]. The providers do not support this. **Google:** "Google does not
support Google Account reauth requests" [S7]; `prompt` takes only `none`, `consent` and
`select_account` [S6]; `auth_time` comes only through `claims`, to an app that is "published,
verified, and security bundle features enabled", and it is the last sign-in on that browser
[S6, S7]. **Microsoft:** `prompt=login` "forces the user to enter their credentials" [S9];
`max_age` is not mentioned; `auth_time`'s "User Type" cell is blank where other claims are marked
MSA [S8]. OIDC Core makes `auth_time` mandatory with `max_age` [S10]; neither provider documents
honouring it. The CP already accepts several issuers [V `internal/cp/config/config.go:120-121`],
so the question is not which provider, but how Lem proves the account's owner is present.

**What is at stake.** The cookie alone opens signaling, connections and operations on every
machine [V `internal/cp/live/hub.go:211-213`], and a terminal is code execution as the owner
(ADR-0003 §4). Step-up as designed guards only approval, replacement and removal, which are worth
less. What those add is persistence **inside Lem** that outlives the session: a rogue machine in
the victim's tenant; machine X re-keyed to the attacker, so the victim's later terminals under X's
name run on the attacker's host (ADR-0002 §11); and, with this ADR, a passkey.

**Threats (ADR-0002's list):** T1 a stolen Lem session cookie; T2 someone at an unlocked browser;
T3 a compromised IdP account; T4 phishing, including a real-time proxy of Lem or the IdP; T5 a lost
device and recovery.

## 2. Options

"Shells" means terminals, apps and operations; "approvals" means approve, replace and add a
passkey. Rows (a), (c), (d) and (e) are step-up for approvals, as ADR-0002 designed it.

| | T1 stolen cookie | T2 unlocked browser | T3 IdP account | T4 phishing proxy | T5 lost device | Needs |
|---|---|---|---|---|---|---|
| (a) IdP `max_age`/`auth_time` | Shells no. Approvals: MS and Keycloak-class yes, Google fails closed | Shells no. Approvals: Google no, MS yes | **No** | Shells no. Approvals: the IdP's method | IdP recovery | Google verification; per-provider code; a measurement that may fail |
| (b1) Lem passkey, approvals only | Shells **no**; approvals yes | Shells **no**; approvals yes¹ | Shells **no**; approvals yes | Shells **no**; approvals yes | Operator code | 4 endpoints, screens |
| **(b2) Lem passkey at sign-in and for approvals (chosen)** | Shells **no** until the session ends; approvals yes | Live session: as T1. New session: yes¹ | **Yes** | **Yes** | Operator code; locked out until then | (b1) plus a session state |
| (c) Email code or link | Approvals yes | **No** (mailbox open in that browser) | **No** for Google (Gmail is the IdP account) | **No**: codes are phishable [S11 §3.2.5] | Mailbox | Sending domain, SES or SMTP, bounces |
| (d) Fresh OIDC round trip | Approvals yes | **No** (silent SSO) | No | No | IdP recovery | Almost nothing |
| (e) Lem TOTP | Approvals yes | Approvals yes | Approvals yes | **No** [S11 §3.2.5] | Recovery codes | An app; a secret at rest |

¹ Except where the passkey provider asserts UV from an unlocked vault (users report the Bitwarden
extension does; Bitwarden has "no planned changes for the browser extension yet" [S22]) or the
intruder knows the device PIN. With attestation `none`, Lem cannot tell providers apart.

Under (b2), T1 stays open for as long as the stolen session lives (7 d idle, 30 d absolute,
ADR-0002 Q3). The lever for that is session lifetime, not step-up.

**(a) Status quo.** It works only with an issuer that honours `max_age=0` and returns `auth_time`:
self-hosted Keycloak-class IdPs [A], and Microsoft only if ADR-0006 step 3a sees `auth_time`. With
Google, the only way through is signing out of Google and back in. Whoever holds the IdP account
(T3) passes by definition, and the provider choice stays hostage to step-up.

### (b) A Lem-held passkey

Sign-in stays OIDC with any issuer. Each user registers WebAuthn credentials with the CP;
assertions use `userVerification: "required"`, and the CP refuses unless the UV flag is set [S1:
"1 means the user is verified"; a client with no authenticator able to verify raises
`ConstraintError`]. **T4:** the browser makes no assertion for RP ID `app.lem.gg` from another
origin [S1, RP ID rules], so a proxy that relays the OIDC sign-in gets a cookie but no assertion.
**T3:** for a Google IdP with Google Password Manager, the sync fabric is the IdP account. NIST
requires that "User access to authentication keys in the sync fabric SHALL be protected by
AAL2-equivalent MFA" [S11 App. B]; GPM needs its PIN or an Android screen lock on a new device and
is end-to-end encrypted [S5]. So the account alone does not give access to the passkey, though it
can delete it (a GPM reset), which is T5.

- **(b1) or (b2).** Under (b1) every T1–T4 cell reads "no" for shells; it protects only Lem-level
  persistence. (b2) adds one assertion before a new session becomes live, which is Cloudflare's
  Independent MFA model: enforced at access, for a session window, not per action [S13]. That
  closes T3 and T4 for shells too, and does not cross "own IdP": the account still comes from the
  issuer, and identity stays `(iss, sub)`.
- **What per-action assertions buy on top of (b2).** They stop a cookie stolen *after* activation
  (T1, or T2 at a live session) from creating Lem-level persistence: a rogue machine, a re-keyed
  machine, a new passkey. Those outlive the session and the victim's sign-out, and Lem can prevent
  them; a shell foothold lives on the host. So approval (new or replacement) and adding a passkey
  keep a per-action assertion. **Removal does not:** it is destructive but not persistence, the
  same cookie can already wipe a machine from a shell, and containment should stay one click away.
- **Bootstrap.** A first passkey, and the first after a reset, needs an **operator setup code**
  (rule 4), handed over on a channel that does not depend on the IdP account. A session without a
  passkey can do nothing but register. There is no trust-on-first-use window for T1, T2 or T3: an
  IdP holder gains nothing without the code. The cost is one operator step per user, where the
  allowlist already has one (ADR-0006 §7.2). Open sign-up needs a self-service bootstrap (Q2).
- **Registration proves nothing about the authenticator.** With attestation `none`, the AAGUID is
  "not provably authentic" [S1 §6]; nothing signs `clientDataJSON` at registration; the UV and BE
  flags are what the client writes. A non-browser client holding a code-bearing session can
  register a software key. Registration's security is entirely the setup code, or an existing
  passkey's assertion for an addition. UV at creation protects honest users only.
- **Recovery (T5).** A second passkey is prompted for; synced passkeys survive a lost device [S3].
  If every passkey is lost, the user can sign in to nothing until the operator runs
  `lem-control admin passkeys reset`. Machines keep running (they hold no user authority);
  containment is the operator's `admin revoke-machine` (ADR-0006 R-2).
- **RP ID:** the dashboard host exactly, from `public_origin` (`app.lem.gg`, or `app.example.org`
  self-hosted); not the registrable domain, since any registrable suffix is allowed [S1] and
  `*.u.lem.gg` sits under `lem.gg`. This needs two startup refusals (§3.2): a host that is the
  origin suffix or a parent of it, and an IP-literal host, which is no valid RP ID. Renaming the
  dashboard invalidates every passkey (cf. ADR-0006 Q10). Related Origin Requests [S1 §5.11] are
  not used, and `/.well-known/webauthn` answers 404 explicitly.
- **Platforms** [S3, S4, S5]: synced passkeys on iOS/iPadOS 16+, macOS 13+ (Safari included),
  Android 9+, ChromeOS 129+; Chrome on Windows, macOS and Linux saves passkeys to Google Password
  Manager; Windows also has Windows Hello. **Linux** has no platform authenticator: Chrome or Edge
  use GPM, a phone or a security key; Firefox lists no hybrid support [S3], so it needs a security
  key or a password-manager extension (footnote ¹). **Hybrid** is phishing-resistant because the
  phone must receive the computer's BLE advertisement [S2 §11.5.1], so it needs Bluetooth on the
  computer. Without it, the user approves from the phone's browser: approval is a dashboard page,
  and the machine being enrolled only shows the code.
- **Synced passkeys are accepted** (`BE=1`; NIST allows them up to AAL2 and lets verifiers
  restrict them by the BE flag [S11 §2.3.2, App. B]); no attestation, no AAGUID list. **"Own IdP"**
  is not crossed: Lem issues no identity, holds no password, and recovery is the operator, though
  Lem takes on a credential lifecycle. Passkey-only sign-in would cross it (Tailscale's passkey
  users are a Tailscale-run, invite-only identity [S15]).

### (c) Email: magic link or one-time code

**Needs:** a sending domain with SPF or DKIM, PTR and TLS, and DMARC past 5,000 messages a day to
Gmail [S16]; SES or another relay (SES starts in a sandbox of verified recipients and 200 a day,
leaving it is reviewed "within 96 hours" [S17], $0.10 per 1,000 [S18]); bounce and complaint
handling; mail-bomb limits; SMTP for every self-hoster. Corporate link scanners may consume
single-use links [A]. **Proves:** control of a mailbox at that moment; NIST: "Email SHALL NOT be
used for out-of-band authentication" [S11 §3.1.3.1]. For Google sign-in the mailbox is the IdP
account (T3), usually open in the same browser (T2), and codes are phishable (T4). **As sign-in**
it makes Lem authenticate people itself, with an email address as identity (ADR-0002 §4 never links
by email) and the mailbox as recovery: PLAN's "own IdP" in substance, plus an outside dependency.
**Rejected** for both uses. GitHub offers an emailed code to social-login users as a fallback [S12].

**(d) Fresh OIDC round trip, no `auth_time`** (ADR-0006 Q2(c)): defeats T1 for approvals only;
T2 passes through silent SSO. Rejected.

**Other practice.** GitHub sudo mode [S12]: passkey, security key, GitHub Mobile, TOTP or password,
an emailed code for social-login users, a 2-hour window renewed by each action. Cloudflare
Independent MFA [S13]: TOTP, security keys or biometrics, at access "without relying on your
identity provider", admin reset, an optional skip when the IdP's `amr` shows MFA; (b2)'s model.
Tailscale SSH check mode [S14]: sign in again with the IdP, 12 h by default; (a)/(d). TOTP (e):
phishable, an app, a shared secret; a possible later fallback. IdP-native step-up (`acr_values`,
Entra authentication contexts [S8]): enterprise tenants only, still (a).

## 3. Decision

**(b2).** A Lem-held passkey makes every new session live, and authorises each approval and each
added passkey. Sign-in stays OIDC; step-up no longer depends on `max_age`, `prompt` or
`auth_time`. The issuer is not decided here (Q6).

### 3.1 Rules

1. **Activation (Q1).** The OIDC callback creates every session **pending**. A pending session
   answers only `GET /v1/me`, `POST /v1/step-up/challenge` (purpose `session.activate`),
   `POST /v1/session/activate`, the registration routes and logout; every other cookie route,
   signaling included, answers 401 `activation_required`. One assertion for `session.activate`,
   bound to the `sid`, makes it live and issues a new cookie value with the same `sid`. A first
   registration with a setup code also makes it live. A pending session is revoked after 10 min.
2. **Per-action assertions:** enrollment approval (new or replacement) and adding a passkey (Q3).
   Removal needs a live session only (Q4). Users cannot remove passkeys; the operator resets.
3. **Challenges:** 32 random bytes, stored as `challenge_hash` (the key) with `sid`, `purpose`,
   `binding`, `expires_at` (5 min); at most 4 live per session. `binding` is SHA-256 of
   `D("lem-stepup-v1") ‖ str16(purpose) ‖ …` in ADR-0002 §5's encoding; for `enrollment.approve`,
   `str16("new") ‖ str16(enrollment_id) ‖ str16(tenant_id) ‖ str16(alias)` or `str16("replace") ‖
   str16(enrollment_id) ‖ str16(tenant_id) ‖ str16(replaces_machine_id)` (a replacement ignores
   the alias [V `enroll.go:549-558`]); nothing more for `session.activate` and `passkey.add`.
   **Consumed first, atomically:** `DELETE FROM passkey_challenges WHERE challenge_hash=? AND
   sid=? AND purpose=? AND binding=? AND expires_at>? RETURNING …`, one row; only then does the
   action run, and a failed action leaves it spent. The binding protects the server's flow, not a
   compromised page: the authenticator shows only the RP ID and account.
4. **Setup codes** (first passkey and reset; one mechanism, Q2). `lem-control admin allow` and
   `admin passkeys code <identity>` issue one; `admin passkeys reset <user>` removes every passkey,
   revokes every session and issues one. The identity is an allowlist entry: `(issuer, subject)` or
   `(issuer, verified email)`. A code is 12 characters from `BCDFGHJKLMNPQRSTVWXZ` (about 52 bits),
   shown once, stored as SHA-256, valid 72 h, one per identity (a new one replaces it), void after 5
   wrong entries. The runbook: hand it over by voice, in person or by messenger, never to the
   IdP-account mailbox. It is checked at the options step and consumed only by a successful
   registration.
5. **Registration.** The options step needs either a pending session whose user has no active
   passkey plus that user's live code, or a live session plus a `passkey.add` assertion. It
   returns `rp {id, name}`, `user {id: the u_ ID, name: the email or display name, displayName}`, a
   registration challenge (purpose `passkey.register`, bound to the `sid`), `pubKeyCredParams`
   ES256 (−7) and RS256 (−257), `excludeCredentials` with the user's credentials,
   `residentKey: "discouraged"`, `userVerification: "required"`, `attestation: "none"`. One
   `IMMEDIATE` transaction then consumes the registration challenge (rule 3); for a code
   registration, consumes the code (`UPDATE … SET consumed_at=? WHERE code_hash=? AND identity=?
   AND consumed_at IS NULL AND expires_at>?`, one row) and **re-checks that the user still has no
   active passkey**; and inserts the passkey. A partial unique index on `passkeys(user_id) WHERE
   is_first=1 AND removed_at IS NULL` is the second guard.
6. **Verification**, on the Go standard library (`crypto/ecdsa`, `crypto/rsa`, `crypto/x509`,
   `encoding/json`), with no WebAuthn or CBOR dependency. The browser sends `rawId` and
   `clientDataJSON`; at registration also `getAuthenticatorData()`, `getPublicKey()` (SPKI DER,
   Baseline since October 2023 [S21]) and `getPublicKeyAlgorithm()`; at assertion
   `authenticatorData`, `signature`, `userHandle`. Each step refuses with one problem code and an
   audited reason:
   1. `clientDataJSON` is JSON (unknown members allowed); `type` is the expected `webauthn.create`
      or `webauthn.get`; `challenge`, strict base64url, is a live stored challenge (rule 3);
      `origin` equals `public_origin` byte for byte; `crossOrigin` absent or false; no `topOrigin`.
   2. `authenticatorData` is at least 37 bytes; bytes 0–31 equal SHA-256 of the RP ID; the flags
      byte (32) has UP (bit 0) and UV (bit 2); the counter is bytes 33–36. At registration AT (bit
      6) is set and the credential ID (length at 53–54, from 55) equals `rawId`, is at most 1023
      bytes and is unused by any user; the COSE key and extensions after it are not parsed.
   3. Registration: the SPKI is P-256 ECDSA with algorithm −7, or RSA of at least 2048 bits with
      −257. Store SPKI, algorithm, BE (bit 3), BS (bit 4), counter and transports.
   4. Assertion: the credential is this user's and active; `userHandle`, if present, is the user's
      ID; `signature` verifies over `authenticatorData ‖ SHA-256(clientDataJSON)`, with
      `ecdsa.VerifyASN1` on its SHA-256 for −7, or `rsa.VerifyPKCS1v15` with SHA-256 for −257. The
      counter is stored and a regression audited, never refused.
7. **`max_age` is never sent and `/auth/step-up` is deleted.** ADR-0002 §4 claim check 6 becomes
   moot. `auth_time` is still stored when present, for display only.

### 3.2 What changes

- **Config:** no new setting; RP ID and origin come from `public_origin`. Two startup refusals: a
  public host equal to the origin suffix or a parent of it, and an IP-literal host. A self-hoster
  needs a DNS name, and ADR-0006 §8.1's `auth_time` requirement lapses (cross-reference pending).
- **Database** (one forward-only migration): `passkeys(id, user_id, credential_id UNIQUE, spki,
  alg, sign_count, backup_eligible, backup_state, transports, label, created_at, created_network,
  last_used_at, removed_at, is_first)` with rule 5's partial index; `passkey_challenges
  (challenge_hash PRIMARY KEY, sid, purpose, binding, expires_at)`; `passkey_setup_codes(identity
  PRIMARY KEY, code_hash, expires_at, failures, consumed_at)`; `sessions.state` (`pending`, `live`).
  `login_attempts.step_up_sid` stays, unused.
- **Endpoints** (cookie, exact `Origin`; contract in `docs/protocol/messages.md` and
  `internal/protocol/wire`): `POST /v1/step-up/challenge {purpose, …binding fields}`;
  `POST /v1/session/activate {step_up}`; `POST /v1/passkeys/options {setup_code} | {step_up}`;
  `POST /v1/passkeys`; `GET /v1/passkeys`. `enrollment.approve.request` gains a required `step_up`
  (`credential_id`, `client_data_json`, `authenticator_data`, `signature`, `user_handle?`,
  base64url). `machine.revoke.request` stays empty. `GET /.well-known/webauthn` answers 404 from the
  CP, and the terminator template routes it there. `me.response` replaces `step_up_fresh` with
  `session_state` and `passkeys` (count). New problem: `activation_required` (401). Removed:
  `GET /auth/step-up`.
- **Dashboard:** an activation page after every sign-in; a first-sign-in page that asks for the
  setup code and creates the passkey, not dismissible; a Passkeys list (label, created, network,
  last used) with "Add a passkey"; on every live session for 14 days after any addition, a banner
  "Passkey 'X' added DATE from NETWORK. Not you? Contact the operator". `EnrollPage` runs
  `navigator.credentials.get` in place; `MachineView` loses its step-up and names the operator's
  `revoke-machine` for a lost passkey. Failure text explains phone, security key and approving from
  the phone. JSON conversion by hand. Fix on the way: `EnrollPage`'s "keeps the machine's alias
  unless a new one is given" is false [V `EnrollPage.tsx:89-91`].
- **Enrollment approval:** lookup → review (hints, fingerprint, network, approver, as ADR-0002 §6)
  → challenge for exactly that → assertion → approve. The agent side is unchanged.
- **CP code:** `internal/cp/passkey`, about 250 lines [A]. `auth.Authenticate` refuses pending
  sessions and a separate `AuthenticatePending` serves only rule 1's routes, so every existing and
  future route is closed by default. Removed: `StepUp`, `finishStepUp`, `StepUpFresh`, the `max_age`
  path, the step-up check in `revokeMachine`. New: `lem-control admin passkeys code|reset|list`,
  beside ADR-0006 R-2's commands.
- **Audit:** `passkey.registered` (with network), `passkey.reset`, `passkey.code_issued`,
  `passkey.code_failed`, `passkey.counter_regressed`, `session.activated`, `step_up.succeeded` and
  `step_up.failed` with the purpose; to the off-host record once ADR-0006 Q11 decides one.
- **Restore (rule for ADR-0006 §9.1).** At step (3), also delete every outstanding setup code (a
  restored one may have been spent). At step (5), re-run `admin passkeys reset` for every reset made
  after the snapshot, which otherwise brings removed passkeys back; users who registered after the
  snapshot get a code. Step (3)'s `revoke-sessions --all` already makes everyone activate again.
  The drill includes one post-snapshot reset and checks that the passkey stays gone.

### 3.3 What in ADR-0002 and ADR-0006 is superseded

- **ADR-0002 §4** "Step-up" (10-minute `auth_time`, `max_age=0`, same `(iss, sub)`): by §3.1;
  claim check 6 moot; the diagram's "max_age for step-up" deleted; sessions are created pending.
  **§6** ("sign in (step-up)") and **§11** replacement: rule 2. **§11** removal (the integration
  ruling's "fresh step-up"): a live session. **Q3**'s "step-up after 10 min" and **Q6**:
  superseded. **N-05**: replaced by P-01 to P-12. **§14**'s step-up for shares would use rule 3.
- **Notes L8:** void. **L10:** `/auth/step-up` leaves the document routes. **0003 notes:**
  `step_up_fresh` and the route.
- **ADR-0006:** §2 item 8, §7.1's step-up rows and measurement, step 3a, R-3, §8.1's IdP
  requirement, §12's "Q1 against Q6". Q2 loses its step-up framing (what remains is Q6). §9.1 gains
  §3.2's restore rule.

### 3.4 Tests (each fails without its control; `SECURE:` in Go, `[secure]` in Playwright)

| ID | Attack, expected result | Control |
|---|---|---|
| P-01 | A pending session (fresh sign-in, no assertion) calls every cookie route in the router's table except rule 1's, signaling included → 401 `activation_required`. A new route without a classification fails the test | Activation; closed by default |
| P-02 | Activation or approval with UV=0, or UP=0 → refused | Flags |
| P-03 | `origin` a resource origin, the registrable domain, or `http://`; `crossOrigin: true`; a `topOrigin`; the wrong `type`; `rpIdHash` of `lem.gg` → refused | Origin, type, RP ID |
| P-04 | Replayed challenge; another session's; expired; bound to enrollment A and used for B, another tenant, a replacement instead of a new machine, or activation. **Two concurrent requests with one assertion → exactly one succeeds**, run with the conditional delete replaced by read-then-delete | Single use, atomic consume, binding |
| P-05 | Another user's credential, an unknown or removed one, a bad signature, a wrong `userHandle` → one identical refusal | Ownership, signature |
| P-06 | Code registration with no code; a wrong one (the 5th voids it); an expired, consumed or replaced one; another identity's; while the user already has a passkey; S2 after S1 registered → refused. **Two concurrent first registrations on two sessions → one passkey**, run once without the in-transaction re-check and once without the partial index | Setup code; re-check at redemption |
| P-07 | Adding a passkey from a live session without a `passkey.add` assertion → refused | Per-action add |
| P-08 | `admin passkeys reset` → passkeys gone, sessions revoked, code issued; the next sign-in stays pending until registration with the code | Recovery |
| P-09 | Startup with `public_origin` equal to or a parent of `origin_suffix`, or an IP-literal host → refused. `GET /.well-known/webauthn` → 404, not the SPA | Config, RP ID scope |
| P-10 | A session with neither a code nor live state cannot register, even from a non-browser client; one with a code can (documents §2(b)). An approval, then the same cookie approving again with no new assertion → refused | The gate is the code and the assertion, not the browser |
| P-11 | Browser check, not a Lem control: a resource frame calling `navigator.credentials.get`/`create` gets `NotAllowedError` on Chromium, Firefox and WebKit **without** `credentials.install()`. N-30 extended: no frame message causes a challenge request or a ceremony | Engine enforcement |
| P-12 | `[secure]` Chromium with a CDP virtual authenticator: sign in, activate, approve, replace; with `isUserVerified: false`, activation fails | End to end |

### 3.5 The merge gate

Every lane signs in, so every session needs an activation and every enrollment an approval
assertion. The Go probe generates one P-256 key per test user. **Bootstrap:** in the enroll phase
the probe takes a setup code from `lem-control admin passkeys code` (through `docker compose exec`,
like R-2's commands), registers the key over HTTP, and then makes its own assertions, as any
non-browser client can. **Chromium:** CDP `WebAuthn.addVirtualAuthenticator` (`hasUserVerification`,
`isUserVerified`) and `WebAuthn.addCredential` with the same key; real browser assertions.
**Firefox and WebKit:** Playwright's `credentials` API (1.61+; the repo pins 1.65
[V `e2e/tests/package.json:12`]) seeds the key in the context [S19]. It has no UV option, so whether
it sets UV is measured first [A]; if not, those lanes use a session the probe activated over HTTP,
through `context.addCookies`. The ceremony is then Chromium-only, and Safari, iOS, Firefox and Linux
join PLAN's manual real-browser list.

### 3.6 Size

About 2.5 to 3 weeks for one implementer [A]: CP (passkey package, pending state, codes,
migration, wire and vectors, admin commands) about 6 days; dashboard (activation, first sign-in,
list, banner, in-place ceremony) about 3; Go and Playwright tests about 3; merge-gate rework (§3.5)
and the UV measurement about 2; review and fixes about 2. It takes ADR-0006 step 3a, R-3 and
Google's verification lead time off the alpha's critical path.

### 3.7 Residuals

**T1 and T2 at a live session:** shells, for the session's lifetime. **Script on `D`** (XSS or a
compromised bootstrap, ADR-0002 §12): everything the user can do, as before, plus one thing: at the
user's next touch for an approval it can ask for a `passkey.add` assertion instead and register a
software key it holds, so a transient compromise becomes a credential that lasts until a reset.
Only the banner and the list detect it; Q2(i) removes it. **The setup-code channel:** whoever
intercepts a code and holds the IdP account owns the account. **A victim who types an attacker's
`user_code`** approves willingly (ADR-0002 §6). **A provider whose UV is unreliable** (footnote ¹).

## 4. Owner questions

1. **Should a passkey gate every new session?** *Default:* yes: a session is pending until one
   assertion, which closes T3 and T4 for shells. *Otherwise:* per-action only (b1); the threat
   table then reads "no" for shells under T1 to T4, and the pending state, one endpoint and P-01 go.
2. **Bootstrap and reset by an operator setup code handed over off-IdP?** *Default:* yes, for both,
   with additions by an existing passkey's assertion. *Otherwise:* (i) every registration,
   additions included, needs a code, which removes §3.7's script residual at the cost of an operator
   step for a second passkey; or (ii) a sign-in grant inside an operator-opened 72 h window, which
   needs no handover but leaves trust on first use to T2 and T3 inside it. Before open sign-up a
   self-service bootstrap is needed either way.
3. **One touch per approval, no window?** *Default:* yes; approvals are rare. *Otherwise:* a
   10-minute window after an assertion (GitHub uses 2 h [S12]) adds `sessions.step_up_at`, and a
   cookie stolen inside it inherits the window.
4. **Machine removal with a live session only?** *Default:* yes. It guards against denial of
   service, not takeover; the cookie already reaches the shells; containment stays quick, and the
   operator's `revoke-machine` covers a lost passkey. *Otherwise:* a per-action assertion, so a
   stolen cookie cannot remove machines, at the cost of a touch and of slower containment.
5. **Accept synced passkeys and any provider?** *Default:* yes (NIST AAL2 [S11]), accepting
   footnote ¹. *Otherwise:* device-bound only, enforced through the BE flag, which in practice means
   a security key for most iPhone and Mac users.
6. **What remains of ADR-0006 Q2: which issuer for the alpha?** Step-up no longer depends on it.
   *Default:* Google with basic scopes, assuming that needs neither publication nor brand
   verification once `auth_time` is not requested [A, load-bearing for the timeline; verify in the
   Google Auth Platform console]. *Otherwise:* Microsoft personal accounts or both, in config only.
7. **No email infrastructure in the alpha?** *Default:* none. *Otherwise:* a sending domain, SES out
   of the sandbox, bounce handling and SMTP for self-hosters, for a factor that adds little against
   T2 to T4 (§2(c)).

---

## Appendix A. Sources (read 2026-11-28)

| Ref | Source |
|---|---|
| S1 | W3C, Web Authentication Level 3, Recommendation 25 August 2026 — https://www.w3.org/TR/webauthn-3/ |
| S2 | FIDO CTAP 2.2 §11.5.1 — https://fidoalliance.org/specs/fido-v2.2-ps-20250714/fido-client-to-authenticator-protocol-v2.2-ps-20250714.html |
| S3 | passkeys.dev device support (updated 21 Sep 2026) — https://passkeys.dev/device-support/ |
| S4 | Google, passkey support on Android and Chrome — https://developers.google.com/identity/passkeys/supported-environments |
| S5 | Chrome, passkeys in Google Password Manager on desktop — https://developer.chrome.com/blog/passkeys-gpm-desktop |
| S6 | Google, OpenID Connect — https://developers.google.com/identity/openid-connect/openid-connect |
| S7 | Google, Sign in with Google security bundle — https://developers.google.com/identity/siwg/security-bundle |
| S8 | Microsoft, optional claims reference — https://learn.microsoft.com/en-us/entra/identity-platform/optional-claims-reference |
| S9 | Microsoft, OIDC on the identity platform — https://learn.microsoft.com/en-us/entra/identity-platform/v2-protocols-oidc |
| S10 | OpenID Connect Core 1.0 §3.1.2.1 — https://openid.net/specs/openid-connect-core-1_0.html |
| S11 | NIST SP 800-63B-4 (§2.3.2, §3.1.3.1, §3.2.5, App. B) — https://pages.nist.gov/800-63-4/sp800-63b.html |
| S12 | GitHub, sudo mode — https://docs.github.com/en/authentication/keeping-your-account-and-data-secure/sudo-mode |
| S13 | Cloudflare, Independent MFA — https://developers.cloudflare.com/cloudflare-one/access-controls/access-settings/independent-mfa/ |
| S14 | Tailscale SSH, check mode — https://tailscale.com/kb/1193/tailscale-ssh |
| S15 | Tailscale, passkeys — https://www.tailscale.com/docs/integrations/identity/passkeys |
| S16 | Google, email sender guidelines — https://support.google.com/a/answer/81126 |
| S17 | Amazon SES, leaving the sandbox — https://docs.aws.amazon.com/ses/latest/dg/request-production-access.html |
| S18 | Amazon SES pricing — https://aws.amazon.com/ses/pricing/ |
| S19 | Playwright, `Credentials` — https://playwright.dev/docs/api/class-credentials |
| S21 | MDN, `AuthenticatorAttestationResponse.getPublicKey()` — https://developer.mozilla.org/en-US/docs/Web/API/AuthenticatorAttestationResponse/getPublicKey |
| S22 | Bitwarden community, passkey user verification (Jan–Apr 2026) — https://community.bitwarden.com/t/standards-compliant-passkey-user-verification/93163 |

## Appendix B. Review response (`adr-0007-review-1.md`)

All seven must-change findings are accepted. **M1:** activation (rule 1, P-01, Q1); the table now
states what is enforced; per-action assertions stay for approval and adding a passkey only, and
removal needs a live session (S3, Q4). **M2/M4:** one mechanism, the operator setup code for the
first passkey and resets, required at first sign-in, plus the banner (rule 4); the reviewer's window
is Q2(ii). **M3:** in-transaction re-check and partial index (rule 5, P-06). **M5:** §2(b), P-10,
§3.7. **M6:** consume first, conditionally (rule 3, P-04). **M7:** restore rule in §3.2; ADR-0006 is
not edited here. **S1-S10** accepted; for S2 the `Permissions-Policy` restatement is dropped (its
default is `'self'`, so nothing to test) and P-11 is a browser check; S6 is rule 6. **Notes:** N4 in
rule 3; N7's cuts taken (user-side removal, the grant endpoint, EdDSA, counter alerts, the library);
N8 in §2(b); N9 in §3.5. N3 is not taken: removal is no longer gated and is not persistence.
