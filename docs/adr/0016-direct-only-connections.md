# ADR-0016: Direct-only connections

- **Status:** **Proposed** 2026-12-09. Nothing is built. The design the owner approved on
  2026-12-03 is made precise here against the code as it is on `main` at `c3bc2dd`, and extended
  for what landed since: sharing (ADR-0010, ADR-0013), own tabs and their Connection dialog
  (ADR-0014), the relay pools (ADR-0015 §8.4) and the reconnect limiter. §17 holds the questions
  for the owner, each with a recommendation.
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
- p2claw's agent client reports `transport: "direct" | "relay" | "unknown"`
  [U `p2claw-agent/libs/agent-client/ts/src/index.ts:29`], the same split as the frame's `path`.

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
4. **Enforced three times** (§5): the CP mints `trn=direct` and no TURN credential; the engine
   enforces its own stored setting **whatever the permit says**, gathers no relay candidate,
   ignores relayed remote candidates and closes on a pair with a relay end or a remote address of
   Lem's relay; the frame gets no relay server and filters relay candidates both ways.
5. **Never loosens itself.** No relay fallback under direct only; a relay-only request is refused,
   not rewritten; an engine too old to enforce is refused, not downgraded; state lost on the
   machine does not loosen the CP's view (§10.4).
6. **Guests:** the owner's effective setting always governs; a guest's own default can only
   tighten it (ADR-0010 §6.4). Nothing a guest sends can loosen it (§8).
7. **Honest UI, label-only controls** (§11): status says "direct only" wherever it is in force,
   for a setting or for the allowance alike; a failure says there is no direct path and why, and
   points the owner to the setting.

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
only may relay. That is the approved "most specific wins"; the machine page and the resource
dialog show it (§11.3, §11.4). §17 Q1 asks the owner to confirm.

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

## 5. Enforcement

### 5.1 Control plane

In `connect` (the owner's, the dashboard's and the own tab's alike, ADR-0014 §5.2
[V `api.go:61-171`, `tabs.go:1327-1328`]) and `createGuestConnection` [V `internal/cp/live/sharesapi.go:1069-1200`],
after authorisation and the resource lookup and **before** `relayFor`:

1. **Resolve** `effective` (§3.2) with one function, `resolveTransport(ctx, owner, grantee,
   machine, resource, request) (transport, by, problem)`, reading the machine's and resource's
   settings from the stored inventory (`inventoryItems` [V `internal/cp/live/inventory.go:146-160`]),
   the floors (§10.4) and the two users' defaults.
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
   `transport: "direct"` and `hostICE(…, "direct")`, which already yields the STUN entries alone
   [V `browser.go:243-247,280-300`].
6. The response says `transport: "direct"` and `direct_by` (§6.3).

`resourceKind`'s existing check (the resource is on that machine) runs first, so a resource the
inventory does not list is still the uniform `not_found`.

**Tighten at once, loosen on inventory.** When an owner's `connection.set` succeeds
(`operationResult` [V `api.go:472`]), the CP applies a tightening to its view at once, from the
document it relayed; a loosening waits for the inventory that reports it. A permit minted in
between is at worst stricter than the engine's state.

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
   type; under direct a `typ relay` candidate is not added, and its address is recorded (step 5).
4. **The selected pair has no relay end.** `checkCertificate` [V `conn.go:373-400`] gains, under
   direct, `selectedPairHasRelayEnd(pc)`: local **or** remote end of type relay (upstream's
   `isRelay`, §1). Such a pair closes the connection before `established` with
   `closeReason{wire: "transport", audit: ReasonTransport}`. The same check runs on every change
   of the selected pair (`ICETransport.OnSelectedCandidatePairChange` [A: present in pion/webrtc
   v4.2.29, step 2]), after establishment too.
5. **Lem's relay by another name.** A browser holding TURN credentials from another connection
   (theirs, minted within the TTL; credentials are per user and pool, not per connection
   [V `turn.go:144-168`]) can send its checks from the relay and withhold the relay candidate; the
   engine then sees a peer-reflexive remote candidate at the relay's address. Under direct the
   engine resolves the hosts of the `stun:` URLs it was sent (Lem's coturn serves STUN and TURN on
   one host, [V `deploy/coturn/turnserver.conf:25-29`]) plus the addresses of relayed remote
   candidates it dropped (step 3), and treats a selected pair whose remote IP is one of them as
   relayed (step 4). [A: coturn's relayed address is its listening address in Lem's deployments
   (no `relay-ip` set in the template); step 2 checks it in the e2e topology and records it in
   `docs/operations`.] A relay Lem does not run is out of scope (§13.2).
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

