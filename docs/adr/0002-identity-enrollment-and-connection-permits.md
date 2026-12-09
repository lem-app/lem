# ADR-0002: Identity, enrollment and connection permits

- **Status:** Proposed, revision 2. It answers `adr-0002-review-1.md`; Appendix A has the disposition
  of every finding. §8–§9 need external cryptographic review before code lands.
- **Date:** 2026-11-27
- **Depends on and is consistent with:**
  - `docs/reorientation/PLAN.md` at `4229e2e`: Go engine forked from BitBang, Go control plane, OIDC
    against external providers, one data plane, Harbor removed, **sharing post-alpha (everything is
    owner-only)**;
  - ADR-0004: the `authz.Verifier`/`Grant`/`Lease` interface, owner-only admission, the persisted
    `policy_epoch_max` and revoked-permit list, `policy.revoke{epoch, permit_ids}`, the state
    directory, control-message envelope and close codes.
  - ADR-0001 owns ICE/TURN and framing; ADR-0003 owns origins and frames.

Evidence marks:

- **[V path:line]**: verified by reading source. BitBang paths are at bitbang-cli `4d1610a` and
  bitbang-server `dbad2a7`; Lem paths are at `b8801ac`.
- **[A]**: assumed. Each [A] that matters has a test (§13) or an open question (§15).
- Defaults marked *(provisional)* are architect rulings the owner has not yet confirmed.

## 1. Context

**Lem today:**

- **Kept:**
  - Ed25519 device keys with domain-separated payloads and cross-language vectors
    [V `server/app/crypto.py:51-53,91-105`, `server/tests/test_signed_payload_vectors.py`].
  - The lesson that proving possession of a *new* key authorises nothing
    [V `cloud/signaling/app/api/devices.py:188-193,241-265`].
  - The lesson that a JWT library can accept a token with no `exp`
    [V `cloud/signaling/app/core/security.py:146-150`].
- **Dropped:**
  - The human's 24 h HS256 JWT doubling as the machine credential
    [V `cloud/signaling/app/core/config.py:48-49`].
  - Trusting the signaling server's word about the peer [V `server/app/tunnel/peer_auth.py:30-32`].
  - Stamping the root token onto requests to the local server
    [V `server/app/tunnel/http_proxy.py:610-617`].
  - The non-injective `a:b:c` payload format [V `server/app/crypto.py:105`], replaced by length
    prefixes.

**BitBang (what the fork changes):**

- `HandleAnswer` calls `SetRemoteDescription` before any verification [V `internal/peer/connection.go:530`].
  It then RSA-decrypts the browser's payload [V `:547`] and checks an access code through
  `Authorize` [V `:93-103,570-590`].
- `checkBinding` still accepts a replayable challenge-less form [V `internal/peer/verify.go:60-68`].
- The browser never checks the device's DTLS fingerprint. It authenticates the device only through
  `verify_nonce_hash` [V `connection.go:481-515`, `web/connection.js:3697`].
- `sdp.ExtractFingerprint` returns the first `sha-256` line and ignores the rest
  [V `internal/sdp/fingerprint.go:34-42`].
- Other entry paths create a PeerConnection without the code check:
  - `request` and `pair_request` dispatch [V `cmd/bitbang/serve_listen.go:73,77`];
  - pairing skips the code check [V `connection.go:85-91`].
- Signaling TLS verification is off [V `internal/signaling/client.go:220`].
- `grant.Spec.Narrow` refuses widening [V `internal/grant/grant.go:251-269`]. BitBang's link path,
  though, first *intersects* capabilities on purpose, silently dropping what the listener does not
  serve [V `internal/links/terms.go:113-115`, `grant.go:221-242`]. Lem refuses instead (§8.3).
- Script in the frame origin can obtain a proof for its own fingerprint. Pinning the certificate in
  the parent would fix that, but WebKit refuses it [V bitbang `device-origins.md:304-316`].

**Brief §6.2:** OIDC authenticates a person to the control plane, not the far end of a DTLS
connection. The host must verify a key-bound permit itself.

## 2. Decision

1. **Users:** OIDC Authorization Code + PKCE with the control plane (CP) as a confidential client
   (backend-for-frontend). The browser gets a `__Host-` server-side session cookie. Provider tokens
   are discarded. Each user has a personal tenant. Alpha authorisation is owner-only.
   *Superseded in part by ADR-0007 §3.1, §4: this item, §4's sequence diagram, its claim checks and
   N-01 apply to OIDC issuers; GitHub, an OAuth 2.0 issuer of kind `github`, has its own controls
   (`state` bound to the preauth cookie, PKCE S256, the per-issuer callback path, Lem's own code
   exchange).*
   *Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §2, [ADR-0011](0011-publishing-apps.md) §4.1):* after the alpha, authorisation is the owner's, or
   an active grant's on one resource: a share to a named Lem user, or a publication to visitors
   without a Lem account. Tenants stay personal.
   *Withdrawn in part 2026-12-08 (ADR-0011 withdrawn):* there are no publications or visitors;
   a non-owner's authorisation is an active share to a named Lem user (ADR-0010).
2. **Enrollment:** RFC 8628-style codes with the device key bound at start.
   - A signed-in human approves.
   - The **engine then displays who approved and into which tenant, and requires local confirmation**
     (interactive `yes`, or `--expect-issuer` + `--expect-account`) before anything is created. Enrollment never
     completes automatically.
   - No pre-filled verification link.
3. **Machine credential:** the enrolled Ed25519 public key. Every control connection is authenticated
   by a signature over a fresh server challenge. There is no bearer secret, no human token and no
   expiry. Clone detection raises alerts only and never suspends.
   - **No planned key rotation in v1:** a machine that needs a new key re-enrols.
4. **Permits:** EdDSA JWTs.
   - A *connection permit* names one machine and exactly one resource ID and is valid for 60 s. It is
     bound to the browser's DTLS certificate (`cnf.x5t#S256`, the RFC 8705 pattern) and carries the
     transport mode.
   - An *operation permit* binds one ADR-0004 operation key and request hash.
   - The host verifies both itself and maps them onto ADR-0004's `Grant`.
5. **Peer binding:**
   - The host signs its own DTLS fingerprint and the permit hash with the device key (`M_host`).
   - The host accepts only the DTLS certificate the permit names.
   - The BitBang RSA payload, access codes, pairing and legacy request paths are **removed**.
6. **Lease and revocation:**
   - One lease value: 300 s, extended over the control channel (unsigned) while the connection's own
     user, session and signaling socket are valid.
   - One revocation message: ADR-0004 `policy.revoke{epoch, permit_ids}`.

## 3. Trust boundary and what each party holds

**Control-channel equivalence (normative).** The following are each **equivalent to a compromised
CP**:

- anything that can read or rewrite the engine's control WSS;
- anything that can read or rewrite the browser's HTTPS or WSS to the CP;
- in particular, a TLS-terminating load balancer or reverse proxy in front of the CP, and any relay
  process inside it.

Such a party can install trust anchors, deliver permits, extend leases and swap the host keys that
browsers are given.

**"Signaling-only attacker"** in this ADR means only these:

- a routing bug inside the CP;
- another enrolled host that injects messages;
- the TURN path.

| Party | Holds | Never holds |
|---|---|---|
| Browser, management origin (dashboard top page) | The session cookie (HttpOnly). Per connection: the permit, the host key returned with it, `cid`, and the expected `fp_B`. The signaling WSS | Any private key, provider tokens |
| Browser, resource origin (runtime frame, ADR-0003) | The RTCCertificate (non-extractable private key) and the RTCPeerConnection | Permit, cookie |
| CP | `User`, `Identity(iss,sub)`, `Tenant`, `Membership`, `Machine` (pub, `key_version`, all keys it ever held, status, continuity tokens), `Enrollment`, `Connection`, `Session` (cookie hash plus an independent random `sid`), audit records. Permit-signing key in a file outside the DB *(provisional)* | Device private keys, payloads |
| Engine (`$XDG_STATE_HOME/lem/`, ADR-0004 §8 rules) | `identity.key` (PKCS#8, 0600, permissions checked on load). `enrollment.json`: `machine_id`, `cp_origin`, owner principal, `key_version`, permit anchors, continuity token. ADR-0004 `state.json`: `policy_epoch_max`, revoked permits. In memory: the clock offset, the `jti` cache, connections with leases | Any human credential |

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.1, [ADR-0011](0011-publishing-apps.md) §6.3):* the engine also holds the **grant list** (shares and
publications), the authority for every non-owner. A new party, the **visitor** browser on a
publication's origin, holds a visitor session cookie for that one publication and, per
connection, a visitor permit; never a Lem session, a private key or a provider token.
*Withdrawn in part 2026-12-08 (ADR-0011 withdrawn):* the grant list holds shares only, and there is no
visitor party.

