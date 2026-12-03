# ADR-0009: Post-quantum signatures, a sealed data channel, and algorithm agility

- **Status:** **Proposed** 2026-12-03. Draft for the owner; nothing here is implemented. §9 lists
  the questions that need his answer.
- **Date:** 2026-12-03
- **Amends, if accepted:** ADR-0002 §5 (encodings), §8.1 (connection permit), §9 (connect);
  ADR-0003 §5 (frame messages); ADR-0005 §5 (signing and verification);
  `docs/protocol/messages.md`.
- **Out of scope:** the control-plane TLS edge (nginx groups, certificate key type). That is its own
  PR, tracked separately, because it is configuration, not protocol.
- **Evidence marks:** **[V path:line]** read in this tree; **[S n]** a secondary source in
  Appendix A, read 2026-12-03; **[A]** assumed or not verified.

## 1. Context

### 1.1 What changed outside

- On 2026-12-02 the NSA published the advisory "Immediate Actions to Push Toward Post-Quantum"
  (reported as PP-26-4956). CISA and the Office of the National Cyber Director published a joint
  statement with it [S1, S2, S3].
  - **The trigger is not quantum hardware.** The stated reason is undisclosed findings that frontier
    AI labs reported to the government, which "affect the security of some cryptography in use
    today." The same statement says they "do not present an immediate and widespread threat."
  - **What it asks for:** move to post-quantum cryptography now; use TLS 1.3 with post-quantum
    key exchange (the hybrid X25519MLKEM768 is named as acceptable [S4]); stand up PQ-capable roots;
    reissue certificates that use deprecated algorithms; design for algorithm agility.
  - **The inventory step** flags "elliptic curves other than P-384 or P-521, plus the EdDSA
    signature scheme" [S4, S5].
- **What that inventory list might mean is disputed.**
  - Filippo Valsorda reads it as 256-bit curves (P-256, X25519, Ed25519) being "likely broken or
    significantly weaker than we thought," by a classical rather than a quantum attack. He calls
    this an inference and his post "hastily drafted" [S4].
  - Mozilla reportedly now prefers P-384 over X25519 and P-256 when hybrid key exchange isn't
    available [S6].
  - Others read the list as a restatement of CNSA 1.0 policy. The UK NCSC says its advice is
    unchanged [S2]. The NSA has not clarified.
- **The lattice result is not the concern.** Anthropic's papers of 2026-11-30 describe a quantum
  attack on Module-LWE and Module-SIS, the problems behind ML-KEM and ML-DSA. Cloudflare, the UK
  NCSC, the Cryptography Incident Review Group (CIRG) and Valsorda all assess it as impractical by
  enormous margins: Cloudflare estimates more than 2^1000 operations against ML-DSA
  [S2, S7, S8]. ML-KEM and ML-DSA remain the target algorithms.
- The primary advisory PDF was not located in this review [A]. Every quotation above comes from
  secondary reporting.

### 1.2 What Lem uses today

| Use | Algorithm | Where | On the flagged list |
|---|---|---|---|
| Device key: `M_confirm`, `M_auth`, `M_host` | Ed25519 | ADR-0002 §5 [V `docs/adr/0002-identity-enrollment-and-connection-permits.md:218-232`] | yes |
| Connection and operation permits | JWS `EdDSA`, pinned [V `internal/protocol/permit.go:57,464`] | permit anchor key | yes |
| DTLS certificates, both ends | ECDSA P-256, per connection [V `internal/engine/host/conn.go:549`, `internal/control/web/lem-frame.js:200`] | WebRTC | yes |
| DTLS key exchange | ECDHE X25519/P-256, DTLS 1.2 (pion `dtls/v3`) | WebRTC | yes, and not post-quantum |
| Release signing | minisign: Ed25519 over BLAKE2b-512 [V `internal/release/doc.go`] | ADR-0005 §5 | yes |
| Hashes, HMAC, AEAD inside TLS and DTLS | SHA-256, HMAC-SHA-256, AES-GCM | everywhere | no |

