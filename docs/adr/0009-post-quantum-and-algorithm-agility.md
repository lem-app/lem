# ADR-0009: Post-quantum signatures, a sealed data channel, and algorithm agility

- **Status:** **Proposed**, revision 2, 2026-12-03. Nothing is implemented.
  - Revision 2 replaces revision 1's open questions with choices taken from the companion research,
    [`0009-research.md`](./0009-research.md), which holds the evidence. This file holds the
    decisions.
  - When to implement, and how to split the work, are left to the owner and the main agent (§6).
- **Date:** 2026-12-03
- **Amends, if accepted:**
  - ADR-0002 §5 (encodings), §8.1 (connection permit), §8.3 (host checks), §9 (connect);
  - ADR-0003 §5 (frame messages);
  - ADR-0005 §5 (signing and verification), §6.2 (`install.sh`);
  - `docs/protocol/messages.md`.
- **Out of scope:** the control-plane TLS edge (nginx groups, certificate key type). It is
  configuration, not protocol, and is handled separately.
- **Marks:**
  - **R§n** a section of the research file.
  - **[V path:line]** read in this tree.
  - **[A]** not confirmed.

## 1. Context

**The advisory (R§1).** On 2026-12-02 the NSA told National Security System operators to
"immediately accelerate" the move to post-quantum cryptography, citing undisclosed findings from
frontier AI labs. Its inventory step flags "elliptic curves other than P-384 or P-521 for ECDH or
ECDSA, EdDSA".

There are two readings:
- **A:** 256-bit curves are newly weak to a classical attack.
- **B:** the sentence restates CNSA 1.0, which never approved P-256 or EdDSA.

Nothing public settles it. Mozilla and a Go proposal are hedging toward P-384 anyway. The lattice
results published the same week do not threaten ML-KEM or ML-DSA in practice.

**Lem today.** Every public-key operation Lem does sits on a flagged algorithm:

| Use | Algorithm | Where |
|---|---|---|
| Device key: `M_confirm`, `M_auth`, `M_host` | Ed25519 | ADR-0002 §5 [V `docs/adr/0002-identity-enrollment-and-connection-permits.md:218-232`] |
| Connection and operation permits | JWS `EdDSA` | [V `internal/protocol/permit.go:57,464`] |
| WebRTC certificates | ECDSA P-256 | [V `internal/engine/host/conn.go:549`, `internal/control/web/lem-frame.js:200`] |
| DTLS key exchange | X25519 / P-256 ECDHE, DTLS 1.2 | pion `dtls/v3` |
| Release signing | minisign (Ed25519) | [V `internal/release/doc.go`] |

**Two failure modes.**
1. **Record now, decrypt later.** Everything on the data channel (terminals, proxied HTTP) is
   protected by classical key exchange alone. This holds under both readings.
2. **Forgery.** Under Reading A, every authentication step fails: the engine's identity, the
   control plane's permits, and the release key that decides what code runs on every engine.

**Why DTLS can't be the fix.**
- The browser decides its DTLS, and WebRTC certificates are classical in every browser.
- Post-quantum DTLS key exchange is arriving: `pion/webrtc` v5 is a release candidate, Firefox has
  it in Nightly and Beta, and Chrome's default is unconfirmed.
- Even when it arrives, DTLS authentication stays classical (R§2.5).
- Lem does control both ends of everything above DTLS.

## 2. Decision (summary)

**Posture:** use post-quantum algorithms. Pair each with a classical half the advisory still
accepts. Make every choice a replaceable identifier. Use standard constructions, so that Lem
writes the glue and not the cryptography (R§1.3).

1. **Algorithm agility (§3).**
   - The key decides the algorithm; there is no negotiation.
   - Signed byte layouts become v2, carrying an algorithm byte.
   - Wire types are sized for post-quantum keys and signatures.