## 4. Users, sessions, tenants

```mermaid
sequenceDiagram
    participant B as Browser
    participant C as Control plane
    participant I as OIDC provider
    B->>C: GET /auth/login?return_to=/path
    C->>C: state, nonce, PKCE verifier, preauth row (10 min, capped per IP)
    C-->>B: 302 authorize, Set-Cookie __Host-lem_preauth (Secure, HttpOnly, Lax)
    B->>I: authenticate (code_challenge S256, state, nonce, max_age for step-up)
    I-->>B: 302 /auth/callback/ISSUER-SLUG?code&state&iss
    B->>C: callback + preauth cookie
    C->>C: state matches cookie row, single use. iss equals issuer (required if advertised)
    C->>I: code + verifier (client auth)
    I-->>C: id_token (other tokens discarded)
    C->>C: Lem claim checks, upsert User by (iss, sub), create personal tenant
    C-->>B: Set-Cookie __Host-lem_session with a NEW value, 302 to the validated return_to
```

**Providers:** Google plus any generic OIDC issuer *(provisional)*. Each issuer has its own
`redirect_uri` path to prevent mix-up. *Superseded by ADR-0007 §3.1: Google, GitHub (kind
`github`, not OIDC) and any OIDC issuer by configuration.*

**Libraries:** `golang.org/x/oauth2` and `coreos/go-oidc/v3` [A]. **Lem runs its own checks** in
addition to the library's, and N-01 tests them against a permissive stub:

1. `alg` is in {RS256, ES256, EdDSA}.
2. `iss` matches exactly.
3. `aud` contains `client_id`, and `azp == client_id` when `aud` has more than one value.
4. `exp`, `iat` and `sub` are present.
5. `nonce` matches.
6. `auth_time` is present when `max_age` was sent. *Dropped by ADR-0007 §3.3: `auth_time` is
   display and audit only.*

**Identity:** `(iss, sub)`. Email is for display only; it is never used to link accounts.

**`return_to`:** must be a path starting with a single `/`. A second `/`, a `\` or an encoded form
is rejected.

**Session:**

- Cookie `__Host-lem_session` is 32 random bytes, `Secure; HttpOnly; Path=/; SameSite=Lax`.
- The DB stores `SHA-256(cookie)`, a separate random `sid` (used in permits), `auth_time` (taken from
  the id_token's `auth_time`), and idle and absolute expiries: 7 d / 30 d *(provisional)*.
- Logout revokes the session (§10).

**CSRF (load-bearing):**

- Every **cookie-authenticated** non-GET request and WSS upgrade must carry `Origin` equal to the
  dashboard origin. A missing `Origin` is rejected.
- Engine endpoints are not cookie-authenticated and are exempt.
- GET endpoints have no side effects.
- App origins can be same-site with the dashboard, so `SameSite` alone does not protect.

**Step-up:** required for enrollment approval and for machine replacement (§11).

- `now − auth_time ≤ 10 min`, otherwise re-authenticate with `max_age=0`.
- The re-authentication must return the same `(iss, sub)`.

*Superseded by ADR-0007 §3.3: freshness is the time of the session's last successful callback (its
sign-in or a later step-up, `sessions.last_auth_at`), not `auth_time`; a stale or absent `auth_time`
neither blocks nor grants. The round trip still goes to the same issuer (`max_age=0` for OIDC
issuers), must return the same `(iss, sub)` for the same session, and rotates the cookie.*

**Tenants:**

- `Tenant{id, kind: personal}`, `Membership{tenant, user, role: owner}`, created on first login.
- `authorize(user, action, resource)` allows only the owner of `resource.tenant` in the alpha.
- Unknown and unauthorised resources get identical `404 not_found` responses.

## 5. Encodings and vectors

Signatures never cover JSON. They cover:

```
D(s)     = ASCII(s) || 0x00                    domain tag
str16(s) = u16be(len) || ASCII(s)              s must match ^[\x21-\x7e]{1,255}$, otherwise reject
F32(x)   = exactly 32 bytes
fp(x)    = 0x01 (sha-256) || F32(x)
u32be    = fixed 4 bytes
```

**Encoding rules:**

- IDs are ASCII by grammar. `cp_origin` is the ASCII serialization of an **https** origin: lower-case
  scheme and host, the host made of LDH labels of at most 63 characters with no trailing dot (IPv6
  literals are refused), an explicit port only if it is not 443, and no trailing slash.
- Binary values in JSON are base64url **without padding**. Strict decoding rejects padding, any
  character outside the URL alphabet (CR and LF included), a length of 1 mod 4 and non-zero
  trailing bits. Encoded this way: `host_key.pub` (32 bytes), `HP` (64 bytes), `cnf.x5t#S256` and the
  `fp_B` of `POST /v1/connections` (both the 32-byte certificate hash), `rqh` (32 bytes), and the
  continuity token.
- Signatures are Ed25519 (RFC 8032), verified **strictly**: a public key `A` or a signature point `R`
  that is not canonically encoded, or is of small order, is refused, and so is `S ≥ L`; otherwise
  cofactorless verification. A key is **admitted** (a device key at enrollment, a permit anchor from
  `auth.ok`) only if it is also of prime order `L`. That refuses mixed-order keys, on which a
  cofactored verifier (some WebCrypto engines) and a cofactorless one could disagree.
- `permit_hash = SHA-256(ASCII compact JWS exactly as received)`.
- In `M_auth`, `continuity_token` is hashed as its raw bytes (after base64url decoding); an absent
  token hashes the empty string. `key_version` is at least 1 in every layout.

| Name | Bytes | Signer |
|---|---|---|
| `M_confirm` | `D("lem-enroll-confirm-v1") ‖ str16(cp_origin) ‖ str16(enrollment_id) ‖ F32(device_pub) ‖ F32(enroll_challenge) ‖ str16(decision "accept"\|"reject") ‖ str16(tenant_id) ‖ str16(owner_user_id)` | device key |
| `M_auth` | `D("lem-engine-auth-v1") ‖ str16(cp_origin) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(challenge) ‖ F32(SHA-256(continuity_token))` | device key |
| `M_host` | `D("lem-connect-host-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H)` | device key |

`M_auth`'s tag was `lem-agent-auth-v1` until v0.1.4, which renamed it with the control endpoint
(`/v1/engine/control`). An `M_auth` signature answers one connection's challenge and is checked at
once; nothing signed under the old tag is stored anywhere, so the change needs no migration.

**SDP fingerprint grammar.** Go and TS share this grammar and its vectors.

1. Split the SDP on LF and strip one trailing CR from each line. Any other CR rejects the SDP.
2. A line is a fingerprint line if, with every character outside 0x21–0x7e removed and A–Z folded to
   a–z, it starts with `a=fingerprint`. Session-level and media-level lines both count. Lookalikes
   that some SDP parsers honour (` a=fingerprint:`, a tab or a no-break space in front,
   `a =fingerprint:`, `a=fingerprint :`) are therefore fingerprint lines, and rule 3 rejects them.
   Case folding is ASCII-only everywhere in this grammar.
3. Each fingerprint line must match `a=fingerprint:<hash> <hex>` exactly:
   - the prefix and `<hash>` equal `a=fingerprint:` and `sha-256` case-insensitively;
   - `<hex>` is `HH(:HH){31}`, all upper case or all lower case;
   - there is no other whitespace.
4. There must be at least one fingerprint line, every one must be valid, and all must carry the same
   value. Otherwise the SDP is **rejected**.
5. Whether some engine emits an extra `sha-384`/`sha-512` line, which this grammar rejects, is a
   browser test (B-2).

**Human fingerprint:**

- Compute `SHA-256(raw pub)`.
- Encode it in RFC 4648 §6 base32 with alphabet `ABCDEFGHIJKLMNOPQRSTUVWXYZ234567`, upper case, no
  padding.
- Take the first 20 characters and show them as `XXXX-XXXX-XXXX-XXXX-XXXX`.

**`protocol/identity-v1-vectors.json`** is consumed by the Go and browser (JavaScript) tests and
lands before any implementation; permit cases are in `protocol/permit-v1-vectors.json`. Both are
generated by `internal/protocol/vectorgen` from fixed test keys. The identity file contains:

- each `M_*`, as field inputs, message hex and a deterministic signature;
- str16 reject cases (empty, 256 bytes, a space, non-ASCII);
- base64url reject cases (padding, trailing bits);
- an Ed25519 non-canonical `S` and a small-order key, both rejected;
- SDP fingerprint cases: LF and CRLF, case variants, session-level and media-level lines, two
  distinct values, a mixed algorithm, a sha-1 line only, malformed hex, trailing whitespace,
  lookalike lines and a bare CR;
- the human-fingerprint vector.

## 6. Enrollment

