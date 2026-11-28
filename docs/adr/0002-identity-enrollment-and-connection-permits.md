# ADR-0002: Identity, enrollment and connection permits

- **Status:** Proposed (draft for owner review; §6 needs external cryptographic review before code lands)
- **Date:** 2026-11-27
- **Depends on:** `docs/reorientation/PLAN.md` decisions 1–3 (Go agent forked from BitBang, new Go
  control plane, OIDC against external providers, one data plane). ADR-001 (transport) owns ICE/TURN
  and SWSP framing; ADR-003 owns the origin and frame layout; ADR-004 owns resource lifecycles. This ADR
  fixes only the interfaces it needs from them.
- **Requirements:** brief `lem-refactoring-research-v2.md` R1, R2, R8, R10, R11; §5.3, §5.4, §6, §8, §13.2.

Evidence marks: **[V path:line]** verified by reading the source (BitBang paths at bitbang-cli
`4d1610a`, bitbang-server `dbad2a7`; Lem paths at `refactor/platform` `b8801ac`). **[A]** assumed,
not checked in source; each [A] that matters has a negative test or an open question.

---

## 1. Context

**What exists in Lem and is worth keeping**

- Ed25519 device keys with domain-separated signed payloads and cross-language golden vectors,
  including a non-ASCII/astral-plane id to catch UTF-16 vs UTF-8 drift
  [V `server/app/crypto.py:51-53,91-105`, `server/tests/test_signed_payload_vectors.py`].
- Key rotation that the key on file must authorise, with the new key inside the signed payload
  [V `cloud/signaling/app/api/devices.py:241-265`]. The comment at `:188-193` records the lesson:
  proving possession of the *new* key authorises nothing.
- The lesson that a JWT library can silently accept a token with no `exp`
  [V `cloud/signaling/app/core/security.py:146-150`].

**What Lem has that must not carry over**

- The machine credential is the human's 24 h HS256 account JWT. After it expires the agent cannot
  reconnect without a human login [V `cloud/signaling/app/core/config.py:48-49`; consequence per
  `lem-host.md` §1, A].
- The host trusts the signaling server's word about who is connecting
  [V `server/app/tunnel/peer_auth.py:32`]. Any authorised peer gets the root local API token
  [V `server/app/tunnel/http_proxy.py:610-617`]. No DTLS fingerprint binding exists anywhere.
- The payload format `context ":" field ":" field` [V `server/app/crypto.py:91-105`] is not injective.
  `("a:b","c")` and `("a","b:c")` produce the same bytes, and nothing in `signed_message` stops a
  field from containing `:`. New transcripts use length prefixes instead.

**What BitBang does (verified claims from `bitbang.md` §4)**

- `Connection.HandleAnswer` [V `internal/peer/connection.go:525-613`] calls `SetRemoteDescription`
  *before* any verification [V `:530`]. It then RSA-OAEP-decrypts `encrypted_request`
  [V `:547`; `internal/identity/identity.go:136`], spends the challenge whatever happens next
  [V `:553-558`], and checks the code through the `Authorize` hook or by a constant-time compare with
  `identity.Code` [V `:93-103,570-590`]. `checkBinding` [V `internal/peer/verify.go:56-85`] matches the
  payload `fp` to the answer SDP's fingerprint and the challenge to the issued one. It still accepts the
  replayable challenge-less form [V `verify.go:59-67`].
- The browser (top page) builds `{fp, nonce, code, challenge}` and encrypts it to the device's RSA key
  [V `web/bootstrap.js:126-148,764-820`]. The device proves itself by sending `sha256(nonce)` as the
  first stream-0 frame [V `connection.go:481-515`, `verify.go:117`], and the browser rejects any
  control message that comes first [V `web/connection.js:3697`]. **The browser never checks the
  device's DTLS fingerprint.** It authenticates the device only through the nonce round trip.
- `grant.Spec.Narrow` treats the listener's own grant as a ceiling that a link can only narrow. It
  refuses widening rather than silently dropping
  [V `internal/grant/grant.go:244-316`, `internal/links/terms.go:108-121`]. `buildHandlers` builds only
  the granted handlers [V `cmd/bitbang/serve_scope.go:29-45`], and any SYN before `ready` is rejected
  [V `internal/session/session.go:140-153`].
- `sdp.ExtractFingerprint` returns the **first** `sha-256` line and ignores the rest
  [V `internal/sdp/fingerprint.go:34-42`]. An SDP with two different fingerprints passes.
- Known gaps the fork must close: an unconditional `InsecureSkipVerify` on the signaling dial
  [V `internal/signaling/client.go:220`]; `CheckOrigin` returns true
  [V bitbang-server `cmd/signaling/main.go:177`]; a device may address messages to any `client_id`
  [V `internal/handler/device_ws.go:246-330`, A for impact]; the identity file is written non-atomically
  [A per report].
- In the WebRTC frame model, script in the device origin can get a proof for **its own** DTLS
  fingerprint, so its connection can outlive the tab. Generating the certificate in the parent would
  fix that, but WebKit refuses it [V bitbang `device-origins.md:304-316`].

**p2claw** contributes encoding discipline only: an ASCII domain tag, length-prefixed fields and
shared vectors. Its DTLS proof covers only the box's own fingerprint, and the box never authenticates
the visitor (`p2claw.md` §7) [A, from report].

**Constraint from §6.2 of the brief:** OIDC authenticates a person to the control plane. It does not
authenticate the far end of a DTLS connection. A host-verified, key-bound handshake is required.

## 2. Decision (summary)

1. **Users** sign in with OIDC Authorization Code + PKCE (S256). The control plane is a confidential
   client (backend-for-frontend). The browser holds only a `__Host-` session cookie that points to a
   server-side session. Provider tokens are discarded after login.
2. **Tenants:** every resource belongs to a tenant. Each user gets a personal tenant at first login.
   Authorisation is one function, `authorize(user, action, resource)`, evaluated in the control plane
   and enforced again on the host.
3. **Enrollment** follows RFC 8628. The device key is bound when enrollment starts. A human approves
   while signed in. The agent exchanges a single-use code with a signature by that same key.
4. **The machine credential** is an enrolled Ed25519 public key plus a continuity token. The agent
   authenticates every control connection by signing a fresh server challenge. There is no bearer
   secret, no human token and no expiry, so an agent offline for weeks reconnects unattended.
   Continuity tokens detect a cloned disk.
5. **Permits** are JWS-signed JWTs (EdDSA). Each is short-lived, names one machine and one resource,
   and is proof-of-possession bound (`cnf.jwk`) to a per-connection, non-extractable browser P-256 key.
   The host verifies the permit itself against trust anchors it received at enrollment, and verifies
   it **before** it creates an offer.