2. **One signature algorithm for device keys and permits (§4.1, §4.2): composite ML-DSA-65 + ECDSA
   P-384.**
   - This is RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512`, named `ML-DSA-65-ES384` in JOSE. Both halves
     must verify.
   - Why P-384 rather than Ed25519: it hedges an ML-DSA bug under both readings, the advisory
     accepts it, and it has a JOSE name, which ML-DSA-65 + Ed25519 does not (R§3.2).
3. **Releases (§4.3):** minisign stays. A second, **SLH-DSA-SHA2-192s** signature is added, a
   hash-based scheme for the most valuable key Lem has. The Go verifier requires both.
4. **A sealed data channel (§5).**
   - The key exchange is RFC 9180 **HPKE**, Base mode, KEM **MLKEM768-X25519** (X-Wing),
     HKDF-SHA256, `ExportOnly`. It is folded into the existing signed connect flow with no extra
     round trip.
   - Two exported keys seal every data-channel message with AES-256-GCM.
   - DTLS stays underneath as the transport and as defence in depth.
5. **Toolchain: Go 1.27.** It brings `crypto/hpke` (1.26) and `crypto/mldsa` (1.27). Go 1.25 is
   out of support anyway [A: confirm against Go's release policy].
6. **A clean break (§6).** One release changes the wire and existing machines re-enroll, as with
   the v0.1.4 Engine rename. Lem is an alpha with no users.

## 3. Algorithm agility

### 3.1 Identifiers

`alg` is one byte inside signed bytes, and a string in JSON and JOSE:

| byte | String | Meaning |
|---|---|---|
| `0x01` | `ed25519` / `EdDSA` | Ed25519, strictly verified (ADR-0002 §5). **v1 layouts only**; refused by v2 code |
| `0x02` | `ML-DSA-65-ES384` | RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512` (OID 1.3.6.1.5.5.7.6.46), exactly as specified: prefix, label, SHA-512 prehash, empty application context, DER ECDSA component. The JOSE name is from `draft-ietf-jose-pq-composite-sigs-07`, which uses the same construction |

| KEM id | Meaning |
|---|---|
| `0x647a` | HPKE MLKEM768-X25519 (`draft-ietf-hpke-pq`). The named alternative is `0x0051`, MLKEM1024-P384 (R§2.4, R§7) |

- Adding a value is an ADR change. Each value comes with vectors in `protocol/` for Go and JS.
- If the JOSE draft renames `ML-DSA-65-ES384` before it becomes an RFC, Lem follows the new name.
  The string is only ever compared, never interpreted.

### 3.2 Rules

- **The key decides the algorithm, never the message** (R§3.6).
  - Each device key record (`host_key`, the machine row) and each permit anchor carries `alg`.
  - A verifier uses the key's `alg`. A message or JWS header naming another one is refused.
  - Lem's pinned `alg` check (`permit.go:464`) becomes "equals the anchor's `alg`".
- **No downgrade.**
  - A machine row records the highest `alg` it has authenticated with.
  - An anchor set that lowers the `alg` of a key ID already seen is refused.
- **v2 layouts.** Every row of ADR-0002 §5 is re-issued with a `-v2` domain tag and a leading
  `u8(alg)`:
  - `M_host = D("lem-connect-host-v2") ‖ u8(alg) ‖ str16(cp_origin) ‖ str16(cid) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ F32(SHA-256(enc))`
    (`enc` is defined in §5).
  - In `M_confirm`, `F32(device_pub)` becomes `F32(SHA-256(device_pub))`.
  - Domain separation comes from the `D()` tags, so the composite's application context stays
    empty everywhere, as JOSE requires.
- **Strict decoding.**
  - The DER ECDSA component must be canonical (minimal integers, no trailing bytes), with
    `0 < r, s < n`.
  - The ML-DSA public key and signature must have their exact lengths.
  - The browser converts DER to the raw `r‖s` form WebCrypto expects, using a strict parser that
    shares vectors with Go.

### 3.3 Wire types

| Type | Today | v2 |
|---|---|---|
| public key | `b64_32` | `pub`: `{alg, key}`, `key` = ML-DSA-65 (1952 B) ‖ P-384 uncompressed point (97 B) = 2049 B |
| signature | `b64_64` [V `docs/protocol/messages.md:155`] | `sig`: ML-DSA-65 (3309 B) ‖ DER ECDSA (≤ 104 B), at most 3413 B, base64url |
| human fingerprint | SHA-256(raw pub), 20 base32 characters | unchanged, computed over the composite key bytes |