### 5.4 Dashboard (not an enforcement point)

`ResourceConnection` [V `connection.ts`] takes the response's `transport`:

- under `direct` no 15 s fallback is armed (step 11's `offersRelay` is false already; the check is
  made explicit), and an attempt that ends **before** it was established is not reconnected
  automatically (it would fail the same way and spend the cap, N-30): it ends `failed` with §11's
  words, and Try again is the user's. A close after establishment reconnects as today;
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
| `connection.request` (cp→engine) | `transport` admits `direct` (new type `transport_eff`: `auto`, `relay`, `direct`) | sent with `direct` only on sessions at 5 |
| `connection.error` (engine→cp) | `reason` (`audit_reason`) admits `transport` | engine sends it only at 5 |
| `connection.closed` (engine→cp, cp→browser) | `reason` admits `transport` | engine sends it only at 5; else `failed` |
| `inventory.snapshot` | top-level `connection` (`direct`, `auto`; absent: Use default); each `inventory_item` gains `connection`, the same | `"since": 5`, as `grants` has `"since": 2` [V `schema.json:149`] |
| operation `connection.set` (browser→engine) | new: `{key, kind: "connection.set", target: {kind: machine|terminal|app, id}, args: {mode: "default"|"direct"|"auto"}}`; permit action `connection.set` | 5 |
| `connection.create.response` | `transport` (`transport_eff`, the permit's `trn`) and `direct_by` (`resource`, `machine`, `account`, `owner`; present exactly when `transport` is `direct`); `relay` stays, absent under direct | optional: absent from an older CP means "as requested" |
| `frame/offer` | `transport` admits `direct` | frame and CP deploy together; the frame's build check reloads a stale one |
| `me.response` | `connection_default` (`auto`, `direct`) | |
| `me.connection.request` (new) | `PUT /v1/me/connection {default}` → 204 | |
| `machine.list.response` items | `connection` (`direct`, `auto`, absent) and `connection_lost` (bool, §10.4) | |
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
[V `engine.go:55-56`]. A CP with sharing off speaks 1 only today [V `engine.go:60-65`]; §17 Q6.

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
  {owner}." and, when it fails, §11.6's guest words with Try again only. A guest's Connection
  dialog has no Relay only button under direct only, as the owner's has none.
- **Pools and limits.** A direct guest connection mints no TURN credential, so it spends nothing
  of the guest's shared pool (ADR-0015 §8.4) or quota. It still counts in the guest's two
  connections per resource, the share's limit and the engine's guest caps, and an attempt given up
  before it connected is named in `replaces` as today [V `api.go:174-193`].
- **Tightening.** The owner setting a shared resource to Direct only closes a guest's relayed
  connection (`transport`); the guest's page reconnects once, and the guest then sees either a
  direct connection or §11.6's failure.

## 9. Own tabs

- The tab's `POST /__lem/tab/connections` runs the same `connect` [V `tabs.go:1303-1330`], so §5.1
  applies unchanged; its signed bytes do not change (§3.1). The response's `transport` and
  `direct_by` reach the shell through `tab/session.ts` [V `web/dashboard/src/tab/session.ts:283-293`]
  as through the dashboard's API.
- The Connection dialog is the same component in the Workspace and the tab (ADR-0014 §7.1,
  [V `web/dashboard/src/components/dialogs/ConnectionDetails.tsx:16-24`]); §11.5 applies to both.
  Its "Connection setting" button opens the dashboard page that holds the setting (§11.5) in a new
  tab from an own tab, since the tab is on the frames' domain; for a guest there is none.
- The setting stays off the tab's bar and dialog, as ADR-0014 §7.1 decided.

## 10. Version skew and state

### 10.1 New CP, engine below 5

- Machine and resource settings cannot exist on it (no `connection.set`, which the CP refuses
  `engine_outdated` on a session below 5, as `app.discover` [V `api.go:340-343`]). The machine
  page shows the setting disabled with the update line (§11.3).
- An account default of Direct only (or a guest's own) reaching it: **409 `engine_outdated`**, no
  permit. The user changes their default, or the machine is updated. This is the deliberate cost of
  "never loosens itself" (§17 Q5 on deploy order).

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
as Direct only; `machine.list.response` says `connection_lost`, and the machine page asks the owner
to set it again (§11.3). The owner's next `connection.set` on that scope, whatever value, clears
the floor. The engine itself enforces only what it holds; the CP and the frame enforce the floor.

## 11. Interface and copy

Rules: controls are labelled and carry nothing else (no helper line under a control); the only
secondary text is a consequence the user needs in order to decide, or the reason for a state. No
hedging. "Direct only" is capitalised as a setting name, lower case inside a status phrase.

### 11.1 Vocabulary, one set for settings and the allowance

`direct_by` (§6.3) and the allowance's `relay` note (`exhausted`, `unavailable`) are one input,
the connection's **direct reason**; every surface reads it through one function (replacing
`RELAY_NOTE`/`relayNote` [V `connection.ts:328-345`]):

| Reason | Words (`directWhy`) |
|---|---|
| `resource` | Direct only: set for this terminal. / Direct only: set for this app. |
| `machine` | Direct only: set for {machine}. |
| `account` | Direct only: your default. |
| `owner` | Direct only: set by {owner}. |
| `exhausted` (own pool) | Direct only: relay allowance for your machines used up. *(unchanged)* |
| `exhausted` (shared pool) | Direct only: relay allowance for what is shared with you used up. *(unchanged)* |
| `unavailable` | Direct only: the relay is unavailable right now. *(unchanged)* |

`{owner}` is the share's owner name through `toastName` [V `web/dashboard/src/lib/sharing.ts:56`],
as every other owner name in a guest's view.

### 11.2 Settings page: the account default

A section **Connections**, before **Relay usage** [V `web/dashboard/src/components/pages/SettingsPage.tsx:198-205`]:

- Section description (consequence, one line): "Direct only keeps connections off Lem's relay.
  Some networks can't connect directly."
- Heading: "Default connection: Auto" / "Default connection: Direct only".
- Button group (`aria-label` "Default connection", `aria-pressed`, the program copy setting's
  shape [V `ProgramCopySetting.tsx:63-77`]): **Auto**, **Direct only**.
- A failed save: the page's existing error alert, "Couldn't save the default connection.".
- After a change, this page's open panes whose path is `relay` and now resolve direct reconnect;
  other browsers apply it at their next connection (§17 Q4).

### 11.3 Machine page

A section beside **Program copy** [V `web/dashboard/src/components/MachineView.tsx:360`], owner only:

- Heading: "Connections: Use default (Auto)" / "Connections: Use default (Direct only)" /
  "Connections: Direct only" / "Connections: Auto".
- Buttons: **Use default**, **Direct only**, **Auto**. A change is a `connection.set` operation
  through `operate.ts`, the pressed button spinning until its result; a refusal shows the
  operation's error as Stop and Delete do.
- Machine offline: the buttons are disabled with `title` "{machine} is offline" (the resource
  dialog's existing rule for Stop and Delete).
- Engine below 5: the buttons are disabled; one line: "Needs Lem Engine {v} or later.
  {engineUpdateSentence}" [V `engine-features.ts:102-115`].
- Floor after state loss (§10.4): an amber alert "{machine} lost its Direct only setting.
  Connections to it stay direct only until you set it again." above the same buttons.

### 11.4 Terminal or app: the resource dialog

`ResourceDialog` [V `web/dashboard/src/components/dialogs/ResourceDialog.tsx:16-25`], owner only,
a row **Connections**:

- Value: "Direct only", "Auto", "Use default (Direct only)" or "Use default (Auto)"; for an Auto
  that overrides the machine's Direct only: "Auto (overrides {machine})".
- Buttons: **Use default**, **Direct only**, **Auto**, with §11.3's offline, outdated-engine and
  spinner rules.

### 11.5 The Connection dialog (Workspace and own tab)

Under direct only, for any reason [V `ConnectionDetails.tsx:56-123`]:

| Row or control | Shows |
|---|---|
| State | "Connected · direct only", "Connecting…", "No direct path" (§11.6) |
| Path | "Direct only"; not connected: "Direct only; not connected" |
| Detail | the direct reason (§11.1) |
| Body text | "Direct only keeps this connection off Lem's relay. Lem's STUN server sees both public IP addresses, and each end sees the other's. The connection is end-to-end encrypted either way." (replaces today's route sentence) |
| **Relay only** / **Allow direct** | **hidden** (a relay-only request would be refused; this unifies the allowance case, where today it shows and is refused `relay_exhausted`) |
| **Reconnect (n)** | as today |
| **Connection setting** | owner only, for `resource`, `machine`, `account`: closes the dialog and opens the resource dialog, the machine page or the Settings page; absent for a guest and for the allowance reasons |

### 11.6 Pane and own tab states

| State | Title | Body | Buttons |
|---|---|---|---|
| Connecting, 15 s and not established | Connecting… | No direct path yet. | |
| Failed before established (handshake deadline, ICE failed, pair refused) | No direct path to {machine} | the direct reason (§11.1) | **Try again**; owner, setting reasons: **Connection setting** |
| Guest, same | No direct path to {owner}'s {terminal|app} | Direct only: set by {owner}. | **Try again** |
| `engine_outdated`, owner | Couldn't connect | Direct only needs Lem Engine {v} or later on {machine}. {engineUpdateSentence} | **Try again**, **Connection setting** (Settings) |
| `engine_outdated`, guest | Couldn't connect | Direct only needs a newer Lem Engine on {owner}'s machine. | **Connection setting** (Settings) |
| `direct_only` (relay only asked) | Relay only is off | the direct reason | **Connect directly** (reconnect with `auto`) |
| Closed `transport` (tightened) | Connecting… | Direct only is now on; reconnecting. | |

Status bar and pane chip [V `web/dashboard/src/components/workspace/StatusBar.tsx:27-44`,
`conn.ts:125-197`]: `pathWord` is "direct only" whenever a direct reason exists; `connWords` reads
"Connected directly (direct only)", mirroring "Connected through the relay (relay only)"; while
open, the status bar does not repeat a setting reason (the dialog has it) and keeps the allowance
reason as today.

### 11.7 Docs

The user guide's connection page gets three plain facts: some networks cannot connect directly
(both ends behind symmetric NAT, UDP blocked); Lem's STUN server sees both public IP addresses and
each end sees the other's, so Relay only, not Direct only, is the way to hide addresses from the
other end; the connection is end-to-end encrypted (DTLS) either way, and the relay sees only
encrypted bytes and their metadata.

## 12. Audit

| Event | Actor | Reason |
|---|---|---|
| `user.connection_default` (new) | the user | `auto` or `direct` |
| `connection.setting` (new, on `connection.set` succeeded) | the owner | `<machine|terminal|app>=<default|direct|auto>`, with the machine and resource columns |
| `connection.setting_lost` (new, §10.4) | none | `machine` or the resource ID |
| `permit.rejected_by_host` (existing) | | the new reason `transport` |

## 13. Threats

### 13.1 What it protects

| Adversary or fault | Control | Residual | Tests |
|---|---|---|---|
| The relay's operator, host provider or logs (encrypted bytes, IPs, timing, volume) | No TURN credential minted; no relay candidate gathered, sent or accepted, at three points | None for Lem's relay | DO-1..DO-6 |
| CP bug or stale view minting `auto`/`relay`, or TURN credentials, for a direct scope | Engine's floor (§5.2), regardless of the permit; frame's filters (§5.3) | — | DO-3, DO-4, DO-7 |
| Guest trying to loosen (request, permit replay, own TURN credentials from either pool) | Meet only tightens; `direct_only` refusal; relay-end and relay-address pair checks | A relay not run by Lem (§13.2) | DO-5, DO-12 |
| Downgrade by version skew | CP refuses `engine_outdated`; engines below 5 refuse `trn=direct`; engine at 5 enforces under an old CP | — | DO-8, DO-9 |
| Downgrade by engine rollback | Schema 4; degraded engine serves no stream; rollback floor | — | DO-10 |
| Loosening by state loss | CP floor (§10.4) | The engine alone (no CP view) forgets | DO-11 |
| Hostile script in the frame's origin altering the RTCPeerConnection | Engine enforcement | — | DO-4 |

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
  (ADR-0002 §14) are the seam that would close this. §17 Q2.
- **A relay Lem does not run.** A browser user's own TURN server appears to the engine as a
  peer-reflexive address it cannot tell from a NAT. The setting keeps traffic off **Lem's** relay;
  the user's own relay is their own path.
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
| DO-5 | `internal/engine/host` | `TestSecureDirectOnlyRemoteRelayIgnored`: remote `typ relay` candidates not added; a prflx remote at a `stun:` host's address closes the pair |
| DO-6 | `internal/engine/host` | `TestDirectPairCheckBothEnds` (unit, upstream's `isRelay`), and the pair-change hook re-checks after establishment |
| DO-7 | `internal/engine/host`, `internal/engine/resources` | tightening closes a relayed live connection (owner's and guest's) with `transport`; loosening closes nothing; `SECURE:` a guest's operation permit for `connection.set` is refused |
| DO-8 | `internal/cp/live` | `SECURE:` account default direct, engine session at 4 → `engine_outdated`, no permit, no credential |
| DO-9 | `internal/protocol` | vectors §6.1; `SECURE:` a request hint of `direct` never loosens a `relay` permit and a `relay` hint never loosens a `direct` one (both refused) |
| DO-10 | `internal/engine/resources/state` | schema 4 written only with a setting; a schema-3 reader degrades |
| DO-11 | `internal/cp/live` | a snapshot with a new `state_id` and a looser setting → floor kept, `connection_lost`, cleared by `connection.set` |
| DO-12 | `e2e/probe` | `TestDirectOnlyHarvestedCredential`: the probe takes a direct permit for machine b, then connects through coturn with a credential minted for another of its connections, withholding the relay candidate → `SECURE:` never established, engine reason `transport` |
| DO-13 | `e2e/probe` | `TestDirectOnlyBehindNAT`: machine c (behind `nat`, which carries nothing between `lan` and the browsers or the probe [V `e2e/README.md:153-154`]) set Direct only → `SECURE:` no connection, zero coturn allocations for the user's handles; machine b → direct |
| DO-14 | `e2e/probe` | guest S-20 / SA-13 / OT-23: the owner's resource Direct only and the guest's own default Direct only, through the dashboard route and the tab route |
| DO-15 | `e2e/tests/specs/direct.spec.ts` (all three browser lanes) | owner sets c Direct only on the machine page; a terminal on c shows "No direct path to c" with "Direct only: set for c." after the handshake deadline, **no relay attempt after 15 s** (`[secure]`: no `POST /v1/connections` with `transport: relay`, no allocation); machine b shows "Connected · direct only"; the Connection dialog has no Relay only |
| DO-16 | `e2e` `allowance` lane | a direct connection works while the user's allowance is used up and while the meter fails closed (no meter read) |
| DO-17 | `web/dashboard` vitest | copy table §11 exactly; buttons hidden; no auto-reconnect before establishment; one reconnect on `transport` |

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
| 2 | **Engine** | state schema 4 (§4.1); `connection.set` (rename's single write, `share.grant`'s target rule); inventory members; the verifier floor; `conn.go` §5.2 steps 2-6; hello offers 5 | `internal/engine/resources/{state/state.go,state/store.go,ops.go,inventory.go,resource/resource.go,manager.go}`, `internal/engine/host/{conn.go,facade.go,control.go,engine.go}` | DO-3, DO-5, DO-6, DO-7, DO-10; `scripts/go-test.sh` | **engine release** (the first after v0.1.10; written v0.1.11 below) |
| 3 | **Control plane** | migration 19; `SharingProto` adds 5; `resolveTransport`; `connect`/`createGuestConnection` §5.1; `opActions` and machine target for `connection.set`; tighten-on-result; `PUT /v1/me/connection`, `me.response`; machine list `connection`, `connection_lost`; floors (§10.4); audit §12 | `internal/cp/store/{migrations.go,store.go,reader.go}`, `internal/cp/live/{api.go,sharesapi.go,browser.go,inventory.go,engine.go}`, `internal/cp/signing/issue.go`, `internal/cp/auth/` (me), `internal/cp/audit/audit.go` | DO-1, DO-2, DO-8, DO-11 | CP deploy (schema 18 → 19, forward only: backup first) |
| 4 | **Browser frame** | `lem-frame.js` §5.3; fake CP and fake host gain a TURN-under-direct and a relayed-candidate mode | `internal/control/web/lem-frame.js`, `web/tests-runtime/{fakecp,fakehost}`, `web/tests-runtime/tests/specs/direct.spec.ts`, `web/tests-runtime/fakecp/mutations.json` | DO-4 and its four mutations; `scripts/runtime-e2e.sh`, `scripts/runtime-mutations.sh` | with the CP |
| 5 | **Dashboard** | `connection.ts` §5.4; one direct-reason function replacing `RELAY_NOTE`; Settings section; machine page section; `ResourceDialog` row; Connection dialog; pane, own tab and status words; `ENGINE_FEATURES.directOnly = 'v0.1.11'`; tab shell reads the response members | `web/dashboard/src/runtime/connection.ts`, `src/components/{dialogs/ConnectionDetails.tsx,dialogs/ResourceDialog.tsx,workspace/conn.ts,workspace/Panes.tsx,workspace/StatusBar.tsx,own-tab/OwnTab.tsx,pages/SettingsPage.tsx,MachineView.tsx,shell/Sidebar.tsx,RelayUsage.tsx}`, a new `ConnectionSetting.tsx`, `src/lib/engine-features.ts`, `src/api/{client,types}.ts`, `src/tab/session.ts`, `web/dashboard/mutations.json` | DO-17; dashboard checks; `scripts/dashboard-mutations.sh` | with the CP |
| 6 | **End to end** | probe and Playwright specs; a direct-only scenario per browser lane; allowance lane | `e2e/probe/probe_direct_test.go`, `e2e/tests/specs/direct.spec.ts`, `e2e/tests/lib/lem.ts`, `e2e/README.md` | DO-12 to DO-16 | none |

**Order and the minimum engine version.** PR 1 and PR 2 merge first and the engine is released
(v0.1.11, signed by the owner). An engine at 5 under today's CP behaves as before (it holds no
setting; §10.2). Then PRs 3, 4 and 5 merge and deploy together (CP, runtime and dashboard ship as
one image); PR 6's specs land with PR 3 if the reviewer prefers each PR to carry its e2e, since the
harness builds the engine from the same checkout. Deploying the CP **before** the engine release
would let a user set an account default that every machine answers with `engine_outdated` (§17 Q5).
The feature needs **Lem Engine v0.1.11 or later** on a machine for machine and resource settings,
and for any direct connection to it.

**Imported files.** None of the files above is imported: `scripts/fork-upstream.sh map` lists
under these trees only `internal/control/web/{bootstrap.*,connection.js,device-shim.js,label-*,runtime-common.js,sw.js,ws-shim.js,favicon.png}`,
`internal/engine/session/*`, `internal/engine/framequeue/*`, `internal/engine/turnlog/*` and
`internal/engine/peer/connection.go` (absent). `lem-frame.js`, `conn.go` and the resources package
are Lem's. If a build step finds it must change any mapped path (`connection.js` would be the
likely one, if the frame's SWSP layer had to learn the close reason), that change gets its
`docs/fork/UPSTREAM.md` entry in the same commit.

## 17. Questions for the owner

1. **Resource "Auto" overrides a machine's "Direct only".** That is "most specific wins" as
   approved; the UI marks it "Auto (overrides {machine})". *Recommendation: keep.* The per-app
   exception is the reason a resource scope exists.
2. **A local lock against a compromised CP.** A `lem connection lock` on the machine would make
   Direct only unchangeable by any remote operation. *Recommendation: not now.* A compromised CP
   can already intercept the connection (ADR-0002 §12); owner-signed operations (ADR-0002 §14)
   are the general fix.
3. **Re-authentication before loosening** (Direct only → Auto or Use default). *Recommendation:
   no.* ADR-0007 asks for it only to approve or replace a machine; the change is the owner's own,
   journaled on the engine and audited.
4. **An account default change and connections already open.** *Recommendation:* new connections
   follow it; this browser's relayed panes reconnect at once; other browsers apply it at their
   next connection. Machine and resource changes close relayed connections everywhere, since the
   engine knows the pair.
5. **Deploy order.** *Recommendation:* release the engine (v0.1.11) before the CP and dashboard
   that offer the setting, so nobody can choose an account default their machines cannot honour.
6. **Self-hosted control planes with sharing off** speak control version 1 only
   [V `engine.go:60-65`], and version 5 includes sharing's. *Recommendation:* such a CP negotiates
   up to 5 as well; its sharing routes stay closed and it never mints `share.grant` or a guest
   permit, so the engine still admits only the owner. The alternative is no Direct only on those
   deployments.

## 18. Changes to earlier decisions (on acceptance)

- ADR-0002 §8.1: "`trn` is `auto` or `relay`" becomes `auto`, `relay` or `direct`, combined by
  meet; N-26 gains its direct twin (DO-3).
- ADR-0006 Appendix C.7: the allowance's words are kept and joined to §11.1's set; the Connection
  dialog no longer offers Relay only while the allowance is used up.
- ADR-0010 §6.4 "Transport", ADR-0013 §8 "Direct only", ADR-0014 §10 "Direct only": made precise
  by §3 and §8 here; S-20, SA-13 and OT-23 are DO-14.
- ADR-0015 §7.7: a direct-only pane holds no relay allocation.
