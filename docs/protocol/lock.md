# Lock

With Lock on, a machine admits only browsers holding a pass that one of the owner's passkeys
signed. The passkey is a certificate authority and a pass its certificate for one browser's key. A
machine checks both against the passkeys in its own file, and the control plane's word admits
nobody.

`internal/protocol/lock` verifies, `web/dashboard/src/lock` makes the same encodings in the
browser, and `protocol/lock-corpus-v1.json` holds both to these rules. It is a library: no machine
or page uses it.

## Encodings

Every encoding is one fixed sequence of fields, and only its exact bytes decode. Numbers are
big-endian. `bytes` is a `u16` length and that many bytes; `text` is `bytes` holding ASCII. Times
are Unix seconds. No number of 64 bits is above 2^53 − 1.

A statement starts with its tag, in ASCII, and a zero byte. The tag names the kind and the version,
so no statement reads as another kind. The challenge a passkey signs for a statement is the SHA-256
of the whole encoding, tag included.

| Statement | Tag                  | Fields after the tag                                                                  |
| --------- | -------------------- | ------------------------------------------------------------------------------------- |
| Pass      | `lem-lock-pass-v1`   | `text` account ID, `bytes` browser key, `u64` issued at, `u64` not after, `u32` epoch |
| Change    | `lem-lock-change-v1` | `text` account ID, `u32` sequence, `u32` epoch, `u8` locked (0 or 1), the trusted set |
| First     | `lem-lock-first-v1`  | `text` account ID, the trusted set                                                    |
| State     | `lem-lock-state-v1`  | as a Change                                                                           |

The trusted set is `text` RP ID; `u8` count and that many `text` origins; `u8` count and that many
passkeys. A passkey is `bytes` credential ID, `i32` COSE algorithm, `bytes` public key and `u64`
added at.

- An account ID is 1 to 255 printable ASCII characters without spaces.
- The browser key is an uncompressed P-256 point, 65 bytes.
- Epochs and sequence numbers start at 1.
- There are 1 to 8 origins, all different: `https`, on the RP ID's host or below it.
- There are 1 to 8 passkeys, no two with the same credential ID or the same key. A credential ID is
  16 to 1023 bytes.
- The algorithm is ES256 (−7) with a P-256 key or RS256 (−257) with an RSA key of 2048 to 4096
  bits. The key is a DER `SubjectPublicKeyInfo`, as the browser's `getPublicKey()` returns it, in
  its one canonical form.

A signed statement is five `bytes`: the statement (at most 16 KiB), the credential ID (1023 bytes),
the authenticator data (1 KiB), the client data JSON (4 KiB) and the signature (512 bytes). The
whole is at most 32 KiB.

## A passkey's assertion

A signed statement is refused unless all of these hold:

- The client data is one JSON object with no member repeated, in any case. Members with other names
  are ignored.
- `type` is `webauthn.get`, `challenge` is the statement's challenge in unpadded base64url, and
  `origin` is one of the state's origins.
- `crossOrigin` is absent or `false`, and there is no `topOrigin`.
- The authenticator data is 37 bytes, with neither a credential nor extensions.
- Its RP ID hash is that of the state's RP ID.
- The person was present and verified (UP and UV), and a passkey marked as backed up is also marked
  as able to be.
- A passkey in the current set, with that credential ID, signed the authenticator data followed by
  the SHA-256 of the client data JSON.

An unknown credential and a bad signature are the same refusal, so nobody learns which credentials
the set holds. The signature counter is ignored: synced passkeys report 0. An ES256 signature may
have a high S, so one assertion can have two signatures: nothing is keyed by signature bytes.

## Passes

A pass admits its browser key when a passkey in the current set signed it, and:

- its account is the state's account,
- its epoch is the state's epoch,
- it ends after it was issued, by at most 30 days,
- it was issued at most 2 minutes ahead of the machine's clock, and
- the machine's clock is before its end.

## Changing the set

A machine's state is the last Change it took. A Change names the whole new state and is taken when a
passkey in the _current_ set signed it, its account is the state's, its sequence number is exactly
one more, and its epoch is no lower. A higher epoch cancels every pass. Turning Lock off is a
Change like any other, and the state stays.

First starts a state at sequence 1 and epoch 1, with Lock on. Nothing signs it, so a machine takes
it only when it has no state. Making a state from a First and applying a Change to a state are
separate functions, and none takes a First and a state together. A state file that cannot be read or
decoded is an error, never an absent state.

## A browser's proofs

For each connection, each operation and each request for a machine's operation secret the browser
signs, with the key its pass names, ECDSA P-256 with SHA-256 over:

| Proof      | Message                                                                                       |
| ---------- | --------------------------------------------------------------------------------------------- |
| Connection | `lem-lock-connection-v1`, a zero byte, the pass's challenge, the SHA-256 of the transcript    |
| Operation  | `lem-lock-operation-v1`, a zero byte, the pass's challenge, the request's hash, both 32 bytes |
| Secret     | `lem-lock-secret-v1`, a zero byte, the pass's challenge, the request's hash, both 32 bytes    |

The tag keeps the three apart, so no proof is accepted as another kind. The signature is `r ‖ s`, 64
bytes, with `s` in the lower half of the order; the browser normalizes it. A transcript is 1 byte to
64 KiB. A proof is checked only against a pass the state has admitted.