```mermaid
sequenceDiagram
    participant A as Engine
    participant U as Human at the machine
    participant B as Browser
    participant C as Control plane
    A->>A: generate Ed25519 key, write identity.key 0600 atomically
    A->>C: POST /v1/enrollments {device_pub, hints}
    C-->>A: enrollment_id, device_code, user_code, verification_uri, enroll_challenge
    alt Desktop
        A->>B: open verification_uri (no code in the URL)
    else Headless
        A->>U: print verification_uri
    end
    A->>U: print user_code and key fingerprint
    U->>B: sign in (step-up), type user_code
    B->>C: POST approve {user_code, tenant_id, alias} with Origin check
    loop every interval (slow_down adds 5 s)
        A->>C: POST exchange {device_code}
        C-->>A: authorization_pending
    end
    C-->>A: approved {approver name, email, email_verified, issuer, tenant name, ids}
    alt Interactive
        A->>U: Approved by NAME EMAIL (verified, ISSUER) into tenant T. Type yes to give this account control
        U->>A: yes (anything else rejects)
    else Non-interactive
        A->>A: compare with --expect-issuer and --expect-account (and optional --expect-tenant), mismatch rejects
    end
    A->>C: POST confirm {device_code, decision, sig over M_confirm}
    C->>C: verify sig with key bound at start, consume once, create Machine
    C-->>A: machine_id, key_version=1, owner principal, continuity_token, permit anchors
```

**Rules:**

- **Start** is unauthenticated and rate limited: 10/h per IPv4 address or IPv6 /64, and 100/h per
  IPv6 /48. At most 3 pending per address. These per-source limits are the only ones that refuse.
  A global count of well-formed starts raises an alert and slows starts down when passed; it never
  refuses, so no one actor can close enrollment for everyone. *(Amended after control-core review
  1, R2.)*
  - `device_code` is 32 random bytes; the CP stores only its hash.
  - `user_code` is 8 characters from `BCDFGHJKLMNPQRSTVWXZ` (RFC 8628 §6.1). Input is normalised to
    upper case with dashes and spaces removed.
  - `enroll_challenge` is 32 bytes, bound to this enrollment and consumed on success.
  - Lifetime 600 s.
  - The start is refused (409) if `device_pub` was **ever** recorded for any machine, and refused
    (400) for a small-order key.
- **Approve** requires a session, step-up and the Origin check.
  - `user_code` lookups allow 10 failures per **user** per 10 min (a per-session count is reset by
    signing in again). A global failure count raises an alert and slows lookups down when passed;
    it never refuses a correct code. *(Amended after control-core review 1, R1.)*
  - The page shows the hints, the key fingerprint and the start network (the IPv4 /24 or IPv6 /48,
    not the address), and says: *"Type a code
    only if `lem enroll` is showing it on a machine in front of you. Never type a code someone
    sent you."*
- **Exchange** (polling) carries `device_code` only. Once the enrollment is approved, the response
  reveals the approver to the holder of `device_code`, which never leaves engine memory.
- **Confirm** is the only step that creates a machine.
  - It requires `M_confirm`, signed by the key bound at start, naming the exact tenant and approver.
  - The consume is atomic: `UPDATE … SET consumed_at=now WHERE id=? AND status='approved' AND consumed_at IS NULL AND expires>now`.
    One row must change, in the same transaction that inserts the `Machine`. A unique index on
    `Machine.pub` is the second guard.
  - `decision: reject` marks the enrollment denied and notifies the approver. The audit event is
    `enrollment.denied` with reason `engine_rejected` (until v0.1.4 `agent_rejected`; migration 12
    gave those rows the new code).
- **Non-interactive** enrollment without `--expect-issuer` and `--expect-account` is refused.
  - Non-interactive matching takes **both** `--expect-issuer <issuer URL>` (exact match) and
    `--expect-account <email>` (verified email, compared case-insensitively). This follows the
    `(iss, sub)` identity rule used everywhere else.
  - The CP reports `email_verified: true` only for issuers that the operator marks as authoritative
    for email; no issuer is marked by default, and the example configuration marks Google.
    Otherwise the email is unverified and never matches. *(Ruling on control-core review 1.)*
  - The approver identity shown comes from the CP, so confirmation protects against code theft. It
    does not protect against a compromised CP (§3).
- The confirmed approver becomes ADR-0004's `Verifier.Owner()`:
  `Principal{Issuer: cp_origin, Subject: user_id, Tenant: tenant_id}`.

**What the codes are.**

- `user_code` is a **short-lived bearer credential for approving**. Anyone holding it can approve.
- The local confirmation is what stops a thief from taking the machine: the review's B1 direction,
  where the attacker approves into its own tenant.
- The pre-filled `verification_uri_complete` is not offered. It would make the other direction (a
  victim approving an attacker's machine into the victim's tenant) a one-click phish.
- That direction remains possible if the victim can be talked into typing a code. Its impact is
  more than "no authority" (§12, row "Rogue enrolled machine"):
  - the rogue machine sees anything the victim types into it;
  - it serves attacker-controlled script on a Lem resource origin;
  - it learns permit metadata.

## 7. Machine credential

### 7.1 Control-channel authentication

1. The engine dials `wss://<cp>/v1/engine/control` with full TLS validation: system roots, or a
   configured CA file for self-hosting.

   **The endpoint, not the version (v0.1.4).** `auth.*`, `hello` and `hello_ack` are frozen at v1
   forever, and `hello` carries the version negotiation, so a change to them cannot be negotiated.
   v0.1.4 renamed their members and `M_auth`'s tag (the agent became Lem Engine) by moving the channel
   from `/v1/agent/control` to `/v1/engine/control`; the freeze holds per endpoint. `wire.Version`
   stayed 1: v1 at `/v1/engine/control` has only ever meant the renamed messages, no engine speaks
   the old ones there, and a 2 would buy nothing, since `hello.proto` holds 1 forever. The CP answers
   the retired endpoint 410 Gone, before any upgrade, authentication or audit; a v0.1.3 engine logs
   the refused handshake and retries on its normal backoff.
2. The CP sends `auth.challenge{challenge}`. The challenge is 32 bytes, bound to this socket, single
   use and valid for 30 s.
3. The engine replies
   `auth.response{machine_id, key_version, continuity_token, engine_time, sig: Ed25519(M_auth)}`.
4. The CP checks, in this order. Every failure is the same 4001; a valid signature from a revoked
   machine gets 4010, and the engine stops retrying.
   1. The challenge is unspent; it is spent now.
   2. The machine exists and the signature verifies with its current key. No status is revealed
      before this point.
   3. The machine's status.
   4. The continuity token (§7.2).
5. The CP sends `auth.ok{continuity_next, permit_anchors}`, followed by ADR-0004 `hello`/`hello_ack`.
6. The engine writes `continuity_next` to disk (fsync, rename) and then sends `continuity.ack`.
   **The CP routes no `connection.request` or `operation.request` to a session before its ack**, and
   closes sessions that do not ack within 10 s.
7. Sessions are closed at 24 h (4000). Reconnect backoff is 1 s × 2 up to 60 s with ±20 % jitter.

Restart, reboot and 30 days offline all reuse `identity.key` and `enrollment.json`. Nothing expires.

### 7.2 Clone detection (alerts only, never suspend)

**Continuity token.** The CP keeps `cur` and an optional `pending`.

- On authentication with `t == cur`, the CP creates a new `pending` and sends it.
- On `continuity.ack`, it sets `cur = pending`.
- On authentication with `t == pending`, it sets `cur = pending` and accepts. This covers an engine
  that persisted the token but whose ack was lost.
- Any other `t`, including an absent token: the CP **accepts the session and raises a
  `machine.clone_or_rollback` alert** to the owner (audit record plus dashboard banner).

| Case | Outcome |
|---|---|
| Legitimate: persisted then acked; acked then socket dropped; persisted but ack lost; crashed before persisting | `t ∈ {cur, pending}`: no alert. The engine persists before it acks, so `cur` never runs ahead of the disk |
| Half-open old socket while the engine reconnects | Token is valid: no alert. The new session supersedes the old one (4009) |
| Clone authenticates while the original is offline, and acks | Original returns holding the old token: **alert** |
| Clone never acks | Gets no routed traffic, and is closed at 10 s. The original stays valid. Every later clone session either acks (detected when the original returns) or stays useless |
| Clone and original alternate | The first to present a superseded token raises the alert |
| State directory restored from a backup | Alert ("clone or rollback"). Intended |

**Duplicate live sessions.** When a new session authenticates, the CP pings the session it is
superseding. If that session answers within 5 s, both are alive, and the CP raises
`machine.duplicate_session`, keeping the newer one. A dead half-open socket does not answer, so it
raises nothing.

**Residuals:**