6. **Peer binding** happens in two steps.
   - The host signs, with its device key, a transcript covering the permit hash, its own DTLS
     fingerprint and its challenge. The browser checks that signature before it answers.
   - The browser signs, with the `cnf` key, a transcript covering both fingerprints and the challenge.
     The host checks that signature before it calls `SetRemoteDescription`.
   - From then on DTLS enforces both fingerprints. BitBang's RSA-OAEP payload, access code and
     `verify_nonce_hash` are removed.
7. **Scope:** every stream open names a resource ID and a purpose. The host checks it against the
   permit ∩ the host-local ceiling (Narrow semantics).
8. **Leases and revocation:** the permit expires 60 s after issue (establishment only). An active
   connection lives on a 180 s **lease**, renewed by signed lease tokens while the originating tab is
   alive and the grant still holds. Revocation is pushed over the control channel and takes effect in
   seconds. Under partition it is bounded by the lease.
9. **Rotation:** the device key rotates only with a signature by the key on file over the specific
   replacement, plus a signature by the new key. Losing the key or detecting a clone means
   *re-enrollment*, which the human authorises and the audit log records as a replacement, not a
   rotation.

## 3. Data each party holds

| Party | Holds | Never holds |
|---|---|---|
| **Browser, management origin** (dashboard top page) | Session cookie (HttpOnly, so not readable by script); per connection: the `cnf` private key (WebCrypto ECDSA P-256, `extractable:false`, memory only), the permit, the host key and fingerprint returned for this connection, `connection_id`; the signaling WSS | Provider tokens, device keys, permit-signing keys |
| **Browser, resource origin** (runtime frame, ADR-003) | The RTCPeerConnection and its DTLS certificate; SDP passed in by the top page | Permit, `cnf` key, session cookie (host-only cookie on another host) |
| **Control plane (CP)** | OIDC client config; `User`, `Identity(iss, sub)`, `Tenant`, `Membership`, `Machine` (public key, `key_version`, prior keys, status, continuity tokens, `policy_epoch`), `Enrollment`, `ShareGrant`, `Connection`, `Session` (hash of the cookie only), `AuditEvent`; permit-signing private key(s) in a file or KMS, outside the DB | Device private keys, browser `cnf` private keys, payloads |
| **Host agent** | Device private key (`identity.key`: PKCS#8 PEM, 0600 in a 0700 dir, atomic write, permissions re-checked on load); `machine.json` holding `machine_id`, `tenant_id`, `cp_origin`, `key_version`, continuity token, permit JWKS (anchor set), `min_policy_epoch`; local resource registry and **ceiling policy**; in memory: `jti` replay cache, pending challenges, connections with `lease_until` | Any human token or password; private keys of other machines |

## 4. Users, sessions, tenants

### 4.1 Sign-in

```mermaid
sequenceDiagram
    participant B as Browser
    participant C as Control plane
    participant I as OIDC provider
    B->>C: GET /auth/login?return_to=/rel/path
    C->>C: state, nonce, code_verifier (32 B each), preauth record (10 min) keyed by state
    C-->>B: 302 to authorize endpoint, Set-Cookie __Host-lem_preauth
    Note over B,I: response_type=code, scope=openid email profile, code_challenge=S256(verifier), state, nonce, [max_age=0 for step-up]
    B->>I: authenticate
    I-->>B: 302 /auth/callback?code&state[&iss]
    B->>C: callback with __Host-lem_preauth
    C->>C: state matches cookie-bound record (single use), iss param (RFC 9207) equals issuer if present
    C->>I: token request (client auth + code_verifier)
    I-->>C: id_token (+ access/refresh tokens, discarded)
    C->>C: verify id_token (table 4.2), upsert User by (iss, sub), create personal tenant if new
    C-->>B: Set-Cookie __Host-lem_session (fresh id), 302 return_to
```

### 4.2 ID-token checks (in order; any failure → 400 `login_failed`, audited)

1. JWS `alg` is in the provider's discovered `id_token_signing_alg_values_supported` **and** in the Lem
   allowlist {RS256, ES256, EdDSA}. Never `none`, never HS*. The key comes from the discovered JWKS
   over verified HTTPS.
2. `iss` equals the configured issuer exactly. `aud` contains `client_id`. If `aud` has more than one
   value, `azp == client_id`.
3. `exp`, `iat` and `sub` are **present** and `exp > now − 30 s`. Presence is checked by Lem code and
   does not rely on the library [A: `coreos/go-oidc/v3` rejects a missing `exp`; covered by N-02].
4. `nonce` equals the stored nonce. When `max_age` was sent, `auth_time` is present and within the bound.

Libraries: `golang.org/x/oauth2` (PKCE helpers) and `github.com/coreos/go-oidc/v3` [A versions].
Identity key: `(iss, sub)`. Email is display data and an invitation hint only when `email_verified`.
Lem never links accounts automatically by email.

### 4.3 Session

- Cookie: `__Host-lem_session=<32 random bytes, b64url>`, with `Secure`, `HttpOnly`, `Path=/`, no
  `Domain` and `SameSite=Lax`.
- The DB stores `SHA-256(cookie)`, `user_id`, `created`, `last_seen`, `auth_time`, `idle_exp`
  (default 3 d), `abs_exp` (default 14 d) and `revoked_at`.
- **CSRF:** every non-GET request and every WSS upgrade must carry `Origin` equal to the configured
  dashboard origin. A missing `Origin` is rejected. This check is load-bearing. App origins under the
  same registrable domain are *same-site*, so SameSite does not protect against them (brief §6.4).
- **Step-up:** enrollment approval, creating a share that includes terminal write or `machine.manage`,
  and key replacement all require `now − auth_time ≤ 10 min`. Otherwise the user goes through OIDC
  again with `max_age=0`.
- **Logout:** `POST /auth/logout` revokes the session and sends `policy.revoke{sid}` (§8).

### 4.4 Tenants and membership

- `Tenant{id, kind: personal}` and `Membership{tenant_id, user_id, role: owner}`.
- The first login creates the user, the personal tenant and the owner membership in one transaction.
- `authorize(user, action, resource)` grants access only if (a) the user has a membership in
  `resource.tenant` whose role grants `action`, or (b) an active, unexpired, unrevoked `ShareGrant`
  names this user and resource and includes `action`. It denies by default.
- Unknown and unauthorised resources get the same `404 not_found` with the same timing class.
- **Seam:** organisations add `kind: org` and more roles. No code assumes one tenant per user, except
  the choice of default tenant in the UI.

## 5. Machine enrollment and the machine credential

### 5.1 Encoding used by every signed transcript in this ADR

Nothing signed in this ADR is JSON. JSON carries values only, and signatures cover these bytes:

```
D(s)      = ASCII(s) || 0x00                       domain tag; s contains no 0x00
str16(s)  = u16be(len) || ASCII(s)                 s must match ^[\x21-\x7e]{1,255}$, otherwise reject
F32(x)    = exactly 32 bytes                       any other length: reject
u8, u32be = fixed-width unsigned
fp(x)     = u8(0x01 = sha-256) || F32(x)
```

- IDs are ASCII by construction (`[A-Za-z0-9_-]{1,64}`), and `cp_origin` is the ASCII serialization
  of the CP origin, e.g. `https://app.lem.example` with no trailing slash. This removes the
  UTF-16/UTF-8 hazard; a verifier rejects non-ASCII instead of normalising it.
- Binary values travel in JSON as base64url without padding (RFC 4648 §5). Decoders reject padding
  and non-alphabet characters.
- Signatures:
  - **Ed25519** (RFC 8032, pure) for device keys and permit-signing keys.
  - **ECDSA P-256/SHA-256** for `cnf`. The signature is 64-byte IEEE P1363 `r‖s`, as WebCrypto
    produces it. Go splits it into `r` and `s` for `ecdsa.Verify`. It is **not** ASN.1 DER.
- Human fingerprint of a public key: `base32(SHA-256(raw pub))`, first 20 characters, shown as
  `XXXX-XXXX-XXXX-XXXX-XXXX`. The agent CLI, the approval page and the dashboard all show the same
  string.
- Golden vectors for every transcript live in `protocol/identity-v1-vectors.json`: input fields, the
  hex of the exact message, and the signature (deterministic for Ed25519; a known-valid P1363
  signature for ECDSA). Go and TS tests consume the file. They are required before any implementation
  merges.

| Name | Bytes signed | Signer |
|---|---|---|
| `M_enroll` | `D("lem-enroll-exchange-v1") ‖ str16(cp_origin) ‖ str16(enrollment_id) ‖ F32(device_pub) ‖ F32(exchange_challenge)` | device key |
| `M_auth` | `D("lem-agent-auth-v1") ‖ str16(cp_origin) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(challenge) ‖ F32(SHA-256(continuity_token))` | device key |
| `M_rot_old` | `D("lem-key-rotate-v1") ‖ str16(cp_origin) ‖ str16(machine_id) ‖ u32be(old_version) ‖ F32(old_pub) ‖ F32(new_pub) ‖ F32(rot_challenge)` | key on file |
| `M_rot_new` | same tail as `M_rot_old`, tag `D("lem-key-rotate-new-v1")` | new key |
| `M_host` | `D("lem-connect-host-v1") ‖ str16(cp_origin) ‖ str16(connection_id) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ F32(c_H)` | device key |
| `M_client` | `D("lem-connect-client-v1") ‖ str16(cp_origin) ‖ str16(connection_id) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ fp(fp_B) ‖ F32(c_H)` | browser `cnf` key |

- `permit_hash = SHA-256(ASCII bytes of the compact JWS exactly as received)`. Nothing is
  re-serialised.
- Each domain tag fixes its field list. A new field means a new tag (`-v2`); a verifier does not
  guess between versions.

### 5.2 Enrollment protocol (RFC 8628 pattern)

**Start:** `POST /v1/enrollments`. It is unauthenticated, rate limited per IP (10/h) and capped at
3 pending enrollments per IP.

- Request: `{v:1, device_pub, hostname_hint, platform, agent_version}`.
- Response 201: `{enrollment_id, device_code, user_code, verification_uri, verification_uri_complete, exchange_challenge, expires_in: 600, interval: 5}`.
- The values:
  - `device_code` is 32 random bytes. The CP stores only `SHA-256(device_code)`.
  - `user_code` is 8 characters from `BCDFGHJKLMNPQRSTVWXZ` (≈34.5 bits, RFC 8628 §6.1), shown as
    `XXXX-XXXX`.
  - `exchange_challenge` is 32 random bytes, single use.
  - `verification_uri_complete` carries only `user_code`. It is never a credential: approving needs a
    signed-in human, and exchanging needs the device key.
- The CP records `Enrollment{id, device_pub, fingerprint, hints, start_ip, created, expires, attempts, status: pending}`.
- A `device_pub` that is already enrolled on an active machine is refused with 409.

**Approve:** `GET /enroll?code=…` then `POST /v1/enrollments/{id}/approve`.

- Requires a session, step-up and CSRF. Body: `{user_code, tenant_id, alias, replaces_machine_id?}`.
- Looking up the user code allows 10 failures per session per 10 min, and 5 per enrollment, after
  which the enrollment is dead.
- The page shows the alias field, hostname hint, platform, **key fingerprint**, start time and start
  network, and it warns when the start network differs from the approver's: *"Approve only if you
  just ran `lem-agent enroll` and this fingerprint matches your terminal."*
- Deny sets `status: denied`.

**Exchange:** `POST /v1/enrollments/{id}/exchange`. The agent polls it every `interval`.

- Request: `{device_code, sig: Ed25519(device_key, M_enroll)}`.
- The CP checks in this order:
  1. The enrollment exists.
  2. `SHA-256(device_code)` matches, compared in constant time.
  3. The signature verifies with the stored `device_pub`.
  4. Status. `pending` → 400 `authorization_pending`. Polled faster than the interval → `slow_down`.
     Expired → `expired_token`. Denied → `access_denied`.
  5. An approved enrollment is consumed atomically:
     `UPDATE … SET consumed_at=now WHERE id=? AND status='approved' AND consumed_at IS NULL AND expires>now`.
     Exactly one row must change, and the `Machine` is created (or replaced, §9.2) in the same
     transaction.
- Response 200: `{machine_id, tenant_id, alias, key_version, cp_origin, continuity_token, permit_jwks, policy_epoch}`.

```mermaid
sequenceDiagram
    participant A as Agent
    participant C as Control plane
    participant B as Browser (signed in)
    participant U as Human
    A->>A: generate Ed25519 key, write identity.key 0600 atomically
    A->>C: POST /v1/enrollments {device_pub, hints}
    C-->>A: enrollment_id, device_code, user_code, verification_uri(_complete), exchange_challenge
    alt Desktop (agent can open a browser)
        A->>B: open verification_uri_complete (carries user_code only)
        A->>U: print fingerprint XXXX-XXXX-XXXX-XXXX-XXXX
    else Headless (SSH, server, container)
        A->>U: print verification_uri, user_code, fingerprint (optional QR of the _complete URI)
        U->>B: open URI on any device, type user_code
    end
    B->>C: sign-in or step-up (section 4.1)
    C-->>B: approval page: alias, hints, fingerprint, start network warning
    U->>U: compare fingerprint with the terminal
    U->>B: choose tenant (default personal), confirm
    B->>C: POST approve {user_code, tenant_id, alias} with Origin check
    loop every interval until approved, denied or expired
        A->>C: POST exchange {device_code, sig over M_enroll}
        C-->>A: authorization_pending or slow_down
    end
    A->>C: POST exchange {device_code, sig over M_enroll}
    C->>C: verify sig with key bound at start, consume once, create Machine
    C-->>A: machine_id, key_version=1, continuity_token, permit_jwks, policy_epoch
    A->>A: write machine.json atomically, open control WSS (section 5.3)
```

- **A copied URL cannot swap the key.** The key is fixed at start, and the exchange must be signed by it.
- **Remote phishing** (an attacker starts an enrollment and sends the victim the link) can at most put
  the attacker's machine into the victim's inventory. A machine has **no authority** over its tenant:
  it cannot request permits, list resources or reach other machines. The residual risk is a rogue
  machine the user might trust with input (threat table).

### 5.3 Machine credential: control-channel authentication

1. The agent dials `wss://<cp>/v1/agent/control` with full TLS validation (system roots, or a
   configured CA file for self-hosting). It never sends credentials in the URL.
2. The CP sends first: `{type:"auth.challenge", v:1, challenge, server_time}`. The challenge is
   32 bytes, bound to this socket, single use and valid for 30 s.
3. The agent replies `{type:"auth.response", machine_id, key_version, continuity_token, sig: Ed25519(key, M_auth)}`.
4. The CP checks, in order:
   1. The challenge is unspent and fresh; it is spent now.
   2. The machine exists and `status == active`.
   3. `key_version` is current. If it is the previous version and that key was rotated away, the CP
      replies `key_superseded{current_version}`.
   4. The signature verifies with the stored key.
   5. The continuity check (§5.4) passes.
   Any failure closes the socket with 4001 `auth_failed`, or 4010 `revoked` for a revoked machine.
   The agent stops retrying on 4010.
5. The CP replies `auth.ok{continuity_next, permit_jwks, policy_epoch, min_policy_epoch}`. The agent
   writes `continuity_next` to disk (fsync, then rename) and replies `continuity.ack`.
6. The CP closes every control socket after 24 h at most (code 4000 `reauth`). The agent reconnects
   with exponential backoff from 1 s to 60 s with ±20 % jitter.
7. One live control session per machine. A newly authenticated socket supersedes the old one (4009).

- The agent's restart, reboot and weeks-offline paths all reuse `identity.key` and `machine.json`.
  None of them involves a human or expires.
- **Seam:** if the agent later needs HTTP APIs, the CP can mint a short-lived (10 min) machine access
  token over this channel with `cnf.jkt` = the device key (DPoP-style, RFC 9449). It is not built in v1.

### 5.4 Clone detection (continuity tokens)

The CP stores `cur` and an optional `pending`. On `auth.response` with token `t`:

- `t == pending`: the agent persisted the last issue. The CP sets `cur = pending` and accepts.
- `t == cur`: accept, then issue `pending = random(32)` as `continuity_next`. The CP sets
  `cur = pending` when `continuity.ack` arrives.
- Anything else, or a valid `t` presented while another authenticated session for the machine is
  live and holds a different token: **fork detected**. The CP sets `status = suspended`, closes all
  sockets, sends `policy.revoke{all}`, alerts the owner (audit `machine.clone_suspected`) and requires
  re-enrollment (§9.2).

Properties:

- A disk copy that is used while the original stays offline goes undetected until the original
  returns. A disk that moves to new hardware is indistinguishable from that and is fine.
- This is a state machine, not cryptography. It follows the refresh-token reuse-detection pattern in
  RFC 9700 §4.14.2.

## 6. Connection authorisation and peer binding

> **Flag for external review.** The permit is a standard JWT with RFC 7800 `cnf`. The *composition*
> of the permit, the browser's ephemeral key, both DTLS fingerprints and the device key in
> `M_host`/`M_client` is new to Lem. It follows the shape of RFC 8827 identity assertions (signing
> the DTLS fingerprint with an identity key). Review §5.1 and §6.3–6.5 before implementation.

### 6.1 Permit schema

Header: `{"alg":"EdDSA","typ":"lem-permit+jwt","kid":"<kid>"}`. The header carries no other
parameters; a permit with `jku`, `jwk`, `x5u`, `x5c` or `crit` is rejected.

```json
{
  "iss": "https://app.lem.example",
  "aud": "lem:machine:m_8f3k2q",
  "sub": "u_71hx",
  "sid": "<b64url SHA-256(session id), 43 chars>",
  "ten": "t_92bd",
  "mkv": 3,
  "res": {"type": "terminal", "id": "ts_4k1z"},
  "ops": ["terminal.attach.read", "terminal.attach.write"],
  "grt": "sg_1m2n",
  "cid": "Zk9x0Lq3RmS1T2u3V4w5Xy",
  "jti": "<16 random bytes, b64url>",
  "iat": 1795800000, "nbf": 1795800000, "exp": 1795800060,
  "pev": 17,
  "lse": 180,
  "cnf": {"jwk": {"kty": "EC", "crv": "P-256", "x": "…", "y": "…"}},
  "pv": 1
}
```

| Claim | Meaning |
|---|---|
| `aud` | A single string (an array is rejected), the machine the permit is for |
| `ten` | The tenant of the resource (equal to the machine's tenant) |
| `mkv` | The machine key version the browser was given |
| `res.type` | One of `machine`, `terminal`, `app` (ADR-004 adds more) |
| `grt` | Present only when authority comes from a ShareGrant |
| `pev` | The machine's policy epoch when the permit was issued |
| `lse` | Initial lease in seconds, at most 300 |

**Op vocabulary** (brief §6.3): `terminal.create`, `terminal.attach.read`, `terminal.attach.write`,
`terminal.stop`, `app.view`. Write implies read.

**Library:** `github.com/golang-jwt/jwt/v5` in the CP and the agent. The parser is built with
`WithValidMethods(["EdDSA"])`, `WithIssuer`, `WithAudience`, `WithExpirationRequired()`,
`WithIssuedAt()` and `WithLeeway(30s)` [A for API names at the pinned version]. A Lem `Validate()`
method then checks every claim in the table for presence and type, so a library default cannot drop a
check (N-03). The browser never parses or verifies permits.

### 6.2 Issue

`POST /v1/connections` requires the session cookie and the Origin check.

- Request: `{machine_id, resource:{type,id}, ops[], cnf_jwk, transport: "auto"|"relay"}`.
- The CP checks: session valid → `authorize(user, op, resource)` for every op → machine `active` and
  online → `cnf_jwk` is a valid P-256 public point with no `d` → it creates a `Connection` row.
- Response 201: `{connection_id, permit, host_key:{machine_id, key_version, pub, fingerprint}, ice_servers}`.
  TURN credentials are minted per connection, with TTL set by ADR-001.
- Unknown, unauthorised or offline-but-unauthorised resources → `404 not_found`. Authorised but
  offline → `409 machine_offline`.

### 6.3 Connect sequence

```mermaid
sequenceDiagram
    participant T as Browser top page (management origin)
    participant F as Runtime frame (resource origin)
    participant C as Control plane
    participant H as Host agent
    T->>T: generate cnf key (P-256, non-extractable)
    T->>C: POST /v1/connections {machine, resource, ops, cnf_jwk}
    C->>C: authorize, mint permit P (exp = iat + 60)
    C-->>T: connection_id, P, host_key, ice_servers
    T->>C: signaling WSS connection.open {cid}
    C->>H: connection.request {cid, P, transport}
    H->>H: verify P (section 6.4 host-1), no PeerConnection before this
    H->>H: create PC, c_H = random 32 B, offer SDP with fp_H, HP = Sign(device key, M_host)
    H->>C: connection.offer {cid, sdp, c_H, HP}
    C->>T: route only if cid belongs to this machine and this session
    T->>T: extract fp_H strictly, verify HP with host_key (section 6.4 browser)
    T->>F: offer SDP (no permit, no key)
    F-->>T: answer SDP (fp_B)
    T->>T: extract fp_B strictly, BP = Sign(cnf key, M_client)
    T->>C: connection.answer {cid, sdp, BP}
    C->>H: connection.answer
    H->>H: verify BP (section 6.4 host-2), only then SetRemoteDescription
    H-->>F: ICE + DTLS, both fingerprints enforced by the DTLS stacks
    H->>F: stream 0 first frame session.hello {cid, lease_until}
    F->>H: SYN {resource_id, purpose}, each checked (section 7)
```

ICE candidates (`connection.ice`) flow only after the offer, and only for routed `cid`s. They are
unauthenticated, which is harmless: DTLS authenticates the peers.

### 6.4 Verification order and failure

**Host step 1, on `connection.request`.** Any failure means no PeerConnection is created, the host
sends `connection.error{cid, code:"rejected"}` (one uniform code) and reports the reason to the CP for
audit.

1. The message arrives on the authenticated control session, is at most 16 KiB and has `v == 1`.
2. Header: `alg == "EdDSA"` exactly, `typ == "lem-permit+jwt"`, `kid` is in the anchor set received
   on this control session, and none of the forbidden parameters is present.
3. The signature verifies over the exact received bytes.
4. Every claim in §6.1 is present with the right type, `pv == 1`, and `cnf.jwk` is a valid P-256
   point with no `d`.
5. Claims match the host:
   - `iss == cp_origin`;
   - `aud == "lem:machine:" + own machine_id`;
   - `ten == own tenant_id`;
   - `mkv == own key_version`;
   - `cid` equals the message's `connection_id`.
6. Time:
   - `nbf − 30 s ≤ now < exp + 30 s`;
   - `exp − iat ≤ 120 s` (a hard host cap);
   - `lse ≤ 300`.
7. `pev ≥ min_policy_epoch`. The `jti` is not in the replay cache; it is inserted now and kept until
   `exp + 30 s`.
8. The resource exists in the local registry with a matching `res.type`, and
   `ops ⊆ ceiling(resource)`. If any op exceeds the ceiling, the whole permit is rejected. This
   follows the `Narrow` rule of refusing rather than silently dropping
   [V `internal/grant/grant.go:244-251`].

**Browser, on `connection.offer`.** Any failure aborts the connection without answering, shows
"host identity check failed" (distinct from network errors) and reports `connection.client_error`
to the CP. The browser retries automatically at most once.

1. The offer arrives for the `cid` this tab opened.
2. **Strict fingerprint extraction:**
   - every `a=fingerprint` line in the SDP (session level and all media sections) is `sha-256`;
   - they all carry the same value;
   - the value is exactly 32 bytes.
   Anything else rejects. This replaces BitBang's first-match parse
   [V `internal/sdp/fingerprint.go:34-42`].
3. `HP` verifies with `host_key.pub` (Ed25519) over `M_host`, rebuilt from the browser's own values:
   `cp_origin`, `cid`, `machine_id`, `key_version`, `permit_hash` of the P it received, `fp_H` it
   extracted and `c_H` from the message.
4. Only then does the frame call `setRemoteDescription(offer)`.

**Host step 2, on `connection.answer`.** Any failure closes the PC and sends
`connection.error{rejected}`.

1. `cid` is pending on this host, within the handshake deadline (30 s), and before `P.exp + 30 s`.
2. Take and clear `c_H` before anything can fail, so no second answer can use it (keeps BitBang
   `connection.go:553-558`).
3. Extract `fp_B` strictly, using the same rules as the browser.
4. `BP` verifies with `P.cnf.jwk` (P-256, P1363) over `M_client`, built from the host's own `fp_H`,
   the extracted `fp_B` and the `c_H` it took.
5. Only now call `SetRemoteDescription(answer)`. This reverses BitBang, which sets the remote
   description first [V `connection.go:530`].
6. On DataChannel open, the host's first stream-0 frame is `session.hello`. The browser rejects any
   other first frame (keeps the discipline of [V `web/connection.js:3697`]). Frames that arrive before
   admission stay queued, as `framequeue` does today.

### 6.5 Why this is sufficient against a signaling-only attacker

- The browser accepts only a DTLS peer whose certificate fingerprint `fp_H` the enrolled device key
  signed, for this `cid` and this fresh permit. `permit_hash` is fresh because it covers a `cnf` key
  generated for this connection.
- The host accepts only a DTLS peer whose fingerprint `fp_B` was signed by the `cnf` key named in a
  CP-signed permit, for the host's fresh `c_H`.
- Changing either SDP fingerprint breaks a signature. Replaying a permit or a proof fails on `c_H`,
  `cid` and `jti`. A malicious **other** enrolled host cannot produce `HP` for this machine's key.
- Payload confidentiality and integrity then come from DTLS. TURN sees ciphertext.
- Removing RSA-OAEP: the nonce round trip existed because the code had to stay secret. A PoP permit
  is not a secret, and a signature over `fp_H` gives the browser a direct check that BitBang lacks.

## 7. Scope enforcement on every stream

- Every SYN carries `{resource_id, purpose}`. The host evaluates
  `allowed(session.scope ∩ ceiling, resource_id, purpose)` **on every SYN** and resets the stream with
  `forbidden` on failure. Handlers outside the scope are never built (`buildHandlers` pattern).
- Management operations never travel on the data channel. They go through the CP API and the control
  WSS.

| Purpose | Requires |
|---|---|
| `terminal.attach` mode `write` on S | `res=terminal:S` with `terminal.attach.write`, or `res=machine:M` with that op and S on M |
| `terminal.attach` mode `read` | as above with `terminal.attach.read`. Input, resize and signal frames are dropped and the stream is reset |
| `terminal.create` | `res=machine:M` with `terminal.create`. The new S is owned by `sub` |
| `terminal.stop` S | `terminal.stop` on S or M |
| `app-http`, `app-ws` | `res=app:A` with `app.view`. The target is taken from the host registry entry for A and **never from the request**. This closes the per-request re-targeting found in BitBang (`bitbang.md` §7) [A, from report] |
| anything else | rejected |

- **Ceiling:** the host keeps a local, owner-edited policy (`lem-agent policy …`) with the ops allowed
  per resource type and per resource. A compromised CP can reach only what this ceiling allows.
- **App rule:** app streams exist only under `res.type == app`. A machine-scoped permit never opens an
  app, and an app permit never opens a terminal. This keeps ADR-003's per-app origins meaningful.

## 8. Leases and revocation

**Lease.** On establishment, `lease_until = P.iat + P.lse`. The host closes the connection with a
SWSP goodbye when `now ≥ lease_until`.

- **Renewal:** every 60 s, the top page that opened the connection sends `lease.renew{cid}` on its
  signaling WSS.
- The CP re-runs `authorize`, checks that the session is valid and the machine is active, then sends
  the host `lease.grant{cid, lease}`. `lease` is a JWS with
  `typ "lem-lease+jwt"` and claims `{iss, aud, cid, jti, iat, exp ≤ iat+300, pev, pv:1}`. It is
  verified exactly as in §6.4 host step 1, items 2–7, with `cid` an active connection.
- The host sets `lease_until = max(lease_until, exp)`.
- When the tab closes, renewals stop. This bounds BitBang's "connection outlives the tab" problem at
  ≤ 180 s.

**Revocation.** The CP first stops issuing permits and leases. That takes effect immediately, because
the DB is checked on every issue. It then pushes
`policy.revoke{v, min_pev, targets:[{cid}|{sid}|{sub}|{grt}|{res}|{kid}|{all}], reason}` to the
affected hosts.

- Revocation messages are not signed. They only reduce authority, and a forged one is at worst a
  DoS that requires the authenticated control channel.
- The host closes matching connections, raises `min_policy_epoch` and replies
  `policy.revoke.ack{min_pev}`. The CP audits the delivery latency.

| Event | Targets |
|---|---|
| Share revoked | `{grt}`, `pev`+1 on that machine |
| User removed from tenant or disabled | `{sub}` on the tenant's machines, sessions deleted |
| Logout or session revoked | `{sid}` |
| Machine revoked | `status=revoked`, control socket closed with 4010, key refused from then on |
| Permit-signing key withdrawn | `trust.update` without that `kid`, plus `{kid}` (the host tracks the `kid` per connection) |

**Bounds:**

- Healthy: seconds (one control-channel delivery).
- Host partitioned from the CP: at most the lease (≤ 180 s default, ≤ 300 s hard cap).
- New connections during a CP outage: none, because all signaling goes through the CP.
- A compromised CP can renew leases indefinitely.

```mermaid
sequenceDiagram
    participant O as Owner browser
    participant C as Control plane
    participant H as Host agent
    participant G as Grantee browser
    O->>C: DELETE /v1/shares/sg_1 (step-up, Origin check)
    C->>C: mark revoked, policy_epoch += 1, no further permits or leases for sg_1
    C->>H: policy.revoke {targets: grt sg_1, min_pev}
    H->>H: close matching connections, raise min_policy_epoch
    H-->>G: SWSP goodbye, DTLS close
    H->>C: policy.revoke.ack {min_pev}
    G->>C: lease.renew {cid}
    C-->>G: refused
    Note over H: if the revoke never arrives, lease_until passes with no lease.grant and the host closes on its own
```

## 9. Key rotation and re-enrollment

### 9.1 Planned rotation (`lem-agent key rotate`; authorised by the key on file)

```mermaid
sequenceDiagram
    participant A as Agent
    participant C as Control plane
    A->>A: generate K_new, write identity.key.next 0600 + fsync
    A->>C: key.rotate.begin (on authenticated control session)
    C-->>A: key.rotate.challenge {rot_challenge 32 B, single use, 30 s}
    A->>C: key.rotate {old_version, new_pub, sig_old over M_rot_old, sig_new over M_rot_new}
    C->>C: check order (below), UPDATE machines SET pub, key_version+1 WHERE key_version = old
    C-->>A: key.rotate.ok {key_version}
    A->>A: rename identity.key.next to identity.key, update machine.json
    C->>A: close 4000 reauth
    A->>C: reconnect, auth with K_new (section 5.3)
```

- **CP check order:** the session is authenticated as this machine at `old_version`; the challenge is
  unspent (spent now); `old_pub` equals the stored key; `sig_old` verifies with the **stored** key;
  `sig_new` verifies with `new_pub`; `new_pub` has never been used by this machine (no rollback) or by
  any other (unique index).
- `sig_old` covers `new_pub`, so it cannot be lifted to install a third key. `sig_new` stops rotation
  to a key the agent does not hold.
- **Crash recovery:** if `identity.key.next` exists at start, the agent authenticates with
  `identity.key`. On `key_superseded`, it retries with `.next` and promotes it.
- **Effects:** established connections continue. New permits carry the new `mkv`, and browsers get
  the new key from `POST /v1/connections`. The audit log records `machine.key_rotated` (old and new
  fingerprints).

### 9.2 Re-enrollment (key lost, clone suspected, reinstall)

- The new key goes through §5.2 with `replaces_machine_id` chosen by an approver who passed step-up
  and who holds owner membership in the machine's tenant.
- In the exchange transaction the CP revokes the old key, sets the new key with `key_version+1`,
  clears continuity, raises `policy_epoch` and keeps `machine_id`, alias and resource records.
- The audit log records `machine.key_replaced`. The UI states that this replacement was **not**
  authorised by the old key.

### 9.3 Permit-signing keys

- The CP keeps a set `{kid, pub, state: next | active | retired}`. It sends `permit_jwks` in
  `auth.ok` and in `trust.update` pushes.
- A `next` key is published at least 10 min before it becomes active. A `retired` key stays in the
  set for 10 min (longer than any permit or lease lifetime), then it is removed.
- The host accepts a `kid` only from the set received on its current authenticated control session.
  An agent that was offline for weeks therefore has fresh anchors before any permit can reach it,
  because permits arrive on that same session.
- The first anchors arrive in the enrollment exchange response, over TLS to the configured
  `cp_origin`.
- Emergency withdrawal is the `{kid}` revocation in §8.

## 10. Trust levels (what each adversary CAN still do)

- **Signaling-only attacker** (a routing bug, a compromised relay component, or a malicious enrolled
  host injecting messages). It **can** drop, delay or reorder messages and learn metadata (IPs,
  candidates, fingerprints, timing). It **cannot** read or alter payloads, substitute a fingerprint,
  replay permits or proofs, or impersonate a host it does not hold the key for.
- **Compromised CP, or a stolen permit-signing key.** It **can**:
  - mint permits for any user, resource and machine, and renew their leases forever;
  - hand browsers a fake `host_key` and MITM them, because the browser trusts the CP's key directory;
  - suppress revocations;
  - push new trust anchors;
  - enroll rogue machines.

  It **cannot** extract device keys, decrypt recorded DTLS traffic, or exceed any host's local
  ceiling. That ceiling (§7) is the only independent control in v1. This ADR does not claim
  zero-trust.
- **Malicious bootstrap origin** (whoever serves the dashboard JS). It **can** do everything the
  signed-in user can: request permits, sign `M_client` for an attacker's peer, read terminal and app
  plaintext in the page, and type into shells. It **cannot** exceed the user's grants or the host
  ceilings. SRI does not help against a compromised HTML origin.
- **Hostile script in a resource origin** (a malicious app). It holds no permit, `cnf` key or cookie.
  It **can** use the connection of its own frame within that permit's scope, and it can relay that
  connection to a machine outside while the tab is open. On WebKit the top page cannot pin the frame's
  DTLS certificate, so this stays open there. The lease bounds it to ≤ 180 s after the tab closes.

## 11. Threat table (brief §8, plus adversaries specific to this design)

| Adversary | Control | Residual | Tests |
|---|---|---|---|
| Unauthenticated visitor guesses a machine, app or connection ID | Session required before any lookup. Identical 404s. Signaling routes only `cid`s the session created. The host creates no PC before it has verified a permit. Enrollment start is rate limited | Enumeration of public enrollment start | N-10, N-11, N-12 |
| Tenant A targets tenant B | `authorize` on every API. The permit's `aud`, `ten` and `res` are checked by the host. The resource must exist locally. Every SYN is checked | — | N-13, N-14, N-20 |
| Compromised signaling alters SDP or routing | `M_host` and `M_client` signatures. Strict fingerprint parse. The CP routes host messages only for that machine's `cid`s | Metadata, DoS | N-15 to N-19, N-24 |
| Compromised signing or identity authority | Host ceiling. Permit lifetime capped at 120 s and lease at 300 s by the host. `kid` rotation. Audit. Seam for owner co-signing (§13) | Full access within the ceilings. Browser MITM through a fake host key | N-21 (ceiling) |
| Compromised bootstrap delivery | Only the management origin holds the `cnf` key. CSP, no third-party JS, versioned assets (ADR-003). Self-hosting | Full user-level access | — (documented) |
| Leaked invite, enrollment URL or session URL | No bearer URLs. The enrollment URL holds only `user_code`, and approval needs sign-in plus step-up. The key is bound at start. Permits are PoP. Cookies are HttpOnly and never in URLs | Phished approval adds a rogue machine (no authority) | N-05, N-06, N-07 |
| Device-code phishing | Fingerprint comparison, network-mismatch warning, audit and notification. A machine has no tenant authority | User may trust a rogue machine | N-08 |
| Malicious upstream app | App permits reach only `res=app:A`. The target comes from the host registry. Permit and `cnf` stay in the management origin. Lease tied to the tab | In-scope relay while the tab is open (WebKit) | N-20, N-22, N-23 |
| App proxy SSRF to metadata or the private network | The target is fixed by the host registry, never named by the permit or the request. The SSRF policy itself is ADR-004 | — | N-22 |
| Malicious terminal guest | `read` vs `write` checked per SYN and per input frame. `terminal.create` is not implied by attach | Reads what the session shows | N-25, N-26 |
| Compromised host agent | Endpoint trust. Key file 0600, permissions checked on load. Machine revocation. A machine holds no user authority, and the CP routes it only its own `cid`s | Impersonates itself to its users until revoked | N-24, N-27 |
| Stolen device key or cloned disk | Continuity-token fork detection. Revocation and re-enrollment | Undetected while the original stays offline | N-28, N-29 |
| Stolen relay credentials | Minted per connection only after a permit is issued (TTL in ADR-001) | ADR-001 | — |
| Malicious installer or update | Out of scope: release signing ADR/P2. The agent pins `cp_origin` and verifies TLS | — | N-01 |
| DB compromise | Sessions, device codes and continuity tokens stored as hashes. No host private keys. The permit-signing key is outside the DB | Write access to the DB = CP compromise (host keys can be swapped) | — |
| Control-plane outage | Existing connections run until the lease ends. No new authorisation | All sessions end ≤ 180 s into the outage (open question Q2) | N-30 |
| Algorithm confusion or missing claims | Pinned `alg`, `typ`, header allowlist. Lem checks claim presence itself | — | N-02, N-03, N-04 |

## 12. Required negative tests

Every test plants the attack and asserts refusal. It must fail when the named control is removed
(per PLAN.md, revert-the-fix on a sample). "Fails if …" names the control.

| ID | Attack | Expected | Fails if … is removed |
|---|---|---|---|
| N-01 | Agent dials a CP with a self-signed certificate not in the trust store | Agent refuses to connect | TLS verification (BitBang `client.go:220`) |
| N-02 | An ID token without `exp`, with `alg:none`, or with an HS256 signature using the RSA public key as secret | Login fails | Lem's presence check, the algorithm allowlist |
| N-03 | A permit with a valid signature but no `exp` (and likewise for each required claim) | Host rejects; no PC created | Lem `Validate()` presence checks |
| N-04 | A permit with `typ` changed to `JWT`, or a lease token presented as a permit | Rejected | `typ` check |
| N-05 | The exchange is polled with the correct `device_code` but signed by a different key | `invalid` / no machine | Signature over `M_enroll` |
| N-06 | Two concurrent exchanges after approval | Exactly one machine is created; the other gets an error | Atomic consume |
| N-07 | Approval attempted without step-up, or with a cross-origin `Origin` | 403 | Step-up, Origin check |
| N-08 | 11th wrong `user_code` in a session within 10 min | Locked out | Attempt limits |
| N-09 | Rotation signed only by the new key; rotation by the old key replayed with a different `new_pub` | Refused | `sig_old` over `new_pub`, check against the stored key |
| N-10 | `POST /v1/connections` for another tenant's machine and for a nonexistent one | Identical 404 body, status and timing class | Uniform not-found |
| N-11 | `connection.open` for a `cid` created by another session | Ignored; nothing reaches the host | Session binding of `cid` |
| N-12 | `connection.request` with an invalid permit | The host sends no offer and gathers no candidates | Verify-before-PC |
| N-13 | A permit for machine X delivered to machine Y (`aud` mismatch) | Rejected | `aud` check |
| N-14 | A permit with `res` set to a resource of another tenant on the same host's registry key space | Rejected | `ten` and registry check |
| N-15 | Signaling replaces `fp_H` in the offer | Browser aborts before answering | `HP` verification |
| N-16 | Signaling replaces `fp_B` in the answer | Host rejects before `SetRemoteDescription` | `BP` verification |
| N-17 | An SDP with two different `sha-256` fingerprints, the first one genuine | Rejected by both sides | Strict extraction |
| N-18 | A recorded `(P, answer, BP)` replayed on a new offer | Rejected | `c_H` spend and `jti` cache |
| N-19 | A valid answer delivered twice | The second is rejected | `c_H` cleared before checks |
| N-20 | Over an `app:A` permit: a SYN for a terminal, a SYN for `app:B`, a SYN with a forged target | Each stream reset `forbidden` | Per-SYN scope check |
| N-21 | A CP-signed permit for `terminal.attach.write` on a host whose ceiling disables terminals | Rejected | Ceiling (`Narrow`) |
| N-22 | An `app-http` request that names `169.254.169.254` or another `host:port` in its path | Served from the registry target only, or reset | Registry-fixed target |
| N-23 | Resource-origin script posts `prove`/sign requests to the top page for a second connection | Refused (one signature per permit, and the source/origin checks) | One-shot signing, postMessage checks |
| N-24 | Enrolled host Y sends `connection.offer` for a `cid` that belongs to host X | Dropped by the CP; host X's browser sees nothing | CP routing check |
| N-25 | Over a `terminal.attach.read` permit: stdin, resize and signal frames | Dropped and stream reset; terminal unchanged | Per-frame mode check |
| N-26 | Over a `terminal.attach.*` permit: `terminal.create` | Reset | Op mapping |
| N-27 | `identity.key` with mode 0644 | Agent refuses to start | Permission check on load |
| N-28 | Clone: copy the state, the copy connects, then the original connects | Machine suspended, owner alerted | Continuity check |
| N-29 | A revoked machine authenticates | 4010, no retry | Status check |
| N-30 | The control channel is partitioned during an active session | Host closes it at `lease_until` (≤ 180 s) | Local lease enforcement |
| N-31 | A share is revoked while healthy | Host closes the grantee's connection within 5 s | `policy.revoke` push |
| N-32 | Tab closed while resource-origin script relays the connection externally | Closed within 180 s | Tab-bound lease renewal |
| N-33 | Agent offline 30 days (clock advanced), then reconnects | Authenticates with no human | Credential has no expiry |
| N-34 | Cross-language vectors: Go and TS produce identical `M_*` bytes, both verify all vector signatures, and both reject a non-canonical Ed25519 `S` | Pass/reject as specified | Shared vector file |

## 13. Seams kept open (not built)

- **Own IdP:** the CP is configured with a list of OIDC issuers. No provider is special-cased.
- **Organisations:** `Tenant.kind`, `Membership.role` and the `authorize` function.
- **High-assurance owner-signed grants:** the host's permit verifier takes a *list* of required
  signers. A future `owner_keys` entry in `machine.json`, set locally, would require a second
  signature by an owner device key over `permit_hash`. The CP alone could then not open the host.
- **Previously verified client key:** `cnf` can name a long-term, enrolled browser key instead of an
  ephemeral one.
- **Machine HTTP token** (§5.3), **OS keystore** for `identity.key`, **TLS exporter channel binding**
  (RFC 9266) for `M_auth` once TLS is not terminated before the CP.
- **Pinning the DTLS certificate from the top page** on Chromium and Firefox (ADR-003), which closes
  the relay residual there.

## 14. Alternatives considered

| Alternative | Why rejected |
|---|---|
| Keep BitBang's RSA-OAEP payload and put `H(permit)` in place of the code (report Option A) | Needs RSA keys beside Ed25519. The browser still never checks `fp_H`, and the 190-byte limit shapes every future field. Ed25519 signatures cover more with one key type |
| Confidential bearer permit inside a hybrid-encrypted payload (Option B) | Bearer semantics. Every connector changes its encryption |
| Host trusts the CP over the control channel and skips permit signatures | Signaling and authorisation could not be split. Permits could not be audited. No path to owner co-signing. Cost avoided: about 300 LOC |
| Short-lived machine JWT with a refresh token, or `private_key_jwt` (RFC 7523) client credentials | A second credential lifecycle for an agent whose only channel is the WSS. Challenge signatures carry the same proof with nothing to leak |
| mTLS / X.509 machine certificates (RFC 8705) | CA operations and revocation lists. TLS is often terminated in front of the CP |
| Provider access token, or a Lem session JWT, as the permit | Its audience is the CP, it has no `cnf`, and it is box-wide. Brief §6.2 |
| PASETO v4.public, COSE/CWT, Biscuit | Thinner Go/browser ecosystem. Attenuation is YAGNI. JWT with RFC 8725 explicit typing and a pinned algorithm suffices |
| WebRTC identity providers (RFC 8827 `setIdentityProvider`) | Only Firefox implemented it. We use its idea, not its API |
| JSON signed after JCS canonicalisation (RFC 8785) | Three runtimes would have to agree on number and Unicode handling. Length-prefixed binary removes the problem |
| A separate desktop loopback-redirect flow (RFC 8252) | Two flows to secure. The device-code flow covers desktop and headless |
| Ed25519 browser `cnf` key | WebCrypto Ed25519 is newer (Chrome 137+, Firefox 129+, Safari 17+ [A]). P-256 works everywhere and matches common DPoP practice. *Verifying* the host's Ed25519 signature still needs WebCrypto Ed25519 or a JS fallback (Q5) |
| BitBang's 6-digit SAS pairing | A pairing UX with no identity. Replaced by OIDC-gated enrollment |

## 15. Open questions for the project owner

1. **Q1 Providers.** Which OIDC providers for the hosted service? GitHub sign-in is OAuth, not OIDC,
   so it needs a bridge or is excluded. Which self-hosted IdP do we document (e.g. Keycloak,
   Authentik, Zitadel, Dex)? None is shipped.
2. **Q2 Lease vs outage.** 180 s for everything ends an owner's own terminal 3 minutes into a CP
   outage. Accept that, or give owner-on-own-machine leases up to 1 h (a weaker revocation bound for
   that case)?
3. **Q3 Session lifetimes.** 3 d idle / 14 d absolute, with step-up after 10 min for sensitive
   actions. Acceptable?
4. **Q4 Clone response.** Auto-suspend on a fork (proposed), or alert only?
5. **Q5 Browser floor.** Require WebCrypto Ed25519 verify, or vendor an audited JS verifier (e.g.
   `@noble/curves`) for older engines?
6. **Q6 Phishing posture.** Keep the prefilled `verification_uri_complete` for desktop convenience,
   or always require typing the user code?
7. **Q7 Ceiling defaults.** After enrollment, are remote terminals on (needed for the alpha slice) and
   shares of terminals off until the owner enables them locally?
8. **Q8 Signing-key custody.** A file on the CP host, or a KMS? KMS support for Ed25519 is [A]; if it
   is missing, would ES256 permits be acceptable for the hosted service?
9. **Q9 Device-key rotation.** On demand only (proposed), or scheduled (e.g. 90 days)?
10. **Q10 External review.** Who reviews §5.1 and §6 before P2 code, and is the review a merge gate?