**Two failure modes follow from this table.**

1. **Record now, decrypt later.** Everything that crosses the WebRTC data channel (terminal
   sessions, proxied HTTP) is protected only by classical ECDHE. This was true before the
   advisory.
2. **Forgery, if the classical-ECC reading is right.** Every authentication step in Lem rests on a
   256-bit curve. The device key proves the engine; the permit anchor proves the control plane's
   decision; the release key decides what code every engine runs. A practical attack on Ed25519
   would break all three.

**We control both ends of everything except WebRTC's DTLS.**
- The browser chooses its DTLS version, groups and certificate type.
- libwebrtc reportedly offers DTLS 1.3 by default and has hybrid ML-KEM behind a field trial
  (`WebRTC-EnableDtlsPqc`) [S9]. Pion's `dtls/v3` is DTLS 1.2 only [A].
- No browser offers post-quantum WebRTC certificates [S9].
- So DTLS cannot be relied on for post-quantum security in the foreseeable future, whatever Lem
  does.

## 2. Decision (summary)

1. **Algorithm agility first (§3).**
   - Every key record names its algorithm. Verifiers accept exactly that algorithm, with no
     negotiation.
   - Signed byte layouts get v2 domain tags that include an algorithm identifier.
   - Wire types are sized for post-quantum keys and signatures.
   - With this in place, §4 and §5 are additions rather than rewrites, and so is any later change.
2. **Hybrid signatures everywhere Lem signs (§4).**
   - Device keys and permit anchors become composite **ML-DSA-65 + Ed25519**. Both halves must
     verify.
   - Releases carry a second, **ML-DSA-65** signature beside the minisign one, and the Go verifier
     requires both.
3. **A sealed data channel (§5).**
   - The frame and the engine run a hybrid key exchange, **X-Wing (ML-KEM-768 + X25519)**, folded
     into the existing connect flow. It costs no extra round trip.
   - Every data-channel frame is then sealed with AES-256-GCM inside DTLS.
   - DTLS stays, as the transport and as a second layer. It is no longer the layer the security
     rests on.
4. **A clean break, not a migration (§6).** Lem is an alpha with no users. One release changes
   the wire, and existing machines re-enroll, as with the v0.1.4 Engine rename. After this ADR,
   the §3 machinery lets later algorithm changes use rotation instead.

Each part is useful under either reading of the advisory:
- **If 256-bit curves are fine:** this is the post-quantum migration every NIST, NSA and NCSC
  timeline asks for, done before launch, while breaking the wire costs nothing.
- **If they are weak:** this replaces the part of Lem's security that would be failing.
- **The hybrids cover the other risk.** If ML-KEM or ML-DSA later turns out weaker than expected,
  the classical half still holds.

## 3. Algorithm agility

### 3.1 Identifiers

`alg` is one byte inside signed bytes, and a fixed string in JSON:

| byte | JSON | Meaning |
|---|---|---|
| `0x01` | `ed25519` | Ed25519, RFC 8032, verified strictly (ADR-0002 §5). Legacy: v1 layouts only |
| `0x02` | `mldsa65-ed25519` | Composite: ML-DSA-65 (FIPS 204, pure, context string below) and Ed25519. The signature is the concatenation `sig_mldsa ‖ sig_ed25519`. **Both** must verify |

- No other value is accepted.
- Adding one is an ADR change, with test vectors in `protocol/` for Go and JS.

### 3.2 Rules

