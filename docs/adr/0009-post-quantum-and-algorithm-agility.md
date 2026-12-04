# ADR-0009: Algorithm agility now, post-quantum in stages

- **Status:** **Proposed**, revision 3, 2026-12-03. Nothing is implemented.
  - Revision 3 stages the work. Lem builds now only what gets more expensive with time (algorithm
    agility, §3). It takes post-quantum key exchange from upstream DTLS rather than building its
    own (§4). The post-quantum signatures are specified in full but wait for their triggers (§5).
    Revision 2's sealed data channel becomes a contingency with a written trigger (§6).
  - The companion research, [`0009-research.md`](./0009-research.md), holds the evidence. This
    file holds the decisions.
  - When each stage is picked up, and how it is split, are left to the owner and the main agent.
- **Date:** 2026-12-03
- **Amends, if accepted:**
  - ADR-0002 §5 (encodings), §8.1 (connection permit), §8.3 (host checks);
  - ADR-0005 §5 (signing and verification), §6.2 (`install.sh`), at stage 2 only;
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

Nothing public settles it, and the research found no public evidence of an attack on P-256 or
Curve25519. Mozilla and a Go proposal are hedging toward P-384 anyway. The lattice results
published the same week do not threaten ML-KEM or ML-DSA in practice.

**Lem today.** Every public-key operation Lem does sits on a flagged algorithm:

| Use | Algorithm | Where |
|---|---|---|
| Device key: `M_confirm`, `M_auth`, `M_host` | Ed25519 | ADR-0002 §5 [V `docs/adr/0002-identity-enrollment-and-connection-permits.md:218-232`] |
| Connection and operation permits | JWS `EdDSA` | [V `internal/protocol/permit.go:57,464`] |
| WebRTC certificates | ECDSA P-256 | [V `internal/engine/host/conn.go:549`, `internal/control/web/lem-frame.js:200`] |
| DTLS key exchange | X25519 / P-256 ECDHE, DTLS 1.2 | pion `dtls/v3` via `webrtc/v4` v4.2.12 [V `go.mod`] |
| Release signing | minisign (Ed25519) | [V `internal/release/doc.go`] |

**The two threats differ in urgency.**
1. **Record now, decrypt later** (key exchange). Traffic recorded today can be read once a quantum
   computer exists. Delay has a cost: whatever is recorded in the meantime.
2. **Forgery** (signatures). A forger needs the quantum computer, or the classical break of
   Reading A, *at the time of the attack*. Nothing is lost by moving later, as long as the move
   comes before the attack is practical.

**What gets more expensive with time.** Lem is an alpha with no users, so today a format change
is a clean break and a re-enrollment. After public launch the same change forces every user to
re-enroll at once, unless the formats already name their algorithm. That is the one piece of
this work whose price rises, and it is the only piece this ADR schedules before launch.

## 2. Decision (summary)

**Posture:** use standard constructions and let upstream ship the cryptography where it will;
make every algorithm a replaceable identifier now, while that is free (R§1.3).

| Stage | What | When | Section |
|---|---|---|---|
| **0** | Algorithm agility: an algorithm byte in every signed layout, the key file and the wire types; the key pins the algorithm; caps sized for post-quantum | **Before public launch.** Still Ed25519, no new cryptography | §3 |
| **1** | Post-quantum key exchange from upstream: `pion/webrtc` v5 (DTLS 1.3, X25519MLKEM768 preferred), negotiated opportunistically with browsers | When `pion/webrtc` v5 is stable | §4 |
| **2** | Post-quantum signatures: composite **ML-DSA-65 + ECDSA P-384** (`ML-DSA-65-ES384`) for device keys and permits; **SLH-DSA-SHA2-192s** beside minisign for releases; re-keying in place | On a trigger in §5.1 | §5 |
| **Contingency** | The sealed data channel (HPKE MLKEM768-X25519 inside the data channel) | Only on the trigger in §6.1 | §6 |

**Why this order:**
- **Stage 0 first** because it is the only stage whose cost rises after launch, and it needs no
  new cryptography or toolchain.
- **Stage 1 from upstream** because post-quantum DTLS stops record-now-decrypt-later at no cost
  to Lem's code. The alternative, revision 2's sealed channel, was the largest body of new
  cryptography in this ADR: a custom record layer and two unaudited browser libraries (R§2.5).
- **Stage 2 waits** because forgery is not retroactive (§1), and waiting buys an RFC for the JOSE
  name, Go 1.27 as a comfortable floor, and possibly ML-DSA in WebCrypto.
