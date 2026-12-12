# ADR-0017: A connection survives a network change (ICE restart)

- **Status:** The change to ADR-0002 note N.12 is **accepted, 2026-12-10**, on these conditions: a
  new signalling socket may take a connection back only for the same user, the same sign-in
  session and the same tab key, with every permission re-checked at that moment, and the
  encryption identity on both ends unchanged. The rest of this ADR is the implementer's design
  (2026-12-09, revised after the spike of §9 on 2026-12-10), with the known limits of §8. The
  protocol, control plane and engine are built (PR #307), the dashboard and frame too
  (2026-12-12, branch `feat/ice-restart-browser`; §8, "The browser half"). The engine's half is
  not in v0.1.10: until the next engine release every restart is refused and falls back.
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0016 direct-only connections;
  0017 is the next free number.
- **Changes:** ADR-0002 notes L32 / N.12 ("a connection is never re-adopted by a new socket") and
  the CP's `MaxSDPPerCID = 1` ("there is no ICE restart in the contract"); ADR-0003 §5 (frame
  messages); the control channel gains version 5.
- **Depends on:** ADR-0002 §8.1, §8.3, §9, §10; ADR-0003 §5; ADR-0006 §3.6, Appendix C.7;
  ADR-0010 §6.4; ADR-0014 §5.2; ADR-0016 (direct only, when built).

## 1. Context

When the browser's network changes (Wi-Fi to mobile, a VPN, a laptop waking, NAT rebinding) the
browser closes its sockets, so the signaling WebSocket dies, and the ICE path to the engine dies.
Today the control plane forgets every connection whose signaling socket closed (`browserGone`),
the engine keeps it until its lease ends (≤ 300 s), and the dashboard makes a **new connection**
once signaling and the machine are back (`connection.ts` step 9): a new certificate, a new permit,
one of the 3 reconnects per 5 minutes, and a new SCTP association. The terminal process survives
(tmux), but keystrokes typed in the gap, output in flight, and every open app stream are lost.
BitBang (upstream) does the same ("soft reconnect": a fresh request; it withdrew its
`ice_restart`).

An ICE restart replaces only the ICE path. The DTLS association, its keys and the SCTP association
with its data channels and streams stay: bytes queued on either side are retransmitted on the new
path, so nothing typed or printed is lost, and no permit is spent.

## 2. Decision

**The browser asks; the control plane authorises and re-homes; the engine offers.** The engine
stays the only offerer (no role change, no glare), so an ICE restart is the original offer/answer
flow again on the same cid, with new ICE credentials and fresh ICE servers.

```
D: signaling reopened / online / engine's connection.disconnected{cid}  (frame's state: a hint)
                                    │
D ── signaling connection.restart{cid} ──▶ CP   (on the socket D has now, possibly a new one)
CP: checks (§4), re-homes the cid to this socket, lease.extend now, fresh ICE servers
CP ── signaling connection.restarting{cid, ice_servers} ──▶ D
CP ── control connection.restart{cid, ice_servers}  (v5) ──▶ engine
engine: checks (§4), SetConfiguration(fresh servers, same policy), CreateOffer{ICERestart}
engine ── connection.offer{cid, sdp, hp} ──▶ CP ──▶ D: verifyOffer + fp_H unchanged
D ── frame restart{cid, sdp, ice_servers} ──▶ frame: fp_H unchanged, setConfiguration, answer
frame ── answer ──▶ D: fp_B unchanged ──▶ CP ──▶ engine: AcceptRestartAnswer (fp == cnf)
ICE both ways (a fresh ≤ 100 each way per round)
engine: answer applied ── stream 0 session.ping{n} ──▶ frame (SCTP carries it once ICE is back)
frame ── session.pong{n} ──▶ engine   (a round trip)
engine: DTLS cert still cnf, relay pair if relay only, lease grants
engine ── connection.established{cid} ──▶ CP ──▶ D
```