- **The key decides the algorithm, not the message.** A device key record (`host_key`, the
  control plane's machine row) and a permit anchor carry `alg`. A verifier looks up the key and
  uses its `alg`. A message or JWS header that names a different one is refused.
  - This is the defence against algorithm-confusion attacks.
  - The current pinned `alg` [V `internal/protocol/permit.go:464`] becomes "equals the anchor's
    `alg`".
- **No downgrade.**
  - A machine row records the highest `alg` that machine has ever authenticated with.
  - A permit anchor set is never accepted if it lowers the `alg` for a `kid` already seen.
- **v2 layouts.** Every table row of ADR-0002 §5 is re-issued with a `-v2` domain tag and a leading
  `u8(alg)`, for example:
  `M_host = D("lem-connect-host-v2") ‖ u8(alg) ‖ str16(cp_origin) ‖ … ‖ fp(fp_H) ‖ F32(SHA-256(kem_ct))`.
  - `F32(device_pub)` in `M_confirm` becomes `F32(SHA-256(device_pub))`, because the composite key
    is 1984 bytes.
  - v1 tags are refused by v2 code (§6).
- **Composite domain separation.**
  - The ML-DSA half signs with context string `lem/<layout>` (for example `lem/connect-host-v2`).
  - The Ed25519 half signs the same bytes with no prehash.
  - A signature cannot be split and reused as a single-algorithm signature elsewhere.

### 3.3 Wire types

| Type | Today | v2 |
|---|---|---|
| public key | `b64_32` | `pub`: `{alg, key}`, `key` base64url, ML-DSA-65 1952 B + Ed25519 32 B = 1984 B |
| signature | `b64_64` [V `docs/protocol/messages.md:155`] | `sig`: base64url, 3309 + 64 = 3373 B (4498 characters) |
| human fingerprint | `SHA-256(raw pub)`, 20 base32 characters | unchanged, over the composite key bytes |

Caps that must rise:
- `enrollment.confirm.request` goes from 4 KiB to 8 KiB.
- `connection.request` stays within 16 KiB with `kem_pk` (§5): 1216 B, about 1.6 KiB encoded.
- Every other carrier was checked against its cap when this list was written [A: recheck when
  implementing].

## 4. Hybrid signatures

### 4.1 Device keys

- New enrollments generate an `mldsa65-ed25519` key and store both seeds.
  - The ML-DSA-65 seed is the 32-byte FIPS 204 seed, not the expanded key.
  - `identity.key` remains mode 0600 and is written atomically.
- `M_confirm`, `M_auth` and `M_host` are v2 layouts signed with the composite key.
- The browser verifies `HP` with the composite `host_key`. It refuses an `ed25519` `host_key`.

### 4.2 Permit anchors

- The control plane's permit-signing key becomes `mldsa65-ed25519`.
- The JWS header `alg` is a Lem-private identifier, `LEM-MLDSA65-Ed25519` [A: adopt the IETF JOSE
  composite name once registered; the string is only compared, never interpreted].
- Anchors travel in `auth.ok` and `enrollment.confirm.response` as before, now with `alg`.

### 4.3 Releases

- Release signing gains a second key, `K_pq`, an ML-DSA-65 key with the same custody as `K`: an
  encrypted offline backup and a separate signing session (ADR-0005 §5.1).
- Each release publishes `lem-release.txt.mldsa`.
  - It is ML-DSA-65 over the exact manifest bytes, with context string `lem-release-v1`.
  - Lem's own strict format: a magic string, the 8-byte key ID (first 8 bytes of
    SHA-256(`K_pq` pub)), and the signature.
- **The Go verifier requires both signatures** (`lem install`, `lem update`; ADR-0005 §5.3).
  Either one missing or invalid refuses the release.
- The manifest grammar (`lem-release v1`) is unchanged. The new signature is a separate file, so
  the frozen cross-version contract of ADR-0005 §5.2 is untouched.
- **`install.sh` keeps verifying only the minisign signature.**
  - Requiring OpenSSL 3.5 for ML-DSA would raise the distribution floor (ADR-0005 §10).
  - ADR-0005 §3 already says the first install is only as trustworthy as TLS and whoever serves the
    script.
  - The binary `install.sh` hands off to re-verifies both signatures, which is where this ADR adds
    protection.
- **Engines older than this release verify only Ed25519** and stay exposed until they update. The
  release notes say so.

## 5. The sealed data channel

