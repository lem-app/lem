# ADR-0009 research: post-quantum and the 2026-12 NSA advisory

The companion to [ADR-0009](./0009-post-quantum-and-algorithm-agility.md). This file holds the
evidence and the reasoning. The ADR holds only the decisions.

- **Date:** 2026-12-03. Updated for ADR revision 3 (staging) the same day: §2.3, §2.5, §6, §7.
- **Method:**
  - Web research in three independent tracks: the advisory and its readings, key exchange, and
    signatures.
  - The repository facts were checked in this tree.
  - The load-bearing claims were then re-checked against primary sources by the author: Go 1.26
    and 1.27 release notes, `pkg.go.dev/crypto/hpke` and `crypto/mldsa`, RFC 10073,
    `draft-ietf-jose-pq-composite-sigs-07`, and the hpke-js README. They are marked ✔.
- **Marks:**
  - **P** primary source (a specification, RFC, release notes, source, or a maintainer's own post).
  - **S** secondary source (news, blogs).
  - **✔** re-checked against a primary source for this document.
  - **[A]** not confirmed.
- **Limits:** nsa.gov and media.defense.gov return HTTP 403 to automated fetches.
  - The advisory PDF and the press release were therefore **not read**.
  - Quotations from them below come from sources that reproduce them. Valsorda's post is the best
    of these because it quotes the advisory directly.
  - Before ADR-0009 is accepted, someone should check them against the PDF in a browser.

## 1. The advisory: what is confirmed and what is inferred

### 1.1 The documents

- **NSA press release**, 2026-12-02: "NSA Advises Immediate Transition to Post-Quantum Cryptography
  to Protect National Security Systems" (nsa.gov Article 4662430) [not read; S 4, 5].
  - It tells owners and operators of National Security Systems (NSS) to "immediately accelerate"
    the transition.
  - It says "frontier AI companies have engaged with the US government to responsibly disclose
    recent discoveries" which, "alongside existing concerns about quantum computing, present a
    significant threat."
  - It names no algorithm and no company.
- **Joint ONCD/NSA/CISA statement:** the advances "do not present an immediate and widespread
  threat" [S 4, 6].
- **Technical advisory:** "Immediate Actions to Push Toward Post-Quantum", PP-26-4956, version 1.0,
  7 pages, dated 2026-12-01 [S 7, 8]. Its six actions:
  1. Inventory cryptography.
  2. Move to TLS 1.3 with approved profiles.
  3. Stand up PQC certificate authorities and roots.
  4. Replace certificates, PKI and code signing.
  5. Update software and firmware.
  6. Triage what cannot upgrade.
- **The inventory sentence**, as quoted identically by two sources: algorithms "not approved in
  CNSA 2.0 or CNSA 1.0 (e.g., DSA, elliptic curves other than P-384 or P-521 for ECDH or ECDSA,
  EdDSA, deprecated Diffie-Hellman groups, pairing-based cryptography)" [S 7, 9].
- **TLS:** "If needing a hybrid key exchange, configure according to IETF RFC 10024 specifications"
  [P 1, quoting the advisory].
  - RFC 10024 defines X25519MLKEM768, SecP256r1MLKEM768 and SecP384r1MLKEM1024 [P 10].
  - The advisory does not name X25519MLKEM768 itself.
- **Roots:** "Verify the use of RSA 3K or P-384 as the base size for roots when updating
  infrastructure", with a footnote: "2K may be required for legacy support in certain instances"
  [P 1, quoting].
- **Dates:** none new. The existing CNSSP-15 dates stand: CNSA 2.0 for new NSS acquisitions from
  2027-01-01, and non-compliant equipment phased out by 2030-12-31 [S 9].
- **Scope:** National Security Systems. Lem is not one. The advisory matters to Lem as a signal, not
  as a requirement.

### 1.2 The two readings of the inventory sentence

- **Reading A: a hint of a new attack.** 256-bit curves (P-256, X25519, Ed25519) are "likely broken
  or significantly weaker than we thought," by a classical attack [P 1].
  - Valsorda's argument: no quantum algorithm would be urgent without a quantum computer.
  - Supporting signals: the word "immediately", and Cloudflare's CEO saying "it's a big deal"
    [S 4].
  - Valsorda calls this an inference and his post "hastily drafted."
- **Reading B: a restatement of old policy.** P-256 and EdDSA were never approved for NSS, and the
  NSA retired P-256 in 2015.
  - The advisory's own appendix lists only P-384 and RSA/DH ≥ 3072 from CNSSP-15 (2016)
    [S 7, 9].
  - Ryan Hurst: P-384 and RSA-3072 would appear in the advisory whether or not there is a new
    attack, so its public wording cannot settle the question [P 11].
- **What is known:**
  - No public paper, code or demonstration attacks P-256 or Curve25519.
  - No clarification from NSA, CISA or NIST had appeared by 2026-12-03.
  - Anthropic's published results do not involve elliptic curves:
    - 2026-07-28: HAWK, and reduced-round AES-128 [P 12].
    - 2026-11-30: a quantum, quasi-polynomial algorithm on some Ring/Module-LWE instances that
      improves as the ring degree grows. ML-KEM and ML-DSA fix n = 256.
  - The Cryptography Incident Review Group (CIRG) says the lattice attack "falls far short of
    compromising the current NIST standards" and is "galactic." It expects the attack to be
    improved [P 13].
- **What others did anyway:**
  - **Mozilla** keeps X25519MLKEM768 first and puts "P-384 ahead of X25519 and P-256 where hybrid
    PQ is unavailable." It is evaluating moves away from P-256 in the Web PKI [P 14].
  - **Go:** a community proposal, issue #83641, would make the default key shares
    {X25519MLKEM768, P-384}. It is labelled release-blocker for Go 1.28, with no decision recorded
    [P 15].
  - **Tailscale** shipped an ML-KEM-768 hybrid in its WireGuard handshake (v1.106) [P 16].

### 1.3 What follows for Lem

**Reading A** makes Lem's authentication weak now, not just in some quantum future:
- every signature Lem makes is Ed25519;
- the WebRTC certificates are P-256;
- the DTLS key exchange is X25519 or P-256.

**Reading B** leaves the ordinary post-quantum migration. Every agency timeline asks for it, and
record-now-decrypt-later already applies to the data channel.

**The posture that holds under both readings:**
- Prefer post-quantum algorithms.
- Pair them with a classical half the advisory still accepts (P-384), so that neither a lattice
  surprise nor a 256-bit-curve surprise is fatal alone.
- Make every choice a replaceable identifier, not a rewrite.

The cost of migrating is lowest now, before public launch and with no users. Section 7 records
when to revisit.

## 2. Key exchange for the data channel

### 2.1 Standards (as of 2026-12-03)

| Item | Status |
|---|---|
| X25519MLKEM768 for TLS | RFC 10024, Proposed Standard, 2026-08; the only group marked Recommended [P 10] |
| HPKE with PQ KEMs | `draft-ietf-hpke-pq-05`, WG document. Defines MLKEM768-X25519 (0x647a), MLKEM768-P256 (0x0050) and MLKEM1024-P384 (0x0051). No AuthEncap [P 17] |
| HPKE itself | RFC 9180. Its successor `draft-ietf-hpke-hpke-06` is in the RFC Editor queue, with Base and PSK modes only [P 18] |
| X-Wing | `draft-connolly-cfrg-xwing-kem-11`, Independent Submission, not an RFC. The same construction as HPKE's MLKEM768-X25519 [P 19; ✔ the Go docs call it "a.k.a. X-Wing"] |
| Hybrid combiners | `draft-irtf-cfrg-hybrid-kems-12`, Informational, in progress [P 20] |
| ML-KEM level | NCSC recommends ML-KEM-768 for most uses [P 21]; CNSA 2.0 requires 1024 for NSS [S 9] |

### 2.2 Prior art: how mature protocols added post-quantum key exchange

| Project | Construction |
|---|---|
| age 1.3+ (default in 1.4) | RFC 9180 HPKE, Base mode, MLKEM768-X25519 per `draft-ietf-hpke-pq` [P 22] |
| OpenSSH 10.0+ | `mlkem768x25519-sha256` by default; 10.1 warns when the key exchange is not post-quantum [P 23] |
| Signal | PQXDH, then SPQR: ML-KEM-768 next to the Double Ratchet, both secrets fed through one KDF [P 24] |
| Apple iMessage PQ3 | Kyber-1024 and -768 combined with P-256 ECDH through HKDF [P 25] |
| Tailscale | ML-KEM-768 added to the WireGuard handshake when both ends support it [P 16] |
| Go `crypto/tls` | X25519MLKEM768 by default since 1.24; SecP256r1MLKEM768 and SecP384r1MLKEM1024 also by default since 1.26 [✔ P 26] |

**The common pattern:**
- Add a hybrid KEM to the handshake that already exists.
- Mix both secrets through a standard KDF.
- Keep the existing authentication.
- Where the exchange is one-shot, use stock HPKE rather than a key schedule of one's own (age).

### 2.3 Options for Lem

Lem's exchange is one-shot. The frame's ephemeral public key travels to the engine inside signed
signaling, and the engine answers once. That is exactly HPKE's `SetupBaseS` and `SetupBaseR`.

| Option | Custom crypto | Fits one round trip | Verdict |
|---|---|---|---|
| HPKE Base, `ExportOnly`, two exported keys, AES-256-GCM records | The record layer only (counter nonces) | Yes | **The design, if built.** Revision 3 makes it a contingency (§2.5) |
| Hand-rolled HKDF schedule (ADR-0009 draft 1) | The key schedule and the record layer | Yes | Rejected: reinvents what HPKE standardises |
| PQ Noise (PQNoise, `hfs`) | A framework, with no standard | Adds a round trip | Rejected [P 27] |
| TLS inside the data channel | A vendored JS TLS stack | Adds round trips | Rejected |
| MLS | Group protocol, heavy | No | Rejected |
| Wait for post-quantum DTLS | None | n/a | **Chosen in revision 3** for key exchange (§2.5) |

**HPKE notes:**
- RFC 9180 §9.8 endorses deriving response keys with `Export` [P 28].
- HPKE alone is one-directional and has no replay protection beyond ordering. That is why it is
  used only to set up keys, with a small record layer after it.
- Lem's data channel is reliable and ordered: pion's defaults, `CreateDataChannel("http", nil)`
  (`internal/engine/host/conn.go:181`). So per-direction counter nonces need no transmitted
  sequence number.

### 2.4 KEM: MLKEM768-X25519, with MLKEM1024-P384 as the named alternative

**For MLKEM768-X25519:**
- RFC 10024 marks it Recommended, and it is the default in Chrome, Firefox, Go, OpenSSH, age and
  Cloudflare. That gives the most implementations and the most test vectors.
- Mozilla keeps it first even after the advisory [P 14].
- The advisory itself sends hybrid users to RFC 10024.
- Under Reading A it is as strong as ML-KEM-768. That falls short only if lattices *also*
  disappoint.

**For MLKEM1024-P384:**
- Its classical half is one the advisory accepts.
- It is closer to CNSA 2.0.
- It is in Go's `crypto/hpke` [✔] and `@noble/post-quantum` (`ml_kem1024_p384`) [P 29].
- It costs about 1.5 KiB more per connect.

**Decision:** MLKEM768-X25519, if the sealed channel is built (ADR-0009 §6). Switching is one KEM
identifier. **Trigger to switch:** a confirmed weakness in X25519, or a lattice result that makes
ML-KEM-768 doubtful.

### 2.5 Post-quantum DTLS: a separate, later layer

- `pion/dtls` v4.0.0 (2026-11) speaks DTLS 1.3 and prefers X25519MLKEM768 [P 30].
- `pion/webrtc` v5 is at rc.5 (2026-11-27). The stable v4.2 line Lem uses stays on `dtls` v3
  [P 31].
- libwebrtc made DTLS 1.3 its default in 2026-04. Post-quantum DTLS is behind the field trial
  `WebRTC-EnableDtlsPqc` [P 32]; whether Chrome stable sends a post-quantum key share is [A].
- Firefox has a post-quantum DTLS key share in Nightly and early Beta (bug 1992708) [P 33].
- Safari: [A].
- **Even with post-quantum DTLS, DTLS authentication stays classical.** The certificates are
  ECDSA P-256, and no browser offers post-quantum WebRTC certificates. Under Reading A an attacker
  could forge a CertificateVerify.
- **What post-quantum DTLS covers, and what it does not.** It stops record-now-decrypt-later, the
  one quantum threat that is retroactive. It does not protect against a classical forgery of the
  P-256 certificates, which matters only under Reading A.
- **Revision 2** built the sealed channel now and treated post-quantum DTLS as defence in depth.
- **Revision 3 reverses that** (ADR-0009 §4, §6). Post-quantum DTLS is the plan for key exchange.
  The sealed channel is built only if Reading A is confirmed. The reasons:
  - The sealed channel was the largest body of new cryptography in the ADR: a custom record layer
    and two unaudited browser libraries. That is a maintenance burden for a protection whose
    remaining advantage depends on an unconfirmed reading.
  - Upstream is close: `pion/dtls` v4 has shipped, `pion/webrtc` v5 is at rc.5, and two browser
    engines have the key share in testing.
  - The cost of waiting is traffic recorded before browsers ship. Lem has no users today.

## 3. Signatures

### 3.1 Composite or pure

| Source | Position |
|---|---|
| NSA, CNSA 2.0 | Pure ML-DSA-87; does not require hybrids and calls them an interim complexity [S 34; FAQ not read] |
| UK NCSC | Hybrid authentication is "significantly more complex"; prefers one move to pure PQ; recommends ML-DSA-65 [P 21] |
| BSI, TR-02102-1 (2026-01) | Lattice schemes only in hybrid; hash-based schemes may stand alone; NIST category 3+ only [S 35] |
| ANSSI | "Strongly recommends" hybrid, signatures included [P 36] |
| IETF LAMPS | **RFC 10073** (2026-11, Standards Track): composite ML-DSA for X.509, 18 combinations [✔ P 37] |
| Valsorda | Hybrid authentication "makes no sense"; prefers pure ML-DSA-44; accepts two-of-two where a protocol already carries several signatures [P 38] |
| Bernstein (2026-06) | Shows key recovery from two signatures under plausible bugs in ML-DSA implementations, the reference code included; argues hybrid is a cheap safeguard [P 39] |
| OpenSSH 10.6 | Composite `ssh-mldsa44-ed25519` [P 23] |
| OpenPGP | RFC 9980: ML-DSA-65 + Ed25519 [P 40] |
| Apple CryptoKit | ML-DSA-65 and -87, plus hybrid ML-DSA with EC [P 41] |

**Reading:**
- The agencies split. The countries that require hybrids (Germany, France) are as authoritative as
  those that discourage them (US, UK).
- The concrete argument for hybrids is Bernstein's: ML-DSA implementations are young, and a bug
  can leak the key.
- The argument against is complexity. RFC 10073 answers most of it: the construction, labels,
  encodings and vectors are standard, so Lem writes the glue, not the cryptography.
- **Decision: composite**, under RFC 10073.

### 3.2 The classical partner: P-384, not Ed25519

RFC 10073 offers ML-DSA-65 with Ed25519 (OID .48) or with ECDSA P-384 (OID .46) [✔].

| | ML-DSA-65 + Ed25519 | ML-DSA-65 + ECDSA P-384 |
|---|---|---|
| Hedge if ML-DSA has a bug | Yes, under Reading B; **none under Reading A** | Yes, under both readings |
| Accepted by the advisory | No (EdDSA is flagged) | Yes (P-384) |
| JOSE name | **None**: the draft dropped `ML-DSA-65-Ed25519` for "strength mismatch" [✔ P 42] | `ML-DSA-65-ES384` [✔ P 42] |
| Browser verification | WebCrypto Ed25519 | WebCrypto ECDSA P-384, in every engine. RFC 10073 encodes the signature as DER, which WebCrypto does not accept, so a strict DER-to-raw step is needed |
| Go | `crypto/ed25519` | `crypto/ecdsa` (randomised nonces, so the deterministic-nonce pitfall does not apply) |
| Size | 3309 + 64 B | 3309 + about 104 B (DER) |

**Decision:** ML-DSA-65 + ECDSA P-384. It is one algorithm for device keys and permits, with one
implementation, one set of vectors and one standard name in both X.509 and JOSE terms.

### 3.3 Parameter set: ML-DSA-65

- ML-DSA-44 (OpenSSH, Valsorda, Cloudflare) is the lean choice. ML-DSA-65 is NIST category 3.
- ML-DSA-65 is the lowest level BSI accepts, NCSC's default, Apple's minimum and Chrome's WebCrypto
  example.
- It is the level that fits the advisory's push for wider margins.
- Lem signs a few times per connection, so the extra 900 B do not matter.

### 3.4 Permits: the same composite, named `ML-DSA-65-ES384`

- RFC 9964 registers pure `ML-DSA-65` for JOSE [P 43]. The composite draft names `ML-DSA-65-ES384`
  with exactly the RFC 10073 construction, an empty context and a required 32-byte ML-DSA seed
  [✔ P 42].
- Using the draft name avoids a private string. If the draft renames it before becoming an RFC,
  the string is compared and never interpreted, so a rename is a one-line change.
- **Considered and rejected:** pure `ML-DSA-65` for permits. It is defensible, because permits live
  60 seconds and the key rotates easily, but it would mean two signature algorithms in the code
  instead of one.

### 3.5 Releases: add SLH-DSA-SHA2-192s and keep minisign

- minisign's post-quantum issue (#102) was closed in 2021. There is no plan [P 44].
- Hash-based signatures are the conservative choice for a long-lived root:
  - their security rests only on hash functions;
  - BSI and ANSSI let them stand alone;
  - RFC 10033 points to stateless SLH-DSA where stateful LMS and XMSS do not fit [P 45].
- **Lem's release key is exactly that kind of root.** It decides what code runs on every engine.
- SLH-DSA's signature size (about 16 KB at SHA2-192s, category 3) and slow signing do not matter
  for a release that is signed offline a few times a month.
- **Go:**
  - The standard library has no SLH-DSA [✔ Go 1.27 notes list only ML-DSA].
  - `github.com/cloudflare/circl/sign/slhdsa` implements FIPS 205 [P 46]. It is a maintained,
    BSD-3 dependency, and the only non-standard-library cryptography this plan adds to Go.
  - When the standard library gains SLH-DSA, the dependency goes.
- **Shell:**
  - OpenSSL 3.5 `pkeyutl` verifies SLH-DSA and ML-DSA [P 47].
  - Debian 13 ships 3.5.6 and Ubuntu 26.04 ships 3.5.5 [P 48]. Older distributions and macOS
    LibreSSL do not have it.
  - `install.sh` checks the SLH-DSA signature when OpenSSL 3.5 is present. Otherwise it checks
    minisign alone and says so.
  - The binary that `install.sh` starts then checks both.
- **Considered and rejected:** ML-DSA-65 from the Go standard library. It needs no dependency, but
  it puts the most valuable key on the youngest assumption (lattices, and Bernstein's
  implementation bugs).

### 3.6 Algorithm identifiers and rotation

- **The key decides the algorithm and the message never does.** This is the lesson of JWT
  algorithm confusion [P 49].
  - SSH key types and PASETO versions build the algorithm into the key in the same way.
  - Lem already pins `alg` in code (`internal/protocol/permit.go:57,464`). ADR-0009 generalises
    that to "equals the key's algorithm."
- **Rotation is a new key and a new key ID**, with an overlap window, then revocation.

## 4. Libraries and toolchain

| Need | Go | Browser |
|---|---|---|
| HPKE MLKEM768-X25519 | `crypto/hpke`, Go 1.26+ [✔] | `@hpke/core` + `@hpke/hybridkem-x-wing` (MIT; "not formally audited"; X-Wing marked experimental) [✔ P 50] |
| ML-DSA-65 | `crypto/mldsa`, Go 1.27+ [✔] | `@noble/post-quantum` (MIT; self-audited only, at 0.6.1; verify-only use, so constant time does not matter) [P 29] |
| ECDSA P-384, SHA-512, AES-256-GCM | standard library | WebCrypto |
| SLH-DSA-SHA2-192s | `circl/sign/slhdsa` [P 46] | not needed (the browser verifies no releases) |

- **Toolchain:** `go.mod` says `go 1.25.0`.
  - Go supports the two newest major releases, so 1.25 has been out of support since 1.27 shipped
    in August 2026 [A: confirm against the release policy].
  - Moving to 1.27 is due anyway and gives `crypto/hpke` and `crypto/mldsa`.
- **WebCrypto's ML-KEM and ML-DSA are not usable yet** [P 51, 52]:
  - Chrome: ML-DSA intent to ship for M154, and `MLKEM768-X25519` in an origin trial.
  - Firefox 157: ML-KEM behind a preference.
  - Safari: nothing.
  
  When they ship in every engine, the vendored libraries go and the wire stays the same.
- **Vendoring:**
  - The runtime is plain ES modules with no external origin (ADR-0003 §9.1). Each library is copied
    in as files, listed in `third_party/vendored.sha256` and recorded in `THIRD_PARTY_NOTICES.md`.
  - Whether hpke-js and noble ship single-file ES module builds that load without a bundler is
    [A]. That decides whether vendoring is a copy or a pinned, reproducible build step.
- **Neither JS library is externally audited.** Two mitigations:
  - Known-answer tests generated from Go's standard library and from the drafts' vectors run in
    both languages.
  - The browser key is per connection.

## 5. Repository facts (checked in this tree)

- **The data channel is ordered and reliable:** `internal/engine/host/conn.go:181`.
- **Encryption goes at the data-channel boundary, not inside SWSP.**
  - `SwspChannel` and `StreamCredit` in `connection.js` are BitBang code kept verbatim
    (`docs/fork/UPSTREAM.md:227`).
  - Encrypting at `dc.send` and `dc.onmessage` happens in Lem's own `lem-frame.js` and
    `internal/engine/host/conn.go`, so the imported files stay untouched.
- **`identity.key` is a PKCS#8 Ed25519 PEM.** `LoadKey` refuses anything else
  (`internal/engine/devstate/key.go:76-100`).
  - Go 1.27 `crypto/x509` handles ML-DSA keys [✔]. No standard encoding covers a composite
    *private* key for this use, so Lem needs a v2 file format (ADR-0009 §3.3).
- **Permit `alg` is pinned to `EdDSA`:** `internal/protocol/permit.go:57,464`.
- **Today's signature wire type is `b64_64`:** `docs/protocol/messages.md:155`.

## 6. Decisions this research supports

| ADR-0009 question | Answer | Section |
|---|---|---|
| Q2 key exchange | Post-quantum DTLS via `pion/webrtc` v5 (stage 1). Contingency on Reading A: HPKE Base, MLKEM768-X25519, HKDF-SHA256, ExportOnly, AES-256-GCM records; alternative MLKEM1024-P384 | §2.3–§2.5 |
| Q3 composite or pure | Composite ML-DSA-65 + ECDSA P-384 (RFC 10073 .46, JOSE `ML-DSA-65-ES384`) for device keys and permits, at stage 2 | §3.1–§3.4 |
| Release signing | minisign (Ed25519) **and** SLH-DSA-SHA2-192s, both required by the Go verifier, at stage 2 | §3.5 |
| Q4 browser libraries | Stage 2: `@noble/post-quantum`, verify only, unless WebCrypto has ML-DSA by then. Contingency: `@hpke/core` + `@hpke/hybridkem-x-wing`. Both gated by cross-language known-answer tests | §4 |
| Toolchain | Go 1.27, needed from stage 2 | §4 |
| Q1 timing | Staged. Algorithm agility before public launch, because only it gets dearer after launch; the rest on triggers. When each stage is picked up is left to the owner and the main agent | §1.3 |
| Q5 clean break | At stage 0, before launch (alpha, no users). Stage 2 re-keys in place | ADR §3, §5.2 |

## 7. What would change these decisions

| Event | Change |
|---|---|
| NSA, NIST or a paper confirms a 256-bit-curve weakness | Start stage 2, then build the sealed channel (ADR §6), weighing MLKEM1024-P384 for its KEM. Move the WebRTC certificates to P-384 where browsers allow |
| Every target browser negotiates post-quantum DTLS | Consider requiring it (ADR §4) |
| The JOSE composite draft becomes an RFC, or a credible quantum timeline shortens | Start stage 2 (ADR §5.1) |
| A lattice result that touches the deployed parameters | Keep the composites. Weigh MLKEM1024. The release key is unaffected (hash-based) |
| The JOSE composite draft renames `ML-DSA-65-ES384` | Change the string (one line) |
| Go adds SLH-DSA, or WebCrypto ships ML-KEM and ML-DSA everywhere | Drop `circl` or the vendored libraries; the wire is unchanged |

**Watch list:**
- Valsorda's promised follow-up.
- Mozilla's authentication roadmap.
- Go issue #83641.
- Further CIRG statements.
- `pion/webrtc` v5 stable (starts stage 1).
- Chrome stable and Safari shipping a post-quantum DTLS key share.
- `draft-ietf-jose-pq-composite-sigs` reaching RFC; WebCrypto ML-DSA and ML-KEM.

## Appendix: sources

1. P. F. Valsorda, "What to Make of the NSA Advisory," 2026-12-02. https://words.filippo.io/nsa-advisory/
2. S. The Register, 2026-12-02. https://www.theregister.com/security/2026/12/02/nsa-pushes-post-quantum-cryptography-but-quantum-computers-not-the-cause/5314095
3. S. CNBC, 2026-12-02. https://www.cnbc.com/2026/12/02/nsa-post-quantum-cryptography-ai-risk.html
4. S. The Hacker News, 2026-12-03. https://thehackernews.com/2026/12/nsa-urges-immediate-post-quantum.html
5. not read (403). https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/
6. S. VentureBeat, 2026-12-02. https://venturebeat.com/security/nsa-cites-ai-discoveries-in-encryption-warning-as-a-cryptographer-says-the-threat-may-not-require-quantum-computers
7. S. dev.to (axrisi), 2026-12-03. https://dev.to/axrisi/nsa-post-quantum-advisory-what-it-requires-and-what-to-change-jid
8. not read (403). https://media.defense.gov/2026/Dec/01/2004039413/-1/-1/0/CSA_Immediate_Actions_Push_Toward_PQC.PDF
9. S. Cloud Security Alliance research note, 2026-12-03. https://labs.cloudsecurityalliance.org/research/csa-research-note-nsa-immediate-pqc-directive-private-disclo/
10. P. RFC 10024. https://datatracker.ietf.org/doc/rfc10024/
11. P. R. Hurst, 2026-12-02. https://unmitigatedrisk.com/2026/12/why-the-nsa-wants-you-to-hurry/
12. P. Anthropic, 2026-07-28. https://www.anthropic.com/research/discovering-cryptographic-weaknesses
13. P. CIRG statement 1, 2026-11-30. https://cirg.org/statements/1/
14. P. Mozilla, 2026-12-03. https://blog.mozilla.org/en/mozilla/post-quantum-transition/
15. P. Go issue #83641. https://github.com/golang/go/issues/83641
16. P. Tailscale. https://tailscale.com/docs/concepts/post-quantum-cryptography and https://tailscale.com/changelog
17. P. https://datatracker.ietf.org/doc/draft-ietf-hpke-pq/
18. P. RFC 9180 successor draft. https://datatracker.ietf.org/doc/draft-ietf-hpke-hpke/
19. P. X-Wing draft. https://datatracker.ietf.org/doc/draft-connolly-cfrg-xwing-kem/
20. P. CFRG hybrid KEMs draft. https://datatracker.ietf.org/doc/draft-irtf-cfrg-hybrid-kems/
21. P. NCSC. https://www.ncsc.gov.uk/whitepaper/next-steps-preparing-for-post-quantum-cryptography
22. P. age. https://github.com/FiloSottile/age/releases and https://c2sp.org/age
23. P. OpenSSH release notes. https://www.openssh.org/releasenotes.html
24. P. Signal SPQR, 2025-10-02. https://signal.org/blog/spqr/
25. P. Apple PQ3, 2024-02-21. https://security.apple.com/blog/imessage-pq3/
26. P ✔. https://go.dev/doc/go1.24, https://go.dev/doc/go1.26, https://go.dev/doc/go1.27, https://pkg.go.dev/crypto/hpke, https://pkg.go.dev/crypto/mldsa
27. P. PQNoise. https://www.cryptojedi.org/papers/pqnoise-20220519.pdf
28. P. RFC 9180. https://www.rfc-editor.org/rfc/rfc9180.html
29. P. https://github.com/paulmillr/noble-post-quantum
30. P. https://github.com/pion/dtls/releases
31. P. https://github.com/pion/webrtc/releases
32. P. https://webrtc.googlesource.com/src/+/e3db08543b and https://webrtc.googlesource.com/src/+/dae879ac73e0cd06f08a0fd160da764263dc3c24
33. P. https://bugzilla.mozilla.org/show_bug.cgi?id=1932591
34. S. Entrust on the CNSA 2.0 FAQ, 2024-05. https://www.entrust.com/blog/2024/05/nsa-announces-update-to-commercial-national-security-algorithm-suite-2-0-and-quantum-computing-faq
35. S. https://postquantum.com/security-pqc/bsi-tr-02102-cryptographic-guideline-update/
36. P. ANSSI, 2023-12. https://cyber.gouv.fr/sites/default/files/document/follow_up_position_paper_on_post_quantum_cryptography.pdf
37. P ✔. RFC 10073. https://www.rfc-editor.org/rfc/rfc10073.html
38. P. https://words.filippo.io/crqc-timeline/ and https://words.filippo.io/right-answers/
39. P. D. J. Bernstein, 2026-06-01. https://cr.yp.to/papers.html#mldsa
40. P. Sequoia, 2025-11-15. https://sequoia-pgp.org/blog/2025/11/15/202511-post-quantum-cryptography/
41. P. Apple. https://support.apple.com/en-ca/guide/security/quantum-secure-cryptography-apple-devices-secc7c82e533/web
42. P ✔. https://datatracker.ietf.org/doc/draft-ietf-jose-pq-composite-sigs/ (-07, 2026-11-23)
43. P. RFC 9964. https://datatracker.ietf.org/doc/draft-ietf-cose-dilithium/
44. P. https://github.com/jedisct1/minisign/issues/102
45. P. RFC 10033. https://www.rfc-editor.org/rfc/rfc10033
46. P. https://pkg.go.dev/github.com/cloudflare/circl/sign/slhdsa
47. P. https://docs.openssl.org/3.5/man1/openssl-pkeyutl/
48. P. https://release.debian.org/proposed-updates/trixie_diffs/openssl_3.5.6-1~deb13u2.debdiff and https://ubuntu.com/security/notices/USN-8678-3
49. P. https://cheatsheetseries.owasp.org/cheatsheets/JSON_Web_Token_Cheat_Sheet.html
50. P ✔. https://github.com/dajiaji/hpke-js
51. P. https://groups.google.com/a/chromium.org/g/blink-dev/c/TF8y175J3YU and http://www.mail-archive.com/blink-dev@chromium.org/msg17349.html
52. P. https://developer.mozilla.org/en-US/docs/Mozilla/Firefox/Releases/157
