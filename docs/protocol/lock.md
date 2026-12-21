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
big-endian. `bytes` is a `u16` length and that many bytes; `text` is `bytes` holding ASCII. A `hash`
is 32 bytes. Times are Unix seconds unless said otherwise. No number of 64 bits is above 2^53 − 1.

A statement starts with its tag, in ASCII, and a zero byte. The tag names the kind and the version,
so no statement reads as another kind. The challenge a passkey signs for a statement is the SHA-256
of the whole encoding, tag included.

| Statement        | Tag                            | Fields after the tag                                                                                                 |
| ---------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Pass             | `lem-lock-pass-v1`             | lock ID, `text` account ID, `bytes` browser key, `u64` issued at, `u64` not after, `u32` epoch                       |
| First            | `lem-lock-first-v1`            | lock ID, `text` account ID, the trusted set, `bytes` a Pass                                                          |
| Change           | `lem-lock-change-v1`           | lock ID, `text` account ID, `u32` sequence, `u32` epoch, `hash` previous head, `u8` locked (0 or 1), the trusted set |
| Change with pass | `lem-lock-change-with-pass-v1` | `bytes` a Change, `bytes` a Pass                                                                                     |
| State            | `lem-lock-state-v1`            | as a Change                                                                                                          |

A passkey signs all but the State, which is what a machine keeps. The head of a state is the SHA-256
of `lem-lock-head-v1`, a zero byte and the state's encoding. As each state holds the head of the one
before, a head names its whole history.

The trusted set is `text` RP ID; `u8` count and that many `text` origins; `u8` count and that many
passkeys. A passkey is `bytes` credential ID, `i32` COSE algorithm, `bytes` public key, `u64` added
at, 16 bytes AAGUID and `u8` can be synced (0 or 1).

- A lock ID is 32 random bytes, not all zero, made each time Lock is turned on.
- An account ID is 1 to 255 printable ASCII characters without spaces.
- The browser key is an uncompressed P-256 point, 65 bytes.
- Epochs and sequence numbers start at 1. The epoch is never above the sequence number, which is at
  most 1,281. The previous head is zero at sequence 1 and nowhere else.
- The RP ID is a host name of at most 247 characters.
- There are 1 to 8 origins, all different: `https`, on the RP ID's host or below it.
- There are 1 to 8 passkeys, no two with the same credential ID or the same key. A credential ID is
  16 to 1023 bytes.
- The algorithm is ES256 (−7) with a P-256 key or RS256 (−257) with an RSA key of 2048 to 4096
  bits, an odd modulus and the exponent 65537. The key is a DER `SubjectPublicKeyInfo`, as the browser's `getPublicKey()` returns it, in
  its one canonical form.

A signed statement is five `bytes`: the statement (at most 16 KiB), the credential ID (1023 bytes),
the authenticator data (1 KiB), the client data JSON (4 KiB) and the signature (512 bytes).

Added at, AAGUID and can be synced are labels, for the owner to tell passkeys apart. The browser
reports them, nothing proves them, and nothing is decided on them.

## A passkey's assertion

A signed statement is refused unless all of these hold:

- The client data is one JSON object with no member repeated, in any case. Members with other names
  are ignored.
- `type` is `webauthn.get`, `challenge` is the statement's challenge in unpadded base64url, and
  `origin` is one of the state's origins.
- `crossOrigin` is absent or `false`, and there is no `topOrigin`.
- The authenticator data holds no credential (AT clear). It is 37 bytes when it says it has no
  extensions (ED clear), and 38 to 1,024 when it says it has. What extensions answer is under the
  signature and is not read.
- Its RP ID hash is that of the state's RP ID.
- The person was present and verified (UP and UV), and a passkey marked as backed up is also marked
  as able to be.
- A passkey in the current set, with that credential ID, signed the authenticator data followed by
  the SHA-256 of the client data JSON.

An unknown credential and a bad signature are the same refusal, so nobody learns which credentials
the set holds. The signature counter is ignored: synced passkeys report 0. An ES256 signature may
have a high S, so one assertion can have two signatures: nothing is keyed by signature bytes.

## Passes

A pass admits its browser key when a passkey in the current set signed it, alone or together with a
First or a Change, and:

- its lock ID and account are the state's,
- its epoch is the state's epoch,
- it ends after it was issued, by at most 30 days,
- it was issued at most 2 minutes ahead of the machine's clock, and
- the machine's clock is before its end.

With Lock off every pass is refused, as not locked. The refusal does not mean that a browser may not
come in: with Lock off, passes decide nothing.