### 5.1 Key exchange, folded into connect

ADR-0002 §9 changes in three places. Nothing else in the flow moves, and no round trip is added.

1. **The frame**, next to `generateCertificate`, generates an X-Wing key pair (`kem_pk`, 1216 B).
   It sends `kem_pk` to the top page with `fp_B` (ADR-0003 §5, `fp` message).
2. **The control plane** receives `kem_pk` in `POST /v1/connections`.
   - It adds `"kem":"<b64url SHA-256(kem_pk)>"` to the permit next to `cnf`.
   - It forwards `kem_pk` in `connection.request`.
   - The engine refuses a `kem_pk` whose hash is not `P.kem` (ADR-0002 §8.3 gains a check).
3. **The engine** encapsulates to `kem_pk`, getting (`kem_ct`, 1120 B, and shared secret `ss`).
   - `kem_ct` goes in `connection.offer` beside `HP`.
   - `HP` is the v2 `M_host`, which covers `SHA-256(kem_ct)` (§3.2) and, through `permit_hash`,
     `P.kem`.
4. **The frame** decapsulates `kem_ct` (passed to it by the top page with the offer, after the top
   page has verified `HP`) and gets `ss`.

**Keys:**
```
info = D("lem-channel-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ fp(fp_B) ‖ F32(SHA-256(kem_ct))
k_hf ‖ k_fh = HKDF-SHA-256(ikm = ss, salt = empty, info, L = 64)
```
`k_hf` seals host→frame, `k_fh` frame→host.

**Who is authenticated:**
- **The engine** proves itself with `HP` under the composite device key.
- **The frame** proves itself implicitly. Only the holder of the X-Wing secret key can derive the
  keys. The control plane bound that key's hash into a permit it minted for this user's session,
  over TLS.
- **Key confirmation** is the first sealed frame: `session.hello` from the host. The frame closes
  the connection if it fails to open.

### 5.2 Sealing

- Every SWSP frame on the data channel, stream 0 included, is sealed:
  `seal = AES-256-GCM(k_dir, nonce = 0x00000000 ‖ u64be(seq), aad = u8(1), plaintext = frame)`.
- `seq` starts at 0 in each direction and increments per message. It is not sent: the data channel
  is reliable and ordered [A: confirm the channel's `ordered`/`maxRetransmits` settings in
  `lem-frame.js` and `internal/engine/host`].
- A frame that fails to open, or a `seq` at 2^32, closes the connection with `failed`.
- The overhead is 16 bytes per message.
- AES-256-GCM and HKDF come from WebCrypto in the frame and from Go's standard library in the
  engine. Only X-Wing needs a library (§7).

### 5.3 What DTLS still does

- DTLS still carries ICE consent, congestion control and the SCTP transport.
- The `cnf` and fp_H bindings stay. They keep their present value against an attacker who is
  classical-only and cannot break P-256.
- No security property of Lem depends on DTLS alone after this ADR.

### 5.4 Why X-Wing and not ML-KEM alone or P-384

- **X-Wing** is the CFRG hybrid KEM (X25519 + ML-KEM-768 with a SHA3 combiner), and it has
  implementations in both languages Lem uses (§7).
- **If X25519 is weak classically**, X-Wing is as strong as ML-KEM-768.
- **If ML-KEM is weak**, it is as strong as X25519.
- **ML-KEM-1024 with P-384** (closer to CNSA 2.0) is the alternative. It costs 1.5 KiB more per
  connect and needs a combiner of our own. CNSA 2.0 binds National Security Systems, not Lem.
  This is Q2 in §9.

## 6. Rollout

- **One clean-break release (`v0.2.0` [A: the owner picks the number]).**
  - v2 layouts only, composite keys only, sealed channel only.
  - A v2 control plane refuses v1 engines with `disconnect 4009` and a message telling the owner to
    re-enroll.
  - This is the pattern the Engine rename used (v0.1.4).