**Caps that must rise:**
- `enrollment.confirm.request` goes from 4 KiB to 8 KiB.
- `connection.request` gains `hpke_pk`, 1216 B (about 1.6 KiB encoded), and stays within 16 KiB.
- `connection.offer` gains `enc`, 1120 B.
- The remaining carriers are rechecked when this is implemented [A].

## 4. Signatures

### 4.1 Device keys

- Enrollment generates an `ML-DSA-65-ES384` key: a 32-byte ML-DSA seed and a P-384 scalar.
- **`identity.key` v2**: one PEM block, `LEM DEVICE KEY`, holding `u8(alg) ‖ seed(32) ‖ P-384
  scalar(48)`.
  - It is written atomically with mode 0600, as today.
  - `LoadKey` keeps every current check (mode, owner, symlink, exactly one block) and refuses v1.
  - No standard private-key encoding covers this composite in this use (R§5).
- The engine signs with Go's `crypto/mldsa` and `crypto/ecdsa`.
- The browser verifies `HP` with vendored ML-DSA and WebCrypto ECDSA P-384. It refuses any
  `host_key` whose `alg` is not `ML-DSA-65-ES384`.

### 4.2 Permit anchors

- The control plane's permit key uses the same algorithm.
- The JWS header is `{"alg":"ML-DSA-65-ES384","typ":…,"kid":…}`, and the header must otherwise be
  exactly as today.
- Anchors carry `alg` in `auth.ok` and `enrollment.confirm.response`.

### 4.3 Releases

- **A new key, `K_pq`:** SLH-DSA-SHA2-192s (FIPS 205), with the custody of `K` (ADR-0005 §5.1): an
  encrypted offline backup and a separate signing session.
- **Each release adds `lem-release.txt.slhdsa`:** SLH-DSA over the exact manifest bytes, with
  context string `lem-release-v1`. Its format is strict and Lem's own: a magic line, a key ID (the
  first 8 bytes of SHA-256 of `K_pq`'s public key), and the signature.
- **`lem install` and `lem update` require both** the minisign and the SLH-DSA signature. Either
  one missing or invalid refuses the release.
  - Go verifies SLH-DSA with `cloudflare/circl/sign/slhdsa` (BSD-3). It is the one cryptography
    dependency outside the standard library that this ADR adds, and it goes when Go's standard
    library gains SLH-DSA.
- **`install.sh` checks the SLH-DSA signature only when OpenSSL ≥ 3.5 is present** (Debian 13,
  Ubuntu 26.04).
  - Otherwise it checks minisign alone and prints that the post-quantum check was skipped.
  - Requiring 3.5 would raise the distribution floor (ADR-0005 §10).
  - The first install already rests on TLS (ADR-0005 §3), and the binary `install.sh` starts
    checks both signatures.
- **The manifest grammar is unchanged** (ADR-0005 §5.2). The new signature is a separate file.
- **`lem version --keys` and CI check R-10** list both keys.
- **Engines older than the clean-break release** check Ed25519 alone until they update. The release
  notes say so.

## 5. The sealed data channel

### 5.1 Key exchange, folded into connect

ADR-0002 §9 changes at four points. No round trip is added.

1. **The frame**, next to `generateCertificate`, generates an HPKE MLKEM768-X25519 key pair.
   - It sends `hpke_pk` (1216 B) to the top page alongside `fp_B` (ADR-0003 §5, `fp` message).
2. **The control plane** receives `hpke_pk` in `POST /v1/connections`.
   - The permit gains `"hpk":"<b64url SHA-256(hpke_pk)>"` next to `cnf`.
   - `hpke_pk` is forwarded in `connection.request`.
   - The engine's ADR-0002 §8.3 checks gain one: SHA-256(`hpke_pk`) equals `P.hpk`. This is checked
     before any PeerConnection exists.
3. **The engine** runs `SetupBaseS(hpke_pk, info)` and gets `enc` (1120 B) and a context.
   - It exports `k_hf = Export("lem host->frame", 32)` and `k_fh = Export("lem frame->host", 32)`.
   - `enc` goes in `connection.offer` beside `HP`, and `HP` covers SHA-256(`enc`) (§3.2).
4. **The top page** verifies `HP` and then passes `enc` to the frame with the offer.
   - The frame runs `SetupBaseR(enc, sk, info)` and exports the same two keys.

