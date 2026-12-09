# ADR-0016: Direct-only connections

- **Status:** **Proposed** 2026-12-09, revision 2. Nothing is built. The design the owner approved
  on 2026-12-03 is made precise here against the code as it is on `main` at `c3bc2dd`, and
  extended for what landed since: sharing (ADR-0010, ADR-0013), own tabs and their Connection
  dialog (ADR-0014), the relay pools (ADR-0015 §8.4) and the reconnect limiter. Revision 2 answers
  the review `adr-0016-direct-only-review.md` (five S2, seven S3; Appendix A) and turns the six
  questions into working decisions (§17), each marked with its source: the owner ruled on the
  feature (2026-12-03, a narrower Auto overriding included) and on the schedule (2026-12-09: the
  build comes after v0.1.10; its engine release is v0.1.11); the rest are recommendations the
  independent reviewer agreed with, which the owner has seen and not yet ruled on.
- **Date:** 2026-12-09 · **Deciders:** project owner
- **Number:** ADR-0009 is the post-quantum draft (PR #169), ADR-0015 workspaces and panes; 0016 is
  the next free number.
- **Scope:** a setting that keeps a connection off Lem's relay (TURN), at three scopes: the
  account's default, a machine, and one terminal or app. Enforced by the control plane (CP), by
  the machine's Lem Engine and by the browser's resource frame. Never loosened by Lem itself.
- **Depends on:** ADR-0002 §8.1 (`trn`), §8.3 (the verifier), §9 (connect), §12 (threats), §14
  (owner-signed grants, the seam); ADR-0003 §5 (frame messages); ADR-0004 §3.4 (operations), §8
  (durable state), §9 (inventory); ADR-0005 §8.3 (state format and the rollback floor); ADR-0006
  §3.6 and Appendix C.7 (relay credentials, the allowance); ADR-0010 §6.4 ("Transport"), S-20;
  ADR-0013 §8 ("Direct only"), SA-13; ADR-0014 §5.2 (the tab's signed `connect`), §7.1 (the
  Connection dialog), OT-23; ADR-0015 §7.7, §8.4 (relay allocations and pools).

Evidence marks: **[V path:line]** read in this tree at `c3bc2dd`; **[U path]** read in the BitBang
upstream checkout at the pinned SHAs (`~/dev/lem-upstream`, MIT, read only); **[A]** assumed, to
check in the build step named.

## 1. Context

**What the relay is today.** A connection's permit carries the signed transport `trn`, `auto` or
`relay` [V `internal/protocol/permit.go:83-86`]. The CP mints TURN credentials for the browser on
every connection the relay allowance permits (`relayFor`, `iceFor`
[V `internal/cp/live/api.go:202-252`]); the engine gets the TURN entries only for `relay` and the
STUN entries alone otherwise (`hostICE` [V `internal/cp/live/browser.go:280-300`]). On `auto` the
dashboard replaces an attempt not established within 15 s by a relay-only one, once
(`AUTO_FALLBACK_MS` [V `web/dashboard/src/runtime/connection.ts:61-68,326,653-654`]). So an `auto`
connection that finds no direct path goes through Lem's relay without the user doing anything.

**What already enforces a transport.** `trn=relay` is enforced at all three points, which is the
pattern this ADR mirrors for the other direction:

| Point | `trn=relay` today |
|---|---|
| CP | refuses relay-only when the relay is unavailable or the allowance is used up, before any permit (`relayFor` [V `api.go:211-220`]) |
| Engine | `ICETransportPolicyRelay` [V `internal/engine/host/conn.go:175-180`]; drops any non-relay local candidate [V `conn.go:345-349`]; closes if the selected pair's local end is not relay [V `conn.go:384-388,402-405`]; the stricter of permit and request wins [V `internal/protocol/verifier.go:297-300`] |
| Frame | `iceTransportPolicy: 'relay'` and a local-candidate filter [V `internal/control/web/lem-frame.js:293-298,338-340`]; mutation `relay-only` [V `web/tests-runtime/fakecp/mutations.json:321-333`] |

**An implicit "direct only" exists already.** When a user's relay allowance for the pool is used
up, or the meter fails closed, the CP hands out STUN only and says why (`relay: "exhausted" |
"unavailable"` in `connection.create.response` [V `internal/protocol/wire/messages.go:501-503`]);
the dashboard words it "Direct only: relay allowance for your machines used up." and does not fall
back [V `connection.ts:328-345`], and the sidebar says "Used up: direct only until <date>."
[V `web/dashboard/src/components/shell/Sidebar.tsx:88-91`]. That state is unsigned: it is a cost
bound decided at mint time, not a security setting. This ADR unifies the words and the status with
it (§11) and keeps its mechanism (§15, alternative 5).

**Decisions already taken elsewhere.** ADR-0010 §6.4 decided that a grantee's connection is direct
only if either the owner's effective setting (resource → machine → owner's default) or the
grantee's own default says so, and that the engine enforces the owner's side regardless of the
permit [V `docs/adr/0010-sharing-between-users.md:494-497`]. ADR-0013 §8 repeats it for apps
[V `docs/adr/0013-sharing-apps.md:443-444`]. ADR-0014 §7.1 put the machine's Direct-only setting on
its machine page, not in the Connection dialog [V `docs/adr/0014-resources-in-their-own-tab.md:568`].
This ADR keeps all three.

**The machine-owned setting precedent, corrected.** The brief named the machine page's program
copy setting as the precedent for a setting stored on the machine. It is not one: program copy is
**this browser's** decision, kept in the dashboard's `localStorage` per user and machine
(`COPY_KEY` [V `web/dashboard/src/runtime/program-copy.ts:16-37`]; "This browser only."
[V `web/dashboard/src/components/ProgramCopySetting.tsx:60`]). The engine-held state that *is*
changed by a signed operation and reported in inventory is:

- a resource's **name**: `terminal.rename` / `app.rename`, an owner operation with no step, whose
  name check, new label and finished operation are one write [V `internal/engine/resources/ops.go:100-101,353-358`],
  reported as the inventory item's `label`;
- the **shares**: `share.grant`, an owner operation whose target kind comes from the permit's
  scope [V `ops.go:128-132`], held in `state.json` [V `internal/engine/resources/state/state.go:72-86`],
  reported as the snapshot's `grants` from control version 2 [V `internal/protocol/wire/messages.go:230-233`];
- and the **schema gate** that keeps an older engine from reading state it would not enforce:
  schema 2 and 3 are written only while the engine holds a share, so an older binary that finds
  them runs degraded instead of serving without the control [V `state.go:41-58`], and a degraded
  engine opens no stream [V `internal/engine/resources/manager.go:534-545`].

The engine part of this ADR reuses exactly these three: an operation shaped like `share.grant`
(one kind, target kind from the scope) with rename's single write, an inventory member gated on a
new control version as `grants` was, and a new state schema written only while a setting is held.

**Upstream.** BitBang has no signed transport and no policy; what it has, and what is reused:

- `-norelay` drops every STUN and TURN server, so ICE has host candidates only; a diagnostic
  [U `bitbang-cli/internal/client/client.go:42-46,119-121`;
  `bitbang-server/web/connection.js:3221-3239`]. **Not reused as is:** without STUN, a machine and
  a browser behind ordinary NATs rarely find a direct path. Lem keeps STUN (server-reflexive
  candidates), which is how direct paths across the internet are found.
- The server's STUN-only list for "the direct-only first connection phase", free and not
  capacity-gated [U `bitbang-server/internal/turn/coturn.go:35-41`]: Lem's `turn.STUN()` already is
  this [V `internal/cp/turn/turn.go:173`]; direct only uses it.
- "Relay" means **either end** of the selected pair is a relay candidate
  [U `bitbang-cli/internal/client/telemetry.go:38-41`; `bitbang-cli/internal/peer/connection.go:433`].
  **Reused:** the engine's check today reads the local end only [V `conn.go:402-405`], enough for
  `trn=relay` but not for direct only, where a relayed remote end is the case to catch. The frame
  already reads both ends [V `lem-frame.js:443-461`].
- The 8 s relay-acceptance grace for the ICE-controlling side [U `bitbang-cli/internal/peer/connection.go:40-45`],
  kept by Lem [V `conn.go:47-54`]; irrelevant under direct only (no relay pair to withhold).
- p2claw's TypeScript client reports a connection's transport as `"direct"`, `"relay"` or
  `"unknown"`, the same split as the frame's `path`.

No upstream code is imported or changed by this design (§16, "Imported files").

## 2. Decision (summary)