- **Order of work, each step its own PR:**
  1. §3 types and v2 layouts, with Go and JS vectors.
  2. §4.3 dual-signed releases. This one is independent and could ship first.
  3. §4.1 and §4.2 composite keys.
  4. §5 the sealed channel.
- **Re-keying in place** (`M_rekey`, signed by the old and the new key) is designed in §3.2 but not
  built until a later algorithm change needs it (YAGNI).

## 7. Libraries

| Need | Go (engine, control plane) | Browser (frame, top page) |
|---|---|---|
| ML-KEM-768 | `crypto/mlkem`, standard library since Go 1.24 [A: confirm under the pinned 1.25 toolchain] | vendored `@noble/post-quantum` (MIT) [A] |
| X-Wing | composed from `crypto/mlkem` and `crypto/ecdh` with the draft's SHA3 combiner, or `cloudflare/circl` `kem/xwing` (BSD-3) [A] | `@noble/post-quantum` [A] |
| ML-DSA-65 | standard library if the pinned toolchain has it, otherwise `cloudflare/circl` `sign/mldsa` [A] | `@noble/post-quantum` [A] |
| HKDF, AES-256-GCM, SHA-256 | standard library | WebCrypto |

- **Browser libraries are vendored, not fetched.**
  - Exact files go in `third_party/vendored.sha256`, with provenance in `THIRD_PARTY_NOTICES.md`.
  - The browser runtime may not reference an external origin (ADR-0003 §9.1).
  - Whether the library has had an external audit must be checked before adoption [A].
- **WebCrypto's proposed ML-KEM and ML-DSA** support is not relied on [A: not shipped in every
  engine]. When it ships everywhere, the vendored code can be replaced without changing the wire.
- **Cross-implementation vectors.**
  - Every layout, X-Wing and composite case gets vectors in `protocol/` checked by Go and by the
    browser runtime.
  - The FIPS 204 and X-Wing draft known-answer tests run in both languages.

## 8. Tests (security controls; each planted first)

`SECURE:` assertions in the Go probe, `[secure]` in Playwright. Each attack is planted and must
fail the test before its control lands.

- A permit whose JWS `alg` differs from the anchor's `alg` is refused.
- An anchor set that lowers a known `kid`'s `alg` is refused.
- A composite signature with a valid Ed25519 half and an invalid ML-DSA half is refused, and the
  same with the halves swapped.
- An ML-DSA half lifted from one layout's context is refused under another.
- A v1 `M_auth` sent to a v2 control plane is refused.
- `connection.request` whose `kem_pk` does not hash to `P.kem` is refused before any
  PeerConnection exists.
- An offer without `kem_ct`, or with a `kem_ct` that `HP` does not cover, is refused by the top
  page with `host_identity_check_failed`.
- An unsealed frame on the data channel, a replayed frame, a reordered frame, and a frame sealed
  with the other direction's key each close the connection.
- A release with only the minisign signature, and one with only the ML-DSA signature, are each
  refused by `lem update`.
- **A downgraded engine build** (sealing removed) fails the end-to-end lane. This is a mutation
  case in `scripts/runtime-mutations.sh`.

## 9. Questions for the owner

- **Q1. Act now, or wait for the NSA to clarify the elliptic-curve reading?**
  *Recommended: start §3 and §4.3 now.* They are cheap and right under either reading. Take §4.1,
  §4.2 and §5 before public launch either way.
- **Q2. X-Wing (ML-KEM-768 + X25519) or ML-KEM-1024 + P-384 for the channel?**
  *Recommended: X-Wing* (§5.4).
- **Q3. Composite ML-DSA-65 + Ed25519, or ML-DSA-65 alone?**
  *Recommended: composite.* It costs 64 bytes and keeps a classical floor while ML-DSA
  implementations are young. Note that composite does not help if Ed25519 is the broken half; it
  helps if ML-DSA is.
- **Q4. Vendored `@noble/post-quantum` in the browser,** subject to its audit status?
  *Recommended: yes.* There is no shipped alternative.
