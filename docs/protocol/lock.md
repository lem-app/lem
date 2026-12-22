# Lock

With Lock on, a machine admits only browsers holding a pass that one of the owner's passkeys signed.
The passkey is a certificate authority and a pass its certificate for one browser's key. A machine
checks both against the passkeys in its own file, and the control plane's word admits nobody.

`internal/protocol/lock` is the machine's side and `web/dashboard/src/lock` the browser's, and
`protocol/lock-corpus-v1.json` holds both to these rules. They are libraries: no machine or page
uses them.

## Encodings

Every encoding is one fixed sequence of fields, and only its exact bytes decode. Numbers are
big-endian. `bytes` is a `u16` length and that many bytes; `text` is `bytes` holding ASCII. A `hash`
is 32 bytes. Times are Unix seconds unless said otherwise. No number of 64 bits is above 2^53 − 1.

A statement starts with its tag, in ASCII, and a zero byte. The tag names the kind and the version,
so no statement reads as another kind. The challenge a passkey signs for a statement is the SHA-256
of the whole encoding, tag included.

| Statement        | Tag                            | Fields after the tag                                                                                                 |
| ---------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Pass             | `lem-lock-pass-v1`             | lock ID, `text` account ID, `bytes` browser key, `u64` issued at, `u64` not after, `hash` epoch                      |
| First            | `lem-lock-first-v1`            | lock ID, `text` account ID, the trusted set, `bytes` a Pass                                                          |
| Change           | `lem-lock-change-v1`           | lock ID, `text` account ID, `u32` sequence, `hash` epoch, `hash` previous head, `u8` locked (0 or 1), the trusted set |
| Change with pass | `lem-lock-change-with-pass-v1` | `bytes` a Change, `bytes` a Pass                                                                                     |
| State            | `lem-lock-state-v1`            | as a Change                                                                                                          |

A passkey signs all but the State, which is what a machine keeps. The head of a state is the SHA-256
of `lem-lock-head-v1`, a zero byte and the state's encoding. As each state holds the head of the one
before, a head names its whole history.

The trusted set is `text` RP ID; `u8` count and that many `text` origins; `u8` count and that many
passkeys. A passkey is `bytes` credential ID, `i32` COSE algorithm, `bytes` public key, `u64` added
at, 16 bytes AAGUID and `u8` can be synced (0 or 1).