- **The sealed channel is kept as a contingency** because it is the one thing post-quantum DTLS
  cannot give: a channel bound to post-quantum device keys, which survives a classical break of
  the P-256 WebRTC certificates. That matters only under Reading A.

## 3. Stage 0: algorithm agility

One clean-break release, before public launch. Existing machines re-enroll, as with the v0.1.4
Engine rename. The only algorithm remains Ed25519; what changes is that every format says so.

### 3.1 Identifiers

`alg` is one byte inside signed bytes, and a string in JSON and JOSE:

| byte | String | Meaning | Stage |
|---|---|---|---|
| `0x01` | `ed25519` / JOSE `EdDSA` | Ed25519, strictly verified (ADR-0002 §5) | 0 |
| `0x02` | `ML-DSA-65-ES384` | RFC 10073 `id-MLDSA65-ECDSA-P384-SHA512` (OID 1.3.6.1.5.5.7.6.46), exactly as specified: prefix, label, SHA-512 prehash, empty application context, DER ECDSA component. The JOSE name is from `draft-ietf-jose-pq-composite-sigs-07`, which uses the same construction | 2 (reserved at 0) |

- Adding a value is an ADR change. Each value comes with vectors in `protocol/` for Go and JS.
- Stage-0 code refuses every value but `0x01`. Reserving `0x02` only fixes the number.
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
  `u8(alg)`, for example:
  - `M_host = D("lem-connect-host-v2") ‖ u8(alg) ‖ str16(cp_origin) ‖ str16(cid) ‖ str16(machine_id) ‖ u32be(key_version) ‖ F32(permit_hash) ‖ fp(fp_H)`
  - In `M_confirm`, `F32(device_pub)` becomes `F32(SHA-256(device_pub))`, so the layout does not
    depend on the key's length.
  - v1 layouts are refused.
  - Domain separation comes from the `D()` tags, so a composite's application context stays
    empty everywhere, as JOSE requires.
- **`key_version`** already sits in `M_host`. Stage 2's re-keying uses it; stage 0 adds nothing
  for it.

### 3.3 Wire types and key file

| Type | Today | v2 |
|---|---|---|
| public key | `b64_32` | `pub`: `{alg, key}`. `key` has the exact length `alg` defines: 32 B for `0x01` |
| signature | `b64_64` [V `docs/protocol/messages.md:155`] | `sig`: base64url, exact length per `alg` (64 B for `0x01`) |
| human fingerprint | SHA-256(raw pub), 20 base32 characters | SHA-256 over the `key` bytes, unchanged for Ed25519 |

- **Caps are sized for `0x02` now** (public key 2049 B, signature at most 3413 B, §5.2), so stage 2
  changes no message limit: `enrollment.confirm.request` goes from 4 KiB to 8 KiB, and the
  remaining carriers are rechecked when this is implemented [A].
- **`identity.key` v2:** one PEM block, `LEM DEVICE KEY`, holding `u8(alg) ‖ private key bytes`.
  For `0x01` that is the 32-byte Ed25519 seed.
  - It is written atomically with mode 0600, as today.
  - `LoadKey` keeps every current check (mode, owner, symlink, exactly one block)
    [V `internal/engine/devstate/key.go:76-100`], refuses v1, and refuses an `alg` it does not
    know.
  - No standard private-key encoding covers the stage-2 composite (R§5), so the format is Lem's
    own from the start.

### 3.4 Releases

Nothing to do at stage 0. Release signatures are separate files beside the manifest (ADR-0005 §5),
so stage 2 adds one without breaking any engine. Stage 0 only confirms that the verifier ignores
files it does not know [A: check `internal/release`].

### 3.5 Tests

`SECURE:` in the Go probe and `[secure]` in Playwright. Each attack is planted and must fail the
test before its control lands.

- A permit whose JWS `alg` differs from the anchor's is refused.
- An anchor set that lowers a known key ID's `alg` is refused.
- A v1 `M_auth` sent to a v2 control plane is refused.
- A `pub` or `sig` whose length does not match its `alg` is refused, in Go and in the browser,
  from shared vectors.
- A `pub` with an unknown `alg` is refused at enrollment.
- An `identity.key` with an unknown `alg`, or a v1 file, is refused by `LoadKey`.

## 4. Stage 1: post-quantum key exchange from upstream DTLS

- **The change:** move from `pion/webrtc` v4 to v5 once v5 is stable. v5 brings `pion/dtls` v4:
  DTLS 1.3, X25519MLKEM768 preferred (R§2.5).