- A clone used only while the original is offline goes undetected until the original returns.
- A stolen key lets the holder impersonate the host to its users until the owner removes the machine
  or re-enrolls it (§11). That gap is the cost of choosing alerts over suspension.

### 7.3 Clock

- On every authentication the engine records `server_time` from `hello_ack` and its **monotonic**
  clock reading at receipt (`mono_at_receipt`). Each authenticated session re-anchors CP time, in
  either direction, so one bad `server_time` is corrected by the next session.
- It evaluates permit `nbf`/`exp`/`iat` in **CP time**, with ±30 s tolerance:
  `cp_now = server_time + (mono_now − mono_at_receipt)`.
- A step in the wall clock therefore cannot fail permits: for example an NTP correction after boot
  on a device with no hardware clock, or a WSL or VM resume.
- The revoked list is pruned on the same `cp_now`.
- The `jti`/`cid` used-cache drops an entry at its monotonic deadline, which is the moment
  `exp + 30 s` was estimated to fall in CP time when the entry was inserted.
  - That estimate can be wrong. CP time can also re-anchor backwards, or have been ahead at first use
    and then be corrected. Either way, a permit whose entry was dropped can be inside its validity
    window again.
  - The host therefore keeps a **prune watermark**: the largest `exp + 30 s` of any dropped entry,
    taken from the claims and never from a clock. A permit whose `exp + 30 s` is at or below the
    watermark is refused as a replay. A used permit is refused whether its entry is still cached or
    was dropped.
  - Fresh permits are unaffected **only while the CP's clock is consistent**. If the CP's clock was
    ahead when a permit was used, and is then corrected, the watermark sits in the corrected future
    and would refuse every fresh permit as a replay for as long as the error.
  - **Clock regression.** A re-anchor backwards by more than the 30 s tolerance is a CP clock
    regression. The host then, in this order:
    - drops the entries already due (otherwise the next check would drop them and raise the
      watermark again);
    - lowers the watermark to the new `cp_now`;
    - keeps every other entry, so those used permits stay refused while their entries last, and
      caps each kept entry's horizon at the corrected time at which it will be dropped, so that
      dropping it later does not raise the watermark beyond corrected time;
    - logs the regression and reports it to the CP (wire `engine.notice`, code
      `cp_clock_regression`).
  - **What this trades:** a permit used under the wrong clock can be accepted again, once its entry
    is dropped, until its `exp + 30 s` in the corrected time. That needs the permit delivered again over the
    control channel, which only a party already treated as a compromised CP can do (§3). A
    connection permit is also useless without the browser's certificate key, and an operation
    permit meets the ADR-0004 idempotency key.
- The host's CP time lags the CP by at most 30 s; the revocation retention in §10 depends on that
  bound. It holds by construction, **provided the CP stamps `server_time` when it sends
  `hello_ack`** (not earlier, for example at authentication): the engine reads `hello_ack` under a
  30 s deadline set right after it sends `hello`, so the message's transit, and with it the lag,
  is at most 30 s; a slower `hello_ack` ends the session instead.
- The CP computes skew from `engine_time` and shows it to the owner when it exceeds 60 s.
- **Leases use only the engine's monotonic clock** (§10). This is consistent with ADR-0004 §6.2: CP
  time is used for permit checks, never for leases.
- Trusting `server_time` gives the controller of the control channel nothing it does not already
  have (§3).

## 8. Permits

### 8.1 Connection permit

The header is `{"alg":"EdDSA","typ":"lem-conn+jwt","kid":…}`. Any other header parameter (`jku`,
`jwk`, `x5u`, `x5c`, `crit`) rejects.

```json
{"iss":"https://app.lem.example","aud":"lem:machine:m_01J…","sub":"u_01J…","ten":"t_01J…",
 "sid":"<22-char random session id>","jti":"<22-char random>","cid":"<22-char random>",
 "iat":1795800000,"nbf":1795800000,"exp":1795800060,"pev":4,"mkv":1,"trn":"relay",
 "res":"trm_01J…","act":"terminal.attach",
 "cnf":{"x5t#S256":"<b64url SHA-256 of the browser's DTLS certificate (DER)>"},"pv":1}
```

**Resource grammar.** A permit names exactly one resource, because each resource origin holds its
own connection (ADR-0003). It does so with two required strings, `res` and `act`, which replace
the earlier `scp` list. `scp` in any form, or `res`/`act` as an array or object, rejects.

- The action decides the kind. `act: "terminal.attach"` takes a `trm_` ID, and `act: "app.open"`
  takes an `app_` ID.
- `res` is an exact ADR-0004 ID: `trm_`/`app_` followed by a 26-character ULID in canonical upper-case
  Crockford base32, first character `0`–`7`. Prefixes and wildcards cannot be expressed.
- No `machine` resource is allowed in a connection permit, so there is no machine-wide attach.
  Creation is an operation (§8.2).

**Claim rules (both permit types):**

- Every claim listed for the type is required, with its type. Any other claim rejects: a new claim
  needs a new `pv`.
- Integers are canonical JSON integers (no sign, fraction, exponent or leading zero) in
  `0..2^53−1`. `mkv` is in `1..2^32−1`, and `pv` is exactly `1`.
- `jti`, `cid` and `sid` are base64url of exactly 16 bytes (22 characters).
- `iat ≤ nbf < exp`. The CP mints both permit types with `iat = nbf = now` and `exp = now + 60 s`.
  The host accepts `exp − iat ≤ 120 s` for a connection permit and `≤ 60 s` for an operation permit.

*Amended 2026-12-04 ([ADR-0010](0010-sharing-between-users.md) §6.2, [ADR-0011](0011-publishing-apps.md) §8.1):* a **guest permit** is this permit with `grt` (the
grant that admits a non-owner) and the action `terminal.view`, at the next free `pv`; ADR-0009's
`hpk` competes for the same number, and whichever lands second takes the next one. A third type,
`lem-visit+jwt`, carries **visitors** to a publication: `act: "app.visit"`, `grt`, and no `sub`,
`ten` or `sid`. ADR-0010 §6.2 tabulates the family.
*Withdrawn in part 2026-12-08 (ADR-0011 withdrawn):* the guest permit stands; the visitor permit
(`lem-visit+jwt`, `app.visit`) is not planned.

**Transport:** `trn` is `auto` or `relay`. With `relay`, the host gathers and sends only relay
candidates, whatever the unsigned request says.

**Mapping to ADR-0004:** the engine's `Verifier.ForConnection(permit, ConnBinding{cid, local_fp, transport})`
runs at `connection.request`, before any PeerConnection exists. The browser's fingerprint is not
known yet, so it is not part of the binding: `fp_B` is checked when the answer arrives, and the
peer certificate after DTLS (§9). The call returns a `Lease` whose `Grant` is:

| Grant field | Source |
|---|---|
| `PermitID` | `jti` |
| `Principal` | `{iss, sub, ten}` |
| `Machine` | `aud` without its prefix |
| `Scopes` | one scope: `res`, with `act` as its one action |
| `NotAfter` | the lease end (§10) |
| `PolicyEpoch` | `pev` |

### 8.2 Operation permit

- Header `typ: "lem-op+jwt"`.
- Claims: the same `iss, aud, sub, ten, jti, iat, nbf, exp, pev, mkv, pv` (§8.1 claim rules), and no
  `sid`, `cid`, `trn` or `cnf`, plus:
  - `opk`: the ADR-0004 operation key;
  - `rqh`: the RequestHash, base64url of 32 bytes (below);
  - `res` and `act`: the one resource and action. `terminal.create` and `app.create` take this
    machine's ID as `res`. `terminal.stop` takes a `trm_` ID, and `app.delete` takes an `app_` ID.
- **RequestHash.** The operation request is one JSON document. The CP treats it as opaque bytes and
  computes `rqh = SHA-256(D("lem-op-request-v1") ‖ raw request bytes)`. It puts `rqh` in the
  permit and relays those exact bytes unchanged to the engine.
  - The engine hashes the bytes it received and compares the hash with `rqh`. Only then does it
    parse the document, strictly: one object, no duplicate members, at most 16 KiB.
  - The document carries the idempotency key and the target, so both are covered. Its `key` must
    equal `opk`.
  - There is no canonical form. Two documents that differ only in whitespace hash differently, and
    "absent versus empty", lists, maps and Unicode need no rule.
- No `cnf`. The permit travels inside ADR-0004 `operation.request` on the control channel. It
  protects against routing bugs (`aud`, `ten`), not against a party that controls that channel (§3).
- `ForOperation(permit, opKey, reqHash)` checks `opk == opKey` and `rqh == reqHash` (ADR-0004 T25).

### 8.3 Host checks for either permit, in order

Any failure means no PeerConnection, no candidates and no operation. The host sends a uniform
`connection.error{cid, code:"rejected"}`, or the ADR-0004 `not_found` result, and reports the reason
code to the CP for audit.