- A lock ID is 32 bytes, not all zero, and new each time Lock is turned on.
  [The lock ID](#the-lock-id) says what it is the hash of.
- An account ID is 1 to 255 printable ASCII characters without spaces.
- The browser key is an uncompressed P-256 point, 65 bytes.
- Sequence numbers start at 1 and end at 1,281. The previous head is zero at sequence 1 and nowhere
  else.
- An epoch is 32 bytes, not all zero. At sequence 1 it is the lock ID. Later ones are random.
- The RP ID is a host name of at most 247 characters.
- There are 1 to 8 origins, all different: `https`, on the RP ID's host or below it.
- There are 1 to 8 passkeys, no two with the same credential ID or the same key. A credential ID is
  16 to 1023 bytes.
- The algorithm is ES256 (−7) with a P-256 key or RS256 (−257) with an RSA key of 2048 to 4096 bits,
  an odd modulus and the exponent 65537. The key is a DER `SubjectPublicKeyInfo`, as the browser's
  `getPublicKey()` returns it, in its one canonical form.

A signed statement is five `bytes`: the statement (at most 16 KiB), the credential ID (1023 bytes),
the authenticator data (1 KiB), the client data JSON (4 KiB) and the signature (512 bytes).

Added at, AAGUID and can be synced are labels, for the owner to tell passkeys apart. The browser
reports them, nothing proves them, and nothing is decided on them.

## The lock ID

The browser that turns Lock on makes a P-256 key. The lock ID is the SHA-256 of `lem-lock-id-v1`, a
zero byte and the public key, uncompressed. The key signs `lem-lock-genesis-v1`, a zero byte and the
challenge of the First, once, and is forgotten. The genesis is the public key and that signature, 65
and 64 bytes, and stands beside the First wherever it is kept or shown. A First is refused without
the genesis that fits both it and its lock ID.

The control plane sees lock IDs. Without the genesis it could write a First of its own for a known
ID, put its passkey beside the owner's real one, and sign that.

Every passkey of a lock is made with the lock ID as its user ID, and hands it back at each touch. So
a new browser learns which lock is the owner's from the passkey, and with the lock ID alone can tell
the owner's chain from any other. An authenticator is only sure to hand it back when the browser
asked for any passkey, not for certain ones by credential ID. Turning Lock on again takes new
passkeys, since the old ones name the old lock.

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

A pass signed with a First or a Change counts by the same rules, on any state of its lock and epoch
whose set holds its passkey, whether or not that Change was taken there.

The 30 days run from the date its signer wrote, so a machine whose clock is right admits a pass for
at most 30 days and 2 minutes.

With Lock off every pass is refused, as not locked. The refusal does not mean that a browser may not
come in: with Lock off, passes decide nothing.

## Turning Lock on

First is the state every machine starts from: sequence 1, Lock on, and the lock ID for its epoch. A
passkey in its set signs it, with a pass that must be good for it, so one touch both confirms that
the passkey works and admits the browser.

A machine starts from the signed First, its genesis and every Change since, up to a head. It takes
the lock ID and that head from the owner's browser, and refuses any other. A machine that is added
or reset later does the same as the machine Lock is turned on at, and needs no touch. The clock has
no part in it: a First signed long ago still starts a machine, and the pass in it is then over. The
chain may end with Lock off, so that a machine can load what it stored.

The signature on a First shows that the passkey works, not whose it is. Which lock a machine starts
from is trust at first use: whoever chooses the lock ID and the head at that moment chooses the
passkeys.

## Changing the set

A Change names the whole new state. It is taken when a passkey in the _current_ set signed it, and:

- its lock ID, account and RP ID are the state's,
- its previous head is the head of the current state, and
- its sequence number is exactly one more.

Its epoch is the one before, or a new one, which ends every pass there is. Epochs are random and not
counted because the control plane can drop a Change. Two browsers may sign the others out from the
same state, in the same way, and only one of the two Changes is taken. The other browser has a pass
for the state that it believes it made. With a counter, or a pass that names a state's head, both
would have made the same thing, and that pass would be good. The browser's library chooses the epoch
itself, and no caller gives it one. A dropped Change that kept the epoch leaves a pass that is good
like any other of that epoch, until the next new one.

A Change that takes a passkey out of the set, or gives its credential ID another key, is refused
unless it takes a new epoch. So nothing that was given out under the lock and epoch outlasts the
removal, and nothing comes back when the same passkey is added again. The browser's library makes the
new epoch for such a Change by itself. Labels and order may change in the same epoch.

A new epoch, and so each removal, ends every pass but the one signed with it, and all that stands
under a pass: every endorsement, every delegation and every live session. Every other browser needs
a touch, and each tab a new delegation.

A machine checks that an epoch differs from the one before. It does not check that it was never used.
A Change back to an earlier epoch makes the passes of that epoch good again. This is no attack:
whoever can sign that Change can sign anything. An origin that is taken out and put back within one
epoch brings back the passes that were made there.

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
passkeys, take a new epoch or turn Lock off, and add or alter nothing. The last of those can only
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
- An operation's names the document's key, which the machine runs once, and its end, which is at
  most 10 minutes ahead and 30 seconds past by the machine's clock.
- A secret request's can be sent again. The answer is sealed to the same one-time key, so only the
  browser that made it can open it.

## Machines a browser may trust

A browser with Lock on opens a machine only by a key it has reason to believe: its own pin for that
machine, or an endorsement by another browser of the same owner. What the control plane and the
machine say of the key is no reason. A pinned machine shows another key only under a higher key
version, and then with an endorsement.

An endorsement is `lem-lock-endorsed-v1`, a zero byte, `bytes` the signed pass and `bytes` a
signature by the pass's browser key over:

`lem-lock-endorsement-v1`, a zero byte, `text` control plane origin, `text` account ID, `text`
machine ID, `u32` key version, 32 bytes the machine's Ed25519 key, `hash` the pass's challenge.

It holds while its pass would admit a browser, by the reader's clock and state, and no longer. A
browser that has a pass and knows the machine by its own pin, or by an endorsement it has checked,
signs a new one when it connects. The machine keeps the newest and shows it. An endorsement that no
longer holds has one refusal, `not-endorsed`, whatever the reason.

## Tabs

A resource in its own tab runs on its own origin and cannot reach the pass. It makes a P-256 key,
and the browser that holds the pass lets that key open one resource. The delegation is
`lem-lock-delegated-v1`, a zero byte, `bytes` the signed pass, `bytes` the tab's public key and
`bytes` a signature by the pass's browser key over:

`lem-lock-delegation-v1`, a zero byte, the same fields as an endorsement, `text` resource, `text`
action, `bytes` the tab's public key.

The browser delegates only for an opening the person started or confirms. Any page can send a
browser to the dashboard with a key of its own, and that alone earns nothing.

For each connection the tab signs, with its own key: `lem-lock-tab-v1`, a zero byte, `hash` the
SHA-256 of all that, `text` connection ID, `hash` permit, `hash` the machine's certificate, `hash`
the browser's certificate.

The machine checks the pass, the delegation and the tab's signature each time. A delegation has no
end of its own: it ends with the pass, a new epoch or the removal of the pass's passkey. It
outlives Changes that do none of these, such as a new passkey. It opens nothing but its resource, in
the one way it names, and there is no such proof for an operation or for the operation secret. The
tab holds the machine to the key in its delegation, as it cannot see the browser's pins.

## What the browser must still do

`join`, `newPass`, `newChange` and `sign` ask for a touch in the one safe order. A browser that
knows no lock:

1. opens the chain it is shown, by the lock ID the chain itself claims, and checks all of it,
2. checks that the chain's account is the one signed in,
3. asks for the touch, for any passkey, and
4. requires that the lock ID the passkey hands back is the chain's.

Before the last step it stores, sends and trusts nothing. The control plane can make a lock of its
own and put the owner's real passkey in the set. The chain is then sound, and the owner's touch signs
a pass that is good for it. Only the lock ID in the passkey tells the two apart.

The library stores nothing and shows nothing. The browser also:

- keeps its chain, and from then on only extends it or compares another with it. It never puts
  another in its place.
- holds a Change of its own as pending, and keeps its chain and its pass from before, until a
  machine shows by a report it signed that the Change was taken. Until then it sends the same signed
  Change again and never signs a new one. `settle` says which it is. This is no protection against a
  break-in. It is there so that one lost message does not leave an honest browser alone on a branch,
  which it could not leave, as it never replaces its chain.
- takes a Change for lost when `settle` says `lost`, and tells the person. It tells them too while a
  Change stays pending, and names the machines where a removal has not happened yet.
- on `send`, first gives a machine that is behind its chain the Changes the machine lacks, and then
  the pending one.
- brings its chain up to the machine's signed report before it asks for a pass because a machine
  required one. A pass for the old epoch would be refused, and the touch wasted.
- asks for a removal with a passkey that stays. `newChange` names those that do, and refuses with
  `no-passkey-stays`, before the touch, when there is none. A passkey asked for by name that does not
  hand back its lock ID is believed there, as the browser holds the chain already. One that hands
  back another is refused.
- uses `loadChain` only for a chain from its own store or a lock it has just made. `join` and
  `loadChain` alone give an `OwnChain`, and `newPass`, `newChange` and `settle` take no other. A chain
  that `openChain` found sound may still be the control plane's.
- dates a pass a few minutes back, so that a machine does not refuse it when the browser's clock is
  fast.
- treats a chain that is missing or withheld, where it knew one, as an error, and never as no Lock.
- holds the machine, in the handshake, to the same key that it gave `checkMachine`.
- endorses only a key it knows by its own pin or by an endorsement it checked.
- delegates only for an opening the person started or confirms.
- names the whole current set as `existing` when it makes a passkey. An authenticator that holds one
  of the lock's passkeys would otherwise put the new one in its place, as they share a user ID.

## What the machine must still do

The library reads no file, keeps no memory and closes nothing. The machine:

- treats only a missing state file, or a state with Lock off, as having no lock. A file it cannot
  read or decode is an error, and admits nobody.
- never starts again from a lock ID that was turned off.
- keeps the signed First, its genesis and every signed Change with the state, for machines that were
  off or join later.
- writes the state and the chain atomically, with `fsync`, before it acts on them.
- builds its state again from that chain when it loads it, and compares. The state file alone
  carries no signature, and one flipped bit in it reads as Lock off.
- asks whether Lock is on before it asks for a pass.
- requires a pass that admits its browser now, checked with the clock, before it turns Lock on.
- ends live sessions whose pass no longer holds, after every Change and when a pass ends.
- checks an endorsement before it keeps it, and shows its own to any browser that asks.
- prints the fingerprint of its key on its own screen, for a person to compare with a browser's.
- uses each connection ID and permit once, and runs each operation's key once.
- takes the lock ID and the head from the owner's browser, over a channel the control plane cannot
  alter, wherever there is one. The first time Lock is turned on there is none: until then the
  control plane says who the owner's browser is.

## What Lock does not do

- The page that asks for a touch is served by the control plane. A touch on a page that lies can
  sign any statement, turning Lock off included: the passkey's own prompt does not show what is
  signed.
- A signed Change does not expire. It stays good for as long as the state it was made for is the
  machine's. So a machine that is behind can be handed a Change that was dropped elsewhere. It then
  stands on a branch, where the pass signed with that Change is good, and refuses the owner's chain.
- It does not protect a machine that has not started yet from a wrong lock ID. The control plane can
  turn Lock on, with a lock of its own, at a machine that has it off. The owner is then shut out of
  that machine until Lock is taken off at the machine itself.
- A browser that has never seen a lock can be told that there is none.
- A browser that has never seen a lock cannot tell an old part of its chain from all of it. Shown a
  chain that stops before a passkey was removed, it still believes that passkey. This takes the
  control plane and whoever holds the removed passkey together.
- The same two can take a machine that is behind onto a branch too: while it has not seen the Change
  that removed a passkey, it takes a new Change signed by that passkey.
- Keys a browser pinned before Lock was on came from the control plane. An endorsement passes a
  wrong pin on to other browsers.
- The old key of a machine that was removed, or given a new key, can stay endorsed without end. An
  endorsement ends with its pass, but a browser that still has the old key as its pin believes that
  key and signs a new endorsement for it, after a new epoch too. Browsers that know the newer key
  version refuse it. The others do so only once they drop the old pin.
- A machine that no browser with a pass has opened for 30 days has no endorsement that holds. A
  browser that never knew it cannot open it, until one that does has opened it once, or a person has
  compared its key's fingerprint at the machine. The fingerprint is 100 bits: all of it must match.
- Whoever takes a tab's key can open that one resource until the pass ends or the epoch changes,
  which can be 30 days. If it is a terminal, that is the whole machine.
- A browser with a pass can open every terminal and app on every machine of the lock. There is no
  way to cancel one browser's pass alone: a new epoch ends them all.