- **The browser decides.** Each browser negotiates the post-quantum group when it ships it:
  - libwebrtc has it behind the field trial `WebRTC-EnableDtlsPqc`, and whether Chrome stable sends
    it is [A];
  - Firefox has it in Nightly and early Beta;
  - Safari: [A].

  Until then the connection falls back to the classical group, as it does today.
- **Not required, at first.** The engine does not refuse a classical DTLS handshake: that would
  refuse the browsers that have not shipped. Whether to require it later is a separate decision,
  once every supported browser negotiates it.
- **The engine records the negotiated group** per connection, so the owner can see what share of
  connections is post-quantum [A: whether pion v5 exposes it].
- **Repo impact** [V, this tree]:
  - Eight Go files import `github.com/pion/webrtc/v4`.
  - One of them, `internal/engine/session/session.go`, is imported BitBang code, so the import
    path change needs a patch-ledger entry in `docs/fork/UPSTREAM.md`.
  - The minimum Go version v5 needs is [A].
- **Tests:**
  - An end-to-end case with Chromium started with the field trial enabled asserts that the
    negotiated group is X25519MLKEM768 [A: whether the harness's Chromium honours the flag].
  - The existing lanes, unchanged, show that the classical fallback still works.
- **What stage 1 does not cover:** DTLS authentication stays classical. The certificates are
  ECDSA P-256 and no browser offers post-quantum WebRTC certificates. The data channel's
  authenticity therefore still rests on P-256, plus the `cnf` and `fp_H` bindings to the device
  key. Under Reading B that is fine; under Reading A it is the gap §6 closes.

## 5. Stage 2: post-quantum signatures

### 5.1 Triggers

Stage 2 starts on the first of:
- `draft-ietf-jose-pq-composite-sigs` becomes an RFC, and Go 1.27 is a comfortable minimum for
  Lem's supported platforms;
- a credible estimate puts a cryptographically relevant quantum computer within the time a
  release takes to reach every engine;
- Reading A is confirmed (then also §6);
- the owner decides to do it sooner.

The design below is decided, so the stage can start without new research.

### 5.2 Device keys and permits: `ML-DSA-65-ES384`

- **One algorithm for both:** composite ML-DSA-65 + ECDSA P-384, RFC 10073
  `id-MLDSA65-ECDSA-P384-SHA512`, `alg` `0x02`. Both halves must verify.
  - Why P-384 rather than Ed25519: it hedges an ML-DSA bug under both readings, the advisory
    accepts it, and it has a JOSE name, which ML-DSA-65 + Ed25519 does not (R§3.2).
- **Sizes:** public key = ML-DSA-65 (1952 B) ‖ P-384 uncompressed point (97 B) = 2049 B;
  signature = ML-DSA-65 (3309 B) ‖ DER ECDSA (≤ 104 B), at most 3413 B. Stage 0 already sized the
  caps for these.
- **Strict decoding:**
  - The DER ECDSA component must be canonical (minimal integers, no trailing bytes), with
    `0 < r, s < n`.
  - The ML-DSA public key and signature must have their exact lengths.
  - The browser converts DER to the raw `r‖s` form WebCrypto expects, using a strict parser that
    shares vectors with Go.
- **Key file:** `u8(0x02) ‖ ML-DSA seed(32) ‖ P-384 scalar(48)`.
- **The engine** signs with Go's `crypto/mldsa` (1.27+) and `crypto/ecdsa`.
- **The browser** verifies `HP` with ML-DSA (vendored `@noble/post-quantum`, verify only, unless
  WebCrypto has ML-DSA by then) and WebCrypto ECDSA P-384.
- **Permits:** the control plane's permit key moves to `0x02`; the JWS header is
  `{"alg":"ML-DSA-65-ES384","typ":…,"kid":…}`, otherwise exactly as today.
- **Re-keying in place, `M_rekey`:** after launch there are users, so existing machines move
  from `0x01` to `0x02` without re-enrolling. The engine signs the new public key and
  `key_version + 1` with both the old and the new key; the control plane accepts it once and then
  refuses the old key (no downgrade, §3.2). The layout is fixed when the stage is implemented.
- **New enrollments** use `0x02` from the stage-2 release on. After a stated period, the control
  plane refuses `0x01`.

### 5.3 Releases: SLH-DSA beside minisign

- **A new key, `K_pq`:** SLH-DSA-SHA2-192s (FIPS 205), a hash-based scheme for the most valuable
  key Lem has, with the custody of `K` (ADR-0005 §5.1): an encrypted offline backup and a separate
  signing session.
- **Each release adds `lem-release.txt.slhdsa`:** SLH-DSA over the exact manifest bytes, with
  context string `lem-release-v1`. Its format is strict and Lem's own: a magic line, a key ID (the
  first 8 bytes of SHA-256 of `K_pq`'s public key), and the signature.
- **`lem install` and `lem update` require both** signatures, from the release that adds the
  check on. Either one missing or invalid refuses the release.
  - Go verifies SLH-DSA with `cloudflare/circl/sign/slhdsa` (BSD-3), the one cryptography
    dependency outside the standard library this ADR adds. It goes when Go's standard library
    gains SLH-DSA.
- **`install.sh` checks the SLH-DSA signature only when OpenSSL ≥ 3.5 is present** (Debian 13,
  Ubuntu 26.04). Otherwise it checks minisign alone and says the post-quantum check was skipped;
  the binary it starts checks both.
- **The manifest grammar is unchanged** (ADR-0005 §5.2). `lem version --keys` and CI check R-10
  list both keys.
- Releases are independent of §5.2 and can go first.

### 5.4 Tests

- Composite: each of these is refused: a valid ECDSA half with an invalid ML-DSA half, the
  reverse, either half truncated, a composite label from another RFC 10073 combination, and a
  non-canonical DER ECDSA component (Go and browser, shared vectors).
- `M_rekey`: one signed by only the old key, or only the new key, is refused; a replayed one is
  refused; after it, the old key is refused.
- Releases: `lem update` refuses a release with only the minisign signature, and one with only
  the SLH-DSA signature.
- Cross-language known-answer tests: ML-DSA-65 and the composite (Go ↔ browser) and DER-to-raw
  conversion, with the vectors from RFC 10073.

## 6. Contingency: the sealed data channel

### 6.1 Trigger

Build this only if Reading A is confirmed: NSA, NIST or a published result shows a practical
classical weakness in 256-bit curves. Then the P-256 WebRTC certificates no longer authenticate
the channel, and stage 1 does not help, because its post-quantum part is key exchange only.

If the trigger fires, stage 2 (§5.2) is a prerequisite and comes first, and the KEM below is
reconsidered against MLKEM1024-P384 (`0x0051`), whose classical half the advisory accepts
(R§2.4, R§7).

### 6.2 Design, as decided in revision 2

- **Key exchange:** RFC 9180 HPKE, Base mode, KEM MLKEM768-X25519 (`0x647a`, X-Wing),
  HKDF-SHA256, AEAD `ExportOnly`, folded into connect with no extra round trip:
  1. The frame generates an HPKE key pair next to `generateCertificate` and sends `hpke_pk`
     (1216 B) to the top page with `fp_B`.
  2. The control plane puts `"hpk":"<b64url SHA-256(hpke_pk)>"` in the permit beside `cnf` and
     forwards `hpke_pk` in `connection.request`. The engine checks the hash before any
     PeerConnection exists.
  3. The engine runs `SetupBaseS(hpke_pk, info)`, gets `enc` (1120 B), exports
     `k_hf = Export("lem host->frame", 32)` and `k_fh = Export("lem frame->host", 32)`, and sends
     `enc` in `connection.offer`. `M_host` gains `F32(SHA-256(enc))` under a new domain tag.
  4. The top page verifies `HP` and passes `enc` to the frame, which runs `SetupBaseR` and exports
     the same keys.

  ```
  info = D("lem-channel-v1") ‖ str16(cp_origin) ‖ str16(cid) ‖ F32(permit_hash) ‖ fp(fp_H) ‖ fp(fp_B)
  ```
- **Records:** every data-channel message, stream 0 included, is
  `AES-256-GCM(k_dir, nonce = 0x00000000 ‖ u64be(seq), aad = u8(1), plaintext = message)`. `seq`
  starts at 0 per direction and is not sent; the channel is reliable and ordered
  [V `internal/engine/host/conn.go:181`]. A message that fails to open, `seq` reaching 2^32, or a
  message shorter than 16 bytes closes the connection with `failed`. The first sealed message,
  `session.hello` from the host, is key confirmation.
- **Where:** a shim at the data-channel boundary, in `lem-frame.js` and
  `internal/engine/host/conn.go`. `SwspChannel` and `StreamCredit` stay verbatim BitBang code
  (`docs/fork/UPSTREAM.md:227`), with no patch-ledger entry.
- **Libraries:** Go `crypto/hpke` (1.26+); browser `@hpke/core` + `@hpke/hybridkem-x-wing` (MIT),
  vendored as files in `third_party/vendored.sha256`, gated by cross-language known-answer tests,
  until WebCrypto has ML-KEM.
- **Tests:** an unsealed, replayed, reordered, wrong-direction or other-connection message each
  close the connection; a mismatched `hpk` is refused before any PeerConnection; an engine build
  with sealing removed fails a mutation case in `scripts/runtime-mutations.sh`.

## 7. Libraries, by stage

| Need | Stage | Go | Browser |
|---|---|---|---|
| Algorithm identifiers, v2 layouts | 0 | standard library | WebCrypto Ed25519, as today |
| Post-quantum DTLS | 1 | `pion/webrtc` v5 | the browser's own |
| ML-DSA-65 + ECDSA P-384 | 2 | `crypto/mldsa` (1.27+), `crypto/ecdsa` | `@noble/post-quantum` (MIT), verify only, or WebCrypto if shipped; WebCrypto ECDSA P-384 |
| SLH-DSA-SHA2-192s | 2 | `cloudflare/circl/sign/slhdsa` (BSD-3) | not needed |
| HPKE MLKEM768-X25519 | contingency | `crypto/hpke` (1.26+) | `@hpke/core` + `@hpke/hybridkem-x-wing` (MIT) |

- Vendored browser libraries are files listed in `third_party/vendored.sha256`, with provenance in
  `THIRD_PARTY_NOTICES.md`, never loaded from an external origin (ADR-0003 §9.1). Neither JS
  library is externally audited (R§4).

## 8. Open items

1. **Verify the advisory's quoted wording against the PDF.** Automated fetches get 403, so this
   needs a browser (R, Limits).
2. **When each stage is picked up:** the owner and the main agent. Stage 0 must land before
   public launch.
3. **[A] items:**
   - stage 0: the remaining wire caps; whether the release verifier ignores unknown files;
   - stage 1: whether pion v5 exposes the negotiated group; the Go version v5 needs; whether the
     harness's Chromium honours `WebRTC-EnableDtlsPqc`; Chrome stable and Safari support;
   - stage 2: Go's support window; vendored ES module builds; whether OpenSSL 3.5 `pkeyutl` takes
     the SLH-DSA context string (if not, the context is empty and the manifest's first line
     provides domain separation);
   - contingency: the effective SCTP message size with 16 bytes of overhead.

## 9. Residuals

- **Until stage 1 reaches every browser,** data-channel traffic recorded now could be decrypted by
  a future quantum computer. With no users today that exposure is close to zero; it grows if
  launch comes before browser support.
- **Until stage 2,** every signature is Ed25519, flagged by the advisory and exposed under
  Reading A and to a future quantum forger.
- **WebRTC certificates stay ECDSA P-256** until browsers offer more. Only the contingency (§6)
  removes the data channel's dependence on them.
- **The identity provider's ID-token signatures** (RS256 or ES256) are not under Lem's control.
- **The control-plane edge's WebPKI certificates** stay classical until browsers trust
  post-quantum roots. The TLS edge change moves them to P-384.
- **The first `install.sh` fetch** rests on TLS (ADR-0005 §3).
- **Metadata:** who connects to whom, and how much they send, stays visible to a network observer.

## 10. Alternatives rejected

| Alternative | Why not | Research |
|---|---|---|
| Build the sealed channel now (revision 2) | Stops record-now-decrypt-later, which upstream DTLS will also stop, at the price of the largest body of new cryptography here and two unaudited browser libraries. Kept as the contingency (§6) | R§2.5 |
| Ship post-quantum signatures now (revision 2) | Forgery is not retroactive; waiting buys a JOSE RFC, a Go 1.27 floor and maybe WebCrypto ML-DSA. Agility (§3) keeps the later move cheap | R§3 |
| Wait for everything, agility included | After launch the format change becomes a forced re-enrollment for every user | §1 |
| A hand-rolled HKDF key schedule (revision 1) | HPKE standardises it, and Go has it in the standard library | R§2.3 |
| Composite ML-DSA-65 + Ed25519 (revision 1) | No hedge under Reading A, flagged by the advisory, and no JOSE name | R§3.2 |
| Pure ML-DSA-65, or ML-DSA-44 | No hedge against ML-DSA implementation bugs; BSI and ANSSI require hybrids for lattice schemes | R§3.1, R§3.3 |
| ML-DSA-65 for releases | Puts the most valuable key on the youngest assumption | R§3.5 |
| PQ Noise, TLS in the data channel, MLS | No standard, extra round trips, or too heavy | R§2.3 |
| P-384 or RSA-3072 alone as an interim | Hedges only Reading A and means a second migration | R§1.3 |