1. The message size is within its limit (`connection.request` ≤ 16 KiB; ADR-0004 envelope ≤ 256 KiB).
2. Header:
   - `alg == "EdDSA"`;
   - `typ` is the expected one for this message;
   - `kid` is in the anchors from the **current** control session;
   - no other header parameter is present.
3. The signature verifies over the exact received bytes, with strict Ed25519 (§5). Lem parses the
   compact JWS with its own minimal strict implementation, not a JWT library:
   - exactly three non-empty strict base64url segments;
   - a header that is exactly `{alg, typ, kid}`, checked before the signature;
   - claims parsed only after the signature verifies.

   A library would keep the last of duplicate members, accept `"exp":"123"`, and check time against
   the wall clock (ruling B1).
4. Lem's `Validate()` checks every claim listed above for presence and type, and `pv == 1`. It does
   not rely on library defaults.
5. Bindings:
   - `iss == cp_origin`;
   - `aud` is a string (never an array) equal to `"lem:machine:" + machine_id`;
   - `ten` is the owner's tenant;
   - `mkv == key_version`;
   - for a connection permit, `cid` equals the message's `cid`.
6. Time, in CP time (§7.3): `nbf − 30 ≤ t < exp + 30`, `iat ≤ nbf < exp`, and `exp − iat ≤ 120` for
   a connection permit or `≤ 60` for an operation permit (§8.1).
7. `pev ≥ policy_epoch_max`, `jti` is not on the persisted revoked list, and neither `jti` nor `cid`
   is in the in-memory used cache (kept until `exp + 30 s`, §7.3).
8. The resource grammar (§8.1/§8.2) holds, and the named resource exists with a matching kind.
   Anything else **rejects the whole permit**; Lem never intersects silently (cf. BitBang
   `terms.go:113-115`).
   - **One exception, for resends (ADR-0004 §3.4).** An operation permit whose resource no longer
     exists passes item 8 only if it is an exact replay of an operation the engine has finished:
     the same principal (the owner), operation key, RequestHash and target. An example is the
     resend of a `terminal.stop` or `app.delete` that succeeded. The engine then returns the
     existing operation. This is `VerifierConfig.Replay`, consulted only when the resource check
     fails; the `jti` replay cache still applies.
9. ADR-0004 §6.3 admission: `Principal == Owner()`.
   *Amended 2026-12-04 (ADR-0010 §6.3, ADR-0011 §8.2):* or a non-owner whose `grt` names a live
   grant in the engine's own list for that user, resource and action. A visitor permit has no
   `ten`, so item 5's tenant binding does not apply to it, and the publication checks replace this
   item.
   *Withdrawn in part 2026-12-08 (ADR-0011 withdrawn):* the visitor permit and publication checks
   are not planned; the non-owner case is the guest permit's live grant only.

## 9. Connect and peer binding

```mermaid
sequenceDiagram
    participant T as Top page (management origin)
    participant F as Runtime frame (resource origin)
    participant C as Control plane
    participant H as Engine
    F->>F: cert = RTCPeerConnection.generateCertificate(ECDSA P-256)
    F->>F: fp_B = strict parse of a throwaway createOffer() with that cert
    F->>T: postMessage fp_B (exact source and origin checks)
    T->>C: POST /v1/connections {machine, resource, fp_B, transport}
    C->>C: authorize owner, mint permit P (cnf = fp_B, trn, 60 s)
    C-->>T: cid, P, host_key {pub, key_version}, ice_servers
    T->>C: signaling WSS connection.open {cid}
    C->>H: connection.request {cid, P}
    H->>H: section 8.3 checks, no PeerConnection before they pass
    H->>H: PC (relay-only if trn=relay), offer with fp_H, HP = Sign(M_host)
    H->>C: connection.offer {cid, sdp, HP}
    C->>T: routed only if cid is this machine's and this session's
    T->>T: strict fp_H, verify HP over M_host rebuilt from its own values
    T->>F: offer SDP
    F-->>T: answer SDP made with cert
    T->>T: answer fp equals the fp_B it requested, else abort
    T->>C: connection.answer {cid, sdp}
    C->>H: connection.answer
    H->>H: strict fp_B equals P.cnf, lease and revocation still live, then SetRemoteDescription
    H-->>F: ICE + DTLS, both certificates enforced
    H->>H: after the handshake, SHA-256(peer certificate DER) equals P.cnf
    H->>F: stream 0 first frame session.hello {cid}
    F->>H: SYNs per ADR-0004 section 6.3, each admitted against the Lease
```

**Browser, on the offer.** Any failure aborts without answering, shows "host identity check failed"
and reports `connection.client_error`. *Amended (browser runtime review 1):* the **top page** runs
steps 1–3 on the offer as signaling delivered it, then posts that same offer to the frame; the frame
applies only an `offer` from the top page (ADR-0003 §5 checks), once per connection, re-parses
`fp_H` strictly and does step 4. The frame holds no permit and verifies nothing itself.

1. The offer is for this tab's `cid`.
2. `fp_H` is extracted by the §5 grammar.
3. `HP` verifies with WebCrypto Ed25519 over `M_host`, built from the browser's own `cp_origin`,
   `cid`, `machine_id`, `key_version`, `permit_hash` and `fp_H`. There is no JS fallback *(provisional;
   browser test B-1)*.
4. Only then does the frame call `setRemoteDescription`.

**Host, on the answer.** Any failure closes the PC.

1. `cid` is pending, within the 30 s handshake deadline.
2. `fp_B` is extracted by the grammar and equals `P.cnf`.
3. The lease is re-checked against `policy_epoch_max` and the revoked list, which closes the
   handshake-time revocation race.
4. `SetRemoteDescription`.
5. After DTLS completes, the host recomputes the peer certificate's hash and compares it with
   `P.cnf` [A: pion exposes the remote certificate]. This check does not depend on pion's own
   fingerprint enforcement, and it is **mandatory**. The connection's lease moves from pending to
   answered (step 2) to established (this step), and it grants nothing, so no SYN is admitted,
   until it is established. The 30 s handshake deadline runs until then.
6. The first stream-0 frame is `session.hello`. The browser rejects any other first frame.

**The only connection entry is `connection.request` with a permit.** The fork deletes:

- the `request` and `pair_request` dispatch [V `serve_listen.go:73,77`];
- `HandlePairRequest`/`HandlePairAnswer` [V `connection.go:645,814`] and `PairingMode`;
- the access code, link codes and the `links` table;
- the RSA identity, `encrypted_request`, `verify_nonce_hash`;
- the challenge-less verify form.

The CP routes `connection.offer`, `connection.ice`, `connection.error`, `connection.established` and
`connection.closed` from a host only for `cid`s it assigned to that machine, and only to the signaling
session that opened them. It routes a host's `operation.result` by (machine, `request_id`) to the
request, and by (machine, key) to the requesting session. It never relays the host's audit `reason`
from either message.

**Why this suffices against a signaling-only attacker (§3):**

- The host completes DTLS only with the holder of the private key of a certificate that a CP-signed,
  fresh permit names.
- The browser completes DTLS only with a certificate whose fingerprint the enrolled device key signed
  for this permit. `permit_hash` covers the fresh `fp_B` and `jti`, so `HP` cannot be replayed.
- Substituting either fingerprint breaks a check.
- A permit is useless without the browser's non-extractable certificate key, so permit replay needs
  no challenge.
- Another enrolled host cannot produce `HP` for this machine.
- DTLS then protects payloads. TURN sees ciphertext.

**Certificate binding versus the first draft's separate `cnf` key: adopted.**