```
info = D("lem-channel-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ fp(fp_B)
```

The suite is KEM `0x647a`, KDF HKDF-SHA256, AEAD `ExportOnly`.

**Authentication:**
- **The engine** proves itself with `HP` under its device key.
- **The frame** proves itself implicitly. Only the holder of the HPKE secret key can derive the
  keys. The control plane bound that key's hash into a permit it minted, over TLS, for this
  user's session.
- **Key confirmation** is the first sealed message, `session.hello` from the host. The frame closes
  the connection if it does not open.

### 5.2 Records

- **Every data-channel message is sealed**, stream 0 included:
  `AES-256-GCM(k_dir, nonce = 0x00000000 ‖ u64be(seq), aad = u8(1), plaintext = message)`.
- **`seq`** starts at 0 in each direction and is not sent. The channel is reliable and ordered
  [V `internal/engine/host/conn.go:181`, pion defaults].
- **These close the connection with `failed`:**
  - a message that fails to open;
  - `seq` reaching 2^32;
  - a message shorter than 16 bytes.
- **Overhead:** 16 bytes per message.
  - `SWSP_CHUNK_SIZE` (16384 B of payload) leaves room under the data channel's message size
    [A: confirm the effective SCTP limit both ends negotiate].
- **Where the sealing happens:** a shim at the data-channel boundary, in `lem-frame.js` around
  `dc.send` and `dc.onmessage`, and in `internal/engine/host/conn.go` around `dc.Send` and
  `OnMessage`. SWSP never sees ciphertext.
  - `SwspChannel` and `StreamCredit` are BitBang code kept verbatim
    (`docs/fork/UPSTREAM.md:227`). They stay untouched, and no patch-ledger entry is needed.

### 5.3 DTLS

- DTLS still carries ICE consent, SCTP and congestion control.
- The `cnf` and `fp_H` bindings stay.
- **Moving to `pion/webrtc` v5 (DTLS 1.3, X25519MLKEM768 preferred) is a separate, additive step**
  once v5 is stable (R§2.5).
- **The sealed channel can be retired only when both hold:**
  - every supported browser negotiates post-quantum DTLS;
  - Reading A has been ruled out.

## 6. Rollout

- **When to implement, and how to split the work, are left to the owner and the main agent.**
- **Dependency order:**
  - The Go 1.27 toolchain comes first.
  - §3 (types, v2 layouts, vectors) comes before §4.1, §4.2 and §5.
  - §4.3 (releases) is independent and can go first.
- **One clean-break release:**
  - It carries v2 layouts, `ML-DSA-65-ES384` keys and the sealed channel.
  - A v2 control plane refuses v1 engines with `disconnect 4009`, and the message tells the owner
    to re-enroll.
- **Re-keying in place** (`M_rekey`, signed by both the old and the new key) is not built until a
  later algorithm change needs it.

## 7. Libraries

| Need | Go | Browser |
|---|---|---|
| HPKE MLKEM768-X25519 | `crypto/hpke` (1.26+) | `@hpke/core` + `@hpke/hybridkem-x-wing` (MIT) |
| ML-DSA-65 | `crypto/mldsa` (1.27+) | `@noble/post-quantum` (MIT), verify only |
| ECDSA P-384, SHA-512, AES-256-GCM, SHA-256 | standard library | WebCrypto |
| SLH-DSA-SHA2-192s | `cloudflare/circl/sign/slhdsa` (BSD-3) | not needed |

- **Browser libraries are vendored as files.**
  - They are listed in `third_party/vendored.sha256`, with provenance in `THIRD_PARTY_NOTICES.md`.
  - They never load from an external origin (ADR-0003 §9.1).
  - Whether each ships a bundler-free ES module build is [A]. If not, a pinned, reproducible build
    produces the vendored file.
- **Neither JS library is externally audited** (R§4). Two mitigations:
  - Known-answer tests generated by Go's standard library, plus the vectors from RFC 10073 and
    `draft-ietf-hpke-pq`, run in both languages.
  - The browser's HPKE key is per connection, and its ML-DSA use is verify-only.
- **When WebCrypto ships ML-KEM and ML-DSA in every engine**, the vendored libraries go and the
  wire is unchanged.