**Triggers (D only decides; nothing spends a reconnect).** D asks for a restart of an
established connection on its own events and on the engine's word, never on the frame's:
(a) its signaling socket reopens after a close (the common case: the browser closed it on the
network change), (b) `online` fires, or (c) the engine says the connection's ICE went
`disconnected` (control `connection.disconnected`, relayed by the CP to the socket that owns the
cid as signaling `connection.disconnected`; pion reports it 5.7-6.9 s after a cut, §9). The
frame's ICE state is a hint only: the frame reports `disconnected` in `state`, D shows
"Reconnecting…" and sends a signaling heartbeat at once (so a dead socket is found, and trigger
(a) comes, sooner), but it never asks for a restart on it. On a direct path change Chromium and
WebKit report `connected` for about 35 s while the engine's direction is dead (§9), so the frame
cannot be the trigger; and a forged state (app script shares the app frame's realm) then gains
nothing. At most one restart in flight per connection and one per 5 s. Nothing in a restart
spends a permit or a reconnect, and D's own timer and the CP's messages decide whether it worked,
as for the relay fallback (step 11).

**Deadlines.** The engine's pion goes ICE `failed` about 30 s after the path died (30.2-31.7 s
measured) and the engine closes the connection then, as today; Firefox closes its DTLS when its
ICE fails (25.7 s). So a restart has a **hard deadline of 26 s from the first sign of the cut**
(its signaling socket's close, `offline`, the frame's `disconnected` or the engine's) to
`connection.established`, about 4 s inside pion's `failed`:

- **Start bound, 12 s.** D asks for no restart when more than 12 s have passed since the first
  sign, and goes straight to the full reconnect.
- **Acceptance, 4 s.** No `connection.restarting` within 4 s of D's `connection.restart` counts
  as a refusal (the probe below takes at most 3 s of it).
- **Completion, 10 s.** `RESTART_TIMEOUT_MS` (10 s) counts from `connection.restarting`, not
  from the request, so the probe never eats into it; that fits pion's relay acceptance (about
  8 s) with 2 s to spare. 12 + 4 + 10 = 26 s.
- **The old socket first.** D closes its old signaling socket before it asks on the new one: an
  old socket still open in the browser answers the probe, and the restart is refused.
- **No retry loop.** D never asks again for a restart the CP refused; it falls back.

The engine does not wait longer for a restart than for anything else: `failed` still ends the
connection.

**Done means a round trip.** ICE alone never says a restart worked: in Firefox's case (§9) pion's
ICE came back while the browser's DTLS was gone. As soon as it has applied the restart's answer,
the engine sends `session.ping{n}` on stream 0 (n fresh, 16 random bytes, base64url); SCTP
retransmits it until a path carries it. The engine sends `connection.established` only when
`session.pong{n}` with the same n comes back on the same association, and then only if the peer's
DTLS certificate is still cnf, a relay-only connection's pair is still relayed and the lease
still grants. A pong that comes back over a path that never died counts too: the association
carries data, which is what the round trip asks. A frame answers a ping only in its `open` phase,
and only an engine that restarted sends one, so a browser from before this ADR never sees one.

**Fallback.** A restart that the CP refuses (`connection.error`, uniform) or that is not
`connection.established` again within `RESTART_TIMEOUT_MS` (10 s from `connection.restarting`)
falls back to today's full reconnect (`connect(true)`, within the cap), naming the cid it gives
up in `replaces`. The CP honours that for the caller's own established connection only when a
restart may have failed to bring it back: an orphan (its socket gone), or one whose restart the
CP accepted and that has not completed, within `RestartInFlight + RestartEvery` (15 s) of the
acceptance. A refusal after the acceptance (an engine below v5, the restart budget, no relay to
give) leaves that window open, so the fallback ends the old connection; `connection.established`
closes it. The old one is then revoked on the engine at once instead of running until its ICE
fails and holding the guest's per-person count. A connection held by a live page and in no
restart is never ended by `replaces`.