- **Strength:**
  - In both designs the top page vouches for a fingerprint reported by the frame, so the hostile-frame
    residual is identical.
  - The DTLS handshake itself proves possession of the private key live (RFC 8705's argument). That is
    at least as strong as a separate signature over `fp_B`.
- **Simplicity:** it removes the P-256 key, P1363 handling, `M_client` and `c_H`.
- **Better seam:** where the browser lets the top page generate the certificate and hand it to the
  frame (Chromium and Firefox; WebKit refuses), the top page knows `fp_B` independently, and the relay
  residual closes. That is ADR-0003's step.
  *Erratum (ADR-0003 revision 2): pinning is LATER in ADR-0003, not in the alpha. The v1 residual
  in §12 stands as written, on every engine.*
- **Cost:** the frame must exist and generate a certificate before the permit request, a few
  milliseconds. Fingerprint extraction from a throwaway `createOffer()` is used because
  `RTCCertificate.getFingerprints()` support varies by engine [A]. Browser test B-3.

## 10. Lease and revocation

**Lease:**

- One value, 300 s, on the engine's monotonic clock.
- When the permit is verified at `connection.request`, `lease_until = mono_now + 300 s`. A connection
  that is not established (§9, host step 5) within the 30 s handshake deadline closes at the
  deadline.
- The monotonic clock stops while the machine is suspended, so the 300 s is awake time, not wall
  time.
- The CP sends `lease.extend{cid}` (unsigned, on the control channel) every 120 s while **all** of
  these hold for the Connection's **own** principal:
  - the user is active and still owns the tenant;
  - its session is valid;
  - the signaling WSS that opened it is still connected.
- On each `lease.extend`, the host sets `lease_until = mono_now + 300 s`, and closes the connection
  when `mono_now ≥ lease_until`.
- The socket condition bounds a hostile frame's relay to ≤ 300 s after the tab closes. It also means
  a backgrounded iOS tab or a CP outage ends terminals within 5 min (Q2).

**Revocation** uses one message, ADR-0004 `policy.revoke{epoch, permit_ids}`:

- The CP stops extending and issuing the moment the DB changes.
- **Targeted**: `permit_ids` lists the affected connections' and operations' `jti`s. The host closes
  them, including pending handshakes, and persists each ID for **180 s of CP time from receipt**. A
  permit minted before the revoke is accepted only while `t < exp + 30 ≤ iat + 150`. The extra 30 s
  covers the host's CP-time lag, which §7.3 bounds at 30 s. An ID may name a permit the host has not
  seen yet, so the retention cannot depend on that permit's `exp`.
- **Everything on a machine**: raising `epoch` invalidates every grant with a lower `pev`. It is used
  for machine replacement and for withdrawing a permit-signing key.

| Event | Action |
|---|---|
| Logout, session expiry, session revoked | `permit_ids` of that session's connections |
| User disabled | `permit_ids` of all the user's connections |
| Machine removed by owner | `status=revoked`, socket closed with 4010, key refused from then on |
| Machine replaced (§11), signing key withdrawn | `epoch` raised |

**Bounds:**

- Healthy: seconds.
- Host partitioned from the CP, or tab closed: ≤ 300 s.
- During a CP outage there are no new connections, because signaling goes through the CP.
- A compromised CP is unbounded.

*Amended 2026-12-04 (ADR-0010 §6.4-§6.5):* for a grantee, `lease.extend` also requires an active,
unexpired grant, an active owner and no block between the two users. `policy.revoke` gains `grants`
(stop sharing, leave, block, unpublish, takedown). On `hello` the CP reconciles the engine's grants
with its own before routing any connection, so a revocation made while the machine was offline
lands first.

*Amended by [ADR-0014](0014-resources-in-their-own-tab.md) (accepted 2026-12-07):* for a connection
opened from a resource's own tab, "its session" is the tab session and its parent session, and "the
signaling WSS" is the tab's own socket on the label host (ADR-0014 §5.2).

```mermaid
sequenceDiagram
    participant B as Owner browser
    participant C as Control plane
    participant H as Engine
    B->>C: POST /auth/logout (Origin check)
    C->>C: revoke session, stop lease.extend for its connections
    C->>H: policy.revoke {epoch, permit_ids}
    H->>H: close matching connections and pending handshakes, persist ids
    H-->>B: SWSP goodbye, DTLS close
    Note over H: if the revoke is lost, no lease.extend arrives and the host closes at lease_until
```

## 11. Re-enrollment, machine removal, signing keys

**No planned rotation in v1.** A lost key, a suspected clone or a reinstall all mean re-enrollment
through §6. The approver chooses "replaces machine X" from a list on the approval page, **never from
a URL parameter**, and needs owner membership and step-up (*re-authentication as ADR-0007 §3.3
defines it*). In the confirm transaction the CP:

- refuses any key ever recorded;
- records the new key with `key_version + 1`;
- marks the old key refused;
- clears the continuity tokens;
- raises the epoch;
- keeps the `machine_id`, alias and the ADR-0004 resource records.

Audit and the UI record `machine.key_replaced` as "authorised by NAME, not by the old key". Browsers
get the new key from the next `POST /v1/connections`.

**Removing a machine:** `status=revoked`, socket closed with 4010. *Integration (the architect's
ruling): the request is `POST /v1/machines/{machine_id}/revoke`, empty body, cookie session, the
exact `Origin` and a fresh step-up (§4) (*superseded by ADR-0007 §3.3: removal needs a live session
only, no step-up*), checked before the machine is looked at; anyone but the owner
gets the uniform `not_found`; a second revoke answers the same (204) and changes nothing. In one
transaction the CP sets `status=revoked` and `revoked_at`, raises the machine's epoch (every grant on
it is void), clears its continuity tokens and records `machine.revoked`. Then it ends the machine's
connections (each browser gets `connection.closed{revoked}`) and closes its control session with
4010. The keys stay recorded: authentication gets 4010 with a valid signature, and an enrollment
start with the key gets 409. The engine records the revocation, closes every connection and exits
with status 3, which `lem-engine.service` does not restart. The machine stays in the owner's list as
`revoked`, the status `machine.list.response` already has; the same host enrols again only as a new
machine, after its state directory is moved aside.*

**Permit-signing keys** live in a file *(provisional)*.

- The CP sends its current anchor set in `auth.ok`. When the set changes, the CP closes every
  control socket (4000) so that engines re-authenticate and receive the new set.
- A host accepts only `kid`s from its current session's set.
- Withdrawing a compromised key means removing it and raising the epoch on every machine.

## 12. Trust levels and threats

**What each attacker can and cannot do:**

- **Signaling-only (as defined in §3).**
  - Can drop or delay messages, and learn metadata: IPs, candidates, fingerprints, timing, and permit
    contents (who, which resources, which tenant).
  - Cannot read or alter payloads, substitute fingerprints, use a permit without the browser's
    certificate key, or answer for another host.
- **Compromised CP, or control-channel position (§3).**
  - Can do anything the owner can, on every machine: mint permits, run operations, extend leases,
    suppress revocation, give browsers a fake host key (live MITM), push anchors and enroll machines.
  - Owner-only admission (ADR-0004 §6.3) defends against CP **bugs**, not against compromise.
  - Cannot extract device keys or decrypt recorded DTLS.
- **Stolen permit-signing key alone.** It can mint permits but cannot deliver them, because delivery
  needs the control channel. Combined with a control-channel position, it is the case above.
- **Malicious bootstrap origin** (whoever serves the dashboard JS). Can do everything the signed-in
  user can, and read plaintext in the page. SRI does not help. Browser-side pinning of the device
  fingerprint would be pointless, because the same origin serves the checking code.
- **Hostile script in a resource origin.** It holds no permit or cookie. It can use its own
  connection within the permit's exact scope. **In v1, on every browser,** it can report an external
  machine's `fp_B` to the top page and so relay its connection outside while the tab is open, plus
  ≤ 300 s. Each "reconnect" it triggers gets a new permit with the same scope, at most 3 per
  resource per 5 minutes (N-30). Once ADR-0003's pinning lands, this stays open only on WebKit.
  *Erratum (ADR-0003 revision 2): in the alpha, app script shares its origin with the connection,
  and pinning is LATER, so this residual is open on every engine in v1. Script can also proxy its
  own resource for an outsider with plain `fetch` while the tab is open.*

