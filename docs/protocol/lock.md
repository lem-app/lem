# Lock

With Lock on, a machine admits only browsers holding a pass that one of the owner's passkeys signed.
The passkey is a certificate authority and a pass its certificate for one browser's key. A machine
checks both against the passkeys in its own file, and the control plane's word admits nobody.

`internal/protocol/lock` is the machine's side and `web/dashboard/src/lock` the browser's, and
`protocol/lock-corpus-v1.json` holds both to these rules. `protocol/lock-messages-v1.json` does so for
the reports and the parts of a chain that go between the two. `internal/engine/gate` decides with it who
comes in to a machine.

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

First, Change and State have a second version, `lem-lock-first-v2`, `lem-lock-change-v2` and
`lem-lock-state-v2`, which also says [what the owner calls each passkey](#names). A Change of either
version stands in a Change with pass.

A passkey signs all but the State, which is what a machine keeps. The head of a state is the SHA-256
of `lem-lock-head-v1`, a zero byte and the state's encoding. As each state holds the head of the one
before, a head names its whole history.

The trusted set is `text` RP ID; `u8` count and that many `text` origins; `u8` count and that many
passkeys. A passkey is `bytes` credential ID, `i32` COSE algorithm, `bytes` public key, `u64` added
at, 16 bytes AAGUID and `u8` can be synced (0 or 1). In the second version each passkey goes on with
`u8` transports and `bytes` sealed name, and after the whole set, in a First before the Pass, comes
`hash` names key ID.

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

## Names

The owner names each passkey. The names are in the signed history, so every browser shows the same ones
and only a passkey of the lock can change them. They are sealed, because that history passes through
the control plane, to each machine and to every tab the owner opens.

One key seals the names of a lock: the names key, 32 random bytes, made by the browser that writes the
lock's first statement of the second version. The state holds its ID, the SHA-256 of
`lem-lock-names-key-id-v1`, a zero byte, the lock ID and the key.

A sealed name is empty, for a passkey without one, or 92 bytes: a random nonce of 12, then AES-256-GCM
under the names key of the name padded with zeros to 64 bytes, with its tag of 16. The associated data
is `lem-lock-passkey-label-v1`, a zero byte, the lock ID, `bytes` credential ID, `i32` algorithm and
`bytes` public key. So a sealed name opens beside its own passkey and no other. A Change that leaves a
name alone copies its 92 bytes.

A name is 1 to 64 bytes of UTF-8, with no control, direction or zero-width character and no `#`. It
has at least one character that shows, no space at either end and no two together, in any of the
characters that look like a space. The browser brings what is typed to Unicode form C first. **A
machine takes a sealed name unread**, for it must judge a Change the same whether it holds the names
key or not. Whoever opens one checks it then, and shows a name that breaks these rules as none.

Transports say how a browser may reach the passkey, as the browser that made it was told: 1 `usb`,
2 `nfc`, 4 `ble`, 8 `smart-card`, 16 `hybrid`, 32 `internal`, added up, and 0 for not known. The two
high bits are zero, so a new kind of transport needs a third version of the statements. Like the other
labels they are never decided on. A browser asks for a passkey with the transports that it was told itself
when it made it, and with none for any other: the passkey may be on another device there.

### The names key

Each machine of the lock keeps the key, and gives it only to a browser that unlocked:

- A `lock.request` with `names` asks for it. The control plane passes that on to an engine that knows it,
  and nothing hangs on it: left out, the browser shows no names and offers no rename.
- The `lock_report` then has `reads`, the newest version of Lock's statements the engine reads, whatever
  its lock is. While Lock is on it also has `names_key`, if the machine has the key: AES-256-GCM with a
  random nonce of 12 before it, under HKDF-SHA-256 of the operation secret with no salt and the info
  `lem-lock-names-wrap-v1`, a zero byte, `text` control plane origin, `text` machine ID, `u32` key version
  and `u32` the secret's epoch, and with the lock ID as associated data. With Lock on the machine gives
  that secret only for a pass.
- A `lock_take` with `names_key`, 32 bytes, brings it. The machine keeps the key whose ID its state has,
  whoever brings it, and says nothing of any other.
- When Lock goes off, by a Change or by `lem lock off`, the machine removes the key in the same write. From
  then on it gives its secret to whomever the control plane sends.

A browser takes a key only if its ID is the state's, and keeps it until sign-out under a key that nothing can
export. It keeps the key of a statement of its own before that statement leaves, since until a machine has it
there is no other copy. It hands the key to a machine:

- alone, after a report signed by that machine that it is on, at the head this browser holds. Never with
  `lock.start`: that is sealed to a secret from before, which the control plane may have been given.
- only if a person vouched for the machine in this browser: added it here, locked it from here or compared its
  key; or if this browser gave the lock its first name, and the machine was in the person's list, held
  to its key and under this lock, before the touch. That holds for this names key alone: not for that of a browser
  whose first name was taken instead. Any other machine is one that the control plane named, and could be its
  own.

The first statement of the second version goes only to a lock whose machines have each said that they read it,
one that is away included, but not one never heard that the control plane calls too old for Lock. An engine
from before names refuses it, stays behind, and lets nobody in until it is updated at the machine. Until all
have said so the browser makes no rename, and an added passkey, a removal, a new epoch and turning Lock off are
statements of the first version. A new lock has names from its First, and is started at no machine
that does not say that it reads them.

**The names can be lost for good**, and nothing else with them: where no machine and no browser has the key
any more. That is so when the browser that gave the first name signs out before a machine was given the
key, when the only machine that had it is gone, and when the control plane drops each hand-over until then.
The passkeys go on as before without names, and none can be given one. The format allows a remedy, a Change
with another names key ID, which no page offers yet.

What the names are not hidden from: a browser that had the names key and was shut out can read later
names, if it also comes by a later history. The history itself shows that a passkey has a name and
when that changed, never how long it is.

**[The first-key risk](#machines-a-browser-may-trust) is wider for names than for access.** A machine that the
control plane plants before the lock has its first name, or before the person turns Lock on, gets no pass and
no access to a real machine. But it does get the key to every passkey name of the lock, for the lock's life.

### The account's key

The dashboard can keep the names of machines and workspaces and the layout sealed under a key of the
account, which is wrapped for a machine under that machine's operation secret. With Lock on, a browser
that is unlocked wraps it only for a machine that is on this lock and that a person vouched for in that
browser, by the first of the two rules above. A machine added without Lock gets none. Through any other
machine on the lock a browser only reads: that machine's word is its own, and the key may be one that
somebody who is signed in without a passkey stored for it. Nothing is written under a key until a machine
that was vouched for has opened it.

That counts for one set of wraps, one lock ID and one epoch:

- After another browser added a wrap, a machine that was vouched for has to open that set too.
- While Lock is off the key is wrapped for any machine, so it is not kept for the next lock. Turning Lock on or
  off and a new epoch each give the machines new secrets. The first machine that was vouched for and answers
  then gets a new key, and nothing is written before it has. An older set that the control plane shows again
  names no lock that is in force.
- A lock is in force for this once a machine that was vouched for has signed, since the page opened, that it
  stands at that very state. What the browser kept from an earlier visit is not enough. So with Lock on and no
  such machine reached yet, a page reads the names and the layout and saves no change to them.
- A machine's answer counts for the lock that its secret was asked for under. One that comes once another is in
  force is not used, and the machine is asked again.
- Once a machine was removed, or says that it is not locked, nothing is written until the next key is stored.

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

The page chooses the end before the touch, and the signature covers it. In a browser the person trusts it
is 30 days. In any other it is when the sign-in ends, 12 hours at most. Such a pass is stored with the
session it was made in, and a page deletes it unused under any other. When a person stops trusting a
browser, its page deletes the pass it had. What a page deletes, no machine hears of: to a machine every
pass is good until its end.

The browser's key goes with the pass it keeps, ended or not, and the next pass is for the same key. Once that
pass is deleted the next is for a new one: after a sign-out, under another sign-in in a browser that is not
trusted, and once a browser is not trusted any more. First and the Changes hold passes too, which stay in the
history in the browser and on every machine. A new pass of 12 hours for a key that one of 30 days there names
would leave a browser that gets in for 30 days.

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

Once a state is of the second version, so is every Change after it, for one of the first would drop
every name. A Change may have another names key ID, for names begun again once nobody has the key to the
old ones: each passkey that stays then has no name, or a sealed name of other bytes than before. Whether
a name opens under the new key no machine can tell, and one that does not is shown as none. A machine
drops the old key in the same write. No page makes such a Change yet. A Change of the second version
leaves added at, AAGUID and can be synced as they were for each passkey that stays, so that a person has
something to hold a name against. It may follow a state of the first version, and that is how a lock made before there were
names gets them: what it signed before stays as it is, byte for byte, and so do its heads.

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
new epoch for such a Change by itself. Names, transports and order may change in the same epoch, and in
the first version every label may.

A new epoch, and so each removal, ends every pass but the one signed with it, and all that stands
under a pass: every delegation and every live session. Every other browser needs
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
passkeys, take a new epoch or turn Lock off, and add or alter nothing, names and version included. The last of those can only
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

A browser holds a machine to the first key it sees it with, and from then on refuses any other,
whatever signs for it. The machine then reads as changed, with the comparison beside it, and never as
offline, whatever the control plane says of it. Only a person changes that: by comparing the new key's fingerprint at the
machine (`lem lock status` prints it), or by removing the machine. The first key is the control plane's
word. One that lies at that moment has its own key held for the machine until a person compares it. Before
Lock is turned on, though, an answer under another key still counts as an answer: that the machine shows no
lock, and which statements it reads.

## Tabs

A resource in its own tab runs on its own origin and cannot reach the pass. It makes a P-256 key,
and the browser that holds the pass lets that key open one resource. The delegation is
`lem-lock-delegated-v1`, a zero byte, `bytes` the signed pass, `bytes` the tab's public key and
`bytes` a signature by the pass's browser key over:

`lem-lock-delegation-v1`, a zero byte, `text` control plane origin, `text` account ID, `text` machine
ID, `u32` key version, 32 bytes the machine's Ed25519 key, `hash` the pass's challenge, `text`
resource, `text` action, `bytes` the tab's public key.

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

A tab lets go of its delegation when the sign-in it was opened under is over, or when it is opened again
under another. That one may still be live, as closing the browser ends no sign-in. So the control
plane's answer to an open names the key that this same sign-in had at the tab's host until then, and the
tab keeps its delegation only where that is the key it holds. One whose pass is for 12 hours or less it
also lets go of when the browser has closed. It knows that by a cookie of its own with no end. No server
reads the cookie: the tab sends what is in it with each request it signs, and while the browser is not
trusted the control plane answers without it as if the tab were signed out.

## What the browser does

A browser that knows no lock:

1. opens the chain it is shown, by the lock ID the chain itself claims, and checks all of it,
2. checks that the chain's account is the one signed in,
3. asks for the touch, naming the chain's passkeys, so that a device offers none of another lock,
4. checks the signature against them, and
5. requires proof that the chain is the owner's: the passkey hands back a lock ID, and it is the
   chain's, or it hands back none and has signed this chain's First or one of its Changes.

Before the last step it stores, sends and trusts nothing. The control plane can make a lock of its
own and put the owner's real passkey in the set. The chain is then sound, and the owner's touch signs
a pass that is good for it. Two things tell it from the owner's lock:

- **The lock ID in the passkey.** WebAuthn lets an authenticator leave it out when it is asked for
  passkeys by name, and requires it when it is asked for any. One that is handed back always counts:
  if it is not the chain's, the answer is refused, whatever the passkey signed before.
- **What the passkey signed before.** A First and a Change contain the lock ID, and a browser asks for
  a signature on one only for a lock it has just made or already knows to be the owner's. The browser
  checks that signature again, under the key that signed the pass and with this page's own origin as
  the only one allowed. A credential ID alone proves nothing, as a lock can list the owner's under
  another key and put the right one in later. Another origin proves nothing, as a page on another host
  of the same domain can have the passkey sign anything. A pass proves nothing either, as it is what
  is being asked for here.

A passkey that shows neither, such as one that was added later and has signed no Change, is refused as
`unsaid`. The next press asks for any passkey, and that one has to hand its lock ID back.

The browser also:

- only ever makes the chain it keeps longer. Another lock takes its place only when this browser has just
  made that one, or a touch has just shown it to be the owner's, and the one that was left is never gone back to.
- holds a Change of its own as pending, and keeps its chain and any good pass from before, until a
  machine shows by a report it signed that the Change was taken. Until then it sends the same signed
  Change again and never signs a new one. This is no protection against a break-in. It is there so that
  one lost message does not leave an honest browser alone on a branch, where no machine takes its Changes.
- takes a Change for lost when the history went on with another in its place, and tells the person. It
  tells them too while a Change stays pending, and names the machines where a removal has not happened yet.
- gives a machine that is behind its chain the Changes the machine lacks before the pending one.
- brings its chain up to the machine's signed report before it asks for a pass because a machine
  required one. A pass for the old epoch would be refused, and the touch wasted.
- asks for a removal with a passkey that stays, and for an addition with one that is already there. It
  names those that may sign, and asks for no touch when there is none. A passkey asked for by name that
  does not hand back its lock ID is believed there, as the browser holds the chain already. One that hands
  back another is refused.
- starts a lock at a machine only under the key it holds that machine to, and at the newest head
  it knows. A Change that arrives meanwhile goes to the machine after the start.
- calls a machine locked, or not locked, only by that machine's signed report, except that one the control
  plane calls too old for Lock, and that was never heard, shows as not locked. One that is behind, on a fork
  or never heard may still trust a passkey that was removed, so it names that machine with the passkey until
  the machine has signed for the removal.
- reads the whole history of a machine that is on a fork, checks it as any other, and names each
  passkey that machine accepts, one that was added only there too. It takes nothing of that history
  into its own chain and sends that machine no Change.
- calls machines split only by that history: it opens, ends at the head the machine signed, and has
  another Change where this browser's chain has one. Anything less, a head it does not know included,
  is a machine that could not be checked, for the control plane can make one up.
- does not judge which side of a split is right, its own included. It shows the machines and passkeys
  of each, and a person removes the machines of the wrong one and adds them again.
- dates a pass five minutes back, so that a machine does not refuse it when the browser's clock is
  fast.
- never takes a chain that is missing or cannot be read, where it knew one, for no Lock. A new lock takes
  the place of one that was still on, as far as it knew, only where a machine has just signed that Lock is off
  there, and none that answers has a lock.
- tells the person what became of the lock since they last looked at it in this browser: a passkey
  added or removed, Lock off, another lock in its place. It keeps the head they saw, walks its own
  checked chain from there step by step, and moves that head past news only when they press. It leaves out
  what this browser signed itself, by the head of each Change it made and never by the browser key in a pass,
  which whoever signs chooses. It believes no date before that head was seen. A browser with nothing
  kept cannot tell old from new, and says how many passkeys there are.
- calls a passkey unknown to the password manager, which may then delete it on all of the person's devices,
  only where that cannot be wrong. One that was made and never signed for, as soon as the person gives it
  up. One that a Change removed, one whose lock a Change turned off, and one that something may be signed
  for, only once every machine has just said, by a report it signed, that it is at the newest state and that
  state has not got it, or that it is off. Every machine is each one the browser knows, each one in a list it
  has read since the page opened, and each one it noted beside a passkey it made, before that could be signed
  for, or before it gave that machine anything signed: a browser can lose its database, and the control plane
  can leave a machine out of the list. With a machine it gives anything to, it notes the key it holds it to,
  and an answer under another key does not count. Never because the wrong passkey answered, as whoever shows
  the lock chooses which one is asked about. Never while a lock other than the passkey's own may be on, of
  this account or another, or another account has a passkey noted here, as some systems then delete that
  one's passkey instead (WebKit bugs 302624 and 322267); and for the same reason not in a browser that may
  reach Apple's passwords. There the person deletes it, as the dialogs say. A passkey the person gave up is
  not signed for, and what a touch under way signs for it is given to nobody.
- has the password manager call the passkeys of a lock old, once a history it has checked ends with a Change
  that turned that lock off, and every machine that it knows or that is on the list has answered and
  is not under it. The request names the lock's ID, which is the user ID of its passkeys and of no other's,
  and deletes nothing. A machine's word alone is not enough, as `lem lock off` ends the lock on that machine
  only.
- names the whole current set as `existing` when it makes a passkey. An authenticator that holds one
  of the lock's passkeys would otherwise put the new one in its place, as they share a user ID.

## What the machine does

- With Lock on, it admits a browser of the owner's only by a pass that is good for its own state now, with a
  proof for this very connection, operation or request for the secret, and a guest only on a share the owner
  proved. It uses each connection ID and permit once, and runs each operation's key once.
- Once Lock is on, its state moves over the network only by a Change that a passkey of the current set signed,
  on exactly the head it has.
- It has no lock only where it never had one or its lock was turned off. A lock file that is lost or that it
  cannot read admits nobody.
- It never starts again from a lock ID that was turned off there, unless a browser adds the machine again with
  that lock.
- It keeps the signed First, its genesis and every signed Change, also once a Change has turned Lock off, for
  machines that were off or join later. `lem lock off` drops them.

## The engine

Lock is off until the owner turns it on, and then the engine asks nothing of a browser and writes no
file for it. `internal/engine/gate` is the one place that decides. It judges each connection, each
operation and each request for the operation secret, after the permit and never instead of it.

### What a browser shows

A browser that knows of Lock sends `lock` with a connection's answer, with an operation and with a
request for the secret: one zero byte (`AA`) when it has no pass, and otherwise, sealed to the
machine's lock key:

| Bytes | Field                                          |
| ----- | ---------------------------------------------- |
| 1     | kind, 1                                        |
| 32    | the head the browser holds                     |
| 64    | its signature for this connection or request   |
| rest  | the signed statement that is or holds its pass |

A tab on a resource's own origin shows, with a connection's answer only:

| Bytes | Field                              |
| ----- | ---------------------------------- |
| 1     | kind, 2                            |
| 64    | the tab's signature                |
| rest  | what the pass's browser signed for |

It names no head, for it holds no lock: the machine judges it against the state as it is. The session
ends as one of the browser with the pass does.

A refusal that Lock made has a code in `lock`, only for a browser that sent one. Codes are signed by
nobody: they are hints of what to do next, and the browser believes only a signed report.

A new epoch, so a removed passkey too, ends the sessions of every browser with `pass_required`. The
report comes before the touch, because the pass must name the epoch as it is now: a browser that
signed first would need a second touch.

| Code             | The browser                                                        |
| ---------------- | ------------------------------------------------------------------ |
| `pass_required`  | needs a pass. Asks for the report, then for one touch              |
| `pass_ended`     | needs a new pass: its own is over                                  |
| `machine_behind` | holds a state the machine has not seen: hands over the Changes     |
| `browser_behind` | holds an earlier state: asks for the Changes                       |
| `clock`          | and the machine disagree on the time                               |
| `ask_again`      | sealed to a key from before: asks for the report, then tries again |
| `unreadable`     | can do nothing: the machine is removed and added again              |
| `unwritable`     | waits: the machine's disk is full or fails. It tries again         |

### Shares

A share the control plane invented before Lock was on looks like any other, so none is carried over.
A share belongs to the lock ID and the epoch: turning Lock on and a new epoch, which every removal of
a passkey brings, end every one, live sessions included. An added passkey ends none, and turning Lock off neither ends
one nor brings one back. A guest is refused without a code.

While Lock is on, a share also ends at the time the owner proved, by the machine's own clock, which is
looked at once a minute. The control plane's clock can end it sooner, and never later. That end is the
one in the report. Given again with an earlier end, a share is shortened there before the machine's list
of shares changes, and with a later one after it, so that if a write fails between the two the earlier
end holds.

A share that ended is not given again. The machine writes down each revocation it is told of, for a
share it never had too, and refuses a later `share.grant` with that ID. It refuses one as well for a
share it let somebody in on that is no longer in its list, whatever took it off. It looks in the write
that would add or renew the share, so a revocation that comes while a grant runs counts too. So a grant
the control plane held back brings back no share the machine had, once the report is without it.

The machine keeps these for a day by its own clock, from the last revocation, and a grant can be run for
10 minutes and 30 seconds. It keeps 8192 of them. The control plane can name IDs that nobody ever had, and
one revocation that does not fit makes a new secret: that opens no grant sealed before, and ends the
owner's sessions, but not the shares in force. A new epoch or lock starts afresh, and its secret opens no
earlier grant either.

A guest carries no pass. For its term a share admits whoever the control plane names as its guest.

The owner's browser gives a share by a `share.grant` of its own, sealed and proven as every operation
is. The machine takes it so only while Lock is on. With Lock off a share comes from the control plane,
which asks for a fresh sign-in first. `shares` in the report lists every share the machine holds, with
Lock on or off, and `ended` marks those it lets nobody in on. The control plane's own record decides
nothing here: a share it shows as an invitation, or not at all, may be letting its guest in. The owner looks through them, and proves
again each they keep: the same `share.grant`, with the share's own ID, grantee, resource, role and end.

The grantee there is a user ID; whose it is, the control plane says. The end is the one the machine
holds. For a share from before Lock the control plane chose that end and measured the longest there may
be on its own clock, so it can be years away. The browser shows the end and, by its own clock, proves
none past the role's longest.

The control plane's own `share.grant` changes nothing while Lock is on. It succeeds only when it
names a share the owner has proven, with the same grantee, resource and role, so that the control
plane can record it as active. For a new share, then, the browser asks for the confirmation, is told
`machine_locked`, proves the share to the machine and asks again within two minutes. The control
plane revokes a share that is not recorded soon after that, and the machine then refuses that invitation
for a day: the owner invites the person again. For a held app share the browser proves a `share.grant`
with `repin`, and that is all. The end in it must be the very one the machine holds, which the report
gives and the control plane's own record may not.

### Access between your machines

No control plane or engine offers this yet.

A machine may be given access to a service on another of the owner's machines. Both ends write it down:
the one with the service whom it lets in, by that machine's key, and the other which machine it trusts
for the service. Both records come from operations sealed to the machine. With Lock on they are the owner's
alone. With Lock off the control plane can get the machine's secret and make them itself.

Access may also be for all [the machines in your network](#the-machines-in-your-network). That record names no
machine. The one with the service looks up whoever asks in its own list, at each use, and holds it to the key and
key version that the list has. The machine that asks may likewise hold the other one by ID alone, and then trusts
the key that its own list has. A machine with no list lets nobody in on such a record. When the list changes, a
connection ends unless its machine is in the new one under the same key and version. Access for one machine by its
key does not depend on the list.

Under Lock either record counts as a share does: under the lock and epoch it was proven in, and until the
end the owner proved, by the machine's own clock. Turning Lock on and a new epoch end them all, and the
owner proves again each they keep. No renewal does that unasked.

Something taken away is not remembered by its ID, as a share is. Each machine has an access revision
instead, 16 random bytes in memory alone, which it replaces whenever something is taken away, altered or
has ended, for an ID taken away that it never had too. An end counts by the control plane's time and, with
Lock on, by the machine's own clock too. An operation that gives or renews access names the
revision its maker saw, and the machine compares it in the write to its list. So what the control plane
held back until after that does nothing.

Deleting a service takes every machine's access to it away in the same write.

The record is written before its entry in `lock.json`, and is taken away before it. An entry with no
record lets nobody in; the next write of the file drops it. Until then no grant is given under its ID, and
no record of another machine's service is made under it before the entry has ended.

The report has both lists for a browser that asks for them, each row whole but for its names, which are
sealed as a machine's other names are.

### The machines in your network

No release offers this yet: a control session of version 17 has to be offered first. The dashboard shows none of it
until a machine's signed report has `roster_seq`.

The owner's list of the machines in their network is a statement that a passkey signs, a roster. It opens
nothing by itself and changes nothing about who may sign.

| Statement | Tag                 | Fields after the tag                                                                              |
| --------- | ------------------- | ------------------------------------------------------------------------------------------------- |
| Roster    | `lem-net-roster-v1` | lock ID, `text` account ID, `hash` epoch, `u32` sequence, `u8` count and that many machines        |

A machine is `text` machine ID, `u32` key version, `text` the key's algorithm and `hash` its ID, the RFC 7638
thumbprint. There are 0 to 128, in ascending order of machine ID and no ID twice: with none the last machine is taken
out. The algorithm is 1 to 32
characters of `A-Z a-z 0-9 -`. One that the engine does not implement is no reason to refuse the roster: that
machine alone cannot be verified there. The head of a roster is the SHA-256 of `lem-net-roster-head-v1`, a zero
byte and the statement. The cases are in `rosters` in the corpus.

A machine takes a roster, whoever brings it, when:

- Lock is on there and the machine has its chain,
- the lock ID, the account and the epoch are its state's,
- a passkey of the current set signed it, by the rules of [an assertion](#a-passkeys-assertion), and
- its sequence is higher than that of the one it holds.

The clock has no part in it. The same statement again changes nothing, whichever passkey signed it, unless the
one held has lapsed (below). Another with the same sequence is refused as `fork`, and the machine keeps its own.
Each roster is whole, so a machine that was away takes the newest without those between.

**The sequence belongs to the epoch.** It starts at 1 and only rises. Whoever holds a passkey of the set can sign
the highest there is, and no roster can follow that one. The passkey's removal takes a new epoch, and the
machine drops its roster, sequence included, in the write that ends the shares. Turning Lock off drops it too. A
roster of another epoch is refused, so nothing older comes back, and one for a new epoch is refused until the
machine has the Change that made it.

A Change can take away the origin a roster was signed at and keep the epoch. The roster then counts for
nothing and names no machine, as a pass from there opens nothing, but its sequence still counts. It has lapsed.
The same statement signed again, by a passkey and at an origin that are good now, takes its place and mends it.

A `lock_take` with `roster` brings one. It is taken after the Changes, and not looked at where they were
refused. `refused` in the report says what happened to the Changes alone. `roster_refused` says why the roster was
not taken: `fork`, `refused`, `gap` where the machine has no chain, or `unreadable` or `unwritable`. So a good
Change is taken with a roster that is not, and with neither member both were taken. On a session below version 17
the whole take is refused, its Changes too: a browser that brings a roster there broke the protocol.

A `lock.request` with `roster` says which one the browser holds. The report then has `roster_seq` and
`roster_head`, 0 and no head for none, and the signed roster itself in its last part where the browser's head is
another. It has neither where the machine cannot read its lock.

From control version 17 a roster also comes from [the control plane's copy](#the-control-planes-copy) as
`lock.roster`, to a machine that was off when it was made. The machine checks it as it checks a browser's, before
it reads the next message. So the control plane can hold a roster back, and can do nothing else to one: it cannot
make, change or reorder it. The owner sees what was held back in the report, which the machine signs and which has
the number and head of the roster it goes by. That none came tells the machine nothing.

**The browser** signs each list whole, with one touch, after it asked every machine that is there for a newer one: made
from an older list it would undo what another browser signed. The touch signs what is on the screen, and is not asked
for where a newer list has come since. A machine that is in the list keeps the key it has there. Which of two keys is
the newer is the control plane's word, so a touch for something else never changes one. Another key gets in where the
machine is switched off, with one touch, and on again, and then only one that a person vouched for in that browser. So
no machine is in a list because the control plane named it. It keeps the newest list of the epoch, takes a newer one
from any machine's report, and brings it, sealed, to each machine whose report shows an older one. It never gives a
list to the control plane. The page names each machine that has not signed for the number and head of the newest list,
those it never met too, but for one that a signed list left out and that is gone from the account. The control plane
can use that to hide a machine that was switched off and from which it keeps the change: it has to leave the machine
out of the account's list too, and the page names it again once it is back there. The control plane can leave `roster`
out of the question, so a report without `roster_seq` never says that a machine has no list: what it signed for last
stands. A machine that took another list under the same number is named too, and the owner's next touch signs the
number after it.

Lock on is no reason to go on giving access to a machine that is gone. A browser renews access unasked only in its own
signed-in, trusted and unlocked state, and by the machine's signed report. Access for all the machines in the network is
renewed where that report shows the newest list this browser knows, unless a machine removed in this browser is still in
it. Access for one machine is renewed unless this browser removed that machine, a list dropped it, its key is another
than the one held here, or the control plane says that it is gone. It takes away what names a machine that was removed
in it, by the signed report too. Access that Lock ended comes back on the owner's press alone, and that press takes away
for good only what the owner chose not to keep.

Access for all the machines lets in those that the list names at the time, so one touch on a list also opens what is open
to all of them. The page shows what that is before the touch, by each machine's report asked for then, and names a
machine that did not answer. A browser that may renew access then tells each machine of the list about the service, by
the other machine's ID alone, one that joined later too. A machine that no list names is told nothing. When either of the two
leaves the list, the browser takes away what the other half was, and the local port with it. A machine that comes back is
told again, without the port. None of this is needed to end the access: the machine that gives it does that by the list.

**With Lock off** nobody signs the list. The control plane sends the account's machines in `network.roster`, each
with its key ID, and the machine goes by that as it goes by the control plane's word for everything else then. It
holds the list in memory, over control sessions, until another comes. It drops it in the moment that Lock is on,
and takes none while Lock is on, while it waits for the lock it was added with, or with a lock it cannot read.

### The report

`lock.request` holds a one-time P-256 key, the last sequence number the browser holds as `u32`, and
optionally a `lock_take`, which is Changes for the machine, sealed to its lock key. The permit binds
the request's bytes. The answer is a `lock_report` sealed to the one-time key and signed by the
machine key over the request and the sealed bytes. It holds the lock key and, once there was a
lock, its ID, head, sequence number and the Changes the browser lacks, in as many parts as they
take (`more`).

A Change counts by the passkey that signed it, so whoever hands one over needs no pass. One the
machine has is passed over. `refused` says why none was taken: `fork` when the machine took another
Change for the same state, `gap` when one before is missing or a joining machine has not reached its
head, `refused` when it does not verify, `ended` when they are of a lock that was turned off here,
`unreadable`, and `unwritable` when its disk did not take them.

A machine that cannot read its lock never reports `off`. It reports `unreadable` when the file is
damaged, and `unwritable` when its disk or memory fails and it has not read the lock before.

The shares, and the lists of access between machines, come once the browser has the whole chain. A part that brings some of the chain may leave
them to the next; one that brings none never says `more`. What does not fit there
is cut, `shares_cut` and its like for the other lists say so, and what lets somebody in comes first. A part
with `more` therefore says nothing of the shares; only in the last does a missing `shares` mean that the
machine could not read them.

Nothing in the report is secret from the control plane, which can ask with a permit and a key of its own. The
passkeys' names and the [names key](#the-names-key) are in it only as sealed.
What the report is worth is that the control plane cannot make one.

### A machine that was off when Lock was turned on

Any browser with a live pass starts the lock there, in two steps:

1. It hands the chain over in a `lock_take` with `first` and `genesis`, and more of them for a long
   chain. The machine has Lock off, verifies what it is given from the lock ID up, and keeps it in
   memory, for 10 minutes from the last part. That is an offer and decides nothing: the machine reports
   `off` and lets in whom it did. `refused` is `ended` for a lock that was turned off there, by a
   Change or by `lem lock off`.
2. It sends `lock.start`, whose proof names the head of that chain. The machine checks the chain, then
   the pass and the proof against the state at that head with its clock, and writes all of it at once.

So the machine is off, or on at the head the browser signed for. Whoever holds back a part of the chain
holds back the start: there is no moment at which a passkey is good there that the chain has removed.
Without a chain up to that very head the answer is `machine_behind`, and the same request may be sent
again after the hand-over.

A machine keeps the chain of a lock that was turned off, and a Change says by the head it was made for
whether it goes on from that chain or from the offer.

### A machine added while Lock is on

A browser that knows no lock asks the account's machines before it adds one, unless it never knew one and the
control plane offers no Lock. One that has a lock settles it, and that there is none takes the word of each on
the list. Until it is settled the browser adds nothing, unless the person says to add the machine without Lock.
One that is offline, that the control plane calls too old for Lock, or that answers under another key than the
browser holds it to, has said nothing. Where the browser knew a lock and lost what it kept of it, no machine's word
settles that there is none.

The browser that adds a machine names the lock's ID and head in its sealed reply, in `enrol.lock`, and
only if it checked the chain itself. The machine writes both down before it is enrolled. From its
first moment it lets nobody in, with the code `machine_behind`, until it holds the chain up to that head: a
control plane that brings a chain cut short could otherwise have it trust a passkey that was
removed. Its report says `joining`, with that ID and head and nothing of a chain. The control
plane's [copy](#the-control-planes-copy) brings the chain, or any browser of the owner's that asks it: `first`
and `genesis` with the first Changes, and the rest in as many parts as they take. A page whose
hand-over failed does not ask again by itself. An engine from before Lock does not read a reply that names a
lock, and is not added.

A lock may have two true histories, where two browsers changed it at once. The machine writes nothing
down before the chain holds the head it was added with, which need not be the last. It answers `gap` to
each part until then, and keeps the parts in memory only, for 10 minutes from the last one. A part with
`first` starts over. So a history without that head changes nothing, and the next browser's is taken. A
browser sends none that lacks it.

This is also the way back for a machine whose lock was turned off with `lem lock off`: that lock's ID does
not start there again at anybody's word over the network, so the owner removes the machine and adds it
again from a browser that has Lock. When a removed machine still has Lock on, or a lock that cannot
be read, the installer says before it connects the machine again that Lock will be off unless a browser
that has Lock adds it, and takes an empty answer for no.

### The seal

The lock key is a P-256 key made from the operation secret (HKDF, `lem-lock-key-v1`), so a new
secret makes a new one. The box is the one the secret's own reply uses, with a name of its own for
each use. It keeps the passkeys, passes and Changes from a relay and its logs. It does not keep them
from a control plane that asks for a report under a permit it minted for a key of its own, and
nothing is admitted on its strength.

### Turning it on, and ending sessions

`lock.start` is an operation. Its `lock` holds a pass that is good at the head it names, with a proof
against that state, so a machine never locks behind a pass that does not work or that nobody there
holds the key of. The browser that has just made the lock shows the signed First as its pass, and then
the First is the whole chain and nothing has to be handed over.

The answer is sealed under the secret from before. When it is lost, the same request opens no more and
gets `ask_again`: the signed report is the answer then. `on`, with this lock ID and a chain that holds
this head, means that it was taken.

A machine with Lock off believes the control plane about who its owner is, so whoever runs the
control plane can turn Lock on there with a passkey of their own, and shut the owner out. That is no
more than they can do already to a machine without Lock, and it is not asked about at the machine,
where the owner who turns Lock on is usually not. It is shown there instead: the engine's log and
`lem lock status` say when Lock came on, by the machine's own clock, and with which passkey, and
`lem lock off` turns it off with no network.

Both also say which passkeys were added and removed since, and that Lock was turned off, each with
the passkey that signed it. `lem lock status` shows the last five. The date beside one is what its signer
wrote; the log has the machine's own.

A running engine tells the owner's phone as well, by the push notifications the owner turned on there
for the Agent view, and whether the Agent view is on now or not. Without one turned on there is no push.

| The machine took              | The notification                  |
| ----------------------------- | --------------------------------- |
| a `lock.start`                | "Lock was turned on"              |
| a passkey added               | "A passkey was added to Lock"     |
| a passkey removed             | "A passkey was removed from Lock" |
| a Change that turns Lock off  | "Lock was turned off"             |

- It goes from the machine to the push service, sealed to the phone. The control plane is told nothing
  of it, and no answer to a browser says that it was sent. The push service learns that this phone was
  sent a message, and when. The message has the size and headers of an agent's.
- It names no passkey, person or machine. Several passkeys added or removed at once, by one Change or
  more, are counted: "2 passkeys were added to Lock". A tap opens Lock in Settings.
- A Change the machine had, one it refuses, and what was in the lock a machine was added with send none.
- Each machine sends its own. Those for one change have one `tag`, a hash of the kind and the head, for
  the browser to show them as one.
- The first three of a kind in an hour go out at once. What comes after waits until the limit allows,
  and goes out as one, with its count.
- One the push service does not take is sent again after 5 minutes, then 30 minutes, 2 hours and 12
  hours. What has not reached every one of the owner's phones when the engine stops is told to all of
  them again at its next start, at three starts in all.
- `lem lock off`, at the machine, sends none.

`lem lock status` gives each passkey's name, where the machine has the names key, and its code. The code is a
hash of `lem-lock-passkey-name-v1`, a zero byte, `bytes` the credential
ID, `u32` the algorithm and `bytes` the public key: the first 100 bits, in base32, as in a machine
key's fingerprint. A lock ID and a head are shown by their own first 100 bits. The dashboard shows
the same (`protocol/lock-names-v1.json`).

Turning Lock on and a new epoch, which every removal of a passkey brings, each make a new operation
secret, and end every session from before. Turning Lock off makes a new secret too, so that nobody who
asks for it then can open what was sealed while Lock was on, except on a machine still waiting for its
lock: that one made its secret as it began to wait, and gave it to nobody. A session also ends when its
pass does, by the machine's own clock, which is looked at once a minute. An added passkey ends nothing.
Turning Lock off ends nothing and keeps the chain, for the owner's other machines.

### On disk

| File             | Holds                                                                                               |
| ---------------- | --------------------------------------------------------------------------------------------------- |
| `lock.json`      | the lock ID, First, Changes, head and when it came on; every lock ID turned off; the least epoch of the secret; the lock a machine was added with; the shares and the access between machines in force, and for a day the shares that ended; the names key; the signed list of the machines in the network |
| `lock.exists`    | nothing: it is there once `lock.json` was, so that a file gone missing admits nobody                |
| `lock-used.json` | the key of each operation that ran, until 30 seconds past its end, and the latest end it has forgotten |
| `lock-told.json` | the lock ID and the head up to which the owner was told what changed. How far each start since then told it, three at most. Without it, the news begins with the next Change |

`lock.json` is in format 3 while it holds a list of the machines in the network. Otherwise it is in format 2
from the first statement with names on, and in format 1 before. An engine from before either reads only the
formats it knows, so a machine that has no such list, or a lock without names, can still go back to one.

`lock.json` and `lock-used.json` hold a SHA-256 of their content and are written whole, with `fsync`, before
anything acts on them. The state is made anew from the passkeys' signatures each time `lock.json` is read.
The new secret's epoch is written with the Change that calls for it, so a crash before the secret is
replaced is made good at the next start. When `lock-used.json` is lost the machine makes a new
secret, which opens none of the operations sealed before.

`lem lock status` reads the file and changes nothing. It lists the machines in the network by ID and by the
first 100 bits of the key's ID, with the passkey that signed the list, and gives this machine's own key ID to
compare. The machine key it also shows is a hash of another kind. `lem lock off` asks at a terminal, turns Lock off for
this machine alone, drops the chain and makes a new secret. Its lock ID does not start there again, unless the
machine is added again with that lock.
`lem uninstall` leaves the files with the rest of the state, and `--purge-state` sets all of it
aside. A machine it removes from the account is removed as from the dashboard: the control plane drops
its wraps, no other machine's lock changes, and its own files stay as they were. Once `lock.json` exists
the installer goes back to no engine that cannot read it.

## The control plane's copy

From control version 16 the control plane keeps the First, its genesis and the signed Changes of a lock, so that a
machine that was off gets a Change it missed as it connects, with no browser open. They travel in `lock.place`,
`lock.ask` and `lock.changes` ([messages](messages.md)). With an engine below that version nothing of this happens.

- **Only the owner's machines hand it anything or get anything of it**, each on the connection it keeps to the
  control plane. A browser, a guest and another account do neither.
- **It keeps what verifies**, by the code a machine checks with: what follows the newest state it has, for that
  account and RP ID. There is one history for a lock. Of two branches it keeps the one that reached it first,
  sends a machine on the other nothing, and repairs nothing.
- **From version 17 it keeps the newest [roster](#the-machines-in-your-network) of a lock**, one and not those
  before it, after the check a machine makes. The machine says in `lock.place` which roster it goes by. One with an
  older roster, or none, is sent the newest after the Changes it lacks. One with a newer roster is asked for it in
  `lock.ask`. The roster goes with its epoch, and with the lock. One that has lapsed is sent to nobody. An engine
  that names no roster in `lock.place` is sent none and asked for none.
- **It compares heads.** A machine is sent what follows its own before the control plane counts it as online. A
  machine that has not said where it stands within 5 seconds is online without.
- **It decides nothing.** What it sends counts by the signatures in it, at the machine.
- **It is bounded**: 4 MiB for one lock. The machines keep what is past that, and browsers bring it. The parts of
  one account are checked one after another. One that has waited 3 seconds for the others is dropped.

**What a machine does:**

- It sends `lock.place` as its first message, and again after every change of where it stands. That includes every
  turn-off: `off` after a Change that turns Lock off, and `none` after `lem lock off`, which drops the chain and is
  seen at the next ping of the session. The copy is not deleted without it. With a `lock.json` that it cannot read
  or write it says `unknown`, never `none`.
- It answers `lock.ask` from its own chain alone, with Changes it has taken, and only where that chain has the head
  the copy ends at. Otherwise it sends nothing. An answer is one `lock.changes` of at most 64 Changes and 128 KiB
  as sent. It holds as many as fit, and the control plane asks for the rest. One that is larger ends the session, so
  a machine that packs by count alone would be asked the same as it reconnects and never stay online.
- It hands over the roster it has taken when a `lock.ask` names an older one or none, and never one it refused or
  one that has lapsed.
- It takes a `lock.changes` only for the lock it is on or was added with, by `lock_id`. With Lock off or no lock
  it takes nothing and keeps nothing: unlike a browser's, such a message never begins a lock on offer.
- A machine that joins starts only from a chain that has the head it was added with. It holds the parts before
  that in memory.
- It takes them where it reads the control channel, before it reads the next message, so that a removal is in
  force before the first connection that is arranged after it.
- That none came tells it nothing. It never reports that it is up to date by it.

**What the control plane can read there**, which is all of each statement and of the assertion that signs it:

- the lock ID, the account ID, the RP ID and the origins; for each state its number, its epoch, the head before it,
  whether Lock is on, and the ID of the names key, a hash that shows when that key changed;
- each passkey's credential ID, public key and algorithm, its AAGUID, which names the password manager or the model
  of the key, whether it can be synced, its transports, and when it was added;
- for each signature, the passkey that made it, the origin it was made at and whatever else the browser wrote
  beside that, and the authenticator's data: that the person was present and verified, whether the passkey can be
  synced and is backed up, its count of signatures, and what extensions answered;
- of each pass that came with a statement, the browser's public key, and when the pass starts and ends;
- the genesis: a public key that was used once, and its signature;
- of the roster, its number and its machines, each with its ID, key version and key ID: which of the account's
  machines, all of which the control plane knows already, the owner put in their network.

Beside the copy it keeps, for each machine, the lock it is on and the number of the last statement it is known to
have, so whoever has the database or a backup can see which machine may still accept a removed passkey.

**What it cannot read:** a passkey's name, which is [sealed](#names) and shows only that there is one and when it
changed. The names key and the machines' secrets are not in the copy, nor is any private key, and nothing in it
admits anybody.

**When it is deleted:** once no machine is known to be on the lock. A machine is no longer on it when it says that
its lock is off, that it has none or that it is on another, or when the owner removes it. One that says `unknown`
still counts. The rows then go from the database. What they held can stay in the free space of the database file
until it is written over, and in a backup until that expires.

## What Lock does not do

- It does not keep a control plane from turning it on at a machine where it is off, with a passkey
  that is not the owner's. `lem lock off` at the machine undoes it.
- The page that asks for a touch is served by the control plane. A touch on a page that lies can
  sign any statement, turning Lock off included: the passkey's own prompt does not show what is
  signed.
- A signed Change does not expire. It stays good for as long as the state it was made for is the
  machine's. So a machine that is behind can be handed a Change that was dropped elsewhere. It then
  stands on a branch, where the pass signed with that Change is good, and refuses the owner's chain.
- It does not protect a machine that has not started yet from a wrong lock ID. The control plane can
  turn Lock on, with a lock of its own, at a machine that has it off. The owner is then shut out of
  that machine until Lock is turned off at the machine itself.
- A `lock.start` is good for up to 10 minutes and 30 seconds. The control plane can hold one back that
  long, and the machine then starts at a head that may be behind by then, like any machine that missed a
  Change.
- The control plane together with whoever holds a removed passkey can start the lock at an old head, or
  on a branch of it, at a machine that has Lock off. That lets nobody in whom the control plane could
  not let in there already, and the machine's report shows that it is behind or on a fork.
- `lem lock off` does not keep it off: the control plane can turn Lock on again with another lock.
- Lock cannot keep someone with a pass from silencing the push: a pass opens a terminal, and from there they
  can delete the phone's address or stop the engine. What they cannot erase is the signed history,
  which the owner's other browsers show.
- Lem asks the push service to keep each push for 24 hours for a phone that is off. "A session needs you"
  can so arrive up to a day late. Apple limits how many it keeps for such a phone, and for its own push
  notifications says that it keeps one for each app, usually the latest; it does not say whether that
  holds for web push. A push for the lock may therefore be replaced by a later "A session needs you" and
  never seen. `lem lock status` shows the last changes regardless, and
  Settings the passkeys that the lock has now.
- A start counts as one of a change's three tellings even when nothing could be sent, so three restarts
  during an outage just after a change use them up and the phone is not told; the log and
  `lem lock status` still show it.
- A machine learns of a Change from whoever brings it: a browser, and on control version 16 [the control plane's
  copy](#the-control-planes-copy). The control plane can keep the removal of a passkey from a machine for as
  long as it holds back what they bring, and until then that machine admits the removed passkey. A machine
  cannot tell a Change that is held back from one that was never made.
- Who holds a passkey of the lock can fill that copy. A machine that was off then waits for a browser to bring
  what came after, the removal of that passkey included.
- An older copy of `lock.json`, put back from a backup, is a good lock. A passkey removed since is in
  it again, until somebody brings the Changes after it.
- It does not undo what was done at the machine before it came on: a program left running, a key
  added to `authorized_keys`.
- An engine from before Lock knows nothing of it and admits any browser. The installer does not go
  back to one while there is a lock, but an older release's own installer does not know that rule.
- A browser that has never seen a lock can be told that there is none.
- The list of a person's machines is the control plane's word. It can leave a locked machine off the list it
  shows a browser that never knew the lock, and that browser then adds a machine without asking.
- A browser learns of a Change from the machines that have it. If such a machine is off, or its answer is
  held up on the way, the notice comes later. Until then the browser opens no machine whose passkeys
  changed, except in a tab of a resource's own, which shows no head. A machine whose Lock was turned off
  admits as it does without Lock, so that notice can come late with no other sign.
- Of two Changes signed on the same state and brought to different machines, a browser follows the one it
  hears first and can never follow the other. It shows a machine that took the other as split, with the
  passkeys that open it, and not as news.
- A page that lies can leave the notice out, and a tab of a resource's own shows none. Whoever sits at a
  browser can dismiss it there, and in no other. A page asks each machine that has the lock when it is
  loaded, and again when it reads the list of machines and that one was not heard for an hour.
- A browser that has never seen a lock cannot tell an old part of its chain from all of it. Shown a
  chain that stops before a passkey was removed, it still believes that passkey. This takes the
  control plane and whoever holds the removed passkey together.
- The same two can take a machine that is behind onto a branch too: while it has not seen the Change
  that removed a passkey, it takes a new Change signed by that passkey.
- An app page served on the dashboard's own host, or below it, could ask for a touch of its own. The
  control plane offers no Lock where resource frames are served there. That is what an honest control
  plane's code does. It binds a compromised one to nothing.
- A share admits whoever the control plane names as its guest, until the end the owner proved. To end
  it sooner is a message that the control plane has to deliver, and it can keep it back. A new epoch
  ends every share for certain, on each machine that has the Change.
- The control plane can hold back the owner's `share.grant` itself. When it also keeps back the
  revocation, a share the machine never had can start after a report without it, and one that a new
  epoch ended can start again. That can happen for as long as the grant can be run: 10 minutes and 30
  seconds at most, and longer by as much as the browser's clock is ahead.
- A share given again with an earlier end can get a later one back in the same way, from a grant the
  owner made before.
- A grant from a browser whose clock is about a day ahead or more can outlast the day for which the
  machine keeps a revocation.
- The first key a browser sees a machine with is the control plane's word. One that lies then can show a
  machine of its own as locked, until a person compares the fingerprint. It is 100 bits: all of it must
  match.
- Whoever takes a tab's key can open that one resource until the pass ends or the epoch changes, which
  can be 30 days. If it is a terminal, that is the whole machine. Where the browser is not trusted, the
  control plane arranges a connection only for who has the tab's cookie too, which goes when the browser
  closes; the machine does not ask for it.
- A pass in a browser that is not trusted stays on its disk when the browser closes, until a page of the
  dashboard is opened there again. Whoever copies the browser's files before that, or runs code in it, can
  use it to its end, 12 hours after the touch at most.
- When a person stops trusting a browser, the control plane ends the tabs that sign-in had opened. A tab
  deletes its delegation once a page of it hears of that. Until then the one it got on a pass of 30 days
  stays on the disk, and the machine takes it to the pass's end from whoever copies the browser's files
  or runs code in it, wherever the control plane still arranges a connection.
- A browser with a pass can open every terminal and app on every machine of the lock. There is no
  way to cancel one browser's pass alone: a new epoch ends them all.