**A half-open old socket.** After a network change the CP often still holds the page's old
signaling socket open: no FIN or RST reached it, and it learns of the loss only at its 90 s read
deadline. So when a restart comes from another socket than the connection's, with every identity
check passed (same user, sign-in session, tab session and key), and the holder still looks open,
the CP pings the holder (a WebSocket ping, which a browser answers by itself) and waits
`RestartProbe` (2 s; at most 1 s more for the ping's write). The ping carries a fresh 16-byte
nonce, and only a pong that echoes it counts. If the holder answers, it is a live page: the
restart gets the uniform refusal and nothing changes. This is what keeps a duplicated tab, which
copies the tab key, off its twin's connection. A socket that answered is not probed again for
`RestartProbeCooldown` (10 s): restarts that would probe it are refused at once, so repeated asks
can neither keep its connections' extension suspended nor fish for a late pong. If it does not
answer, the CP closes it (4000), all its established connections become orphans, and the restart
is decided again, once: after one probe a holder that still looks live refuses it, and no second
probe is started. One probe per socket at a time; a restart that comes during one shares its
result. While a socket is under a probe, its connections are not extended, as for an orphan. The
probe runs off the asking socket's read loop (one restart at a time per socket, in order), so the
asker keeps answering pings itself: two sockets asking for each other's connections both answer,
and neither is closed. Another principal's restart never reaches the probe: the identity checks
come first.

**Re-homing.** The CP keeps a connection whose signaling socket closed (an *orphan*): it no longer
extends it, relays nothing to it, and forgets it when its lease lapses (the sweep), exactly the
bound of today. Every revocation that scans `h.conns` (sign-out, sign out everywhere, a removed
machine, a revoked share, the tab session's end) now also finds orphans, which is stricter than
today, where a forgotten record ran until its lease. A restart re-homes the cid to the asking
socket only under §4's checks. This replaces N.12's "never re-adopted": the rule's purpose (a
lease never outlives what authorised it) is kept by checking that authorisation again, at the
moment of the re-home, with the same predicate as the periodic extension.

**Wire (one new version, five new messages, one new frame message, two stream-0 frames).**

| Channel | Message | Change |
|---|---|---|
| signaling | `connection.restart` browser→cp | new: `{cid}` |
| signaling | `connection.restarting` cp→browser | new: `{cid, ice_servers}` (the browser's fresh servers) |
| signaling | `connection.disconnected` cp→browser | new: `{cid}` (the engine's word, trigger c) |
| control | `connection.restart` cp→engine, from v5 | new: `{cid, ice_servers}` (`hostICE` of the fresh servers) |
| control | `connection.disconnected` engine→cp, from v5 | new: `{cid}`: an established connection's ICE went `disconnected` |
| control, signaling | `connection.offer`, `.answer`, `.ice`, `.established` | same fields; may repeat once per restart round; ICE cap per round |
| frame | `restart` D→frame | new: `{cid, sdp, ice_servers}` |
| frame | `state` frame→D | `s` gains `disconnected` (display, and the hint) |
| stream 0 | `session.ping` engine→browser, `session.pong` browser→engine | new: `{n}`, after a restart only |

Control version 5 is offered only where versions 2-4 are (sharing on), as discovery (v3) is
today; an engine session below 5, and a deployment with sharing off, never gets a restart: the CP
refuses it uniformly and D falls back. The schema, `protocol/vectors/wire/`, the generated
`docs/protocol/messages.md`, `lem-wire.js`, the Go types and the dashboard's types change
together, as every wire change does. The stream-0 frames are data-plane frames beside
`session.hello` (ADR-0002 implementation notes, item 4), not in the wire schema.

## 3. What a restart can never do

The DTLS association is the session's identity: its keys were agreed between the certificate the
permit names (fp_B) and the one HP signed (fp_H), and an ICE restart does not touch it. So
whoever obtains a restart can at most move *where* the encrypted packets go; they cannot read or
inject anything unless a restart is allowed to change a fingerprint. Chrome treats a changed
remote fingerprint in a later offer as a DTLS restart, so both ends refuse one outright.

## 4. Controls (each with a test that fails without it)

| # | Control | Where | Test |
|---|---|---|---|
| R1 | A restart offer whose fp_H differs from the verified original is refused (client_error `host_identity_check_failed`, connection ended), and HP is verified again | D `onSignal`; frame `restart` (again, strict grammar) | runtime fakes `[secure]`; mutation `restart-offer-fp` |
| R2 | The frame's restart answer must carry fp_B; D refuses another | frame, D | runtime fakes `[secure]`; mutation `restart-answer-fp` |
| R3 | The engine refuses a restart answer whose fingerprint is not cnf, and closes the connection (`AcceptRestartAnswer`); after a restart, the DTLS remote certificate is checked against cnf again | engine, `internal/protocol` lease | Go unit (pion pair; the after-restart check through a hook, as DTLS is not renegotiated) and probe `SECURE:` (another fingerprint in the answer) |
| R4 | Re-home only to a socket of the same user, session (sid), and tab session and key (none for the dashboard's), of an established, unlapsed connection, from the connection's own socket, a gone one, or one that does not answer the probe (§2); anything else gets the uniform `connection.error{rejected}`, byte-identical for an unknown cid, another user's, another session's, a lapsed one, or one whose holder answers | CP `restart` | Go `live` tests; probe `SECURE:` (a second sign-in of the same user, another user, a live page's twin; a half-open holder taken over) |
| R5 | Before re-homing, `stillAllowed(ctx, c, a)` against the engine session the restart goes to: live session, active user, machine active and owned, share active and unexpired, tab session live; refused → the uniform answer, and the permit is revoked on the engine. Stated limits: a guest's connection taken back from a gone socket is checked against the guest limits again, with the owner's plan value from when the connection was made, as `connection.open` does; the resource's existence is the engine's (it ends the stream, not the connection) | CP | Go `live` (user disabled, session expired, share ended; machine removed and share revoked while orphaned); probe `SECURE:` sign-out and share revoke during an orphan's wait |
| R6 | The engine restarts only a connection whose lease grants now (`lease.Grant()`: live, not revoked, epoch, share live) and is established; a restart extends nothing on the engine | engine | Go unit (revoked permit, raised epoch, share removed, share expired) |
| R7 | Fresh ICE servers come from `relayFor`/`iceFor` for the connection's own pool (own or shared) and transport: a relay-only restart is refused when the relay is unavailable or the pool exhausted; `auto` gets STUN only then; the engine gets `hostICE` | CP | Go `live` (allowance lane for the probe) |
| R8 | Relay only on restart as on connect: the engine keeps `ICETransportPolicyRelay`, drops non-relay candidates, and checks the selected pair is relayed after each round; the frame keeps `iceTransportPolicy: 'relay'` and its candidate filter; direct only (ADR-0016, when built) the same way round | engine, frame | Go unit; runtime fakes `[secure]`; e2e relay spec |
| R9 | Caps: one restart in flight and one per 5 s per cid at the CP (10 s in flight without its round trip), the engine's bounds a second shorter (4 s, 9 s) so that a restart the CP accepted is never refused there; at most 6 restarts per cid per 5 minutes at the CP, each with its own relay credentials, and the budget dropped when the connection ends; no probe of a socket within 10 s of its answer; ≤ 100 candidates each way per round, one offer and one answer per round, one `connection.disconnected` relayed per cid per 5 s | frame, D, CP, engine | Go `live`, Go unit, runtime fakes |
| R10 | Orphans: never extended, nothing relayed to them, forgotten at lease lapse, and found by every revocation. An orphan holds no place in the guest limit (a restart that takes it back is checked against the limit again); the admin's connection counts include it until it is forgotten | CP | Go `live` (sign-out, machine removal, share revocation while orphaned; nothing relayed); probe `SECURE:` |
| R11 | After a restart, `connection.established` only after a stream-0 `session.ping`/`session.pong` round trip with the same fresh n; a wrong n, or none, and the engine reports nothing | engine | Go unit; probe `SECURE:` (a peer that does not answer gets no `established`) |

Defence in depth, with no test that fails without it, and why:

- The engine's `lease.Grant()` re-check after the round trip (R3's row): a lease that stops
  granting is already closed by the lease watcher (revocation, epoch, share end, expiry), so the
  check never decides alone; it closes the window between the two.
- The engine's `BeginRestart` refusal of a connection not yet established: the CP restarts only
  established connections (R4), and the engine finds none in its handshake to restart.
- The engine's refusal of a `connection.disconnected` below v5: the codec refuses the message on
  a session below its `since`.

## 5. Tests that prove the feature

- Go (`internal/cp/live`, `internal/engine/host`): R3-R11, and a real restart between two pion
  peers keeping one SCTP stream's bytes in order across it.
- Probe (`e2e/probe`, acts as a browser with pion): restart over a *new* signaling socket keeps the
  same session (a stream opened before carries on), and every `SECURE:` refusal above.
- Runtime suite against fakes (`web/tests-runtime`): the D/frame state machine (triggers, one in
  flight, timeout fallback, refusal fallback, `replaces`), R1, R2, R8, with mutations.
- End to end (Playwright): a relay-only terminal; a marker typed and `sleep 20; echo done`
  started; coturn restarted (a new `/logs/ctl/` verb), which kills both ends' allocations; the
  same tab recovers by a restart: no second `POST /v1/connections`, no `[disconnected]` line, the
  marker still on screen, `done` printed, and keys typed during the cut arrive. A direct path cut
  by dropping the browser's UDP to the engine's old port (a ctl verb running iptables in the
  runner's network namespace) does the same over a new pair. Fallback: machine b on its v3
  engine (`lem-proto3`) refuses the restart, and the tab makes one new connection to the same
  shell.

**Testing status (2026-12-12, the browser PR).** Built: frame and dashboard unit tests, and runtime
specs against the fakes, including a path that truly dies (the fake host's ICE sockets cut both
ways, `fakehost/cut.go`: ICE goes disconnected at both ends, the host says so, and only the restart
brings a path back, the keys typed during the cut arriving in order), the refusal of an engine
below version 5, and mutations `restart-offer-fp` and `restart-answer-fp`.

**Testing status (2026-12-12, end to end).** Built: the e2e lane `cut` (`e2e/tests/specs/cut.spec.ts`,
Chromium, a topology of its own so that its relay allocations never meet the relay specs'
accounting). Machine c, behind its router and so always relayed, has its media path cut both ways
at the router (`cut c`: every flow between it and coturn open at that moment is dropped from then
on, new flows pass, as on a network change; its control channel stays up). On `auto` and relay
only the engine's ICE goes disconnected 3.9-7.0 s after the cut, the page asks at once, and the
same connection is established again 6.0-9.0 s after the cut (five runs): no permit, no reconnect, the keys typed
while no path existed arriving in order in the same shell; relay only, every candidate of the
restart's round both ways is a relay candidate and the engine's restarted pair is relayed
(`[secure]`). The session ending during a cut ends the connection on the engine, and nothing
revives it or delivers what was typed (`[secure]`). An outage no restart can bridge (`outage c`)
falls back to a new connection to the same shell. Why the first attempt saw nothing: `udp-block c`
drops only machine c's outgoing UDP, so the engine kept receiving the browser's checks and its
ICE went disconnected only about 20 s after the cut (once Chromium stopped sending), and then, on
`auto`, it had no way out to gather a path; and a drop rule appended to the router's FORWARD chain
comes after its `ESTABLISHED,RELATED` accept, so it never sees an established flow's inbound
packets: measured, such a "both ways" cut behaves exactly as the one-way one (disconnected at
20.5 s). A drop inserted first, both ways, is seen in 4-7 s, pion's default 5 s (the engine sets
no ICE timeouts): no product defect. The engine and the control plane did not log restarts or ICE
states; they now do (engine: `ice <state>` of an established connection, `established: pair
<local>/<remote>` by candidate type, `restart begun`, `restart offer sent (tier n)`, `restart
refused (<code>)`, `restart done: pair …`, `ended (<reason>)`; control plane: `cp: restart` with
the cid and `accepted`, `established` or `refused` with a fixed reason code, and `cp: connection
disconnected`), with the connection's ID and fixed codes only (refusals at Debug, the rest at
Info).

Explained since: after an `auto` restart the engine's log says `restart done: no selected pair`
(five runs of five), where relay only says `pair relay/relay`. An ICE restart clears pion's
selected pair; on `auto` the engine waits 8 s (`SetRelayAcceptanceMinWait`) before it nominates
a pair with a relay candidate, which on machine c is every pair, and until then pion sends over
its best valid pair, so the round trip completes about 2 s after the restart with no pair
selected. On relay only that wait is 0 and the pair is nominated about one round trip after it is
valid, which races the round trip: R8's check (`restarted`) takes "no selected pair yet" for "not
relayed" and ends the connection, so a relay-only restart can lose that race and fall back. It
fails closed; it is an availability defect, likelier on slow or lossy paths.

Built since (2026-12-12, branch `fix/restart-relay-pair-wait`): R8 tolerates a pair not yet
nominated. After a restart's round trip the engine waits for a selected pair, at most
`restartPairWait` (3 s, inside the restart's 10 s), and judges that one: none by then, or one whose
local candidate is not a relay one, ends the connection as before (Go unit, `SECURE:`: a late
relayed pair accepted, a late unrelayed one and none at all refused). And the fallback against an
engine below version 5 end to end (the cut lane: machine b on `lem-proto3`, a signaling blip, the
restart refused with the uniform `connection.error`, one new connection to the same shell).

Built since (2026-12-12, branch `test/e2e-ice-restart-owed`), the two end-to-end cases this section
still owed, in the cut lane:

- **The direct-path cut.** Containment never forbade it: machine c's router (`nat`, which already
  has `NET_ADMIN`) lifts its rule between the machine and the browsers (`direct c`), as a home
  router that lets a peer-to-peer path through, so an `auto` terminal runs on a direct pair (the
  engine logs `pair host/srflx` or the like, no relay; the page says `direct`). `cut c` drops that
  flow both ways; the engine's ICE goes disconnected, the page asks, and the same connection comes
  back (direct again, over the restart's new flows), keys in order, no permit.
- **The coturn restart.** A ctl verb (`restart coturn`, the cut lane only) restarts coturn and then
  the relay meter, which shares its network namespace; every allocation of both ends is gone. A
  relay-only terminal comes back by a restart, not a fallback: the verb answers once coturn
  listens again and the meter has a report acknowledged, the restart is asked 3-5.5 s after,
  the restart's fresh credentials make new allocations, and the same connection is established
  again about 6 s after the verb answered (every run), relay only still (`[secure]`: every
  candidate of the round relay, both ways, and the engine's pair relay/relay). One failure was
  seen, in a full lane run before the verb waited for coturn and the meter: the test ended after
  28 s, which fits a restart refused at once (no `connection.restarting` within its 10 s) rather
  than one taken that found no path. Its logs were lost, so the cause is not known; in the 20
  runs of the case alone that followed (with the logs kept), and 25 more with the verb waiting,
  the relay never failed closed and no restart was refused. If it was the meter (a relay-only
  restart is refused while the relay meter does not report, ADR-0006 C.7), it is a harness
  ordering the verb now removes, and in
  production a fail-closed refusal by design; a failure now keeps its evidence (the signaling
  messages, and the engine's, coturn's, the control plane's at Debug and the meter's logs).

And the waiter of R8 is tied to its round: a connection that ends during the wait logs `restart
abandoned (ended)`, not a pair "not relayed", and a round begun since is left to its own waiter
(Go unit tests for both); the `lem-proto3` case has its control, the same blip on b's own engine
answered with `connection.restarting`.

**Owed before the engine release that turns the restart on** (the first engine release whose
session speaks control version 5; until then every restart is refused and the page falls back):
the check on real devices (sleep and wake, Wi-Fi to cellular, Safari on macOS and iOS). Nothing
else; nothing waived.

Firefox and WebKit on the cut are not built either.

## 6. Proposed delivery (three PRs)

The honest change touches the wire contract, the CP's lease rule, the engine's connection, the
frame and the dashboard, with ten controls. One PR would be about 3,000 lines across five
security-sensitive places, too much to review well. Split:

1. **This ADR**, reviewed alone: it reverses N.12 and the one-offer rule, which deserves a ruling
   before code.
2. **Protocol, control plane and engine** (dormant: no browser sends `connection.restart` yet):
   the wire (v5, the signaling and control messages, repeated rounds), orphans and re-homing (R4,
   R5, R7, R9, R10), the engine's restart, its `disconnected` word and its round trip (R3, R6, R8,
   R9, R11), Go tests and the probe's `SECURE:` tests, including a full restart over a new socket.
   About 1,500 lines.
3. **Browser**: the frame's `restart`, `session.pong` and `state: disconnected`, D's triggers,
   deadlines, timeout and fallback, "Reconnecting…" in the existing Connection indicator (status
   text only), the tab shell's socket, runtime fakes and mutations (R1, R2, R8), and the
   Playwright specs with the two new ctl verbs. About 1,200 lines.

## 7. Alternatives

- **Keep today's full reconnect** (upstream's choice). Simple and already safe; loses input and
  in-flight output, spends the reconnect cap, and closes every app stream.
- **The engine restarts by itself on ICE `disconnected`.** Needs no browser trigger when the
  socket survives (NAT rebinding), but its offer has nowhere to go while the browser's socket is
  down (the common case), and relay-only needs fresh credentials from the CP anyway. Here the
  engine's `disconnected` is only relayed to D as trigger (c); D still asks.
- **The browser offers (`restartIce`).** Makes the browser the offerer on renegotiation, which
  pion supports but which changes who signs what: HP is the engine's signature over its offer.
- **Re-home without re-checking** (adopt on the same sid only). Rejected: a restart would then
  be a way to keep a connection past a sign-out or a revoked share until the next extension.

## 8. Open questions answered, and known limits

The implementer's reading, the conservative one in each case:

- **Version 5 only with sharing on**, as v3 and v4 are. Control versions are cumulative: a session
  that negotiates 5 has negotiated 2-4 too, so offering `[1, 5]` on a deployment with sharing off
  would admit the sharing messages (`share.grant`, guest permits, grant lists) to every engine
  there. That widens exposure, so a deployment with sharing off gets no restart, and its
  connections reconnect as today.
- **A restart's relay credentials count against the relay allowance like a new connection's**
  (`relay.Minted`, the same pool: the owner's, or the share's). A restart that would pass the
  allowance is refused uniformly, and D falls back to the full reconnect, which the same check
  then refuses or admits as today.

The browser half (2026-12-12), the conservative reading where this ADR left a choice:

- **A changed fingerprint on a restart** (fp_H in the host's new offer, R1, or fp_B in the frame's
  answer, R2) is refused (`client_error`, the restart never reaches the frame or the CP) and the
  connection falls back to the full reconnect, with a new certificate and a freshly authorised
  permit, within the reconnect cap; it is never restarted again.
- **`online` (trigger b)** asks on the socket the page has, which is the connection's own (R4 takes
  it without a probe); the socket is not replaced. Until the CP takes it, a refusal or no answer
  within 4 s changes nothing: no reconnect, no reconnect counted, no status shown. The page cannot
  tell an engine's control versions; the CP's uniform refusal says it, so against an engine that
  cannot restart (v0.1.10) `online` behaves exactly as before this ADR. A restart the CP took and
  that does not complete falls back as any other. `offline` only records the first sign.
- **The start bound counts from D's own signs only** (its socket's close, `offline`, the host's
  `connection.disconnected`); the frame's `disconnected` and `open` never move it. A sign with
  nothing after it for the whole budget (26 s) is stale.
- **D's own caps** mirror the CP's: one restart in flight, one per 5 s, six per 5 minutes per
  connection; the frame's `disconnected` sends at most one heartbeat per 5 s (the CP does not
  answer it: it finds a dead socket only if the send itself fails).