| Adversary | Control | Residual | Tests |
|---|---|---|---|
| Unauthenticated visitor guesses IDs | Session before lookup; identical 404s; `cid` bound to its session; no PC before a verified permit; enrollment rate limits | Probing enrollment start | N-15, N-24, N-25 |
| Tenant A targets tenant B | Owner-only `authorize`. Host checks `aud`, `ten` and owner. Exact-ID scopes. Admission on every SYN (ADR-0004) | — | N-16, N-17, ADR-0004 T1/T3 |
| Signaling-only alters SDP or routing | `M_host`, certificate binding, strict grammar, CP routing per machine | Metadata, DoS | N-19 to N-23 |
| TLS terminator, or anything that rewrites the control channel | **None in v1**: treated as a CP compromise (§3) | Full owner authority | — (stated) |
| Compromised CP | Audit, short permits, epoch withdrawal. Seam: owner-signed grants (§14) | Full owner authority, browser MITM | — (stated) |
| Compromised bootstrap delivery | Management origin holds no private key. CSP, no third-party JS, self-hosting (ADR-0003) | Full user authority | — (stated) |
| Stolen `user_code` (attacker approves into its own tenant) | Engine shows the approver, needs `yes` or `--expect-issuer` + `--expect-account`, confirm signed over tenant and approver | A user who confirms blindly | N-06, N-07, N-08 |
| Rogue enrolled machine (victim typed an attacker's code) | No pre-fill. Warning text. Machines hold no authority. CP routes a machine only its own `cid`s. ADR-0003 origin and Origin isolation | Captures what the victim types into it. Serves script on a same-site resource origin. Sees permit metadata | N-04, N-25 |
| Malicious upstream app | Single-app permit, registry-fixed target (ADR-0004), permit kept outside the frame, socket-bound lease | Relay while open, all browsers (above) | N-18, N-30 |
| Stolen device key or cloned disk | Continuity and duplicate-session alerts; re-enrollment; removal | Undetected while the original is offline. Impersonation until the owner acts | N-11, N-12 |
| Compromised engine | Endpoint trust. 0600 key checked on load. Removal. Machine holds no user authority | Impersonates itself | N-14 |
| Clock skew | Permit times in CP time; leases monotonic | — | N-13 |
| Algorithm confusion or missing claims | Pinned `alg`/`typ`, header allowlist, Lem's own presence checks | — | N-01, N-16 |
| CP outage | Existing connections run until the lease ends | All connections end ≤ 300 s | N-27 |
| DB compromise | Cookie, device code and continuity tokens stored as hashes. No host private keys in the DB. Signing key outside it | DB write access = CP compromise | — |

Out of scope, by owner: sharing, invites and guests (§14). Relay credentials (ADR-0001). Installer
and update signing (P2/P7).

*Amended 2026-12-04 (ADR-0010 §6.6, ADR-0011 §2, §8.2):* sharing and publishing are now designed. A
database write no longer equals granting access, because grants live on the engine and only an
owner operation adds one. A new party, the **visitor** (a browser without a Lem session, on a
publication's origin on `lemhosted.app`), is authenticated by the CP and bounded by the engine to
published apps; the bootstrap Lem serves there joins "malicious bootstrap origin".
*Withdrawn in part 2026-12-08 (ADR-0011 withdrawn):* publishing is not planned, so there is no
visitor party and no bootstrap on `lemhosted.app`; sharing's part of the amendment stands.

## 13. Required tests

Each row plants the attack and must fail when the named control is removed. Where two controls
overlap, the row says how each is tested alone.

| ID | Attack, with expected result | Control under test |
|---|---|---|
| N-01 | With a permissive stub verifier: id_token missing `exp`, wrong `aud`, multi-`aud` without `azp`, wrong `nonce`, wrong `iss`, `alg` HS256 → login refused | Lem's own claim checks |
| N-02 | Callback with a reused state, a state for another preauth cookie, or an `iss` parameter mismatch → refused | State binding, RFC 9207 |
| N-03 | The session cookie value after login equals the one before → test fails | Fresh session ID |
| N-04 | Cookie-authenticated `POST /v1/connections`, approve, logout and signaling WSS upgrade, each with `Origin` set to an app origin and with no `Origin` → 403. Engine endpoints with no Origin → still work | Origin rule and its scope |
| N-05 | Approve with `auth_time` older than 10 min, or step-up returning a different `(iss, sub)` → refused. *Superseded by ADR-0007 R-02 and R-03: the last callback, not `auth_time`, is the age* | Step-up |
| N-06 | B approves an engine started with `--expect-account A`, or with A's email at a different issuer (that issuer asserts `email_verified`), or with an issuer not marked authoritative → no machine, engine exits non-zero | Expectation check (issuer and email) |
| N-07 | Interactive confirmation answered `y`, empty or `no` → denied. Non-interactive without `--expect-issuer`/`--expect-account` → refuses to start. A display name or tenant name containing ESC/CSI sequences, C0/C1 controls or bidi overrides prints with them stripped, and with the issuer and email shown before the name | Explicit `yes`; no auto-complete; sanitising |
| N-08 | Confirm signed by another key, or naming another tenant or approver → refused | `M_confirm` binding |
| N-09 | Two concurrent confirms → one machine. Run once with the unique index dropped (conditional update alone) and once with an unconditional update (index alone) | Atomic consume; unique key |
| N-10 | Start with a key ever recorded (active, revoked or replaced) → 409; small-order key → 400; 11th start from one IPv4 address or IPv6 /64 in an hour, or a 4th pending start → 429; 11th wrong `user_code` in 10 min → locked; replacement without owner membership or step-up, or with `replaces_machine_id` in the URL → refused or ignored | Enrollment hygiene |
| N-11 | Clone acks, then the original returns → alert. Clone never acks → no routed request, closed at 10 s. Engine persists the token, its ack is lost, it reconnects → **no** alert | Continuity rule; ack gating; `pending` acceptance (the misfire test) |
| N-12 | Two live engines with one key both answering pings → `duplicate_session` alert. A half-open old socket → none | Ping before alert |
| N-13 | Host clock +10 min and −10 min: permits accepted, skew shown. The wall clock **steps** by +1 h after authentication: permits still accepted with no re-authentication. Lease still 300 s ± 2 s | Monotonic-anchored CP time; monotonic lease |
| N-14 | `identity.key` 0644 → engine refuses to start. CP with an untrusted certificate → engine refuses. Reused or stale challenge → 4001. Revoked machine → 4010, no retry. Engine offline 30 days → reconnects with no human | Key permissions; TLS; challenge; status; no expiry |
| N-15 | `connection.request` with any invalid permit → no PC, **no candidates gathered** | Verify before PC |
| N-16 | Validly signed permits, one defect each: each missing claim (`exp` with Lem's own presence check removed); swapped `typ` between conn and op permits; `jku`/`jwk`/`x5c`/`crit`; `kid` from a previous session's set; `aud` as an array or for another machine; other `ten`; stale `mkv`; `cid` mismatch; `exp−iat > 120`; `nbf` 60 s ahead; `pev < max`; revoked `jti` → all rejected | §8.3 items 2–7 |
| N-17 | `res` or `act` as a list, or an `scp` claim (two resources cannot be expressed); a prefix or wildcard `res`; a machine ID as `res` in a conn permit; an `act` that does not match the `res` kind; a nonexistent ID → host rejects. CP refuses to mint each (separate test) | Resource grammar, host and CP |
| N-18 | SYN for a resource other than the permit's `res`, and for `app_B` under an `app_A` permit → `not_found` | ADR-0004 admission against the exact resource |
| N-19 | Signaling replaces `fp_H` → browser aborts before answering | `M_host` check |
| N-20 | Signaling replaces `fp_B` in the answer → host rejects before `SetRemoteDescription` | Certificate binding |
| N-21 | Grammar vectors (two values, a mixed algorithm, malformed hex…) rejected on both sides, through the real Go and TS parsers | Strict grammar |
| N-22 | Answer advertises `P.cnf`, but DTLS presents another certificate, with pion's fingerprint check disabled by a test hook → host closes | Post-handshake certificate check |
| N-23 | Legacy `request`, `pair_request`, pairing answer, an access-code answer, an `encrypted_request` → no PC, no candidates | Single entry path |
| N-24 | Host Y sends `connection.offer`, `connection.ice` or `connection.error` for host X's `cid`; a `connection.open` for another session's `cid` → dropped; nothing reaches the browser or host X | CP routing |
| N-25 | `POST /v1/connections` for another tenant's machine and for a nonexistent one → identical status, body and timing class | Uniform 404 |
| N-26 | `trn=relay` while the request says `auto` → no host or srflx candidates leave the host | Signed transport |
| N-27 | Control channel cut during a session → closed at 300 s. Logout → closed within 5 s, and after an engine restart the same permit is refused (ADR-0004 T31). Revoke arriving between request and answer → never established | Lease; revoke; handshake re-check |
| N-28 | Connection's own session revoked while the same user has another live session → that connection is closed. The opening signaling WSS is closed while the DataChannel stays up → the host closes the connection within 300 s | Lease tied to its own principal and its opening socket |
| N-29 | First stream-0 frame is not `session.hello` → browser closes. Answer after 30 s → rejected. A 17 KiB `connection.request` → dropped | Framing discipline, deadline, size |
| N-30 | Frame script posts `fp_B` from a window other than the frame, or from another origin → ignored. No frame message type causes a permit request; permits come only from top-page decisions. Reconnects are limited to 3 per resource per 5 minutes, enforced by the top page | postMessage source and origin; top-page-only permit requests; reconnect limit (each tested separately) |
| N-31 | `return_to` values `//evil`, `/\evil`, `https://evil`, and their percent-encoded forms → redirect goes to `/` | `return_to` validation |
| V | `protocol/identity-v1-vectors.json` passes in Go and TS (§5) | Encodings |

**Browser tests** (Playwright chromium, firefox and webkit, plus a manual iOS check):

- B-1: WebCrypto Ed25519 `importKey('raw')` and `verify`.
- B-2: each engine's offer and answer contain only `sha-256` fingerprint lines with one value.
- B-3: `generateCertificate`, a throwaway `createOffer`, and the real answer show the same
  fingerprint.

## 14. LATER and seams (not built)

- **Sharing and invites.** These need:
  - non-owner principals in ADR-0004 admission;
  - recipient-bound, single-use invitations attached to an immutable user ID;
  - step-up for shell-capable shares;
  - `permit_ids`/`grt` revocation per share;
  - a decision on CP trust versus an owner-signed intent (ADR-0004 §6.4).

  The host-side ceiling is ADR-0004's concern. A shell can rewrite it, so it bounds nothing once
  shell operations are allowed.

  *Amended 2026-12-04:* decided by ADR-0010 (§6.1): grants are engine-held state, added only by an
  owner operation permit (`share.grant`) minted at the owner's re-authenticated request; the CP
  can revoke, never grant. Owner-signed grants stay LATER (below).
- **Planned key rotation.** If it is added, all of these hold:
  - the key on file signs the specific replacement;
  - the continuity check runs first;
  - a signature by a superseded key raises a clone alert;
  - the owner is notified;
  - the engine tries `identity.key.next` first.
- **Owner-signed grants (high assurance):** the verifier takes a list of required signers. An owner
  device key, set locally, co-signs `permit_hash`.
- **Organisations:** `Tenant.kind`, `Membership.role`.
- **Own IdP:** the issuer list is generic.
- **Machine HTTP token:** a short JWT with `cnf.jkt` = device key, minted over the control channel.
- **OS keystore; TLS exporter binding** (RFC 9266) once no terminator sits in front of the CP.
- **Adding resources to a live connection:** today it needs a new connection. A `connection.extend`
  with a new permit for the same `cid` and `fp_B` could be added later.

## 15. Alternatives considered

| Alternative | Why rejected |
|---|---|
| Separate per-connection `cnf` P-256 key and `M_client` (first draft) | Certificate binding is equally strong and smaller (§9) |
| BitBang RSA-OAEP payload carrying `H(permit)` | RSA keys beside Ed25519, the 190-byte limit, and the browser never checks `fp_H` |
| Enrollment flipped: the dashboard mints a token that the human pastes into the engine (review B1 option b) | Equally sound. Rejected to keep one RFC 8628 flow. The confirmation step closes the same hole |
| Signed lease tokens | Leases ride the same channel as anchors. A signature adds nothing (§3) |
| Separate selector revocations plus `kid` schedules | One `policy.revoke{epoch, permit_ids}` covers every alpha event |
| Rotation authorised by the old key (Lem's existing flow) | A clone holds the old key too. Re-enrollment needs a human (review B2) |
| Auto-suspend on clone signals | False positives cost a human re-enrollment. Alerts are ruled sufficient |
| Pinned trust-anchor signing key | A terminator present at enrollment sees it too. Buys little (review B3) |
| mTLS / X.509 machine certificates; refresh-token machine JWTs | CA operations, or a second credential lifecycle, for an engine that has a single channel |
| PASETO, COSE/CWT, Biscuit | Thinner ecosystem. Attenuation is YAGNI |
| JCS-canonical JSON signatures | Cross-runtime number and Unicode agreement. Length-prefixed binary avoids it |
| Pre-filled `verification_uri_complete` | Makes victim-side phishing one click (§6) |

## 16. Owner questions: provisional defaults, decided unless the owner says otherwise

1. **Q1 Providers.** Google plus generic OIDC. GitHub is not OIDC and is excluded. Documentation for
   a self-hosted IdP is deferred to the self-host phase (P7). *"GitHub … is excluded" is superseded by
   ADR-0007 §3.1: GitHub is a provider, through its own adapter.*
2. **Q2 Lease.** 300 s, tied to the opening socket, accepted for the alpha. Terminals end ≤ 5 min
   after an iOS tab is backgrounded, a signaling blip drops the socket (R2-5), or the CP is down.
3. **Q3 Sessions.** 7 d idle / 30 d absolute, step-up after 10 min for approvals. *Kept by ADR-0007
   (its Q3 and Q4), the 10 minutes counted from the last callback.*
4. **Q4 Ed25519.** Browser-native only, no JS fallback, pending browser test B-1.
5. **Q5 Signing key.** Kept in a file.
6. **Q6 Missing `auth_time`.** Step-up fails closed when the provider omits `auth_time` on
   `max_age`. *Dropped by ADR-0007 §3.3.*
7. **Q7 External review** of §5 and §8–§9 gates inviting outside users, not P2.

---

## Appendix A. Review response (`adr-0002-review-1.md`)

| Finding | Disposition |
|---|---|
| B1 | Fixed: approver shown and confirmed locally (`yes` / `--expect-account`), confirm signed over tenant and approver, no pre-fill, "never a credential" withdrawn (§6) |
| B2 | Fixed: rotation dropped from v1; clone signals alert only; continuity token kept with ack gating and the concurrency clause deleted; case table in §7.2 shows no misfire and no useful bypass. Status oracle removed (status only after signature) |
| B3 | Fixed: control-channel equivalence is normative (§3); the TLS terminator counts as CP |
| B4 | Fixed: `terms.go` cited for what it does; the relay residual is open on all browsers in v1 (§12) |
| S1 | CP-time permit checks via the `server_time` offset; monotonic leases (§7.3) |
| S2 | (a) clause deleted; (b) ack gating |
| S3 | Leases unsigned and principal-bound (§10) |
| S4 | Legacy paths deleted (§9), N-23 |
| S5 | Grammar and alphabet pinned, vectors listed (§5) |
| S6 | `trn` claim (§8.1) |
| S7 | Exact IDs only, no machine-wide attach (§8.1) |
| S8 | Handshake re-check, pending PCs closed (§9, §10) |
| S9 | Sharing moved to LATER and out of the threat table |
| S10 | Origin rule scoped to cookie endpoints; GETs are side-effect free; N-04 |
| S11 | Ceiling deferred to ADR-0004 with the shell caveat (§14) |
| S12 | N-01 uses a stub verifier; the old N-18 and N-19 are moot (no `c_H`); N-09 and N-30 test each control alone |
| S13 | Covered in proportion to the reduced design (N-02 to N-05, N-16, N-24, N-29, V) |
| S14 | Any recorded key refused; replacement never taken from the URL |
| S15 | `auth_time` from the id_token; same `(iss, sub)`; share step-up is LATER |
| NITs | Adopted: `slow_down` +5 s, code normalisation, IPv6 /64, `return_to` validation, preauth cookie attributes, `iss` required if advertised, per-issuer `redirect_uri`, strict decoding, small-order keys, independent `sid`, permit metadata listed, stolen-key versus CP split, fingerprint pinning explained. ICE candidate filtering goes to ADR-0001 |

**Consistency note on ADR-0004.** ADR-0004 §6.2 says `server_time` is "never used in lease checks".
This ADR uses it only for permit times, never for leases, so the two agree.

**Disagreement:** none on substance. One addition beyond the ruling: lease extension also requires
the originating signaling socket. Without that, a hostile frame's relay would last for the whole
30-day session instead of ≤ 5 min after the tab closes (§10).

## Appendix B. Implementation notes (from `adr-0002-review-2.md`)

**Enrollment:**

- **R2-2 Sanitising approver details.** Before printing them, the engine strips ESC/CSI sequences,
  C0/C1 controls and Unicode bidi controls from the approver's details, and prints the issuer and
  email before the display name. The CP restricts tenant names to printable characters.
- **Pinning the owner.** Before pinning `Owner()`, the engine checks that the owner principal in the
  confirm response equals the one it displayed and signed.
- **Replacement.** The engine shows "this replaces machine X", and the owner is notified on every
  replacement.

**Connections:**

- **Browser certificate.** A fresh RTCCertificate per connection, never stored in IndexedDB.
- **`jti` cache.** The `jti` used-cache is also keyed on `cid`, and the CP sends each permit once.
- **R2-5 Signaling blips.** A signaling WSS blip ends the connections it opened within 300 s.
  Possible follow-up: let a reconnected dashboard-origin WSS of the same session re-claim its
  `cid`s. Until then this is documented in Q2.

**Control channel:**

- **Continuity persistence.** The engine acks only after the full ADR-0004 §8 write sequence,
  including the directory `fsync`. The CP persists `pending` before sending it, and the
  `t == pending` path also issues a fresh `continuity_next`.
- **R2-7 Pre-ack messages.** Until `continuity.ack` arrives, the CP drops every engine→CP message
  (e.g. `inventory.snapshot`) except the ack itself.
- **Redialing.** The engine closes its old socket before it redials, which the duplicate-session ping
  relies on.
- **Close codes.** Add 4000 (`reauth`) to ADR-0004 §9's close-code list. 4001 means any
  authentication failure, unknown machine included.

**Spikes before code:**

- **Browser tests B-1 to B-3.** B-3 includes WebKit
  `generateCertificate({name:'ECDSA', namedCurve:'P-256'})`, with one certificate used for both the
  throwaway PC and the real PC.
- **pion APIs for N-22.** Confirm that pion exposes the remote certificate DER, and that
  `SettingEngine.DisableCertificateFingerprintVerification` (the test hook) exists.