1. **A third signed transport, `direct`.** `trn` is `auto`, `relay` or `direct`. Transports
   combine by **meet**: `auto ∧ x = x`, `x ∧ x = x`, and `relay ∧ direct` is empty, which is a
   refusal. Every place that combines two transports today ("the stricter of the two always
   wins", [V `verifier.go:297-300`]) uses the meet.
2. **Three scopes, most specific wins.** Account default: **Auto** or **Direct only**. Machine,
   and each terminal or app: **Use default**, **Direct only** or **Auto**. Resolution: the
   resource's if set, else the machine's if set, else the account default (§3).
3. **Where each lives.** The account default in the CP (a `users` column). Machine and resource
   settings in the engine's `state.json`, changed only by a signed owner operation
   `connection.set`, reported in `inventory.snapshot` from control version 5.
4. **Enforced at three points** (§5): the CP mints `trn=direct` and no TURN credential; the
   engine enforces its own stored setting **whatever the permit says**, gathers no relay
   candidate, ignores relayed remote candidates and closes on a pair with a relay end or a remote
   address of Lem's relay (the CP sends those addresses); the frame gets no relay server and
   filters relay candidates both ways. **The account default (and a guest's own default) is not
   known to the engine:** it is enforced by the CP alone, checked again by the connecting user's
   dashboard against its own copy of the default (§5.4), and then by the frame, which keys off
   what the CP returned (§13.1).
5. **Never loosens itself.** No relay fallback under direct only; a relay-only request is refused,
   not rewritten; an engine too old to enforce is refused, not downgraded; state lost on the
   machine does not loosen the CP's view (§10.4).
6. **Guests:** the owner's effective setting always governs; a guest's own default can only
   tighten it (ADR-0010 §6.4). Nothing a guest sends can loosen it (§8).
7. **Label-only controls** (§11): text appears only as the reason for a state, or at the moment
   of choosing when the choice has an effect now. Status says "direct only" wherever it is in
   force, for a setting or for the allowance alike; a failure says there is no direct path and
   why, and points the owner to the setting.

## 3. Semantics

### 3.1 Values

| Scope | Values on the wire | Shown as | Default |
|---|---|---|---|
| Account default (CP) | `auto`, `direct` | Auto, Direct only | `auto` |
| Machine (engine) | absent, `direct`, `auto` | Use default, Direct only, Auto | absent |
| Terminal or app (engine) | absent, `direct`, `auto` | Use default, Direct only, Auto | absent |
| Connection request (unsigned, the user's per-connection choice) | `auto`, `relay` | (Connection dialog: Relay only / Allow direct) | `auto` |
| Effective, signed (`trn`) | `auto`, `relay`, `direct` | Auto, Relay only, Direct only | |

The request keeps its two values: nobody asks for `direct` per connection; it comes from a
setting. So the own tab's signed `connect` bytes (ADR-0014 §5.2: nonce, `fp_b`, `transport`,
`replaces` [V `internal/cp/live/tabs.go:1313-1318`]) do not change.

### 3.2 Resolution

For the **owner's** connection to resource `r` on machine `m`:

`S_owner = r.setting if set, else m.setting if set, else owner.default`

For a **guest's** connection through a share of `r`:

`S_guest = S_owner ∧ (guest.default == direct ? direct : auto)`

Then `effective = S ∧ request`, where `request` is `auto` or `relay`. Empty (`direct ∧ relay`): the
CP refuses `direct_only` (409) before any permit or credential exists.

### 3.3 Precedence table

| Resource | Machine | Owner default | Owner's connection | Guest, own default Auto | Guest, own default Direct only |
|---|---|---|---|---|---|
| Use default | Use default | Auto | Auto | Auto | **Direct only** (`account`) |
| Use default | Use default | Direct only | **Direct only** (`account`) | **Direct only** (`owner`) | **Direct only** (`owner`) |
| Use default | Direct only | any | **Direct only** (`machine`) | **Direct only** (`owner`) | **Direct only** (`owner`) |
| Use default | Auto | Direct only | Auto | Auto | **Direct only** (`account`) |
| Direct only | any | any | **Direct only** (`resource`) | **Direct only** (`owner`) | **Direct only** (`owner`) |
| Auto | Direct only | any | Auto | Auto | **Direct only** (`account`) |

The word in parentheses is `direct_by` (§6.3), what the UI names as the reason. When both the
owner's side and the guest's own default say direct, `owner` is reported: changing their own
default would not help the guest.

"Auto" at a narrower scope is an **exception**: a resource set to Auto on a machine set to Direct
only may relay. That is the approved "most specific wins" (owner, 2026-12-03; §17 D1). The machine page lists every
resource whose Auto overrides the machine's Direct only, and choosing Direct only on the machine
names them at that moment (§11.3 C7, C8); the resource dialog says it too (C15).

### 3.4 The engine's own resolution

The engine knows the machine and resource settings, not the account defaults. Its floor for `r`:

`E = r.setting if set, else m.setting if set, else auto`

and the transport it runs is `E ∧ trn ∧ request-hint` (the hint is `connection.request`'s
unsigned `transport`). Empty: refused before any PeerConnection exists (§5.2). Since the CP
resolves the same two settings from the same engine's inventory, `E` only ever tightens what the
CP signed, except when the CP is stale, buggy or hostile, which is the case it exists for.

## 4. Storage

### 4.1 Engine (`state.json`, schema 4)

- `State.Connection`: the machine's setting, `""` (Use default), `direct` or `auto`.
- `resource.Meta.Connection`: each resource's, the same values. Deleting a resource deletes its
  setting with its row; a stopped or exited terminal keeps its row and so its setting.
- **Schema 4 (`SchemaConnection`) is written only while some setting is not Use default**, as
  schema 2 and 3 are written only while shares are held [V `state.go:41-58`]. An engine of an
  earlier release that finds schema 4 runs degraded and opens no stream [V `manager.go:534-545`],
  so it never serves a machine whose setting it cannot enforce; `lem update`'s rollback floor
  refuses a rollback across it as across any format change (ADR-0005 §8.3, `ReleaseSchema`
  [V `state.go:53-58`]). A machine nobody set keeps writing schema 1.
- Load-time validation: an unknown value quarantines the row (resource) or fails the state
  (machine) as the existing validators do; it is never read as Use default.

### 4.2 Control plane (migration 19)

- `users.connection_default TEXT NOT NULL DEFAULT 'auto' CHECK (connection_default IN ('auto','direct'))`,
  as migration 8 added `users.notices_seen_id` [V `internal/cp/store/migrations.go:279-286`].
- `inventories.connection TEXT NOT NULL DEFAULT ''`: the machine's setting as last reported. Each
  resource's setting needs no column: `inventories.resources` holds the snapshot's items exactly as
  the wire contract admitted them [V `migrations.go:191-206`], so their new member is stored with
  them.
- `connection_floors (machine_id, resource_id, since)`: §10.4's floor after state loss
  (`resource_id` empty for the machine).

### 4.3 Control plane configuration

- `turn.relay_addrs`: the relay's **egress addresses**, every address a relayed packet can reach a
  machine from, IPv4 and IPv6. The deployment renders it from the same values coturn's entrypoint
  renders (`external-ip` is `LEM_TURN_PUBLIC_IP`, with `relay-ip` and `listening-ip` the private
  address behind 1:1 NAT [V `deploy/turn/coturn-entrypoint.sh:17-22,116-118`]), plus the public
  IPv6 address where one is configured.
- **Start-up check.** When TURN is configured (a secret and a `turn:` or `turns:` URL), the CP
  refuses to start if `relay_addrs` is empty, or if any address that the host of a `stun:`,
  `turn:` or `turns:` URL resolves to (A and AAAA, at start) is not in it. A self-hosted
  configuration with STUN on another host than TURN lists both hosts' addresses.

## 5. Enforcement

### 5.1 Control plane

In `connect` (the owner's, the dashboard's and the own tab's alike, ADR-0014 §5.2
[V `api.go:61-171`, `tabs.go:1327-1328`]) and `createGuestConnection` [V `internal/cp/live/sharesapi.go:1069-1200`],
after authorisation and the resource lookup and **before** `relayFor`:

1. **Resolve** `effective` (§3.2) with one function, `resolveTransport(ctx, owner, grantee,
   machine, resource, request) (transport, by, problem)`, reading the machine's and resource's
   settings from the stored inventory (`inventoryItems` [V `internal/cp/live/inventory.go:146-160`]),
   the floors (§10.4, sessions at 5 only) and the two users' defaults. **This is the only place
   the account defaults are enforced**; §5.4 checks it again in the dashboard (§13.1).
2. `direct ∧ relay`: **409 `direct_only`**. Nothing minted, nothing charged.
3. `effective == direct` on an engine session below control version 5 (`a.direct()`, as
   `a.appSharing()` [V `internal/cp/live/engine.go:121`]): **409 `engine_outdated`**, the code
   `app.discover` uses today [V `api.go:340-343`]. Never a downgrade to `auto`.
4. `effective == direct`: **neither `relayFor` nor `iceFor` runs.** ICE servers are
   `h.turn.STUN()` (no credential, no `turn:` or `turns:` URL); `relay.Minted` is never called, so
   nothing is charged to either pool and the meter's state does not matter. The permit is minted
   with `trn=direct` (`signing.ConnectionRequest.Transport` [V `internal/cp/signing/issue.go:37,114-120,158-174`]),
   and `ConnectionClaims.Validate` admits it (§6.1).
5. The stored `conn` keeps `transport = effective`; `open` sends `connection.request` with
   `transport: "direct"`, `hostICE(…, "direct")`, which already yields the STUN entries alone
   [V `browser.go:243-247,280-300`], and `relay_addrs` (§4.3, §6.2).
6. The response says `transport: "direct"` and `direct_by` (§6.3).

`resourceKind`'s existing check (the resource is on that machine) runs first, so a resource the
inventory does not list is still the uniform `not_found`.

**Tighten at once, loosen on inventory.** When an owner's `connection.set` result is
`succeeded` (`operationResult` [V `api.go:472`]), and only then (never on `queued`, `running`,
`failed` or a refusal), the CP applies a tightening to its view at once, from the document it
relayed; a loosening waits for the inventory that reports it. A permit minted in between is at
worst stricter than the engine's state.

### 5.2 Engine

All in `internal/engine/host/conn.go` and the verifier, none in an imported file.

1. **The floor enters the verifier.** `VerifierConfig` gains `Transport func(ref) Transport`
   (the engine's `E`, §3.4), answered from memory like `Exists` [V `internal/engine/host/facade.go:51-55`].
   `verifyConnection` computes `trn ∧ hint ∧ E` where it now picks the stricter of two
   [V `verifier.go:297-300`]; empty is `ReasonTransport` (a new audit reason), sent as
   `connection.error` before any PeerConnection exists [V `conn.go:121-133`]. `ConnBinding`'s
   enum check [V `verifier.go:269-271`] admits `direct`. `ConnectionLease.Transport()` returns the
   meet [V `verifier.go:837-839`].
2. **No relay gathered.** `hc.direct = lease.Transport() == TransportDirect`. In `start`
   [V `conn.go:160-181`]: every ICE server URL that is not `stun:`/`stuns:` is dropped and any
   credential ignored, whatever the CP sent; `ICETransportPolicy` stays `all` (WebRTC has no
   "no relay" policy); without a `turn:` URL pion gathers no relay candidate. `onLocalCandidate`
   drops a `typ relay` candidate under direct as it drops non-relay ones under relay
   [V `conn.go:340-349`].
3. **Relayed remote candidates ignored.** `addRemote` [V `conn.go:331-336`] parses the candidate
   type; under direct a `typ relay` candidate is not added, and its address joins **this
   connection's** relay-address set (step 5). The set is per connection, never engine-wide: a
   guest's fake `typ relay` candidate naming someone else's address affects only the guest's own
   connection.
4. **The selected pair has no relay end, checked at selection.** Under direct, the selected-pair
   hook (`ICETransport.OnSelectedCandidatePairChange`, pion/webrtc v4.2.29 [V `go.mod:12`]) runs
   `selectedPairIsRelayed(pc)` when a pair is selected, **before the DTLS handshake**, and on
   every later change: local **or** remote end of type relay (upstream's `isRelay`, §1), or a
   remote address in the connection's relay-address set (step 5). Such a pair closes the
   connection with `closeReason{wire: "transport", audit: ReasonTransport}`. `checkCertificate`
   [V `conn.go:373-400`] runs the same check again before `established`. [A, PR 2: the hook runs
   before pion's DTLS transport answers the browser's first flight; if it does not, DTLS start is
   held until the check has run.] Under direct the engine also sets pion's peer-reflexive
   acceptance wait (`SettingEngine.SetPrflxAcceptanceMinWait` [A, PR 2]) so that a host or
   server-reflexive pair is nominated first.
5. **Lem's relay by another name.** A browser holding TURN credentials from another connection
   (theirs, minted within the TTL; credentials are per user and pool, not per connection
   [V `turn.go:144-168`]) can send its checks from the relay and withhold the relay candidate; the
   engine then sees a peer-reflexive remote candidate at the relay's egress address. Under direct
   the connection's relay-address set is: the `relay_addrs` the CP sent in `connection.request`
   (§4.3, both families); the A and AAAA addresses of the host of every ICE server URL it was sent;
   and the addresses of the relayed remote candidates it dropped (step 3). At version 5 the CP
   always sends `relay_addrs` with `direct`, an empty array when it has no TURN; a
   `connection.request` with `transport: "direct"` and **no `relay_addrs` member** is refused
   `transport`: the engine does not guess. An empty array is accepted, so a STUN-only
   deployment, which has no Lem relay to avoid, connects Direct only. (In production a relayed packet reaches a machine from
   the public IPv4 that `LEM_TURN_HOST` names: coturn's `external-ip`
   [V `deploy/turn/coturn-entrypoint.sh:21-22`], the STUN URL's host
   [V `deploy/control/control.json.template:13-18`]; the explicit list keeps this from depending on
   it.) A relay Lem does not run is out of scope (§13.2).
6. **Tightening applies to live connections.** When `connection.set` tightens a scope (or a
   snapshot is rebuilt after load), the engine walks its connections in scope: one whose lease
   runs `relay` closes with `transport`; one running `auto` becomes `direct`, and closes with
   `transport` if its selected pair has a relay end, else stays (its later pair changes are
   checked). A guest's connections in scope are treated the same. Loosening changes nothing live.
7. **Regardless of the permit.** None of this reads anything the CP or the browser can choose but
   the transport they ask for, which only tightens.

### 5.3 Browser frame

In `internal/control/web/lem-frame.js` (Lem's file), on `offer` with `transport: "direct"`
[V `lem-frame.js:277-333`]:

1. The `RTCPeerConnection` gets only the `stun:`/`stuns:` URLs of `ice_servers`, without
   credentials, whatever D sent; `iceTransportPolicy: 'all'`.
2. `onLocalIce`: a ` typ relay` candidate never leaves the frame [V `lem-frame.js:335-347`].
3. `onRemoteIce`: a ` typ relay` candidate is never added [V `lem-frame.js:349-355`].
4. `opened`: if `selectedPath(pc)` [V `lem-frame.js:413-419,445-461`] is `relay`, the frame tears
   down with `state: failed, path: relay` instead of `open`. The engine (§5.2) is the authority
   for later pair changes; the frame does not poll.

The frame cannot verify what D tells it; these are defence in depth against a CP or dashboard bug
that hands a TURN server to a direct connection, and the frame's mutations (§14.3) prove each.

### 5.4 Dashboard: the account default's second check

The engine does not know the account defaults (§3.4), so a CP bug that mints `auto` for a user
whose own default is Direct only would pass the engine and the frame, which keys off what the CP
returned. The connecting user's dashboard (and own-tab shell) checks it independently, from its
own copy of the default (`me.response`'s `connection_default`, read at load and read again before
a refusal): when that is `direct`, an attempt whose `connection.create.response` `transport` is
not `direct`, whose permit's `trn` claim (read from the permit's payload; no verification is needed
for this) is not `direct`, or whose `ice_servers` hold a `turn:` or `turns:` URL or a credential,
is **refused before any offer reaches the frame**: the attempt is given up (named in `replaces` by
the next one), and the pane shows C30 with Try again. DO-18 and the mutation
`direct-default-check` prove it. This check and the CP's code are both served by the CP, so it
defends against CP bugs, not against a compromised CP (§13.2).

### 5.5 Dashboard behaviour

`ResourceConnection` [V `connection.ts`] takes the response's `transport`:

- under `direct` no 15 s fallback is armed (step 11's `offersRelay` is false already; the check is
  made explicit), and an attempt that ends **before** it was established is not reconnected
  automatically (it would fail the same way and spend the cap, N-30): it ends `failed` with §11's
  words (C25), and Try again is the user's. A close after establishment reconnects as today;
- `connection.closed` with reason `transport` (a tightening, §5.2 step 6) reconnects once, without
  asking, under the new setting;
- the frame's `offer` carries `transport: "direct"`.

## 6. Wire changes

All in `internal/protocol/wire/schema.json`, regenerated into `docs/protocol/messages.md`,
`lem-wire.js` / `lem-wire.d.ts` and `protocol/vectors/wire/` by `internal/protocol/wire/gen`; the
permit vectors by `internal/protocol/vectorgen` into `protocol/permit-v1-vectors.json`.

### 6.1 Permit (signed bytes)

- `trn` admits `"direct"`. No new claim and **no `pv` change**: an engine that predates this
  refuses `trn: "direct"` at claim validation (`trn: not auto or relay`, `ReasonClaims`
  [V `permit.go:220-222`]), so a permit it cannot honour is never admitted as `auto`. The CP never
  sends one there anyway (§5.1 step 3).
- `M_host` (the host proof) is unchanged: it already binds the permit hash
  [V `internal/protocol/messages.go:121-133`], so the engine's answer is bound to a permit whose
  `trn` the dashboard can read. The engine's floor is not attested to the browser (§15,
  alternative 4).
- Vectors (`vectorgen`, beside today's `relay` cases [V `internal/protocol/vectorgen/main.go:1141-1173`]):
  `conn-ok-direct`; `conn-ok-direct-request-auto` (the meet is direct); `conn-ok-auto-request-direct`
  (the CP's hint tightens); `conn-rej-direct-request-relay` (binding: empty meet); and a
  `conn-rej-trn-unknown` case for any other value.

### 6.2 Messages

| Message | Change | Since |
|---|---|---|
| `connection.request` (cp→engine) | `transport` admits `direct` (new type `transport_eff`: `auto`, `relay`, `direct`); new `relay_addrs` (array of IPv4 or IPv6 literals, 0 to 8), always present with `direct`, empty when the CP has no TURN; the engine refuses `direct` only when the member is absent (§4.3, §5.2 step 5) | 5; `direct` sent only on sessions at 5 |
| `connection.error` (engine→cp) | `reason` (`audit_reason`) admits `transport` | engine sends it only at 5 |
| `connection.closed` (engine→cp, cp→browser) | `reason` admits `transport` | engine sends it only at 5; else `failed`. The signaling value reaches only a dashboard of the same release: CP, runtime and dashboard ship as one image |
| `inventory.snapshot` | top-level `connection` (`direct`, `auto`; absent: Use default); each `inventory_item` gains `connection`, the same | `"since": 5`, as `grants` has `"since": 2` [V `schema.json:149`] |
| operation `connection.set` (browser→engine) | new: `{key, kind: "connection.set", target: {kind: machine|terminal|app, id}, args: {mode: "default"|"direct"|"auto"}}`; permit action `connection.set` | 5 |
| `connection.create.response` | `transport` (`transport_eff`, the permit's `trn`) and `direct_by` (`resource`, `machine`, `account`, `owner`; present exactly when `transport` is `direct`); `relay` stays, absent under direct | optional: absent from an older CP means "as requested" |
| `frame/offer` | `transport` admits `direct` | frame and CP deploy together; the frame's build check reloads a stale one |
| `me.response` | `connection_default` (`auto`, `direct`) | |
| `me.connection.request` (new) | `PUT /v1/me/connection {default}` → 200 `me.connection.response {elsewhere}`: how many of the user's established connections in other sessions were minted with a `trn` other than `direct` and would now resolve direct (C4) | |
| `machine.list.response` items | `connection` (`direct`, `auto`, absent), `connection_lost` (bool, §10.4) and `overrides` (the IDs of resources whose own setting is Auto while the machine's is Direct only, C7) | |
| `connection.floor.clear.request` (new) | `POST /v1/machines/{machine_id}/connection/floor {resource?}` → 204 (§10.4, auth below) | |
| problems | `direct_only` (409, new); `engine_outdated` (409, existing) on `POST /v1/connections` and the tab route | |

`connection.create.request`, `tab.connection.create.request` and their signatures are unchanged
(§3.1). `transport` keeps `auto`, `relay` [V `schema.json:21`].

### 6.3 `direct_by`

What the UI names (§11). `resource`, `machine`: the owner's own setting there. `account`: the
connecting user's own default (the owner's for the owner, the guest's for a guest whose owner's
side is Auto). `owner`: anything on the owner's side, for a guest; a guest is not told which scope.

### 6.4 Control version 5

`VersionDirect = 5` [V `internal/protocol/wire/codec.go:57-77`]: `trn=direct`, the inventory
members, `connection.set`, the reasons. Versions are cumulative, as 3 and 4 are. The engine adds 5
to `supportedProto` [V `internal/engine/host/control.go:44-55`]; the CP adds it to `SharingProto`
[V `engine.go:55-56`]. A CP with sharing off speaks 1 only today [V `engine.go:60-65`]; it will
negotiate up to 5 too (§17 D6): its sharing routes stay closed and it mints no `share.grant` or
guest permit, so the engine admits only the owner. DO-20 exercises the version 2 to 4 inventory
members (`grants`, `attached_by`) on a sharing-off CP at 5.

## 7. Inventory and the dashboard's view

- The engine's `Snapshot` [V `internal/engine/resources/inventory.go:25-40`] reports `connection` on
  the snapshot and on each item at 5. `connection.set` bumps the inventory sequence as a rename does.
- The CP stores the machine's in `inventories.connection` and the items' with them (§4.2), and
  `GET /v1/machines` and `GET /v1/machines/{id}/resources` return them. A guest sees neither:
  `shared.list.response` gains nothing.
- The dashboard shows a setting only for a machine whose session is at 5
  (`ENGINE_FEATURES.directOnly`, [V `web/dashboard/src/lib/engine-features.ts:25-50`]).

## 8. Guests and shares

- **Governed by the owner, always.** `S_guest = S_owner ∧ guest default` (§3.2). The CP computes
  it in `createGuestConnection`; the engine enforces `E` on every connection to the resource, the
  guest's included, so a guest's request, a guest's permit or a CP that minted a guest `auto` on a
  direct-only resource all end direct (§5.2).
- **A guest cannot loosen it.** A guest has no operation permit (operations are
  `authz.MachineOperate`, the owner's [V `api.go:310`]; `connection.set` passes `admitGrant`
  only for the owner [V `ops.go:136`; `internal/engine/resources/admit.go:46-49`], and
  `guestAdmitted` must never admit it, which DO-7 asserts); a guest's request can ask `relay` only,
  which under direct is refused `direct_only`; a guest's harvested TURN credential (their shared
  pool's) does not get a pair through Lem's relay (§5.2 step 5).
- **What a guest sees.** "Direct only" in the status, `direct_by: owner` as "Direct only: set by
  {owner}." and, when it fails, C26's words with Try again only. A guest's Connection
  dialog has no Relay only button under direct only, as the owner's has none.
- **Pools and limits.** A direct guest connection mints no TURN credential, so it spends nothing
  of the guest's shared pool (ADR-0015 §8.4) or quota. It still counts in the guest's two
  connections per resource, the share's limit and the engine's guest caps, and an attempt given up
  before it connected is named in `replaces` as today [V `api.go:174-193`].
- **Tightening.** The owner setting a shared resource to Direct only closes a guest's relayed
  connection (`transport`); the guest's page reconnects once, and the guest then sees either a
  direct connection or C26's failure.

## 9. Own tabs

- The tab's `POST /__lem/tab/connections` runs the same `connect` [V `tabs.go:1303-1330`], so §5.1
  applies unchanged; its signed bytes do not change (§3.1). The response's `transport` and
  `direct_by` reach the shell through `tab/session.ts` [V `web/dashboard/src/tab/session.ts:283-293`]
  as through the dashboard's API.
- The Connection dialog is the same component in the Workspace and the tab (ADR-0014 §7.1,
  [V `web/dashboard/src/components/dialogs/ConnectionDetails.tsx:16-24`]); §11.3 applies to both.
  Its "Connection setting" button opens the dashboard page that holds the setting (C23) in a new
  tab from an own tab, since the tab is on the frames' domain; for a guest there is none.
- The setting stays off the tab's bar and dialog, as ADR-0014 §7.1 decided.

## 10. Version skew and state

### 10.1 New CP, engine below 5

- Machine and resource settings cannot exist on it (no `connection.set`, which the CP refuses
  `engine_outdated` on a session below 5, as `app.discover` [V `api.go:340-343`]). The machine
  page shows the setting disabled with the update line (C10).
- An account default of Direct only (or a guest's own) reaching it: **409 `engine_outdated`**, no
  permit. The user changes their default, or the machine is updated. This is the deliberate cost of
  "never loosens itself"; choosing the default names such machines first (C2, §17 D5).

### 10.2 Engine at 5, CP below

The CP negotiates at most 4: it sends neither `direct` nor `connection.set`, and the snapshot has
no `connection`. The engine **still enforces** any setting it holds (§5.2 is the engine's, not the
session's): an `auto` permit runs direct, a `relay` one is refused `transport` (reported as
`failed`/`lease`, the reasons a version-4 CP knows). Nothing can change the setting until the CP is
upgraded. Fail closed.

### 10.3 Engine rollback

Schema 4 (§4.1): an earlier engine runs degraded and serves no stream; `lem update` refuses the
rollback. An engine that has never held a setting rolls back freely.

### 10.4 State lost on the machine

A corrupt `state.json` is renamed aside and a fresh state begins [V `state.go:16-24`]: the engine's
settings are gone, and it would report Use default. Under "never loosens itself" the CP does not
follow: when a snapshot with a **new `state_id`** reports a looser machine or resource setting than
the CP's stored one, the CP writes a `connection_floors` row for that scope and keeps resolving it
as Direct only; `machine.list.response` says `connection_lost`, and the machine page says so (C12,
C16). The engine itself enforces only what it holds; the CP and the frame enforce the floor.

- **Only on sessions at 5.** A floor never applies to a session below 5: such an engine cannot
  hold a setting, and the machine page already shows its outdated-engine state (C10). The row is
  kept and applies again if the machine comes back at 5. This removes the lock-out the review
  found (state lost **and** an older engine: Direct only resolved, `connection.set` refused, no way
  back in through Lem).
- **Cleared two ways.** The owner's next `connection.set` on the scope whose result is
  `succeeded`, whatever its value; or the owner's **Use default** on the floored scope, which on a
  floor is a CP action (`connection.floor.clear.request`) that needs no engine (offline, busy or
  refusing) and is audited `connection.floor_cleared`. The engine already holds Use default after
  its state was lost, so the action makes the CP's view match the engine's; it sets no new value.
  The label is the setting's own: no third term.
- **The clear route's authorisation**, as `renameMachine` and `revokeMachine` have theirs
  [V `api.go:597-641`]:
  - registered with `HandleCookie`, so it gets every cookie route's browser checks (Origin,
    `Sec-Fetch-*`) and the page-user binding (`Lem-User`), the CSRF defence the other owner routes
    rely on;
  - a live session suffices, with **no step-up**, as for revoke and rename (D3);
  - anyone but the machine's owner, a guest of any of its resources included, gets the uniform
    `not_found`, the same answer as an unknown machine;
  - `resource`, when given, must be a resource of that machine in the stored inventory, else
    `not_found`;
  - with no floor on the scope it is a no-op: 204, and no audit row is written.
- **No other lock-out.** `connection.set` travels over the control session, not a WebRTC
  connection, so a machine with no direct path can still be loosened; only the owner's own
  engine's snapshots create a floor; a re-enrolled machine has a new `machine_id` and no floor.

## 11. Interface and copy

**The rule.** Controls carry labels only. Text appears in two cases and no other:

1. **The reason for a state:** a failure, an outdated engine, a lost setting, an override ("Auto
   (overrides {machine})").
2. **The moment of choosing, when the choice has an effect now:** choosing Direct only on a
   machine that has Auto overrides names them; choosing it as the account default while machines
   run an engine below 5 names them; choosing it while panes are relayed says they reconnect. Said
   once, in a confirmation or a toast at the choice, never left standing under a control.

No section description, no heading that repeats the pressed button, no helper line under a
control, no hedging. "Direct only" and "Auto" are capitalised as setting names; inside a status
phrase "direct only" is lower case. The terms are the setting's values (**Use default**, **Direct
only**, **Auto**) and the Connection dialog's existing per-connection buttons (**Relay only**,
**Allow direct** [V `ConnectionDetails.tsx:111-122`]); "Allow relay" is not a term.

### 11.1 The direct reason: one vocabulary for settings and the allowance

`direct_by` (§6.3) and the allowance's `relay` note (`exhausted`, `unavailable`) are one input,
the connection's **direct reason**; every surface reads it through one function (replacing
`RELAY_NOTE`/`relayNote` [V `connection.ts:328-345`]). `{owner}` is the share's owner name through
`toastName` [V `web/dashboard/src/lib/sharing.ts:56`], as every owner name in a guest's view.

| Reason | Words |
|---|---|
| `resource` | Direct only: set for this terminal. / Direct only: set for this app. |
| `machine` | Direct only: set for {machine}. |
| `account` | Direct only: your default. |
| `owner` | Direct only: set by {owner}. |
| `exhausted`, own pool | Direct only: relay allowance for your machines used up. *(unchanged)* |
| `exhausted`, shared pool | Direct only: relay allowance for what is shared with you used up. *(unchanged)* |
| `unavailable` | Direct only: the relay is unavailable right now. *(unchanged)* |

### 11.2 Where each setting lives

- **Account default:** the Settings page, a row labelled **Default connection** before **Relay
  usage** [V `web/dashboard/src/components/pages/SettingsPage.tsx:198-205`], with the button group
  **Auto**, **Direct only** (`aria-pressed`, the program copy setting's shape
  [V `ProgramCopySetting.tsx:63-77`]). No description, no heading echoing the value.
- **Machine:** the machine page, a row labelled **Connections** beside program copy
  [V `web/dashboard/src/components/MachineView.tsx:360`], owner only: **Use default**, **Direct
  only**, **Auto**; a change is a `connection.set` operation through `operate.ts`, the pressed
  button spinning until its result.
- **Terminal or app:** the resource dialog [V `web/dashboard/src/components/dialogs/ResourceDialog.tsx:16-25`],
  owner only, a row labelled **Connections** with the same three buttons.
- Guests have none. The Connection dialog has none (ADR-0014 §7.1); it links to them (C23).

### 11.3 The copy table

Every string the feature adds or changes. `{v}` is `v0.1.11`; `{update}` is
`engineUpdateSentence` [V `engine-features.ts:102-115`].

| # | Surface | When | Text | Controls |
|---|---|---|---|---|
| C1 | Settings | always | label "Default connection" | **Auto**, **Direct only** |
| C2 | Settings | choosing **Direct only** while the user's machines include engines below 5 | confirmation titled "Direct only", body "{machine} and {machine} need Lem Engine {v} or later and won't connect until updated." | **Direct only**, **Cancel** |
| C3 | Settings | the choice is made and panes in this browser were relayed and now resolve direct | toast "{n} open panes reconnect directly." | |
| C4 | Settings | the choice is made and `elsewhere` (§6.2) is above 0 | toast "Connections open in other browsers keep their route until they reconnect." | |
| C5 | Settings | the save failed | the page's error alert "Couldn't save the default connection." | |
| C6 | Machine page | always (owner, engine at 5) | label "Connections" | **Use default**, **Direct only**, **Auto** |
| C7 | Machine page | the machine is Direct only and resources override it | "Auto: {resource}, {resource}", each name a link to its resource dialog | |
| C8 | Machine page | choosing **Direct only** while resources are set to Auto | confirmation titled "Direct only for {machine}", body "{resource} and {resource} stay on Auto." | **Direct only**, **Cancel** |
| C9 | Machine page | choosing **Direct only** while panes in this browser to the machine are relayed | C8's body adds "{n} open panes reconnect directly."; without C8, a toast with that sentence | |
| C10 | Machine page | engine below 5 | "Needs Lem Engine {v} or later. {update}" | the three buttons, disabled |
| C11 | Machine page | machine offline | `title` "{machine} is offline" on the disabled buttons (the resource dialog's rule for Stop and Delete) | disabled |
| C12 | Machine page | a floor (§10.4) | amber alert "{machine} lost its Direct only setting. Its connections stay direct only." | the three buttons; **Use default** clears the floor |
| C13 | Machine page | the operation failed | the operation's error, as Stop and Delete show it | |
| C14 | Resource dialog | always (owner, engine at 5) | label "Connections" | **Use default**, **Direct only**, **Auto** |
| C15 | Resource dialog | Auto here while the machine is Direct only | "Auto (overrides {machine})" | |
| C16 | Resource dialog | a floor on this resource | "Lost its Direct only setting. Its connections stay direct only." | as C12 |
| C17 | Resource dialog | choosing **Direct only** while panes in this browser are relayed | toast "{n} open panes reconnect directly." | |
| C18 | Connection dialog | State, direct only in force | "Connected · direct only" / "Connecting…" / "No direct path" | |
| C19 | Connection dialog | Path | "Direct only"; not connected: "Direct only; not connected" | |
| C20 | Connection dialog | Detail | the direct reason (§11.1) | |
| C21 | Connection dialog | body | today's sentence, unchanged [V `ConnectionDetails.tsx:104-107`]; nothing added | |
| C22 | Connection dialog | direct only in force, any reason | | **Relay only** and **Allow direct** hidden; **Reconnect (n)** as today |
| C23 | Connection dialog | owner, reason `resource`, `machine` or `account` | | **Connection setting**: closes the dialog, opens the resource dialog, the machine page or Settings (from an own tab, in a new dashboard tab) |
| C24 | Pane, own tab | direct, 15 s and not established | title "Connecting…", body "No direct path yet." | |
| C25 | Pane, own tab | direct, failed before established | title "No direct path to {machine}", body the direct reason | **Try again**; owner, setting reasons: **Connection setting** |
| C26 | Pane, own tab, guest | the same | title "No direct path to {owner}'s {terminal|app}", body "Direct only: set by {owner}." or "Direct only: your default." | **Try again** |
| C27 | Pane, own tab | `engine_outdated`, owner | title "Couldn't connect", body "Direct only needs Lem Engine {v} or later on {machine}. {update}" | **Try again**, **Connection setting** (Settings) |
| C28 | Pane, own tab | `engine_outdated`, guest | title "Couldn't connect", body "{owner} needs to update Lem Engine for Direct only." | **Connection setting** (Settings) only when the reason is the guest's own default (`direct_by: account`); none when it is the owner's side |
| C29 | Pane, own tab | `direct_only` (Relay only asked) | title "Relay only is off", body the direct reason | **Connect directly** (reconnect with `auto`) |
| C30 | Pane, own tab | §5.4's check refused the attempt | title "Couldn't connect", body "Direct only was not applied." | **Try again** |
| C31 | Pane, own tab | closed `transport` (a tightening) | title "Connecting…", body "Direct only is now on; reconnecting." | |
| C32 | Status bar, pane chip | open, direct | "Connected directly (direct only)"; `pathWord` "direct only" | |
| C33 | Status bar | open, allowance reason | as today: the allowance reason after the words | |

The status bar does not repeat a setting reason while open (the Connection dialog has it)
[V `web/dashboard/src/components/workspace/StatusBar.tsx:27-44`, `conn.ts:125-197`].

### 11.4 User guide

What is not a state's reason goes to the user guide, not the dashboard (build plan, PR 7): some
networks cannot connect directly (both ends behind symmetric NAT, UDP blocked); Lem's STUN server
sees both public IP addresses and each end sees the other's, so **Relay only**, not Direct only, is
the way to hide addresses from the other end; the connection is end-to-end encrypted (DTLS) either
way, and the relay sees only encrypted bytes and their metadata; the account default is applied by
the control plane, machine and resource settings by the machine itself.

## 12. Audit

| Event | Actor | Reason |
|---|---|---|
| `user.connection_default` (new) | the user | `auto` or `direct` |
| `connection.setting` (new, on `connection.set` succeeded) | the owner | `<machine|terminal|app>=<default|direct|auto>`, with the machine and resource columns |
| `connection.setting_lost` (new, §10.4) | none | `machine` or the resource ID |
| `connection.floor_cleared` (new, §10.4) | the owner | `machine` or the resource ID |
| `permit.rejected_by_host` (existing) | | the new reason `transport` |

## 13. Threats

### 13.1 What it protects

| Adversary or fault | Control | Residual | Tests |
|---|---|---|---|
| The relay's operator, host provider or logs (encrypted bytes, IPs, timing, volume) | No TURN credential minted; no relay candidate gathered, sent or accepted; a relayed pair closed at selection, before DTLS | ICE connectivity checks a hostile browser sends through the relay before the pair is refused (no DTLS, no data) | DO-1..DO-6 |
| CP bug or stale view minting `auto`/`relay`, or TURN credentials, for a **machine or resource** scope | Engine's floor (§5.2), regardless of the permit; frame's filters (§5.3) | — | DO-3, DO-4, DO-7 |
| CP bug minting `auto` for a user whose **account default** (or a guest's own default) is Direct only | Enforced by the CP alone; the dashboard's second check (§5.4) refuses the offer. The engine does not know the account default, and the frame keys off the CP's answer | Both checks are code the CP serves: no defence against a compromised CP | DO-2, DO-18 |
| Guest trying to loosen (request, permit replay, own TURN credentials from either pool) | Meet only tightens; `direct_only` refusal; relay-end and relay-address pair checks with the CP's `relay_addrs` | A relay not run by Lem (§13.2) | DO-5, DO-12 |
| Guest poisoning the relay-address check (fake `typ relay` candidates naming another's address) | The set is per connection (§5.2 step 3) | Only the guest's own connection is affected | DO-5 |
| Downgrade by version skew | CP refuses `engine_outdated`; engines below 5 refuse `trn=direct`; engine at 5 enforces under an old CP | — | DO-8, DO-9 |
| Downgrade by engine rollback | Schema 4; degraded engine serves no stream; rollback floor | — | DO-10 |
| Loosening by state loss | CP floor (§10.4), sessions at 5 | The engine alone (no CP view) forgets; an engine below 5 after state loss is not floored (it shows outdated) | DO-11 |
| Hostile script in the frame's origin altering the RTCPeerConnection | Engine enforcement (machine and resource scopes) | Account default: as the third row | DO-4 |

### 13.2 What it does not protect

- **IP addresses.** Lem's STUN server sees both public addresses; the peers exchange host and
  server-reflexive candidates, so the browser (a guest's too) sees the machine's addresses, LAN
  ones included (pion publishes host candidates as IPs; no mDNS is configured
  [V `conn.go:160-171`]). This is today's `auto` behaviour; Direct only does not add to it.
  Relay only is the opposite choice and the one that hides addresses from the other end.
- **The CP still signals.** It learns candidates, fingerprints, timing and permit metadata
  (ADR-0002 §12, signaling-only).
- **A compromised CP.** It can mint a `connection.set` operation that loosens the setting
  (journaled by the engine, reported in inventory, audited), and it can already give the browser
  a fake host key (ADR-0002 §12 [V `docs/adr/0002-identity-enrollment-and-connection-permits.md:841-845`]).
  Direct only defends against CP **bugs**, as owner-only admission does; owner-signed operations
  (ADR-0002 §14) are the seam that would close this (§17 D2). Until then a compromised CP
  loosens it silently but for the engine's operation journal and the CP's audit.
- **A relay Lem does not run.** A browser user's own TURN server appears to the engine as a
  peer-reflexive address it cannot tell from a NAT. The setting keeps traffic off **Lem's** relay;
  the user's own relay is their own path.
- **A pair change after open.** If the engine's own ICE side re-selects a pair after the
  connection is open, packets flow on the new pair until the hook closes the connection: bounded
  by the callback, and reachable only through the engine's own re-selection (the engine is the
  offerer and ICE-controlling, and Lem makes no ICE restart).
- **A program change behind an app.** The setting belongs to the app entry the owner created (its
  port), as its name does; a different program serving that port keeps the entry's setting. App
  and terminal IDs are random and never reused, and `app.delete` removes the setting with the row.
  An inherited Auto is the owner's statement about that entry; it is not reset on a program change
  (the engine pins programs only for shared apps, ADR-0013 §5.2).
- **On-path observers** see addresses either way; DTLS keeps content from all of them.

## 14. Tests

Every control has a test that fails without it: plant the attack, watch it fail, then land the
control. Security assertions start with `SECURE:` (Go) or `[secure]` (Playwright, vitest).

### 14.1 The three SECURE fail-first tests (one per enforcement point)

| ID | Point | Test | Planted attack it must catch |
|---|---|---|---|
| DO-1 | CP | `internal/cp/live`: `TestSecureDirectOnlyMintsNoRelay`: a machine whose stored inventory says `direct`; owner, own-tab and guest requests for `auto` → `SECURE:` permit `trn=direct`, `ice_servers` without a `turn:`/`turns:` URL or credential, no `relay.Minted` call; `relay` → `direct_only`, nothing minted | `resolveTransport` returning `auto` |
| DO-3 | Engine | `internal/engine/host`: `TestSecureDirectOnlyEngineIgnoresPermit`: setting `direct` held; a permit `trn=auto` with TURN servers in the request (the harness's TURN, `harnessOpts{turn: true}` [V `internal/engine/host/connect_test.go:473-505`]) → `SECURE:` no relay candidate gathered or sent; a browser that is relay-only → closed before `established` with `transport`; a permit `trn=relay` → `connection.error` `transport`, no PeerConnection | the verifier floor removed (`E` ignored) |
| DO-4 | Frame | `web/tests-runtime/tests/specs/direct.spec.ts`: the fake CP hands a TURN server with `transport: direct` and the fake host sends a relayed candidate → `[secure]` no relay candidate leaves the frame, none is added, and a relayed path tears down `failed` | each of mutations §14.3 |

### 14.2 The rest

| ID | Where | What |
|---|---|---|
| DO-2 | `internal/cp/live` | precedence table §3.3 row by row, owner and guest; `direct_by` values |
| DO-5 | `internal/engine/host` | `TestSecureDirectOnlyRemoteRelayIgnored`: remote `typ relay` candidates not added; a prflx remote at a `relay_addrs` address (IPv4 and IPv6) or at a dropped candidate's address closes the pair; a dropped candidate's address in one connection does not affect another; `direct` with no `relay_addrs` member is refused; `direct` with an empty `relay_addrs` (a STUN-only deployment) connects directly |
| DO-6 | `internal/engine/host` | `TestDirectPairCheckBothEnds` (unit, upstream's `isRelay`); `SECURE:` a relayed pair is closed at selection and the engine's DTLS transport never answers on it; the hook re-checks after establishment |
| DO-7 | `internal/engine/host`, `internal/engine/resources` | tightening closes a relayed live connection (owner's and guest's) with `transport`; loosening closes nothing; `SECURE:` a guest's operation permit for `connection.set` is refused; `SECURE:` a terminal-scoped `connection.set` permit used on the machine target is refused (`inScope`) |
| DO-8 | `internal/cp/live` | `SECURE:` account default direct, engine session at 4 → `engine_outdated`, no permit, no credential |
| DO-9 | `internal/protocol` | vectors §6.1; `SECURE:` a request hint of `direct` never loosens a `relay` permit and a `relay` hint never loosens a `direct` one (both refused) |
| DO-10 | `internal/engine/resources/state` | schema 4 written only with a setting; a schema-3 reader degrades |
| DO-11 | `internal/cp/live` | a snapshot with a new `state_id` and a looser setting → floor kept, `connection_lost`; cleared by a `succeeded` `connection.set` and by the owner's CP action (audited); `SECURE:` the clear route from a guest of the machine's resource, or from another user, is `not_found` and the floor stays; a `resource` not on that machine is `not_found`; a clear with no floor is 204 with no audit row; a session below 5 is not floored, and the row applies again at 5 |
| DO-12 | `e2e/probe` | `TestDirectOnlyHarvestedCredential`: the probe takes a direct permit for machine b, then connects through coturn with a credential minted for another of its connections, withholding the relay candidate → `SECURE:` never established, engine reason `transport`, closed before DTLS. Runs on the topology's address family (IPv4); DO-5 covers IPv6 and DO-19 a STUN host other than the TURN host |
| DO-13 | `e2e/probe` | `TestDirectOnlyBehindNAT`: machine c (behind `nat`, which carries nothing between `lan` and the browsers or the probe [V `e2e/README.md:153-154`]) set Direct only → `SECURE:` no connection, zero coturn allocations for the user's handles; machine b → direct |
| DO-14 | `e2e/probe` | guest S-20 / SA-13 / OT-23: the owner's resource Direct only and the guest's own default Direct only, through the dashboard route and the tab route |
| DO-15 | `e2e/tests/specs/direct.spec.ts` (all three browser lanes) | owner sets c Direct only on the machine page; a terminal on c shows "No direct path to c" with "Direct only: set for c." after the handshake deadline, **no relay attempt after 15 s** (`[secure]`: no `POST /v1/connections` with `transport: relay`, no allocation); machine b shows "Connected · direct only"; the Connection dialog has no Relay only |
| DO-16 | `e2e` `allowance` lane | a direct connection works while the user's allowance is used up and while the meter fails closed (no meter read) |
| DO-17 | `web/dashboard` vitest | copy table §11.3 exactly, and nothing else on those surfaces; buttons hidden; no auto-reconnect before establishment; one reconnect on `transport`; C2, C4, C8 shown only when their condition holds |
| DO-18 | `web/dashboard` vitest | `[secure]` the user's default is `direct` and the CP answers `transport: auto`, or a permit whose `trn` is `auto`, or a TURN entry → no offer is posted to the frame (C30); the same for a guest's own default and in the own-tab shell |
| DO-19 | `internal/cp/config` | the start-up check (§4.3): TURN with empty `relay_addrs`, and a `stun:`/`turn:` host resolving to an address not listed (A and AAAA), each refuse to start |
| DO-20 | `internal/cp/live` | a sharing-off CP negotiates 5; a snapshot carrying `grants` and `attached_by` is taken without admitting any guest: reconciliation revokes every grant, no guest permit is minted, sharing routes stay `not_found` [A: reconciliation runs with sharing off; PR 3 confirms it or adds it] |

### 14.3 Mutation entries

`web/tests-runtime/fakecp/mutations.json` (runtime, `scripts/runtime-mutations.sh`), each guarded
by DO-4's `[secure]` spec:

- `direct-ice-servers`: remove the STUN-only filter on `ice_servers` under direct.
- `direct-local-filter`: remove the local ` typ relay` drop under direct.
- `direct-remote-filter`: remove the remote ` typ relay` drop under direct.
- `direct-pair-check`: remove the teardown on a relayed path at open.

`web/dashboard/mutations.json` (`scripts/dashboard-mutations.sh`), guarded by DO-17:

- `direct-no-fallback`: arm the 15 s fallback under direct.
- `direct-no-relay-button`: show Relay only under direct.
- `direct-default-check`: remove §5.4's check (guarded by DO-18).

Go controls are proven by the plant in each test (§14.1), as `TestSelectedPairMustBeRelayedWhenRequired`
does with its hook [V `internal/engine/host/review_test.go:245-256`]: the engine harness gains a
hook that disables the floor, and DO-3 must fail with it set.

### 14.4 Review

Each of the engine, CP and frame PRs gets an independent adversarial security review against this
section before merge, as the sharing and own-tab PRs had.

## 15. Alternatives rejected

1. **Host candidates only (BitBang's `-norelay`).** Most direct paths across the internet need
   server-reflexive candidates; host-only would fail almost everywhere outside a LAN.
2. **A CP-only setting (no engine state).** The engine could not enforce anything against a CP
   bug, which is the point of the second and third enforcement points (ADR-0010 §2 item 4's
   reasoning for grants).
3. **Silently minting `auto` with STUN only for an engine below 5.** Works in practice but drops
   the engine's enforcement without saying so; refused (§10.1).
4. **Attesting the engine's floor in `M_host`.** Would let the dashboard show the engine's view
   authenticated, at the cost of a new host-proof format for every engine and browser. The engine
   enforces; the dashboard only displays.
5. **Signing the allowance's direct-only.** The allowance is a cost bound decided at mint; no relay
   pair can form without a credential. Same words, same status, unsigned (§11.1).
6. **Denying direct-only machines' addresses at coturn.** coturn's peer deny list is static
   configuration; per-machine dynamic lists would need a coturn admin channel. The engine's
   relay-address check (§5.2 step 5) covers the case.
7. **A per-connection "Direct only" button in the Connection dialog.** Not approved, and it would
   make the setting look transient; the dialog links to the setting instead (ADR-0014 §7.1).

## 16. Build plan

Every PR: license headers on new files, `scripts/check-terms.sh`, the checks of what it touches,
and the relevant e2e lane locally; CI runs the full gate. No PR merges itself. Engine, CP and frame
PRs get an independent security review (§14.4).

| # | PR | Scope | Files (main) | Tests | Release |
|---|---|---|---|---|---|
| 1 | **Wire and protocol** | `TransportDirect`, `Meet`, `ReasonTransport`; `ConnectionClaims.Validate` admits `direct`; `ConnBinding` enum; `VerifierConfig.Transport` (unused until PR 2: nil means no floor); schema §6.2 with `"since": 5`; `VersionDirect` defined but **not offered** by either side; codegen, `messages.md`, `lem-wire.js`/`.d.ts`, wire and permit vectors | `internal/protocol/{permit,verifier,authz}.go`, `internal/protocol/wire/{schema.json,codec.go,messages.go,gen/main.go}`, `internal/protocol/vectorgen/main.go`, `protocol/`, `docs/protocol/messages.md`, `internal/control/web/lem-wire*.{js,d.ts}` | DO-9; vectors; wire round trips | none |
| 2 | **Engine** | state schema 4 (§4.1); `connection.set` (rename's single write, `share.grant`'s target rule, `inScope` binding the target); inventory members; the verifier floor; `conn.go` §5.2 steps 2-6 (pair check at selection, per-connection relay-address set, `relay_addrs`); hello offers 5 | `internal/engine/resources/{state/state.go,state/store.go,ops.go,inventory.go,resource/resource.go,manager.go}`, `internal/engine/host/{conn.go,facade.go,control.go,engine.go}` | DO-3, DO-5, DO-6, DO-7, DO-10; `scripts/go-test.sh` | **engine release** (the first after v0.1.10; written v0.1.11 below) |
| 3 | **Control plane** | migration 19; 5 negotiated with sharing on or off (§6.4); `resolveTransport`; `connect`/`createGuestConnection` §5.1; `relay_addrs` config, its start-up check, and `connection.request`; `opActions` and machine target for `connection.set`; tighten on `succeeded`; `PUT /v1/me/connection` with `elsewhere`, `me.response`; machine list `connection`, `connection_lost`, `overrides`; floors and their clear action (§10.4); audit §12; the deploy bundle renders `relay_addrs` | `internal/cp/store/{migrations.go,store.go,reader.go}`, `internal/cp/live/{api.go,sharesapi.go,browser.go,inventory.go,engine.go}`, `internal/cp/config/config.go`, `internal/cp/turn/turn.go`, `internal/cp/signing/issue.go`, `internal/cp/auth/` (me), `internal/cp/audit/audit.go`, `deploy/control/control.json.template` and its render step | DO-1, DO-2, DO-8, DO-11, DO-19, DO-20 | CP deploy (schema 18 → 19, forward only: backup first) |
| 4 | **Browser frame** | `lem-frame.js` §5.3; fake CP and fake host gain a TURN-under-direct and a relayed-candidate mode | `internal/control/web/lem-frame.js`, `web/tests-runtime/{fakecp,fakehost}`, `web/tests-runtime/tests/specs/direct.spec.ts`, `web/tests-runtime/fakecp/mutations.json` | DO-4 and its four mutations; `scripts/runtime-e2e.sh`, `scripts/runtime-mutations.sh` | with the CP |
| 5 | **Dashboard** | `connection.ts` §5.4 (the default's check) and §5.5; one direct-reason function replacing `RELAY_NOTE`; the three setting rows with their confirmations and toasts (C1-C17); Connection dialog; pane, own tab and status words; `ENGINE_FEATURES.directOnly = 'v0.1.11'`; the tab shell reads the response members and runs the same check | `web/dashboard/src/runtime/connection.ts`, `src/components/{dialogs/ConnectionDetails.tsx,dialogs/ResourceDialog.tsx,workspace/conn.ts,workspace/Panes.tsx,workspace/StatusBar.tsx,own-tab/OwnTab.tsx,pages/SettingsPage.tsx,MachineView.tsx,shell/Sidebar.tsx,RelayUsage.tsx}`, a new `ConnectionSetting.tsx`, `src/lib/engine-features.ts`, `src/api/{client,types}.ts`, `src/tab/session.ts`, `web/dashboard/mutations.json` | DO-17, DO-18; dashboard checks; `scripts/dashboard-mutations.sh` | with the CP |
| 6 | **End to end** | probe and Playwright specs; a direct-only scenario per browser lane; allowance lane; the e2e control configs gain `relay_addrs` | `e2e/probe/probe_direct_test.go`, `e2e/tests/specs/direct.spec.ts`, `e2e/tests/lib/lem.ts`, `e2e/config/control*.json`, `e2e/README.md` | DO-12 to DO-16 | none |
| 7 | **User guide** | the guide's first page, `docs/guide/connections.md`: §11.4's facts, the three settings and where they live, what each failure means; linked from the README | `docs/guide/connections.md`, `README.md` | `scripts/check-terms.sh` | with the CP deploy |

**Order and the minimum engine version.** PR 1 and PR 2 merge first and the engine is released
(v0.1.11, signed by the owner). An engine at 5 under today's CP behaves as before (it holds no
setting; §10.2). Then PRs 3, 4 and 5 merge and deploy together (CP, runtime and dashboard ship as
one image); PR 6's specs land with PR 3 if the reviewer prefers each PR to carry its e2e, since the
harness builds the engine from the same checkout. Deploying the CP **before** the engine release
would let a user set an account default that every machine answers with `engine_outdated` (§17 D5).
The feature needs **Lem Engine v0.1.11 or later** on a machine for machine and resource settings,
and for any direct connection to it.

**Imported files.** None of the files above is imported: `scripts/fork-upstream.sh map` lists
under these trees only `internal/control/web/{bootstrap.*,connection.js,device-shim.js,label-*,runtime-common.js,sw.js,ws-shim.js,favicon.png}`,
`internal/engine/session/*`, `internal/engine/framequeue/*`, `internal/engine/turnlog/*` and
`internal/engine/peer/connection.go` (absent). `lem-frame.js`, `conn.go` and the resources package
are Lem's. If a build step finds it must change any mapped path (`connection.js` would be the
likely one, if the frame's SWSP layer had to learn the close reason), that change gets its
`docs/fork/UPSTREAM.md` entry in the same commit.

## 17. Working decisions

Each item names its source. **Owner** means the owner ruled on it; **recommended** means the tech
lead recommended it and the independent reviewer agreed, and the owner has seen it and **not yet
ruled**. Recommended items stand as the working design until the owner rules.

- **D0. Schedule.** *Owner, 2026-12-09.* The build comes after v0.1.10; its engine release is
  v0.1.11.
- **D1. A resource's Auto overrides its machine's Direct only.** *Owner, 2026-12-03* (part of the
  approved feature: three scopes, most specific wins). The review's condition, recommended and
  reviewer-agreed, owner not yet ruled: the machine page lists the overrides (C7) and choosing
  Direct only on the machine names them at that moment (C8).
- **D2. No local lock now.** *Recommended, reviewer agreed, owner has not ruled.* A compromised CP
  can already intercept the connection (ADR-0002 §12); owner-signed operations (ADR-0002 §14) are
  the general fix. §13.2 states what a compromised CP can do meanwhile.
- **D3. No re-authentication before loosening.** *Recommended, reviewer agreed, owner has not
  ruled.* ADR-0007 asks for it only to approve or replace a machine; the change is the owner's,
  journaled by the engine and audited by the CP.
- **D4. An account default change applies to new connections.** *Recommended, reviewer agreed,
  owner has not ruled.* This browser's relayed panes reconnect at once (C3); other browsers'
  relayed connections stay relayed until they next connect, said at the choice only when there
  are any (C4). Machine and resource changes close relayed connections everywhere, since the
  engine knows the pair.
- **D5. The engine is released first** (v0.1.11), then the CP and dashboard that offer the
  setting; choosing the Direct only default names the user's machines still below 5 (C2).
  *Recommended, reviewer agreed, owner has not ruled* (the owner's schedule, D0, is compatible).
- **D6. Sharing-off control planes negotiate 5**, with DO-20 testing the version 2 to 4 paths
  there. *Recommended, reviewer agreed, owner has not ruled.*

## 18. Changes to earlier decisions (on acceptance)

- ADR-0002 §8.1: "`trn` is `auto` or `relay`" becomes `auto`, `relay` or `direct`, combined by
  meet; N-26 gains its direct twin (DO-3).
- ADR-0006 Appendix C.7: the allowance's words are kept and joined to §11.1's set; the Connection
  dialog no longer offers Relay only while the allowance is used up.
- ADR-0010 §6.4 "Transport", ADR-0013 §8 "Direct only", ADR-0014 §10 "Direct only": made precise
  by §3 and §8 here; S-20, SA-13 and OT-23 are DO-14.
- ADR-0015 §7.7: a direct-only pane holds no relay allocation.

## Appendix A. Response to the review (`adr-0016-direct-only-review.md`)

| Finding | Disposition |
|---|---|
| S2-1 the account default has one enforcement point | Accepted. §2 item 4, §5.1 step 1 and §13.1 say so plainly; the dashboard's second check added (§5.4, C30, DO-18, mutation `direct-default-check`) |
| S2-2 the relay-address check depended on deployment accidents | Accepted. `relay_addrs` (both families) from CP configuration, sent in `connection.request` (§4.3, §5.2 step 5, §6.2); start-up check (DO-19); A and AAAA of every ICE URL host; per-connection dropped-candidate set; the production evidence corrected |
| S2-3 the state-loss floor could lock an owner out | Accepted. No floor on a session below 5; the owner's audited CP action clears it without the engine (§10.4, C12, C16, DO-11). Its label is the setting's own **Use default**; "Allow relay" is not introduced |
| S2-4 Auto overrides not shown on the machine page | Accepted. C7 lists them; C8 names them when Direct only is chosen; `overrides` in the machine list |
| S2-5 §11 broke the copy rules | Accepted. §11 rewritten to the rule (labels only; text for a state's reason or a choice's effect now); Settings description, echo headings and the Connection dialog's STUN/IP paragraph removed; those facts moved to the user guide (§11.4, PR 7); full copy table C1-C33 |
| S3-1 DTLS before the pair check | Accepted. Check at selection, before DTLS; prflx acceptance wait under direct (§5.2 step 4, DO-6) |
| S3-2 data after a later pair change | Accepted. Stated in §13.2 |
| S3-3 dropped-address list scope | Accepted. Per connection (§5.2 step 3, §13.1) |
| S3-4 resource identity reuse | Documented (§13.2): the setting belongs to the app entry; IDs are never reused |
| S3-5 what a guest learns | Accepted. C28 shortened to "{owner} needs to update Lem Engine for Direct only."; `direct_by: owner` kept, as the point of the copy |
| S3-6 tighten only on `succeeded` | Accepted (§5.1) |
| S3-7 `transport` to an old dashboard | Noted in §6.2 |
| Tests to add | DO-5, DO-6, DO-7, DO-11, DO-12 sharpened; DO-18, DO-19, DO-20 added |
| R2-1 a STUN-only deployment could not connect Direct only | Accepted. `relay_addrs` always sent with `direct` at 5, empty without TURN; the engine refuses only an absent member (§5.2 step 5, §6.2, DO-5) |
| R2-2 the floor-clear route's spec | Accepted. Authorisation spelled out in §10.4; DO-11 gains the guest and other-user case |
| R2-3 C28's Settings button | Accepted. Shown only for the guest's own default |
| The six questions | Recorded as working decisions (§17) with their sources: D0 (schedule) and D1's override rule are the owner's; D1's condition and D2 to D6 are the review's recommendations, which the owner has not yet ruled on |