## Turning Lock on

First is the state every machine starts from: sequence 1, epoch 1, Lock on. A passkey in its set
signs it, with a pass that must be good for it, so one touch both confirms that the passkey works
and admits the browser.

A machine starts from the signed First and every Change since, up to a head. It takes the lock ID
and that head from the owner's browser, and refuses any other. A machine that is added or reset
later does the same as the machine Lock is turned on at, and needs no touch. The clock has no part
in it: a First signed long ago still starts a machine, and the pass in it is then over.

The signature on a First shows that the passkey works, not whose it is. Which lock a machine starts
from is trust at first use: whoever chooses the lock ID and the head at that moment chooses the
passkeys.

## Changing the set

A Change names the whole new state. It is taken when a passkey in the _current_ set signed it, and:

- its lock ID, account and RP ID are the state's,
- its previous head is the head of the current state,
- its sequence number is exactly one more, and
- its epoch is the same or one more. A higher epoch cancels every pass.

Two Changes made for the same state are two branches, and a machine on one takes nothing from the
other.

A Change with a pass is taken whole or not at all. The Change is judged first, then the pass against
the state it makes, so a passkey cannot sign a pass with its own removal. The clock is left out: a
machine that was off for months, or whose clock is wrong, still takes the Change. Whether the pass
admits anybody is judged on its own, with the clock, each time it is used.

A machine that missed some takes a run of Changes, all of them or none, and the last must make the
head it was told.

Turning Lock off is a Change, and the last one: nothing follows it. Turning Lock on again starts
another lock, with a new lock ID and a new chain.

At most 1,024 Changes follow a First. There is room for 256 more that only take away: they remove
passkeys, raise the epoch or turn Lock off, and add or alter nothing. The last of those can only
turn Lock off. Each signed statement is at most 23,049 bytes, so a whole chain is below 30 MB.

## A browser's proofs

For each connection, each operation and each request for a machine's operation secret the browser
signs, with the key its pass names, ECDSA P-256 with SHA-256 over a tag, a zero byte, the fields all
three share, and its own:

| Part       | Fields                                                                                                                                                                     |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| All        | `text` control plane origin, `text` account ID, `text` machine ID, `u32` machine key version, `hash` head, `hash` the challenge of the statement that is or holds the pass |
| Connection | `lem-lock-connection-v1`: `text` connection ID, `hash` permit, `text` resource, `text` action, `hash` the machine's certificate, `hash` the browser's certificate          |
| Operation  | `lem-lock-operation-v1`: `hash` sealed request, `text` the document's key, `u64` the document's end in milliseconds                                                        |
| Secret     | `lem-lock-secret-v1`: `hash` request, which is over the one-time key the secret is sealed to                                                                               |

The tag keeps the three apart, so no proof is accepted as another kind. The machine builds the
message from its own values and from what it is about to do. It checks, each time, the whole pass
against the present state and time, that the head is the state's own, and the signature. A proof
therefore ends with its pass, and with any Change.

The signature is `r ‖ s`, 64 bytes, with `s` in the lower half of the order; the browser normalizes
it.

What stops a proof from serving twice differs by kind:

- A connection's names both certificates of one handshake, which only their holders can complete.
- An operation's names the document's key, which the machine runs once, and its end, which is at most
  10 minutes ahead and 30 seconds past by the machine's clock.
- A secret request's can be sent again. The answer is sealed to the same one-time key, so only the
  browser that made it can open it.

## What the machine must still do

The library reads no file, keeps no memory and closes nothing. The machine:

- treats only a missing state file, or a state with Lock off, as having no lock. A file it cannot
  read or decode is an error, and admits nobody.
- never starts again from a lock ID that was turned off.
- keeps the signed First and every signed Change with the state, for machines that were off or join
  later.
- writes the state and the chain atomically, with `fsync`, before it acts on them.
- asks whether Lock is on before it asks for a pass.
- requires a pass that admits its browser now, checked with the clock, before it turns Lock on.
- ends live sessions whose pass no longer holds, after every Change and when a pass ends.
- uses each connection ID and permit once, and runs each operation's key once.
- takes the lock ID and the head from the owner's browser, over a channel the control plane cannot
  alter.

## What Lock does not do

- The page that asks for a touch is served by the control plane. A touch on a page that lies can
  sign any statement, turning Lock off included: the passkey's own prompt does not show what is
  signed.
- A signed Change does not expire. It stays good for as long as the state it was made for is the
  machine's.
- It does not protect a machine that has not started yet from a wrong lock ID.