## 8. Tests (security controls; each attack planted first)

`SECURE:` in the Go probe and `[secure]` in Playwright. Each attack is planted and must fail the
test before its control lands.

- **Algorithm pinning:**
  - A permit whose JWS `alg` differs from the anchor's is refused.
  - An anchor set that lowers a known key ID's `alg` is refused.
  - A v1 `M_auth` sent to a v2 control plane is refused.
- **Composite signatures:**
  - Each of these is refused: a valid ECDSA half with an invalid ML-DSA half, the reverse, either
    half truncated, and a composite label from another RFC 10073 combination.
  - A non-canonical DER ECDSA component is refused by Go and by the browser, from shared vectors.
- **Connect:**
  - `connection.request` whose `hpke_pk` does not hash to `P.hpk` is refused before any
    PeerConnection exists.
  - An offer without `enc`, or whose `enc` `HP` does not cover, fails with
    `host_identity_check_failed`.
- **Records:** each of these closes the connection:
  - an unsealed message;
  - a replayed one;
  - a reordered one;
  - one sealed with the other direction's key;
  - one from another connection's keys.
- **Releases:** `lem update` refuses a release that has only the minisign signature, and one that
  has only the SLH-DSA signature.
- **End to end:** an engine build with sealing removed fails the end-to-end lane (a mutation case in
  `scripts/runtime-mutations.sh`).
- **Cross-language known-answer tests:** HPKE (Go `crypto/hpke` ↔ hpke-js), ML-DSA-65 and the
  composite (Go ↔ noble + WebCrypto), and DER-to-raw conversion.

## 9. Open items

1. **Verify the advisory's quoted wording against the PDF.** Automated fetches get 403, so this
   needs a browser (R, Limits).
2. **Timing and the work breakdown:** the owner and the main agent (§6).
3. **[A] items:**
   - Go's support window for 1.25;
   - the vendored ES module builds;
   - the effective SCTP message size;
   - the remaining wire caps;
   - whether OpenSSL 3.5 `pkeyutl` takes the SLH-DSA context string (if not, the context is empty and the manifest's first line provides the domain separation).

## 10. Residuals

- **The identity provider's ID-token signatures** (RS256 or ES256) are not under Lem's control.
- **WebRTC certificates stay ECDSA P-256** until browsers offer more. The sealed channel no longer
  depends on them.
- **The control-plane edge's WebPKI certificates** stay classical until browsers trust
  post-quantum roots. The TLS edge change moves them to P-384.
- **The first `install.sh` fetch** rests on TLS (ADR-0005 §3). Hosts without OpenSSL 3.5 get no
  post-quantum check in the shell, only in the binary.
- **The browser-side post-quantum code is young, unaudited JavaScript** (§7).
- **Metadata:** who connects to whom, and how much they send, stays visible to a network observer.
- **Engines older than the clean-break release** remain Ed25519-only until updated.

## 11. Alternatives rejected

| Alternative | Why not | Research |
|---|---|---|
| A hand-rolled HKDF key schedule (revision 1) | HPKE standardises it, and Go has it in the standard library | R§2.3 |
| Composite ML-DSA-65 + Ed25519 (revision 1) | No hedge under Reading A, flagged by the advisory, and no JOSE name | R§3.2 |
| Pure ML-DSA-65, or ML-DSA-44 | Fewer moving parts, but no hedge against ML-DSA implementation bugs, and BSI and ANSSI require hybrids for lattice schemes | R§3.1, R§3.3 |
| Pure `ML-DSA-65` for permits alone | Defensible, but it would mean two signature algorithms in the code | R§3.4 |
| ML-DSA-65 for releases | No dependency, but it puts the most valuable key on the youngest assumption | R§3.5 |
| MLKEM1024-P384 now | Kept as the named alternative; X25519MLKEM768 is the ecosystem default, and the advisory points hybrids to RFC 10024 | R§2.4 |
| PQ Noise, TLS in the data channel, MLS | No standard, extra round trips, or too heavy | R§2.3 |
| Wait for post-quantum DTLS | Not shipped everywhere, and its authentication stays classical | R§2.5 |
| P-384 or RSA-3072 alone as an interim | Hedges only Reading A and means a second migration | R§1.3 |