- **Q5. Clean break and re-enrollment,** instead of building in-place re-keying now?
  *Recommended: clean break* (alpha, no users).

## 10. Residuals

- **The identity provider's ID-token signatures** (usually RS256 or ES256) are outside Lem's
  control. A forged ID token signs someone in. Post-quantum sign-in depends on Google, GitHub and
  Microsoft.
- **The first `install.sh` fetch** rests on TLS and the script's host, as ADR-0005 §3 already says.
- **WebPKI certificates on the control-plane edge** are classical until browsers trust
  post-quantum roots. The TLS edge PR moves them to P-384 or RSA-3072, the advisory's interim
  roots.
- **Metadata stays visible:** DTLS and ICE still expose who connects to whom and the traffic volume
  to a network observer.
- **Engines older than the clean-break release** remain Ed25519-only until updated (§4.3).

## 11. Alternatives rejected

| Alternative | Why not |
|---|---|
| Wait for post-quantum DTLS in browsers | No date, no PQ certificates, and pion has no DTLS 1.3 [S9, A]. It would also leave authentication classical |
| Pure ML-KEM / ML-DSA, no hybrid | Leaves no floor if a young implementation, or the lattice problems, disappoint. The hybrids' cost is small |
| Replace Ed25519 with P-384 or RSA-3072 as an interim | Hedges only the classical-ECC reading, still needs a second migration, and RSA-3072 signatures are 384 B for no post-quantum gain |
| A Noise-based or PQ-Noise channel handshake | It adds a round trip and a framework. Folding the KEM into the existing signed connect flow reuses bindings that are already tested |
| SLH-DSA (hash-based) for release signing | 7.8–17 KB signatures and slow signing are acceptable for releases, but ML-DSA keeps one post-quantum signature family in the codebase. Revisit if lattices weaken |

## Appendix A. Sources (read 2026-12-03)

- **S1.** The Hacker News, "NSA Urges Immediate Post-Quantum Migration After Undisclosed AI
  Cryptography Discoveries," 2026-12-03. https://thehackernews.com/2026/12/nsa-urges-immediate-post-quantum.html
- **S2.** As S1, for the UK NCSC and CIRG statements it quotes; and The Register, 2026-12-02.
  https://www.theregister.com/security/2026/12/02/nsa-pushes-post-quantum-cryptography-but-quantum-computers-not-the-cause/5314095
- **S3.** CNBC, 2026-12-02. https://www.cnbc.com/2026/12/02/nsa-post-quantum-cryptography-ai-risk.html
- **S4.** F. Valsorda, "What to Make of the NSA Advisory," 2026-12-02. https://words.filippo.io/nsa-advisory/
- **S5.** Cloud Security Alliance research note. https://labs.cloudsecurityalliance.org/research/csa-research-note-nsa-immediate-pqc-directive-private-disclo/
- **S6.** Secondary reports of Mozilla's group preference: https://venturebeat.com/security/nsa-cites-ai-discoveries-in-encryption-warning-as-a-cryptographer-says-the-threat-may-not-require-quantum-computers
- **S7.** Cloudflare, "PQ is still safe." https://blog.cloudflare.com/pq-is-still-safe/
- **S8.** HackerNoon, "NSA Flags P-256 and X25519 After AI Labs Disclose Cryptography
  Discoveries." https://hackernoon.com/nsa-flags-p-256-and-x25519-after-ai-labs-disclose-cryptography-discoveries
- **S9.** mediasoup issue #2092 (DTLS 1.3 and `WebRTC-EnableDtlsPqc` in libwebrtc).
  https://github.com/versatica/mediasoup/issues/2092; W3C webrtc-extensions issue #207.
  https://github.com/w3c/webrtc-extensions/issues/207

**Not read:** the advisory PDF itself (reported as `CSA_Immediate_Actions_Push_Toward_PQC` on
media.defense.gov) and the NSA press releases. Before acceptance, the quotations in §1.1 should be
checked against the primary text.