- **Display**: "Reconnecting…" in the existing Connection status, amber, while a restart the CP
  took is in flight, or for at most 30 s after the frame says its ICE is disconnected; the terminal
  stays on screen. A restart that fails over the reconnect cap ends the connection as limited.

Known limits:

- **A one-way cut is seen by the frame alone** (known gap, 2026-12-12). When only the engine's
  direction dies (a NAT rebinding on the browser's side, an egress-only block), the engine still
  receives, stays ICE-connected and says nothing; only the frame's `disconnected` sees it, which
  is a hint. Such a connection is not restarted and ends as before this ADR (the browser's ICE
  fails, and the engine's after it). D does not ask on the frame's word. An amendment that let it
  would need all of: (a) on the current socket only, never replacing it; (b) for engines that
  speak control version 5 only; (c) a frame-triggered restart that is refused or late does not
  fall back to the full reconnect: the connection goes on as before; (d) a cap of its own, about
  one a minute, inside the six per 5 minutes; (e) terminal frames only, whose realm is Lem's
  script, never an app's.

- **Firefox, an interface going away.** Firefox fails DTLS and closes the data channel 50-120 ms
  after the interface the pair was on goes away (§9), so no restart can keep that session: the
  restart round trip never completes, and D falls back to today's full reconnect after
  `RESTART_TIMEOUT_MS`. Firefox on a relay outage, NAT rebinding or an added interface keeps its
  session.
- **Firefox closes DTLS when its ICE fails** (25.7 s), Chromium and WebKit do not. §2's hard
  deadline (26 s) is set by pion's `failed`; a Firefox restart that uses all of it can lose to the
  DTLS close, and then falls back.
- **Not measured: Safari on macOS and iOS, and mobile browsers on real radios** (Wi-Fi to
  cellular, sleep). Playwright's WebKit is the Linux port. A real-device check of those is owed
  before the browser PR is called done; where they behave as Firefox does, they fall back to
  today's reconnect and lose nothing they would not lose today.

## 9. Spike (2026-12-10)

A throwaway harness: a Go peer on the repo's pinned pion (v4.2.29) as the offerer; Chromium,
Firefox and WebKit from the pinned Playwright 1.65.0 image; coturn 4.19.2. Messages every 100 ms
each way on one ordered, reliable data channel. Cuts: the browser's network replaced by another
(the old address gone), or the relay stopped and the restart given another relay with other
credentials. Full numbers are kept beside the harness, not in the tree.

- **pion: holds.** `SetConfiguration` takes new ICE servers after the first negotiation. An
  `ICERestart` offer has a new ufrag and the same fingerprint, and gathers with the new servers:
  the new pair was on the second relay. DTLS is not renegotiated (one `connected`, the same remote
  certificate), and the data channel stays open. pion goes ICE `disconnected` 5.7-6.9 s after a
  cut and `failed` at 30.2-31.7 s. A restart after `failed` still recovered, but the engine closes
  a connection at `failed`, so in Lem a restart must finish within about 30 s.
- **Chromium and WebKit: hold.** Direct and relay-only, with gaps of 3 and 20 s, the same data
  channel carried on. Every message sent during the gap was delivered after the restart, in order,
  none lost. Data flowed again 0.5-1.5 s (browser to engine) and 1.2-3.8 s (engine to browser)
  after the restart was sent. After a 40 s gap the engine's SCTP timer had backed off, and its
  bytes took 22.7 s. Without a restart neither recovers.
- **Firefox: holds on relay-only** (data again 2.6-3.5 s and 3.7-6.4 s after the restart, nothing
  lost), and when an interface is only added. **It does not hold when an interface goes away:**
  Firefox fails DTLS and closes the data channel 50-120 ms after the change, whichever interface
  the pair was on, and ICE reconnecting afterwards brings nothing back. On relay-only without a
  restart, Firefox also closes DTLS when ICE fails (25.7 s); Chromium and WebKit keep it.
- **The frame's ICE state is a weak trigger** on a direct path change. Chromium and WebKit heal
  their own direction from the new interface and report `connected` for about 35 s, while the
  engine's direction stays dead. The dashboard's own events (signaling reopened, `online`) and the
  engine's `disconnected` (about 6 s) are the reliable ones.
- **The engine must not report a restart done on ICE alone.** In the Firefox case pion's ICE came
  back while the browser's DTLS was gone. `connection.established` after a restart should follow a
  stream-0 round trip on the association, not the ICE state.
- **Timing:** 10 s for `RESTART_TIMEOUT_MS` is enough for what was measured. The real deadline is
  pion's `failed` (about 30 s) and Firefox's DTLS close (about 25 s), so §2 bounds a restart at 26 s
  from the cut, starting within 12 s.
- Not measured: Safari on macOS or iOS (Playwright's WebKit is the Linux port), and real radios.
