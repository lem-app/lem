# Lem wire messages (v1)

<!-- Generated from internal/protocol/wire/schema.json by internal/protocol/wire/gen. Do not edit. -->

Every message that crosses a boundary between the control plane (CP), the host engine (Lem Engine), the
dashboard (D) and a resource frame. The contract is `internal/protocol/wire/schema.json`; the Go
types are `internal/protocol/wire`, the browser validator is `internal/control/web/lem-wire.js`,
and golden examples are in `protocol/vectors/wire/`.

**Rules for every channel.** A message is one JSON object (a `postMessage` value for frames), at
most 4 levels deep, with no member duplicated even under ASCII case folding. Unknown message
types and unknown members are refused. Integers are canonical and non-negative. Lengths are UTF-8
bytes. Binary values are unpadded base64url. Times are Unix milliseconds. No field carries
terminal bytes, HTTP content or secrets other than the CP's own (TURN credentials, permits).

## Summary

| Channel | Messages | Cap | Version |
|---|---|---|---|
| [control](#control) | 43 | 256 KiB | `v: 1` in every message |
| [signaling](#signaling) | 18 | 96 KiB | `v: 1` in every message |
| [http](#http) | 73 | 256 KiB | `/v1/` in the path |
| [frame](#frame) | 58 | 80 KiB | `v: 1` in every message |
| [operation](#operation) | 19 | 8188 B | the carrying channel's |
| **total** | **211** | | |

## control

Engine ↔ control plane control channel. WSS /v1/engine/control; the engine dials with full TLS validation. Cap: 256 KiB per message.

Envelope: `type` (the message name), `v` integer 1..17 except 8 except 9, `id` `ulid`, beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `auth.challenge` | cp→engine | first message after the socket opens; single use, valid 30 s | `challenge` `b64_32` | — |
| `auth.response` | engine→cp | answer to auth.challenge; sig is Ed25519(M_auth) by the device key | `machine_id` `str16`; `key_version` `key_version`; `continuity_token?` `b64_32`; `engine_time` `unix_ms`; `sig` `b64_64` | — |
| `auth.ok` | cp→engine | after the CP's checks of auth.response pass; carries the session's permit anchors (a changed set closes every socket with 4000, there is no separate trust update) | `continuity_next` `b64_32`; `permit_anchors` `anchors` | — |
| `hello` | engine→cp | after auth.ok; proto lists the versions the engine speaks and always holds 1. auth.*, hello and hello_ack are frozen at v1 forever on /v1/engine/control (v0.1.4 renamed their members by moving the channel to this endpoint, not by raising v) | `engine_version` `printable64`; `proto` array of `proto_version` (1..8), containing `1`; `machine_id` `str16`; `state_id` `id16`; `inventory_seq` `u53`; `degraded?` `"state_lost"` \| `"newer_schema"`; `capabilities` array of {provider: string `^[a-z0-9_.-]{1,32}$`, available: boolean, reason?: string text 1..128 B, version?: `printable64`, has: array of `"terminal.persistent"` \| `"terminal.survives_engine_restart"` \| `"terminal.view_only"` \| `"app.upstream.loopback"` \| `"app.upstream.container"` \| `"host.linger"` (0..8)} (0..8) | — |
| `hello_ack` | cp→engine | answer to hello, frozen at v1 forever on /v1/engine/control because it is sent before the choice takes effect; proto is the chosen version, one the engine listed (else the engine closes 4003); from here on both sides send only that version's types and members. server_time anchors CP time, policy_epoch only ever raises policy_epoch_max. origin_suffix and origin_port are the CP's resource-origin configuration, from which the engine computes an app's own origin for the Origin rule; origin_port is absent for 443, never 443 itself (engines refuse it with 4002, and lem-control refuses to start so configured) | `proto` `proto_version`; `server_time` `unix_ms`; `policy_epoch` `u53`; `origin_suffix` string `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$` 0..200 B; `origin_port?` integer 1..65535 except 443 | — |
| `engine.notice` | engine→cp | the engine detected something the owner should see; cp_clock_regression: a re-anchor moved CP time back by value ms, more than the 30 s tolerance | `code` `"cp_clock_regression"`; `value` `u53` | — |
| `continuity.ack` | engine→cp | after continuity_next is persisted (fsync, rename, directory fsync); the CP routes nothing before it | none | — |
| `heartbeat` | both | keepalive | `ts` `unix_ms` | — |
| `inventory.snapshot` | engine→cp | after hello and whenever the reconciler sees a change (debounced 1 s); replaces the CP's view, never deletes. From v12 (sealed names): each item carries its name sealed, and the CP keeps the constant label whatever came as one; an item without a name is one the machine could not seal or fit. From v2 (sharing): grants is the engine's share list, the authority for who may connect (absent: none); attached_by is who is attached to each terminal now and how, the owner included (presence; absent: no one). It is a top-level list, not a member of each terminal item, because a list of objects there would nest five levels deep. From v4 (sharing apps): a grant's held is listener_changed while a program other than the one pinned for guests serves the app's port, so the engine refuses the guests' requests (the owner's are untouched); absent, the grant is not held. An attached_by entry may name an app, with mode use: one per connection that has had a stream to the app admitted, the owner's included, until its lease ends (not one per request). From v14: terminals_lack is what the program that holds the terminals, left running by an update from an older release, cannot do; absent, nothing. The CP keeps it for the session, in memory. From v17: services are listed; machine_grants is which machines may reach which of them, apart from grants, which the CP reconciles with its own shares; links is what this machine may reach on others, name being both typed names, sealed as one text of kind link; access_rev says which state of the two this is. An attached_by entry with machine is that machine's connection, not the owner's | `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `grants?` array of {id: `share_id`, resource: `resource_id`, grantee: `share_grantee`, role: `share_role`, not_after: `unix_ms`, held?: `"listener_changed"`, from v4} (0..256), from v2; `attached_by?` array of one of {resource: `terminal_id`, sub: `str16`, mode: `"control"` \| `"view"`} \| {resource: `app_id`, sub: `str16`, mode: `"use"`}, from v4 \| {resource: `service_id`, sub: `str16`, machine: `str16`, mode: `"use"`}, from v17 (0..1024), from v2; `terminals_lack?` array of `lacking` (1..16), from v14; `access_rev?` string `^[A-Za-z0-9_-]{21}[AQgw]$`, from v17; `machine_grants?` array of {id: `machine_grant_id`, resource: `service_id`, grantee: `machine_grantee`, not_after: `unix_ms`} (0..256), from v17; `links?` array of {id: `machine_grant_id`, host: `link_host`, resource: `service_id`, listen?: `listen`, not_after: `unix_ms`, name?: string base64url 123..123 B, state?: `"connected"` \| `"port_in_use"` \| `"no_port"` \| `"changed"`} (0..256), from v17 | — |
| `inventory.ack` | cp→engine | after a snapshot is stored; carries seq and nothing else | `seq` `u53` | — |
| `operation.request` | cp→engine | the owner asked for an operation. From v10 request is the sealed bytes the browser sent, which the CP hashed into the permit's rqh (act machine.operate, res the machine) and relays with no key to them; the engine opens it with its secret and runs what it says only when the permit holds, and refuses a request of any other size. The CP's own share.grant comes in the clear (act share.grant), request then the document itself, at every version. Below v10 the CP sends no sealed request: only machine.update, in the clear, the document the browser sent, with act machine.update. lock is the browser's lock_shown, relayed as it came | `request` string base64url 2..21846 B; `permit` `permit`; `lock?` string base64url 2..32000 B, from v11 | — |
| `operation.result` | engine→cp | the one answer to an operation.request: request_id echoes its envelope id. A sealed request is answered sealed: sealed is the reply under the machine's secret and sig the machine's signature over it and the request, so the CP relays bytes it has no key to and cannot make; a refusal once the request was opened is sealed too. Anything refused before that, busy and a request sent again while its operation still runs included, is answered in the clear with state failed and error not_found, signed by nobody: the CP relays it to no browser, which keeps waiting for a signed answer. A document that came in the clear (the CP's share.grant, and machine.update below v10) is answered in the clear. reason, the audit code of a request refused before it was opened, is never relayed; lock, a lock_code, beside such a refusal is, to a browser that sent lock | `request_id` `ulid`; `reason?` `audit_reason`; `lock?` `"pass_required"` \| `"pass_ended"` \| `"machine_behind"` \| `"browser_behind"` \| `"clock"` \| `"ask_again"` \| `"unreadable"` \| `"unwritable"`, from v11; and exactly one of {`sealed` `sealed`; `sig` `reply_sig`} \| {`key?` `str16`; `op_id?` `op_id`; `state` `op_state`; `target?` `target`; `error?` `op_error`; `sealed?` string base64url 110..77824 B} | — |
| `secret.request`, from v10 | cp→engine | the owner's browser asks for the machine's secret, K_m, under the same permit as an operation (act machine.operate on the machine), whose rqh is SHA-256(lem-secret-request-v1 ‖ 0x00 ‖ epk): the machine answers with K_m sealed to that epk and to no other key. lock is the browser's lock_shown | `epk` `secret_epk`; `permit` `permit`; `lock?` string base64url 2..32000 B, from v11 | — |
| `secret.result`, from v10 | engine→cp | the one answer to a secret.request, sent after the names sealed under that secret: sealed is K_m sealed to its epk, epoch which of the machine's secrets it is, and sig the machine's Ed25519 signature over lem-secret-reply-v2 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ u32 epoch ‖ epk ‖ SHA-256(sealed). A request the machine refused is answered with reason alone, which the CP keeps for its audit and relays to no browser, and with lock, a lock_code, for a browser that sent lock | `request_id` `ulid`; and exactly one of {`sealed` `secret_sealed`; `epoch` integer 1..4294967295; `sig` `reply_sig`} \| {`reason` `audit_reason`; `lock?` `"pass_required"` \| `"pass_ended"` \| `"machine_behind"` \| `"browser_behind"` \| `"clock"` \| `"ask_again"` \| `"unreadable"` \| `"unwritable"`, from v11} | — |
| `lock.request`, from v11 | cp→engine | the owner's browser reads what the machine holds of Lock, or hands it Changes it missed, under the same permit as an operation (act machine.operate on the machine), whose rqh is SHA-256(lem-lock-request-v1 ‖ 0x00 ‖ request). request is a P-256 key the browser made for this one request (65) ‖ u32 sequence number, the last it holds, 0 for none ‖ nothing, or a lock_take sealed to the machine's lock key. It admits nobody, so it needs no pass: a Change counts by its own signature. names: the browser asked for reads and names_key in the lock_report, members an earlier dashboard does not know. No permit binds it: without it no names show, and nothing else changes. machines: the same for machine_grants and links. roster: which list of the machines in the owner's network the browser holds, and the same for roster_seq, roster_head and roster | `request` string base64url 92..120000 B; `permit` `permit`; `names?` `true`, from v13; `machines?` `true`, from v17; `roster?` {seq: integer 0..4294967295, head?: `b64_32`}, from v17 | — |
| `lock.result`, from v11 | engine→cp | the one answer to a lock.request: sealed is a lock_report sealed to the key in the request, and sig the machine's Ed25519 signature over lem-lock-report-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ SHA-256(request) ‖ SHA-256(sealed). A request the machine refused is answered with reason alone, which the CP keeps for its audit and relays to no browser | `request_id` `ulid`; and exactly one of {`sealed` string base64url 126..92000 B; `sig` `reply_sig`} \| {`reason` `audit_reason`} | — |
| `lock.place`, from v16 | engine→cp | how far the machine has got with Lock: the first message after hello_ack, and again whenever that changes, a Change it took included. The CP keeps a copy of the signed Changes and compares heads: it sends in lock.changes what follows a head the copy has, asks in lock.ask for what follows its own newest, and does neither for a head beside its own. The engine says so after every turn-off too, off after a Change and none after lem lock off, which drops the chain: the copy is not deleted without it. It marks the machine online after it has sent what was missing, or after the engine's first message is another one, or 5 s after hello_ack. state on: a lock with its chain. off: a chain that was turned off, for which the machine is sent nothing and holds no place in the copy. joining: added with this lock and without its chain up to head. none: the machine has no lock, and its place in the copy goes. unknown: it cannot read or write its lock, which is never none, and nothing follows from it. roster: the signed list of the machines in the owner's network that the machine goes by, as in lock.request, 0 while it has none or one that has lapsed. It says that the engine takes lists: without it the machine is sent neither lock.roster nor network.roster | and exactly one of {`state` `"on"` \| `"off"`; `lock_id` `b64_32`; `head` `b64_32`; `seq` integer 1..1281; `roster?` {seq: integer 0..4294967295, head?: `b64_32`}, from v17} \| {`state` `"joining"`; `lock_id` `b64_32`; `head` `b64_32`; `roster?` {seq: integer 0..4294967295, head?: `b64_32`}, from v17} \| {`state` `"none"`; `roster?` {seq: integer 0..4294967295, head?: `b64_32`}, from v17} \| {`state` `"unknown"`} | — |
| `lock.ask`, from v16 | cp→engine | the CP's copy of the lock ends at seq and head, or has nothing of it, and the machine said that it is further: the machine answers from its own chain with one lock.changes, as much of what follows that head as fits, or with nothing where the chain does not have it. The CP asks again while more is missing. roster: the copy has the machine's state of the lock, and this list of the machines in the owner's network or, at 0, none that counts. The machine answers with its own in lock.roster where that has a higher number, and an engine gives a list to a CP that asks so and to no other | `lock_id` `b64_32`; `roster?` {seq: integer 0..4294967295, head?: `b64_32`}, from v17; and exactly one of {} \| {`seq` integer 1..1280; `head` `b64_32`} | — |
| `lock.changes`, from v16 | both | signed Changes of one lock in their order, the last of which makes head, with first and genesis before them where the other end has nothing of the lock. From the engine, in answer to lock.ask: Changes the machine has taken, and no others. It fills the message by its bytes as well as by their number: one over a cap ends the session, and the same would be asked at the next. The CP keeps all of them or none, after the check a machine makes, for the owner of the machine alone, and says nothing of what it did not keep. From the CP: what the machine lacks of the lock it is on or was added with, in as many messages as it takes, each naming the head it ends at. The machine takes them by lock_id, for that lock alone, before it reads its next message. With Lock off or no lock it takes nothing, and begins no chain on offer as it would for a browser (lock_take). One that joins starts only from a chain with the head it was added with, and holds the parts before that in memory. That none come tells it nothing. It has no names_key: the CP reads this message, and the names in it stay sealed | `lock_id` `b64_32`; `head` `b64_32`; and exactly one of {`first` `lock_signed`; `genesis` string base64url 172..172 B; `changes` array of `lock_signed` (0..64)} \| {`changes` array of `lock_signed` (1..64)} | 128 KiB |
| `lock.roster`, from v17 | both | the owner's list of the machines in their network, signed by a passkey (docs/protocol/lock.md). From the engine, in answer to a lock.ask with roster: the one the machine has taken, and no other. The CP keeps the newest of a lock after the check a machine makes, for the owner of the machine alone, and says nothing of one it did not keep. From the CP: the newest it has, after the Changes and before the machine is online, again once the machine says that it took a Change, and when another machine of the owner's gave a newer one. The machine takes it before it reads its next message, and only while Lock is on there. That none comes tells it nothing | `roster` `lock_signed` | — |
| `network.roster`, from v17 | cp→engine | the machines of the owner's account, for a machine with Lock off, where nobody signs the list: before the machine is online, and again when they change. It stands until another replaces it, Lock is turned on or the engine stops, over sessions too, and a machine takes it only while its Lock is off and it can read that. An account with more machines than a list holds has the first that were added in it. seq counts the lists of one session | `seq` `u53`; `machines` array of `pinned_machine` (0..128) | — |
| `policy.revoke` | cp→engine | a revocation event; epoch only ever raises policy_epoch_max. From v2 (sharing): grants are shares the engine deletes, keeping each ID as a tombstone for 180 s of CP time so that a late grant does not add it again (with Lock on also in its lock, for a day of its own clock: docs/protocol/lock.md, Shares), and closing every connection admitted under them (stop sharing, leave, block, account disabled, reconciliation). From v17: machine_grants are other machines' access to services here, removed as link.revoke does it; naming one, held or not, replaces access_rev | `epoch` `u53`; `permit_ids` array of `id16` (0..1000); `grants?` array of `share_id` (0..1000), from v2; `machine_grants?` array of `machine_grant_id` (0..1000), from v17 | — |
| `agent_view`, from v7 | cp→engine | once per session, before it is routable: whether the agent view is on for the account that owns the machine, false also when the CP could not read it. The engine starts off, holds the last value in memory while it has no session, and is off on a session below v7. It admits nobody: who may open what stays the permit's | `on` boolean | — |
| `lease.extend` | cp→engine | every 120 s while the connection's own user, session and opening signaling socket are valid | `cid` `id16` | — |
| `connection.request` | cp→engine | a browser opened a connection (signaling connection.open); the only connection entry | `cid` `id16`; `permit` `permit`; `transport?` `transport`; `ice_servers` `ice_servers` | 16 KiB |
| `connection.offer` | engine→cp | after the host's permit checks pass; hp is Ed25519(M_host). From v5, once more per restart (connection.restart), with the same fp_H | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64` | — |
| `connection.answer` | cp→engine | the browser's answer, relayed; once per offer. lock is its lock_shown, which a machine with Lock on admits it by; without one it is refused. From v17, on a requesting machine's connection alone: peer is its proof, without which the connection is closed, as a browser's is with one | `cid` `id16`; `sdp` `sdp`; `lock?` string base64url 2..32000 B, from v11; `peer?` {alg: `key_alg`, key: string base64url 2..5462 B, sig: string base64url 2..10923 B}, from v17 | — |
| `connection.ice` | both | trickled candidates, relayed; at most 100 per cid in each direction, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — |
| `connection.error` | engine→cp | the host refused connection.request or closed during the handshake; reason is for the CP's audit and is never relayed; lock, a lock_code, is, when the browser's answer had lock | `cid` `id16`; `code` `"rejected"`; `reason` `audit_reason`; `lock?` `"pass_required"` \| `"pass_ended"` \| `"machine_behind"` \| `"browser_behind"` \| `"clock"` \| `"ask_again"` \| `"unreadable"` \| `"unwritable"`, from v11 | — |
| `connection.established` | engine→cp | after the post-DTLS certificate check passes. After a restart (v5), only once the certificate is still cnf, a relay-only connection's pair is still relayed, and a stream-0 session.ping has had its session.pong: never on ICE alone | `cid` `id16` | — |
| `connection.closed` | engine→cp | the host ended an established connection (lease end, revocation, peer close). lock, a lock_code, when Lock ended it and the browser's answer had lock | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"`; `lock?` `"pass_required"` \| `"pass_ended"` \| `"machine_behind"` \| `"browser_behind"` \| `"clock"` \| `"ask_again"` \| `"unreadable"` \| `"unwritable"`, from v11 | — |
| `connection.restart`, from v5 | cp→engine | an ICE restart of an established connection: the browser asked for it (signaling connection.restart) and the CP re-checked the connection's authorisation and re-homed it to the asking socket; ice_servers are given as for a new connection, as the host gets them on connection.request (the STUN entries alone unless the connection is relay only). The engine restarts only a connection it holds established, whose lease grants now, with no restart in flight that waits for its answer and none in the last 5 s; it keeps the connection's certificate and ICE transport policy, sends a new connection.offer with the same fp_H and a fresh hp, and takes one connection.answer whose fp_B is cnf. A restart it refuses ends the connection | `cid` `id16`; `ice_servers` `ice_servers` | 16 KiB |
| `connection.disconnected`, from v5 | engine→cp | an established connection's ICE went disconnected on the host, at most once per connection in 5 s, and during a restart only once the restart's answer is in and the path it found is lost again: the browser's word to ask for a restart (trigger c). It ends nothing and grants nothing | `cid` `id16` | — |
| `peer.connect`, from v17 | engine→cp | this machine asks to reach a service of another of the owner's. rid is its own, 16 random bytes; cnf the fingerprint of the certificate it made for this connection; transport relay after a direct attempt failed | `rid` `id16`; `machine` `str16`; `resource` `service_id`; `grant` `machine_grant_id`; `cnf` `b64_32`; `transport` `transport` | — |
| `peer.connection`, from v17 | cp→engine | the CP took peer.connect: it minted the permit for the other machine and asked it for its offer. host_key is that machine's key, which this one takes only if its record names it | `rid` `id16`; `cid` `id16`; `permit` `permit`; `host_key` {alg: `key_alg`, key: string base64url 2..5462 B, key_version: `key_version`}; `transport` `transport`; `ice_servers` `ice_servers` | 16 KiB |
| `peer.offer`, from v17 | cp→engine | the other machine's connection.offer, relayed; once more per restart | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64` | — |
| `peer.answer`, from v17 | engine→cp | this machine's answer, once per offer. peer is its proof; a restart keeps both certificates and has none | `cid` `id16`; `sdp` `sdp`; `peer?` `peer_signature` | — |
| `peer.ice`, from v17 | both | trickled candidates, relayed, under the limits of connection.ice | `cid` `id16`; `candidate` `candidate` | — |
| `peer.established`, from v17 | engine→cp | after this machine checked that the certificate it met is the offer's | `cid` `id16` | — |
| `peer.closed`, from v17 | both | either end's connection ended | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"` | — |
| `peer.restart`, from v17 | both | an ICE restart: this machine asks with cid alone, and the CP answers with ice_servers, by the rules a browser's connection.restart has | `cid` `id16`; `ice_servers?` `ice_servers` | 16 KiB |
| `peer.error`, from v17 | cp→engine | the CP refused a peer.connect, by its rid, or ended a connection that was not established, by its cid. not_found: everything about the target and the access; held: the machine came back with an older copy's state; unavailable: the other machine is off; limited: too many requests, wait seconds; rejected: the other machine refused | and exactly one of {`rid` `id16`; `code` `"not_found"` \| `"held"` \| `"unavailable"`} \| {`rid` `id16`; `code` `"limited"`; `wait` integer 1..300} \| {`cid` `id16`; `code` `"not_found"` \| `"unavailable"` \| `"rejected"`} | — |
| `disconnect` | both | before closing the socket with the same code | `code` `4000` \| `4001` \| `4002` \| `4003` \| `4009` \| `4010`; `reason` string `^[\x20-\x7e]{0,123}$` | — |

## signaling

Browser (dashboard) ↔ control plane signaling channel. WSS on cp_origin, cookie-authenticated, Origin must be the dashboard origin. Cap: 96 KiB per message.

Envelope: `type` (the message name), `v` `1`, `id` `ulid`, beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `connection.open` | browser→cp | after POST /v1/connections returned cid; the CP then sends connection.request to the host. A guest connection (one under a share, terminal or app) is sent only to the engine session its permit was minted for: if the machine's engine reconnected between the create and the open, the open is rejected (connection.error, code rejected) and its permit revoked, and the client creates a new connection, with a fresh permit, to retry | `cid` `id16` | — |
| `connection.offer` | cp→browser | the host's offer, routed only to the session that owns cid | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64` | — |
| `connection.answer` | browser→cp | after the browser verified HP against connection.create.response's host_key and the frame answered with fp_B. lock is for the machine alone; the CP drops it for an engine below v11 | `cid` `id16`; `sdp` `sdp`; `lock?` `lock_shown` | — |
| `connection.ice` | both | trickled candidates; at most 100 per cid | `cid` `id16`; `candidate` `candidate` | — |
| `connection.error` | cp→browser | the host refused or the CP could not route; uniform, no reason. lock, when the browser's answer had it and the machine has Lock on, says what the browser can do | `cid` `id16`; `code` `"rejected"`; `lock?` `lock_code` | — |
| `connection.established` | cp→browser | the host reported the connection established | `cid` `id16` | — |
| `connection.closed` | cp→browser | the host ended the connection; a reconnect is the dashboard's decision (3 per resource per 5 min). lock when Lock ended it, under the same rule as connection.error's | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"`; `lock?` `lock_code` | — |
| `connection.client_error` | browser→cp | the browser aborted: host identity check failed, or the answer's fingerprint was not fp_B | `cid` `id16`; `code` `"host_identity_check_failed"` \| `"answer_fingerprint_mismatch"` | — |
| `connection.restart` | browser→cp | the dashboard asks for an ICE restart of an established connection it opened: its signaling socket reopened, the browser came online, or the host said the connection's ICE went disconnected. The CP takes the connection back on this socket only for the same user, sign-in session and tab session and key (none for the dashboard's), established, within its lease, with no restart in flight, unless the host said since that the path is lost again, and none in the last 5 s, on an engine session at version 5, and only after every check of the lease's extension passes again; then it answers connection.restarting and sends the host connection.restart. Anything else gets the uniform connection.error, the same for an unknown cid; a connection that is no longer allowed is also revoked | `cid` `id16` | — |
| `connection.restarting` | cp→browser | the CP accepted connection.restart: the ICE servers for the restart (given as for a new connection; STUN only, as for a new connection, when the relay allowance is used up or unavailable and the connection is not relay only). The host's new connection.offer follows, then the same answer, ICE and established as on the first round, each at most as often | `cid` `id16`; `ice_servers` `ice_servers` | — |
| `connection.disconnected` | cp→browser | the host said an established connection's ICE went disconnected (control connection.disconnected), relayed only to the socket that holds the connection, at most once per connection in 5 s. A hint for the dashboard to ask for a restart; it ends nothing | `cid` `id16` | — |
| `operation.result` | cp→browser | the engine's operation.result, relayed to the session that requested the operation and to no other, under the key that request named. A sealed answer (sealed and sig) the browser opens only when sig verifies under the machine key the CP gave it, for a request it sent. An answer in the clear (state, with op_id, target and error) comes only for a machine.update sent in the clear to an engine below v10: error.message comes from the engine, rendered as text, never as markup. lock alone: a machine with Lock on did not take the request, signed by nobody, so the browser does what the code says and asks again, or keeps waiting | `machine_id` `str16`; `key` `str16`; and exactly one of {`sealed` `sealed`; `sig` `reply_sig`} \| {`op_id?` `op_id`; `state` `op_state`; `target?` `target`; `error?` `op_error`} \| {`lock` `lock_code`} | — |
| `secret.result` | cp→browser | the engine's answer to a secret.request, relayed to the session that asked as it came; the browser takes it only when sig verifies under the machine key secret.create.response named and the epk it asked with. lock alone: a machine with Lock on did not take the request, as in operation.result | `machine_id` `str16`; `key` `str16`; and exactly one of {`sealed` `secret_sealed`; `epoch` integer 1..4294967295; `sig` `reply_sig`} \| {`lock` `lock_code`} | — |
| `lock.result` | cp→browser | the engine's answer to a lock.request, relayed to the session that asked as it came; the browser takes it only when sig verifies under the machine key lock.create.response named and the request it sent | `machine_id` `str16`; `key` `str16`; `sealed` string base64url 126..92000 B; `sig` `reply_sig` | — |
| `heartbeat` | both | keepalive | `ts` `unix_ms` | — |
| `tab.challenge` | cp→browser | the CP's first frame on a tab's signaling socket (GET /__lem/tab/signaling on a t host), before anything else is sent or taken: a nonce for this socket only, valid 60 s, accepted on this socket and nowhere else | `nonce` `tab_nonce` | — |
| `tab.auth` | browser→cp | the shell's answer to tab.challenge, within 5 s, else the socket is closed 4002 and nothing was sent on it: jkt names the tab session's current key and sig is that key's signature over "lem-tab/1 socket" LF <the t origin> LF <the challenge's nonce>. Anything else first, a key the tab session does not hold now, or a bad signature closes the socket (4002; 4001 when the tab session has ended, or run is not the one tab.session.request brought and its session is a short one). From then on the socket carries the signaling channel's connection messages and heartbeat for connections made under this tab session with this key only, and tab.copy; its authority is fixed here and no later message adds to it | `jkt` `b64_32`; `sig` `tab_sig`; `run?` `id16` | — |
| `tab.copy` | cp→browser | the owner lowered program copy for the machine in the dashboard (tab.copy.request): this tab session's copy mode is now copy, never higher than it was. The shell passes it to its terminal frame as the dashboard's copy message does | `copy` `"off"` \| `"ask"` | — |

## http

HTTP API bodies (enrollment, dashboard). HTTPS on cp_origin, JSON bodies; errors are application/problem+json (the problem body). Cap: 256 KiB per message.

No envelope: the endpoint names the body.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `enrollment.start.request` | engine→cp | `POST /v1/enrollments (201; 404 not_found: the line's rid is not open, or expired; 409 conflict: its rid already has a machine, so the line was used)`. the engine made its key and is in the link ceremony as a machine not enrolled yet; unauthenticated, rate limited. rid and the secret are a line's token the browser made (shown false: the CP files the enrollment under the account that opened rid) or a link this machine made and shows (shown true: the enrollment waits unclaimed until a signed-in browser claims rid). mac and sealed are the machine's first message of the ceremony, its keys E ‖ str16 "" ‖ u32 0: the CP keeps it for the browser and can neither read nor change it. platform is all the CP learns of the machine; its name is sealed | `device_pub` `b64_32`; `rid` `id16`; `shown` boolean; `platform` `platform`; `mac` `b64_32`; `sealed` string base64url 38..512 B | 4 KiB |
| `enrollment.start.response` | cp→engine | `201`. device_code is the engine's credential for this enrollment, never shown; the engine asks for the browser's reply every interval seconds until expires_in | `enrollment_id` `str16`; `device_code` `b64_32`; `enroll_challenge` `b64_32`; `expires_in` integer 1..600; `interval` integer 1..60 | — |
| `enrollment.reply.request` | engine→cp | `POST /v1/enrollments/reply → 200 link.reply.response (400 authorization_pending until a browser replied; 404 not_found once expired)`. the engine asks for the browser's reply to its first message; given once | `device_code` `b64_32` | 256 B |
| `enrollment.confirm.request` | engine→cp | `POST /v1/enrollments/confirm`. once the browser's reply checked out against the ceremony's secret; sig is Ed25519(M_confirm) over the owner and tenant that reply named | `device_code` `b64_32`; `decision` `"accept"` \| `"reject"`; `sig` `b64_64` | 4 KiB |
| `enrollment.confirm.response` | cp→engine | `200 (accept; reject answers 204 with no body)`. the Machine was created; the engine takes it only if machine_id, key_version and owner are the ones the browser's reply named | `machine_id` `str16`; `key_version` `key_version`; `owner` `principal`; `continuity_token` `b64_32`; `permit_anchors` `anchors`; `account` string text 1..254 B | — |
| `link.open.request` | browser→cp | `POST /v1/links (answers 204; 401 reauth_required without a recent sign-in; 429 limit_reached)`. a signed-in browser shows an install line whose token adds a machine, and opens its meeting point: rid is the token's public half, 16 random bytes; the other half is a secret the CP never sees. The CP keeps rid for the session's user for 10 minutes, relays for it one first message from the machine and one reply from this user's sessions, and files the machine's enrollment under this user; it keeps both messages in memory only. Everything in either message is authenticated or sealed with keys derived from the secret, so the CP can drop or delay them and nothing else. At most 4 open at once per user | `rid` `id16` | 256 B |
| `link.hello.response` | cp→browser | `GET /v1/links/{rid} → 200 (204 while no hello has come; 404 not_found)`. the browser that opened rid asks for the first message; only the user who opened it gets it, anyone else the uniform not_found. A machine that showed its own link (enrollment.start.request, shown) opened rid itself: any signed-in user who has the link gets its first message until one of them claims rid (link.claim.request), and then only that user. The browser checks mac with the token's secret before it reads anything else, and pins the machine's key from keys, never from anything the CP says of a machine | `kind` `"machine"`; `keys` string base64url 51..392 B; `mac` `b64_32`; `sealed` string base64url 38..512 B | — |
| `link.claim.request` | browser→cp | `POST /v1/links/{rid}/claim → 200 link.claim.response (401 reauth_required without a recent sign-in for a link a machine showed, or for a line after session.untrust.request until a step-up; 404 not_found; 409 conflict: another account claimed it, or the machine is enrolled)`. a browser checked a machine's first message and adds it: the CP files the machine's enrollment under this user in tenant_id, named alias, and fixes its machine id. For a line the user's own browser made, rid is already theirs; for a link a machine showed, the first claim takes it. The browser then names the id, key version, owner and tenant in its sealed reply, and the machine confirms exactly those | `tenant_id` `str16`; `alias` `label` | 512 B |
| `link.claim.response` | cp→browser | `200`. the machine id and key version the machine is to take; alias is the name the CP gave it: alias, or when another machine of the account has that name, alias with a number | `machine_id` `str16`; `key_version` `key_version`; `alias` `label` | — |
| `link.reply.request` | browser→cp | `POST /v1/links/{rid}/reply (answers 204; 404 not_found; 409 conflict)`. the browser's reply to a machine's first message it verified, once: mac authenticates the hello's keys and sealed; sealed holds the browser's name for itself and the enrollment the machine is to confirm (its id and key version, the owner and the tenant). 409 conflict before a hello or after a reply | `mac` `b64_32`; `sealed` string base64url 38..1024 B | 2 KiB |
| `link.reply.response` | cp→engine | `200`. the browser's reply, as it sent it. The machine opens sealed and checks mac with the token's secret; the name its terminal shows of the browser, and the enrollment it confirms, come from this message alone | `mac` `b64_32`; `sealed` string base64url 38..1024 B | — |
| `connection.create.request` | browser→cp | `POST /v1/connections → 201 connection.create.response (403 user_mismatch; 429 rate_limited; for sessions, 409 engine_outdated below v15)`. the top page decided to connect to one resource (never on a frame message). user_id names the user the page was built for, the one its resource origins are labelled with: anyone but the session's user is refused (403 user_mismatch) before the machine is looked up, and no permit, TURN credential or connection is made, so a page left open as one user never frames another's resource after the browser's session changed. share_id is present exactly when the user connects to another user's terminal or app shared with them (Shared with me): the CP mints a guest permit naming that share (grt) only if the share is active and unexpired, the session's user is its grantee, and machine_id and resource are the share's; anything else, an owner naming a share among it, is the uniform not_found. A guest permit for an app (app.open) is minted only while the machine's engine session negotiated v4 and the deployment has app sharing on (me.response app_sharing); otherwise the request is the uniform not_found. Without share_id the request is the owner's, as before, and a share never authorises it. replaces is the cid of an attempt the page gave up before it connected (the fallback to the relay, a reconnect): the CP forgets that connection and revokes its permit on the engine before anything is counted, only when it is the same user's, the same session's, made the same way (on the dashboard, or under the same tab session and key), to the same machine, resource (or sessions) and share, and never established; otherwise replaces is ignored without a word and the request is decided as if it named nothing. sessions, in place of resource, asks for the list of the machine's agent sessions and nothing else, for the machine's owner alone: the permit names act sessions.list on the machine. It is counted apart from every request with a resource, neither spending the other's allowance: 24 a minute for a user, 6 of them for one machine, and 4 connections at once with transport relay. Past any of these it is 429 rate_limited with Retry-After | `user_id` `str16`; `machine_id` `str16`; `fp_b` `b64_32`; `transport` `transport`; `replaces?` `id16`; and exactly one of {`resource` `resource_id`; `share_id?` `share_id`} \| {`sessions` `true`} | 4 KiB |
| `connection.create.response` | cp→browser | `201`. the permit was minted. host_key is the machine's key as the CP has it, which the browser checks the host's offer (hp) against. relay is present when ice_servers holds no relay for the user: exhausted, the user's monthly relay allowance of the connection's pool is used up (own for a connection to the user's own machine, shared for one with share_id; the other pool is unaffected); unavailable, the relay meter is not reporting and no one relays. A relay-only request gets the problem relay_exhausted or unavailable instead. For a request with sessions and transport auto ice_servers holds STUN alone, here and after every restart, so that a list with a direct path holds no relay place; relay is then present when a relay-only request would get one of those problems, a deployment without a relay included. mode is present exactly on a guest connection to a terminal (a request with share_id): the stream mode the frame must open the terminal in, view under Can view (terminal.view), control under Can type (terminal.attach); the engine refuses any other. A guest connection to an app (Can use, app.open) carries no mode, as the owner's does not | `cid` `id16`; `permit` `permit`; `host_key` {pub: `b64_32`, key_version: `key_version`}; `ice_servers` `ice_servers`; `relay?` `"exhausted"` \| `"unavailable"`; `mode?` `"control"` \| `"view"` | — |
| `relay.usage.response` | cp→browser | `GET /v1/relay/usage[?machines=1] → 200 (404 not_found when the deployment sets no allowance, or every one of the user's allowances asked for is unlimited)`. the signed-in user's relayed bytes this UTC month, in and out at both ends, and the monthly allowance, for each of the user's relay pools whose allowance is not unlimited: own, connections to the user's own machines; shared, every connection through a share, to what others shared with the user (a pool apart, so a shared app cannot spend what the user's own machines need); machines, what the user's machines relay to each other, only with ?machines=1, because a dashboard loaded before there was one refuses a member it does not know; and when the month resets (the next UTC month's start). A pool with an unlimited allowance is absent; at least one is present (all unlimited is the 404). The shape before the two pools ({used, allowance, resets_at}) is refused, so a dashboard and a control plane of different releases show no usage rather than a wrong one | `resets_at` `unix_ms`; and exactly one of {`own` {used: `u53`, allowance: `u53`}; `shared?` {used: `u53`, allowance: `u53`}; `machines?` {used: `u53`, allowance: `u53`}} \| {`shared` {used: `u53`, allowance: `u53`}; `machines?` {used: `u53`, allowance: `u53`}} \| {`machines` {used: `u53`, allowance: `u53`}} | — |
| `operation.create.request` | browser→cp | `POST /v1/operations (answers 202 with operation.create.response; 409 engine_outdated: below v10 for anything but machine.update)`. the owner asks for an operation; key routes the answer back. To an engine at v10, request is the sealed operation, relayed as it is. To one below v10, request is base64url of a machine.update document in the clear (no not_after), whose key is key: the CP checks it is that, for the release it offers, and relays it as it is. lock is relayed to an engine at v11 and dropped for one below. recent: for terminals.restart, which the page asks for so; the CP answers 401 reauth_required without a recent sign-in and 409 engine_outdated below v14, and its permit then names act machine.operate_recent | `machine_id` `str16`; `key` `str16`; `request` string base64url 2..21846 B; `lock?` `lock_shown`; `recent?` `true` | 64 KiB |
| `operation.create.response` | cp→browser | `202`. the request was relayed; results arrive as signaling operation.result | `key` `str16` | — |
| `secret.create.request` | browser→cp | `POST /v1/secrets (answers 202 with secret.create.response; 409 engine_outdated below v10)`. the owner's browser that holds no secret for the machine, or one it suspects is replaced, asks the machine for it: see the control channel's secret.request. lock as in operation.create.request | `machine_id` `str16`; `key` `str16`; `epk` `secret_epk`; `lock?` `lock_shown` | 40 KiB |
| `secret.create.response` | cp→browser | `202`. the request was relayed; the answer comes on signaling as secret.result under key, signed by the machine key host_key names | `key` `str16`; `host_key` {pub: `b64_32`, key_version: `key_version`} | — |
| `lock.create.request` | browser→cp | `POST /v1/locks (answers 202 with lock.create.response; 409 engine_outdated below v11)`. the owner's browser reads a machine's lock or hands it Changes: see the control channel's lock.request, which carries request as it is. The CP keeps none of it. names is passed on to an engine from v13, and machines and roster from v17, and to an earlier one the question goes without them | `machine_id` `str16`; `key` `str16`; `request` string base64url 92..120000 B; `names?` `true`; `machines?` `true`; `roster?` {seq: integer 0..4294967295, head?: `b64_32`} | 128 KiB |
| `lock.create.response` | cp→browser | `202`. the request was relayed; the answer comes on signaling as lock.result under key, signed by the machine key host_key names | `key` `str16`; `host_key` {pub: `b64_32`, key_version: `key_version`} | — |
| `machine.list.response` | cp→browser | `GET /v1/machines[?removed_by=1&held=1&keys=1&outdated=1] → 200`. the dashboard's machine list. engine_version is that of the machine's most recent hello, kept across restarts so an offline machine shows it too, absent before one (and after a re-key until the new key's engine says hello): display text only, compared with me.response's latest_engine_version and never acted on: the engine decides what it installs (machine.update). ?removed_by=1 asks for removed_by, on a revoked machine that removed itself (machine.leave.request): without it the member is left out, because a dashboard loaded before there was one refuses a member it does not know. ?held=1 asks in the same way for held: the machine came back with an older copy's state, and asks nothing of the others until its owner says that it was them (machine.copy_seen.request). ?keys=1 asks in the same way for key, by which the owner's browser names a machine to another: a browser that holds the machine to a key goes by that one. ?outdated=1 asks in the same way for outdated: the machine is online with an engine older than the one that last wrote its state (hello.degraded is newer_schema), and lets nobody in until it is updated | `machines` array of {machine_id: `str16`, alias: `label`, status: `"active"` \| `"revoked"`, online: boolean, key_version: `key_version`, last_seen?: `unix_ms`, engine_version?: `printable64`, removed_by?: `"machine"`, held?: `true`, outdated?: `true`, key?: {alg: `key_alg`, key_id: `b64_32`}} (0..1000) | — |
| `resource.list.response` | cp→browser | `GET /v1/machines/{machine_id}/resources[?names=1&terminals=1&machines=1] → 200 (409 not_reported before the machine's first snapshot)`. the CP's cached view of one machine; unknown lists resources absent since a state_id change. ?names=1 asks for the items' sealed names, for whoever can read them: without it name is left out, because a dashboard loaded before there were any refuses a member it does not know. ?terminals=1 asks in the same way for terminals_lack, from the machine's last snapshot while it is online. ?machines=1 asks in the same way for what there is between the owner's machines: resources and unknown of the kind service, machine_grants, the access of other machines here as the machine last reported it, on or off, and links, this machine's to others, as last reported since the control plane started, and access_rev, the state of both that a change names, from the same report. ending: the owner took it away and the machine has not said that it is gone. attached is which machines are connected to its services now. None of it is there while the machine is online below v17. state of a link: how it stands on the machine that holds it, absent while nothing is connected and nothing is wrong. Labels come from the engine (format-checked on intake, as every engine message is): the dashboard renders them as text, never as markup | `machine_id` `str16`; `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `unknown` array of `resource_ref` (0..1000); `terminals_lack?` array of `lacking` (1..16); `access_rev?` `access_rev`; `machine_grants?` array of {id: `machine_grant_id`, resource: `service_id`, grantee: `machine_grantee`, not_after: `unix_ms`, ending?: `true`} (0..256); `links?` array of {id: `machine_grant_id`, host: `link_host`, resource: `service_id`, listen?: `listen`, not_after: `unix_ms`, name?: string base64url 123..123 B, state?: `"connected"` \| `"port_in_use"` \| `"no_port"` \| `"changed"`} (0..256); `attached?` array of {resource: `service_id`, machine: `str16`} (0..1024) | — |
| `me.response` | cp→browser | `GET /v1/me → 200 (401 unauthenticated when signed out)`. the dashboard's view of who is signed in: the user (email absent when the provider sent none), the personal tenant an approval names, whether approval can go ahead without a step-up, and cp_origin. session_id tells this sign-in session apart from another of the same user: sd_ and a truncated hash, under a domain tag, of the session identifier (sid) that the session's permits carry, so anyone holding one of its permits can compute it and it is not a secret; it is never the cookie or derived from it, and nothing looks a session up by it, so it is useless as a credential; the dashboard binds a pending logout to it, so a retry never ends a newer session. notices are the machines added to, or re-keyed in, the user's tenant in the last 14 days and after the seq the user last acknowledged (notice.ack.request), newest first, at most 20 (notices_more true when there were more: the newest are given): what the dashboard's banner shows on every session; seq is the confirmation's audit event id, which orders confirmations exactly, two in one second included; alias is the machine's alias at the confirmation, which a later rename does not change, and current_alias its alias now when it was renamed since; network is that of the browser that approved, absent when unknown. latest_engine_version is the release this control plane was built as, so a release whose engine is published: present only for a release build (vX.Y.Z, never a pre-release), absent otherwise; the dashboard shows a machine's engine as behind only when both versions parse and the engine's is lower. sharing is true when sharing between users is on (the sharing routes exist), absent when it is off. lock is true when the dashboard may offer Lock: the deployment has Lock on and its resource frames are not served on the dashboard's own host or below it, where a passkey made for the dashboard would work too; absent otherwise. Absent never says that a lock is over: a browser that knows one keeps to it, and POST /v1/locks is the uniform not_found only where frames are served there. app_sharing is true when apps can be shared too: sharing is on and the deployment's resource frames are cross-site with its dashboard (the registrable domain of cp_origin differs from that of the resource-origin suffix); absent otherwise, and then creating a share of an app is the uniform not_found. Never present without sharing. own_tab is true when resources can be opened in their own tab: the deployment has own tabs on and its resource frames are cross-site with its dashboard; absent otherwise, and then POST /v1/tabs and every t host route are the uniform not_found. panes is always true: the dashboard migrates a stored version 1 and writes version 2. It stays for a dashboard loaded before LEM_PANES was retired, which keeps version 1 without it and refuses a stored version 2. The control plane accepts either version whatever it says. agent_view is true when the agent view is on for this account; absent means off. The page only reads it: the engine is told by agent_view on its own control session. short_session is present when the session is a short one, in a browser the person does not trust. ends_at is when it ends whatever happens, CP time. In one, step_up_fresh is true only after a step-up, not the sign-in itself, and only until session.untrust.request. can_trust is true while session.trust.request would make that short session a long one: a recent step-up, not the sign-in itself, that nobody has answered yet; absent otherwise, and on a long session. screen_half is one half of the key under which the dashboard keeps the last screens of terminals in this browser, which holds the other: the same for as long as the session lives, derived from the permit key and the session's sid and stored nowhere, so that copied browser files alone open nothing once the session is over. Only on a long session whose person said that they trust the browser (session.trust.request), not on one from before they were asked: another browser keeps no screen. sealed_names is true when the dashboard keeps the names of machines and workspaces and the layout in the two documents of PUT /v1/sealed, and gives the control plane none of them to read: the deployment has it on, or this user has such documents already; absent otherwise. A browser that has opened them keeps to them whatever it says | `user` {id: `str16`, issuer: `https_url`, email?: string text 3..254 B, name: string text 1..128 B}; `tenant` {id: `str16`, name: string text 1..64 B}; `step_up_fresh` boolean; `cp_origin` `origin`; `session_id?` string `^sd_[A-Za-z0-9_-]{20}$`; `notices?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..20); `notices_more?` boolean; `latest_engine_version?` string `^v(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})$`; `sharing?` boolean; `app_sharing?` boolean; `lock?` boolean; `own_tab?` boolean; `agent_view?` boolean; `panes?` boolean; `short_session?` {ends_at: `unix_ms`}; `can_trust?` boolean; `screen_half?` `b64_32`; `sealed_names?` boolean | — |
| `machine.revoke.request` | browser→cp | `POST /v1/machines/{machine_id}/revoke[?last_seen={unix_ms}] (answers 204; 401 reauth_required without a recent sign-in; 409 conflict when seen since last_seen)`. the owner removes a machine: a live session signed in recently (else a step-up) and the Origin check; idempotent, and the uniform not_found for anyone but the owner. The machine is revoked for good: its live connections close, its engine is closed with 4010 and its key is refused; it stays in machine.list with status revoked. ?last_seen= binds it to the machine.list it was decided on, 0 for a machine never seen: one that is online, or was seen after that, is not removed (409), and any other query is refused (400). The body is empty | empty body | — |
| `machine.grant.revoke.request` | browser→cp | `POST /v1/machines/{machine_id}/grants/{grant_id}/revoke (answers 204)`. the owner takes away another machine's access to a service on this one: only access the machine last reported, else the uniform not_found, as for anyone but the owner. From then on the CP arranges no connection under it. The machine is told at once (policy.revoke machine_grants) or, offline, before anything else when it reconnects, for 90 days. Idempotent. The body is empty | empty body | — |
| `machine.copy_seen.request` | browser→cp | `POST /v1/machines/{machine_id}/copy-seen (answers 204; 401 reauth_required without a recent sign-in)`. the owner says that it was them who brought back an older copy of the machine: a live session signed in recently (else a step-up) and the Origin check. It may ask to reach the others again, until the next. Idempotent; the uniform not_found for anyone but the owner. The body is empty | empty body | — |
| `machine.leave.challenge.request` | engine→cp | `POST /v1/machines/{machine_id}/leave/challenge → 200 machine.leave.challenge.response (429 rate_limited)`. lem uninstall, once the person said to remove the machine from its account; answered alike for a machine that does not exist. The body is empty | empty body | — |
| `machine.leave.challenge.response` | cp→engine | `200`. a challenge for this machine alone, good for a minute | `challenge` `b64_32` | — |
| `machine.leave.request` | engine→cp | `POST /v1/machines/{machine_id}/leave (answers 204; 400 access_denied; 429 rate_limited)`. the machine removes itself: sig is Ed25519 by the device key of the machine in the path over M_leave = `lem-machine-leave-v1` ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ challenge[32], so a key removes its own machine and no other. What follows is what machine.revoke.request does, for good; no session has a say. Sent again after it was done it changes nothing and answers 204 | `challenge` `b64_32`; `sig` `b64_64` | — |
| `machine.rename.request` | browser→cp | `POST /v1/machines/{machine_id}/rename (answers 204; 409 alias_taken; 429 rate_limited past the user's 60 operations a minute, which renames share)`. the owner renames a machine: a live session and the Origin check, no step-up; the uniform not_found for anyone but the owner and for a removed machine. Works while the machine is offline: the alias is the control plane's, and the machine is never told it. Aliases are unique among a tenant's active machines (and the new machines approved but not yet confirmed), compared case-insensitively after trimming: another's is 409 alias_taken and changes nothing; the machine's own, in any case or spacing, is not. Audited with the old and the new alias; a machine notice keeps the alias the machine had at the time | `alias` `label` | 4 KiB |
| `auth.logout.request` | browser→cp | `POST /auth/logout[?session={session_id}] (answers 204; 409 conflict when bound to another session)`. sign-out, sent with keepalive before teardown; the body is empty. ?session= binds it to the session it was decided for (me.response's session_id): when the cookie's live session is another one, a sign-in happened since, and nothing is revoked (409), so a delayed or retried logout never ends a newer session. A bound logout never sends the clearing Set-Cookie: the browser may hold a newer session's cookie by the time the answer arrives, and the revoked one is inert; an unbound logout clears the cookie | empty body | — |
| `auth.logout_all.request` | browser→cp | `POST /auth/logout-all (answers 204)`. sign out everywhere: a live session and the Origin check; every live session of the user is revoked, this one included, and their connections end (other browsers get signaling close 4001). No Set-Cookie: the revoked cookie is inert, and the dashboard then runs its own sign-out teardown. The body is empty | empty body | — |
| `auth.logout_others.request` | browser→cp | `POST /auth/logout-others (answers 204)`. end the other sign-ins: a live session signed in recently (else 401 reauth_required, a step-up) and the Origin check; every live session of the user but the one that asks is revoked, and their connections end (signaling close 4001). A copy of the cookie that asks is the same session and stays until the next step-up. When the one that asks was itself revoked meanwhile, none is: 401 unauthenticated. The body is empty | empty body | — |
| `session.trust.request` | browser→cp | `POST /v1/session/trust (answers 204; 401 reauth_required)`. the person answers that they trust this browser: a live session and the Origin check, within 10 minutes of a step-up (less where the re-authentication window is less), and only if neither this nor session.untrust.request has answered since; else 401 reauth_required, a step-up. The sign-in itself does not count, however recent; a step-up made for something else does. The short session that asks becomes a long one, its limits counted from that step-up, under a new cookie value with an expiry; the old value is refused from then on. A long session is refused. The body is empty | empty body | — |
| `session.untrust.request` | browser→cp | `POST /v1/session/untrust (answers 204)`. the person answers that they do not trust this browser, or no longer do: a live session and the Origin check, no step-up, since it only takes away. The session that asks becomes a short one: it ends at the earlier of its old end and a short session's length from now, session.trust.request and whatever needs a recent sign-in are refused until the next step-up, the tab sessions opened from it end as signed_out, and the answer sets its cookie again with no expiry, so the browser drops it when it closes. The body is empty | empty body | — |
| `session.list.response` | cp→browser | `GET /v1/sessions → 200`. the user's recent sign-ins: each live session, newest first, by its session_id (the sd_ discriminator of me.response, never the sid permits carry), with its sign-in time, the network it came from (absent when unknown), a browser and OS summary from a fixed vocabulary (absent when unknown), whether it is the session asking, and short, true for one in a browser the person does not trust (absent otherwise). provider is the display name of the issuer this session signed in with. connected lists the slugs of the configured issuers the user has an identity at, in configuration order (each can sign in to this account; a user has at most one identity per issuer and at least one in all). There is no per-session revoke. machine_changes are the machines added to, or re-keyed in, the user's tenant in the last 90 days, acknowledged or not, newest first, as me.response's notices; machine_changes_more true when there were more than 50 (the newest are given): the banner's history, which dismissing it never hides | `provider` string text 1..64 B; `sessions` array of {session_id: string `^sd_[A-Za-z0-9_-]{20}$`, signed_in_at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`, agent?: string text 1..64 B, current: boolean, short?: boolean} (0..100); `machine_changes?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..50); `machine_changes_more?` boolean; `connected?` array of string `^[a-z0-9][a-z0-9-]{0,31}$` (0..16) | — |
| `identity.disconnect.request` | browser→cp | `POST /v1/identities/{provider}/disconnect (answers 204; 404 not_found for a provider that is not configured or not connected; 409 conflict for the user's last identity)`. the user disconnects a sign-in provider in Settings: a live session and the Origin check. provider is the issuer's slug. The identity is detached from the user, every live session it signed in ends (this one too, when it signed in with it) and their connections close; the user keeps at least one identity. A provider is connected by GET /auth/link?issuer={provider} from the dashboard, a navigation that starts that provider's sign-in bound to this session: its callback attaches the identity to this session's user, or refuses one that is another user's. The body is empty | empty body | — |
| `notice.ack.request` | browser→cp | `POST /v1/notices/ack (answers 204)`. the user dismisses the machine-notices banner: a live session and the Origin check. seq is that of the newest notice the banner showed; the CP records it for the user, bounded by the newest machine confirmation the tenant has at that moment and only ever moving forward, and me.response's notices then carry only confirmations with a greater seq, so a machine added or re-keyed later shows again. The history (session.list.response's machine_changes) is unchanged | `seq` `u53` | — |
| `workspace.response` | cp→browser | `GET /v1/workspace → 200`. the user's workspace, the same on every device: a live session. revision counts the user's stored writes; 0 and an empty state (no tabs, single, no panes, focus 0) when the user has none. One document per user: a user never reads another's. user_id is the session's user, whose document this is: the dashboard drops a document for anyone but the user it shows | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — |
| `workspace.put.request` | browser→cp | `PUT /v1/workspace → 200 workspace.put.response (409 workspace.conflict; 403 user_mismatch; 429 rate_limited past 60 stored writes or 240 attempts a minute)`. the dashboard writes the whole workspace, debounced: a live session and the Origin check. revision is the one it last read or wrote; the CP stores the state only if that is still the stored revision, and answers the next one, else 409 with what is stored. The body is read to at most 32768 bytes before it is parsed (the largest version-2 document is about 24 KB). machine_id, ref and share_id are checked for format only: a tab or pane naming another user's resource or a share gains nothing, since a connection is authorised when it is asked for (a forged share_id is not_found there). The CP accepts either version of the state, so a dashboard of an older build still writes version 1; it stores the state as it decodes it and answers it in the version stored. user_id names the user the dashboard writes for: anyone but the session's user is refused (403 user_mismatch) and nothing is stored, so a page left open as one user never writes over another's document after the browser's session changed | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | 32 KiB |
| `workspace.put.response` | cp→browser | `PUT /v1/workspace → 200`. the state was stored: its revision | `revision` `u53` | — |
| `workspace.conflict` | cp→browser | `PUT /v1/workspace → 409, application/problem+json`. the write named a revision other than the stored one (another device wrote since): the problem body with code conflict, and the session's user_id and the stored revision and state, so the dashboard adopts them without another read | `type` `"about:blank"`; `title` string text 1..64 B; `status` `409`; `code` `"conflict"`; `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — |
| `sealed.response` | cp→browser | `GET /v1/sealed, GET /v1/sealed/replaced/{generation} → 200 (404 not_found; 429 rate_limited past 240 reads a minute)`. the session user's own two sealed documents and the wraps of the key they are under, all of one moment: a live session. No one else is given them, a guest of the user's shares included. Each document is absent until it is first written, and wraps until names is. wraps has only machines not removed. user_id is the session's user. replaced, of GET /v1/sealed only, is the generations of the earlier keys still kept, each with its documents and wraps as they last were: a browser that reaches a machine with a wrap in one takes from it the names nobody else had, writes them under the current key, and discards it (POST /v1/sealed/replaced/{generation}/discard → 204, 404 not_found). The newest 3 are kept, each until it is discarded, with no wrap left in it too, since a browser that kept its key may still open it | `user_id` `str16`; `names?` `sealed_names`; `workspace?` `sealed_workspace`; `wraps?` `sealed_wraps`; `replaced?` array of integer 1..4294967295 (1..3) | — |
| `sealed.put.request` | browser→cp | `PUT /v1/sealed → 200 sealed.put.response (400 bad_request; 404 not_found; 409 sealed.conflict; 403 user_mismatch; 429 rate_limited past 60 stored writes of a document or 240 attempts a minute)`. a browser of the user's writes names, workspace or both: a live session and the Origin check. All of it is stored, or none. Each document carries the revision the browser last read or wrote, 0 for none. wraps goes with names, always and only, and replaces the stored set: each wrap names an active machine of the user's own, else the uniform not_found. It is 409 with what is stored, and nothing is written, if a revision is not the stored one; if workspace is under another key than the wraps, or there are none yet; if wraps is of another key than the stored set and not of a later generation; and if it is of a later one while a workspace is stored that the request does not replace, since that one could no longer be opened. A key that is replaced is kept with what is under it (sealed.response replaced). The CP checks sizes, the key's id and generation and the machine ids, not what a document holds: the browser that opens one does. The body is read to at most 245760 bytes before it is parsed. No document and no wrap is ever logged, audited or shown to the operator. Removing a machine deletes its wrap and moves the revision of names on. user_id names the user the page was built for: anyone but the session's user is refused (403 user_mismatch) and nothing is stored | `user_id` `str16`; `names?` `sealed_names`; `workspace?` `sealed_workspace`; `wraps?` `sealed_wraps` | 240 KiB |
| `sealed.put.response` | cp→browser | `PUT /v1/sealed → 200`. all of the write was stored: the new revision of each document it had | `names_revision?` `u53`; `workspace_revision?` `u53` | — |
| `sealed.conflict` | cp→browser | `PUT /v1/sealed → 409, application/problem+json`. none of the write was stored, since it was not made against what is: the problem body with code conflict, and what sealed.response would carry, so the browser opens it, merges and writes again without another read | `type` `"about:blank"`; `title` string text 1..64 B; `status` `409`; `code` `"conflict"`; `user_id` `str16`; `names?` `sealed_names`; `workspace?` `sealed_workspace`; `wraps?` `sealed_wraps`; `replaced?` array of integer 1..4294967295 (1..3) | — |
| `share.create.request` | browser→cp | `POST /v1/shares → 201 share.create.response (401 reauth_required for terminal.typist, and for any invitation with an email, without a fresh re-authentication; 429 limit_reached past the owner's invitations a day, pending invitations or people on the resource)`. the owner invites someone to one terminal or one app: a live session and the Origin check; the uniform not_found for anyone but the machine's owner, for a resource the machine has not reported, and for an app on a deployment without app_sharing (me.response). The role goes with the resource's kind: terminal.viewer or terminal.typist for a terminal, app.user (Can use) for an app; any other pairing is bad_request. Creating an app share does not need the engine to speak v4: confirming or accepting it does (engine_outdated). email binds the invitation to a verified address at an email-trusted provider (compared case-insensitively), and the account with that address gets access as soon as it accepts, with no confirm: the owner's fresh re-authentication is asked here instead, and the access is given under the session that made the invitation, only while that session is still signed in (otherwise the owner confirms, as for a link); without it the invitation is link-only and the first signed-in user to accept it with the link is the one the owner confirms. lifetime is the grant's life once given, in seconds: by default 24 hours for terminal.typist and 7 days for terminal.viewer and app.user, at most 30 days for terminal.typist and 90 for the others. The invitation itself lasts 7 days. Creating one never says whether the address has a Lem account. shared_name is what the guests are shown the terminal or app as, now and after the owner renames it (not only spaces, else bad_request); absent, the constant Terminal or App. It is not sealed: the guests have no key, so the CP keeps it readable, gives it to them and to whoever opens the invitation link, and clears it from the live database when the share ends; backups keep it until they expire | `machine_id` `str16`; `lifetime?` integer 300..7776000; `email?` string text 3..254 B; `shared_name?` `label`; and exactly one of {`resource` `terminal_id`; `role` `"terminal.viewer"` \| `"terminal.typist"`} \| {`resource` `app_id`; `role` `"app.user"`} | 4 KiB |
| `share.create.response` | cp→browser | `POST /v1/shares → 201`. the invitation exists: the share in state invited and its link token, 32 random bytes the CP keeps only hashed and never shows again. The owner sends the link themselves (no email in phase 1) | `share` `share_item`; `token` `b64_32` | — |
| `share.response` | cp→browser | `POST /v1/shares/{share_id}/confirm, POST /v1/shares/{share_id}/repin, POST /v1/invitations/lookup, POST /v1/invitations/accept → 200`. one share, after the call changed or read it | `share` `share_item` | — |
| `share.list.response` | cp→browser | `GET /v1/shares → 200`. the owner's sharing list: every share the user made, newest first, at most 500, in every state (history included) | `shares` array of `share_item` (0..500) | — |
| `shared.list.response` | cp→browser | `GET /v1/shared → 200`. Shared with me: the shares granted to the user or accepted by them and awaiting the owner, those that ended in the last 14 days, and the invitations addressed to the user's verified email at an email-trusted provider: the newest 20, at most 3 of them from any one owner. invitations_total is how many such invitations there are in all, shown or not. Nothing else of an owner's is readable | `shares` array of `share_item` (0..500); `invitations_total` `u53` | — |
| `share.confirm.request` | browser→cp | `POST /v1/shares/{share_id}/confirm → 200 share.response (401 reauth_required; 409 conflict unless accepted, while another confirm of the share is in flight, or when the share is no longer what the body names; 409 engine_outdated when the machine's engine session does not speak sharing, or, for an app share, did not negotiate v4; 409 machine_locked when the machine has Lock on: the owner's browser sends the machine the share.grant itself, sealed and proven, for this share, grantee, resource and role, and confirms again within two minutes; 429 limit_reached past the owner's active shares; 503 unavailable while the machine is offline or does not answer, or, for an app share, while the app is not running or its program cannot be told: the engine refuses the grant unavailable)`. the owner gives access to the account that accepted: a fresh re-authentication, then share.grant to the machine; the share is active only once the engine acknowledged it. The body is what the owner's screen showed, copied from the share_item: grantee_id, role and lifetime (seconds); a share that no longer has exactly those is conflict before anything is sent, so the owner confirms only the person and the access they saw. The grant ends lifetime seconds from now. A retry after unavailable is safe: the engine answers the same operation once. An app share is confirmed only to an engine whose session negotiated v4 (engines at v2 and v3 accept an app grant without the controls that sharing an app needs): below it the answer is engine_outdated and the share stays accepted | `grantee_id` `str16`; `role` `share_role`; `lifetime` `u53` | 4 KiB |
| `share.revoke.request` | browser→cp | `POST /v1/shares/{share_id}/revoke (answers 204)`. the owner ends a share: an invitation is cancelled, an accepted one declined, an active one revoked (Stop sharing). The engine is told at once (policy.revoke grants) or, offline, before anything else when it reconnects; the grantee's connections close. Idempotent; the uniform not_found for anyone but the owner. The body is empty | empty body | — |
| `share.dismiss.request` | browser→cp | `POST /v1/shares/{share_id}/dismiss (answers 204)`. the owner dismisses the notice that a share was given on its acceptance (joined_notice). The uniform not_found for anyone but the owner, and for a share with no notice. The body is empty | empty body | — |
| `share.repin.request` | browser→cp | `POST /v1/shares/{share_id}/repin → 200 share.response (401 reauth_required without a fresh re-authentication; 409 conflict unless the share is an active app share whose share_item is held, or while another repin or confirm of the share is in flight; 409 engine_outdated when the machine's engine session did not negotiate v4; 409 machine_locked when the machine has Lock on: the owner's browser sends the machine the same share.grant itself, sealed and proven, with repin; 503 unavailable while the machine is offline or does not answer, or while the app is not running or its program cannot be told: the engine refuses the repin unavailable and keeps the old pin)`. the owner's Continue sharing for an app share that is held: the guests may use whatever program serves the app's port now. It widens access, so it is the owner's alone and needs the owner's fresh re-authentication, as a confirm; the uniform not_found for anyone but the owner. The CP sends the machine a share.grant with repin, built from the share it holds: the same grant_id, grantee, resource, role and not_after, so a repin never renews or shortens a share. When the engine answers succeeded the CP clears held at once, so the answer's share carries none; the engine's next inventory.snapshot is the authority again. A retry after unavailable is safe: a repin pins the program that serves the port when the engine applies it; a retry after one that succeeded (its answer lost) is conflict, since the share is no longer held: re-read the share. The body is empty: the CP never learns which program that is | empty body | — |
| `share.leave.request` | browser→cp | `POST /v1/shares/{share_id}/leave (answers 204)`. the grantee ends a share they accepted or hold (Leave); as revoke otherwise. Idempotent; the uniform not_found for anyone but the grantee. The body is empty | empty body | — |
| `invitation.request` | browser→cp | `POST /v1/invitations/lookup → 200 share.response; POST /v1/invitations/accept → 200 share.response; POST /v1/invitations/decline (answers 204)`. the invitee reads, accepts or declines an invitation, naming it by its link token or, for an invitation addressed to their verified email, by its ID (exactly one of the two). An unknown, spent or expired invitation is not_found; 429 rate_limited after 10 failed attempts in 10 minutes; 403 invitation_mismatch when the invitation is bound to another address, or the user's address is not verified by an email-trusted provider, or the user is its owner. Accepting binds the invitation to the user and spends the link. For a link invitation nothing is granted until the owner confirms. For one bound to the user's address, accepting gives access as the owner's confirm would (share.grant to the machine, under the owner's session that made the invitation): the answer's share is active, or, when that cannot happen now (the session signed out, the machine offline, the engine silent or too old, the owner's limit), accepted and waiting for the owner's confirm | `token?` `b64_32`; `share_id?` `share_id` | 4 KiB |
| `presence.response` | cp→browser | `GET /v1/machines/{machine_id}/presence (the owner), GET /v1/shared/{share_id}/presence (the grantee), GET /__lem/tab/presence (a tab session's read token: its one resource only) → 200`. who is attached to the machine's terminals, and connected to its apps, now and how, as its engine last reported (inventory.snapshot attached_by), the owner included: the owner gets every terminal and app, a grantee only the shared one. A terminal's entries have mode control or view; an app's have mode use (an engine session at v4 only reports them). name is as the CP knows the user, and only the owner and the grantees of active shares of that resource are named: any other attachment the engine reports has neither user_id nor name (someone the CP cannot name). Participants see each other: a grantee sees the owner and every other grantee of the resource by name. online is false when the machine's engine is not connected, or does not speak sharing: attached_by is then empty. shares is present only on GET /__lem/tab/presence for the owner's own tab, while sharing is on for the deployment, when its one resource has active shares (at most 500, the first by id): each with its id (what POST /__lem/tab/shares/{share_id}/revoke names), grantee_id (an entry whose user_id equals it is that share's grantee), grantee_name as the CP knows the person (absent: unnamed), role and state (active); a guest's tab never gets it, and no other resource's | `online` boolean; `shares?` array of {id: `share_id`, grantee_id: `str16`, grantee_name?: string text 1..128 B, role: `share_role`, state: `"active"`} (0..500); `attached_by` array of one of {resource: `terminal_id`, user_id?: `str16`, mode: `"control"` \| `"view"`, name?: string text 1..128 B} \| {resource: `app_id`, user_id?: `str16`, mode: `"use"`, name?: string text 1..128 B} (0..1024) | — |
| `report.create.request` | browser→cp | `POST /v1/reports → 201 report.create.response (404 not_found for a share the user is not a party to, and for a token that is no proof; 429 rate_limited past the intake's limits, or with a token past the user's 10 failed invitation attempts in 10 minutes, with the deployment's abuse contact; 400 bad_request)`. a party to a share (its owner, its grantee, or the invitee it is addressed to) reports it to the operator: the report names the share and the other party. Someone who opened a link invitation and has neither accepted nor declined it is a party by its link: token, the link's token as invitation.request takes it, for an invitation still invited and unexpired that they could accept with it. A token that proves nothing counts as a failed invitation attempt; the report never holds the token, and reporting does not spend the link. text is the reporter's own words, kept as given | `share_id` `share_id`; `reason` `"phishing"` \| `"malware"` \| `"csam"` \| `"copyright"` \| `"spam"` \| `"impersonation"` \| `"harassment"` \| `"other"`; `text?` string 0..4000 B; `token?` `b64_32` | 8 KiB |
| `report.create.response` | cp→browser | `POST /v1/reports → 201`. the report is stored | `id` string `^rpt[0-9A-HJKMNP-TV-Z]{26}$` | — |
| `tab.create.request` | browser→cp | `POST /v1/tabs → 201 tab.create.response (403 user_mismatch; 429 rate_limited past 20 codes of the user remembered at once, spent and expired ones included)`. the dashboard's Open (its confirm page, or a Workspace open with its intent) for one resource in its own tab. Authorised exactly as connection.create.request: the machine's owner, or with share_id the grantee of an active, unexpired share of that resource (an app share only where app_sharing is on and the machine's engine session negotiated v4); anything else is the uniform not_found. binding is b = base64url(SHA-256(o ‖ jkt)) from the shell's pending open, open_id that open's i, both passed through from the /tab/<label> fragment. copy is the owner's program-copy mode for the machine in this browser (absent: off); a guest's tab is stored off whatever it says. The CP mints a code (32 random bytes, kept hashed, 60 s, single use) bound to the session, user, machine, resource, share, t host and binding. Only where own tabs are on (me.response own_tab); otherwise the route is the uniform not_found | `user_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id`; `copy?` `"off"` \| `"ask"` \| `"allow"`; `binding` `b64_32`; `open_id` `id16` | 4 KiB |
| `tab.create.response` | cp→browser | `201`. the code was minted. url is built by the CP alone: the resource's t origin for this user (scheme https, host t<core>.<suffix>[:port], core its label core), then /__lem/tab/land#i=<open_id>&c=<code>; the dashboard calls location.replace(url) | `url` `https_url` | — |
| `tab.copy.request` | browser→cp | `POST /v1/tabs/copy (answers 204)`. the owner lowered program copy for a machine in the dashboard: every live tab session of this browser session for that machine whose mode is higher takes copy and is told on its sockets (tab.copy). It never raises a mode; a raise reaches tabs opened after it | `machine_id` `str16`; `copy` `"off"` \| `"ask"` | 4 KiB |
| `tab.resolve.response` | cp→browser | `GET /v1/tabs/resolve/{label} → 200`. the dashboard's /tab/<label> page asks which resource a t label names for the signed-in user: one of the user's own machines' resources as its engine last reported them, or the resource of a share the user is the grantee of and that is active (an app share only where app_sharing is on). Anything else, a label not exactly t[a-z2-7]{20} included, is the uniform not_found. A GET with no side effect; names come from the dashboard's own lists | `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id` | — |
| `tab.nonce.request` | browser→cp | `POST /__lem/tab/nonce → 200 tab.nonce.response (429 rate_limited past 120 requests a minute from the address, or 600 from its /24 or /48)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a nonce for one signed request at this host. The CP keeps nothing when it issues one. The body is empty | empty body | — |
| `tab.nonce.response` | cp→browser | `200`. valid 60 s, at the host it was issued for only, and spent by the first request that presents it, whether or not that request's signature verifies | `nonce` `tab_nonce` | — |
| `tab.session.request` | browser→cp | `POST /__lem/tab/session → 200 tab.token.response (404 not_found)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the exchange. code is the c of the landing fragment, o the open's secret, jwk the open's public key, sig its signature over "lem-tab/1 session" LF <the t origin> LF base64url(SHA-256(code)). The CP requires the code known, unexpired and unspent at this host, SHA-256(o ‖ thumbprint(jwk)) equal to its binding, the signature valid, its session live, its user active and the access still valid; any failure is the uniform not_found and spends the code. On success the tab session for (session, host) is created or re-keyed to this key, and a read token answered. run is a value the shell draws once in a run of the browser and keeps in a cookie of its own without an end, which goes when the browser closes, as the key does not. The CP keeps its hash with the tab session, and while the session is a short one takes the key only together with it; an exchange without one is refused there. With code alone (no record of the open in this browser) the code is spent and the answer is the same not_found whether or not it existed | `code` `b64_32`; `o?` `b64_32`; `jwk?` `tab_jwk`; `sig?` `tab_sig`; `run?` `id16` | 4 KiB |
| `tab.token.request` | browser→cp | `POST /__lem/tab/token → 200 tab.token.response (404 not_found: a key no tab session at this host has held, or a bad signature; 409 conflict: the nonce is spent, expired or not this host's, so ask for another)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a read token for the tab session whose current key is jkt, or why it ended. sig is that key's signature over "lem-tab/1 token" LF <the t origin> LF <nonce>. run is what tab.session.request brought, and in a short session anything else is signed_out | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig`; `run?` `id16` | 4 KiB |
| `tab.token.response` | cp→browser | `200`. state live: a read token, 32 random bytes kept hashed by the CP, for GET /__lem/tab/me and /__lem/tab/presence as Authorization: LemTab <token>, valid expires_in seconds (300), at most 4 live per tab session (a fifth ends the oldest); it can create nothing. Otherwise why the tab session ended: signed_out (sign-out, sign out everywhere, a disabled user), expired (the session's idle or absolute expiry), share_ended, gone (the machine removed or the resource deleted), replaced (a 65th tab session of the same sign-in); or rekeyed: the key named is one the tab session held before a later open re-keyed it, so it has no power and the shell asks again with its current key. rekeyed_from is present only in the exchange's answer, and only where the open re-keyed the tab session this same sign-in already had at the host: the thumbprint of the key it had until then. A browser keeps what an earlier open left it only where that is the key it holds | and exactly one of {`state` `"live"`; `token` `b64_32`; `expires_in` integer 1..300; `rekeyed_from?` `b64_32`} \| {`state` `"signed_out"` \| `"expired"` \| `"share_ended"` \| `"gone"` \| `"replaced"` \| `"rekeyed"`} | — |
| `tab.me.response` | cp→browser | `GET /__lem/tab/me → 200 (401 unauthenticated without a live read token of this host)`. what the shell needs for its frame's init and its bar, from the tab session: user_id (the signed-in user), owner_id (the resource's owner: user_id itself in the owner's own tab, the share's owner in a guest's, as the Workspace's guest view has it from shared.list.response; a presence entry whose user_id equals it is the owner), machine_id and resource (kind its kind), upstream for an app, engine_version (the owner's only, as machine.list.response gives it, from which the shell computes a terminal's scroll as the dashboard does), in the owner's own tab the resource's label and the machine's alias (absent when the engine has not reported them), in a guest's the name the resource was shared under as resource_label and no machine_alias, the signed-in account's name, for a share its share_id, role, the owner's name and held, and copy, the tab session's program-copy mode (always off for a share) | `user_id` `str16`; `owner_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `kind` `"terminal"` \| `"app"`; `upstream?` {port: `port`, family: `family`}; `engine_version?` `printable64`; `resource_label?` `label`; `machine_alias?` `label`; `account_name` string text 1..128 B; `share_id?` `share_id`; `role?` `share_role`; `owner_name?` string text 1..128 B; `held?` `"listener_changed"`; `copy` `"off"` \| `"ask"` \| `"allow"` | — |
| `tab.connection.create.request` | browser→cp | `POST /__lem/tab/connections → 201 connection.create.response (404 not_found; 409 conflict: the nonce)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; connection.create for the tab session's one resource, by the same code and checks as POST /v1/connections (limits, direct only, relay metering, a guest's caps and the app-sharing gate); user, machine, resource and share come from the tab session. replaces is as connection.create.request's: only a connection made under this tab session with this key is replaced. sig is the current key's signature over "lem-tab/1 connect" LF <the t origin> LF <nonce> LF <fp_b> LF <transport>, then LF <replaces> when replaces is present. The connection is extended only while its tab session, the parent session and the tab socket that opens it last, and is revoked when the key that made it is superseded. run is what tab.session.request brought, and in a short session anything else is not_found | `fp_b` `b64_32`; `transport` `transport`; `replaces?` `id16`; `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig`; `run?` `id16` | 4 KiB |
| `tab.revoke.request` | browser→cp | `POST /__lem/tab/shares/{share_id}/revoke (answers 204; 404 not_found; 409 conflict: the nonce)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the owner's Stop sharing from a tab, as share.revoke.request: only from the owner's tab session for the share's resource; a guest's tab session, another resource's share or anything else is the uniform not_found. sig is the current key's signature over "lem-tab/1 revoke" LF <the t origin> LF <nonce> LF <share_id>. run is what tab.session.request brought, and in a short session anything else is not_found | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig`; `run?` `id16` | 4 KiB |
| `problem` | cp→any | `4xx/5xx, application/problem+json`. every error; an unknown and an unauthorised resource get the identical not_found body. contact is present only on an abuse report a limit turned away (POST /v1/reports, rate_limited): the deployment's abuse mailbox, to write to instead; absent when the deployment names none. limit is present only on limit_reached from the sharing routes: which limit was hit, as the entitlements name it (invitations_per_day, invitations_pending, shares, people_per_resource, guest_connections), or guest_connections_per_person (a grantee's own connections to one shared terminal or app, at most 2). scope is present only on rate_limited from a t host's API: network when the limit hit is the client's wider network's (IPv4 /24, IPv6 /48), which other clients there share, so the shell can say so; absent when it is the client's own. unknown_key (404) is answered only by a t host's token route, for a key no tab session at that host holds; any other 404 there, own tabs switched off included, is not_found | `type` `"about:blank"`; `title` string text 1..64 B; `status` integer 400..599; `code` `"bad_request"` \| `"unauthenticated"` \| `"reauth_required"` \| `"forbidden_origin"` \| `"not_found"` \| `"conflict"` \| `"too_large"` \| `"rate_limited"` \| `"unavailable"` \| `"not_reported"` \| `"relay_exhausted"` \| `"internal"` \| `"authorization_pending"` \| `"slow_down"` \| `"expired_token"` \| `"access_denied"` \| `"user_mismatch"` \| `"alias_taken"` \| `"invitation_mismatch"` \| `"limit_reached"` \| `"engine_outdated"` \| `"machine_locked"` \| `"unknown_key"`; `contact?` string text 3..254 B; `limit?` `"invitations_per_day"` \| `"invitations_pending"` \| `"shares"` \| `"people_per_resource"` \| `"guest_connections"` \| `"guest_connections_per_person"`; `scope?` `"network"` | — |

## frame

Dashboard (D) ↔ resource frame postMessage. window.postMessage with an exact targetOrigin; the receiver checks event.source and event.origin, and refuses unexpected ports. A frame's parent is D or, where own tabs are on, its own tab shell: the frame's own label with its prefix swapped to t (t<own core>.<suffix>, on https, at the configured port), computed from its own host, and only the top window: before init the frame posts ready to each admitted origin with that exact targetOrigin; from the accepted init on it takes messages from, and posts only to, the origin init came from (the clear page: the origin its clear came from). Cap: 80 KiB per message, measured on the JSON text, where CR and LF take two bytes each: an SDP within its 64 KiB cap that is mostly line breaks can exceed the frame cap.

Envelope: `t` (the message name), `v` `1`, beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `init` | D→frame | once; the frame recomputes its host from these IDs and does nothing unless it matches. kind agrees with the resource_id prefix, and upstream is sent for an app only. scroll (a terminal's): whether the machine's engine takes touch scroll (terminal DAT tag 5) by its version, absent when the version cannot tell; it only chooses between sending scrolls and showing a note. copy (a terminal's): whether this browser allows programs on the machine to copy to its clipboard (OSC 52); absent is not allowed. copy_off (a terminal's): true when this browser has program copy Off for the machine, so the frame's terminal SYN says "copy":false and the engine starts no watch for it; absent is not Off. look (a terminal's): the appearance this browser draws terminals in (term_look); absent, the page's own. rows (a terminal's): true when this browser has the new terminal renderer on, so the frame asks the engine for frames of the screen and draws them itself, and takes the byte stream where the engine has none; absent is off. path (an app's): the content frame's first path and query, sent only after the user chose it: by a tab's shell (its question about a link, or its own address restored on a reload in the same tab), or by D after the user's click on its question about a link pressed in a terminal; absent is /. hash (an app's, only with path): that page's fragment (app_hash); the frame takes path and hash from the origin it accepted init from, holds them to app_path and app_hash again, and opens the content frame there only when the browser's URL parser gives back exactly them at its own origin, else at /. It starts with / and not //, is printable ASCII without #, \ or whitespace, at most 2048 bytes; a % is always %XX, never %2e, %2f or %5c; no . or .. segment; its first segment never begins __bb, __bi or __lem in any case, nor with a % that could spell one. page_key (an app's, from D alone): 16 random bytes D made for this pane in this browser tab and keeps in its own sessionStorage, no ID of anything. The frame keeps the page its content frame is on in its own origin's sessionStorage under it, and opens that page first where init has no path, held to the same check as path; D is never told the page. D forgets the key when the pane closes, at sign-out and at another user's sign-in, and the page can then not be opened again. Absent, nothing is kept and the first page is path or / | `user_id` `str16`; `machine_id` `str16`; and exactly one of {`kind` `"terminal"`; `resource_id` `terminal_id`; `scroll?` boolean; `copy?` boolean; `copy_off?` boolean; `rows?` boolean; `look?` `term_look`} \| {`kind` `"app"`; `resource_id` `app_id`; `upstream` {port: `port`, family: `family`}; `path?` `app_path`; `hash?` `app_hash`; `page_key?` `id16`} | — |
| `prepare` | D→frame | D decided to connect; the frame makes a fresh certificate and reports fp | none | — |
| `offer` | D→frame | only after D verified HP. mode (a terminal's): view when the connection's permit only views (connection.create.response's mode is view, a guest's Can view share); absent, the connection controls (the owner's, or a guest's control permit). With view the frame opens its terminal stream as a view stream for this connection: it draws at the size the engine gives (SYN reply, terminal tag 7), scaled to fit, and sends nothing but history requests (tag 6), and on a snapshot stream nothing at all; no typing, paste, resize, scroll or program copy. Any other value is no offer; an app frame given mode makes no connection | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers`; `transport` `transport`; `mode?` `"view"` | — |
| `ice` | both | trickled candidates; at most 100 per cid, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — |
| `restart` | D→frame | an ICE restart of the frame's open connection: the host's new offer for cid, after D verified HP again and that its fp_H is the original offer's, with the fresh ice_servers of signaling connection.restarting. The frame takes it only for its own cid, with its session open and no restart still to answer, and only when the offer's fp_H (strict grammar) is the one of the offer it opened the connection with; anything else ends the connection. It keeps its certificate and its ICE transport policy (relay only stays relay only, and its candidate filter applies), takes the fresh servers, and answers with answer (fp_b unchanged) and ice, at most 100 candidates each way again. Then it answers the host's stream-0 session.ping once with session.pong | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers` | — |
| `close` | D→frame | D ends the connection | `cid` `id16`; `reason` `"user"` \| `"host"` \| `"revoked"` \| `"signout"` \| `"error"` | — |
| `copy` | D→frame | a terminal's: this browser's decision for the machine changed (Allow in the dashboard's own chrome, or the machine's page); allow false also drops a write the frame holds. off true: program copy is Off for the machine, which the frame's next terminal SYN says ("copy":false); absent is not Off. The frame takes it only as it takes every D message (source window.parent, origin D). paused true: an own tab's Program copy switch is off: the frame writes and asks nothing, while allow and off still give the mode underneath, so the switch turned on again (paused absent) gives back exactly that mode and never more; absent is not paused | `allow` boolean; `off?` boolean; `paused?` boolean | — |
| `focus` | D→frame | D gives the frame the keys (a press on the pane's cover, its Type in, a tab the user shows): the frame focuses itself (a terminal its grid, an app its content frame). It grants nothing and carries nothing; D marks the give before it sends, and a frame that takes the keys without one is struck. On Chromium and WebKit the keys D moves into a frame with its own iframe.focus() can be taken by a sibling frame with no change D can read (measured), so D does not move them itself | none | — |
| `ping` | D→frame | D asks whether the frame's document still runs: every 5 s while the frame's connection is open and D's page is shown, none while it is hidden. The frame answers each with one pong, from the accepted init on. It carries nothing and grants nothing | none | — |
| `timings_ask` | D→frame | a terminal's: D asks for its speed figures, at most one a second while the user has its Terminal details open; reset true drops the figures first. The frame answers each with one timings. It grants nothing | `reset?` boolean | — |
| `look` | D→frame | a terminal's: this browser's terminal appearance changed (a setting, the device turning light or dark, a preview while the user chooses): the frame draws by it at once, and tells the machine its new colours where the stream takes them. A change of font, size, line height, weight or padding measures the grid again once the changes stop, so the program is told one size, not one at every step. init carries the same, so the first frame is drawn in it | `look` `term_look` | — |
| `wheel` | D→frame | a terminal's: the user turned the wheel over the pane's cover, which is over a frame without the keys: the frame turns it at that point as if it had been turned there. It gives no keys: typing stays where it is. x and y are in the frame, dx and dy how far, in hundredths of the event's own unit, towards the right and the end, or with left and up the other way; unit its deltaMode; wx and wy how much its wheelDelta is, where the browser has one. D sends it for a trusted event only, and none with Ctrl (the browser's zoom) | `x` integer 0..100000; `y` integer 0..100000; `dx` integer 0..10000000; `dy` integer 0..10000000; `unit` integer 0..2; `wx?` integer 0..1000000; `wy?` integer 0..1000000; `left?` boolean; `up?` boolean; `shift?` boolean; `alt?` boolean | — |
| `touch` | D→frame | a terminal's: a finger on the pane's cover, which is over a frame without the keys: the frame scrolls what is under it as for a finger of its own. It is never a press, and gives no keys: typing stays where it is. x and y are where the finger came down, in the frame, dx and dy how far it is from there, in whole pixels, towards the right and the end, or with left and up the other way; at is the milliseconds since it came down. end is the lift, from which a flick goes on; cancel ends it with none | `phase` `"start"` \| `"move"` \| `"end"` \| `"cancel"`; `x` integer 0..100000; `y` integer 0..100000; `dx` integer 0..100000; `dy` integer 0..100000; `left?` boolean; `up?` boolean; `at` integer 0..86400000 | — |
| `files` | D→frame | a terminal's: the user chose Files in its pane's menu. The frame opens its Files panel and takes the keys for it, but only on the owner's typing stream whose SYN reply offers listings (list); otherwise it says it cannot. It carries nothing and grants nothing: what the panel may list is the engine's to decide | none | — |
| `agent_ask` | D→frame | a terminal's: the user chose Agent view in its pane's menu, or in its Details while a session is shown. The frame opens its question about the Claude Code plugin and takes the keys for it, but only on the owner's typing stream whose SYN reply offers it (agent_setup). It carries nothing and grants nothing: only a person's press on the frame's own question, with the digest of what it showed, makes the engine change anything | none | — |
| `agent_start` | D→frame | a terminal's: the user sent New session in D, and this is the terminal just made for it. do is what the frame types there, one of its own fixed lines for the agent, which is claude-code without one: start is claude or opencode, resume is claude --resume or opencode -c, wait is nothing, for a frame loaded again after something was typed there (agent_started), and hold is nothing yet: the machine is still to say which agents it has, the frame shows the message, and another agent_start follows with the agent, unless the frame said done. The machine may say its agents only after D has named one it does not have: D then sends one more, with again, unless the frame said typed or done, and a frame where anything was typed since the first name drops it. again: a frame before this one was told to start it, and its last word (agent_started) may have been lost with it. So this one types nothing and says what the user is to type, and the message is written in the session's box and not sent. A first frame types once, and only while the shell's line editor waits in a terminal nobody has typed in; otherwise it says so and the user starts it. text is the user's first message: it is never typed, and goes to the session as the agent stream's own action once one is linked. D sends it only into a terminal frame of the user's own machine that the user opened as its owner. It grants nothing: whoever holds that stream can type | `do` `"start"` \| `"resume"` \| `"wait"` \| `"hold"`; `agent?` `coding_agent`; `again?` boolean; `text?` string 1..32768 B | — |
| `agent_panes` | D→frame | a terminal's: which sessions of a multiplexer in it this browser's user lists and opens, as chosen in Settings and kept in this browser alone. focused, which a frame never told takes: the conversation is that of the focused pane's session. every: alone on screen, the conversation stays on the session it shows, whatever pane has the focus; with the terminal on screen it is the focused pane's. D sends it only into a terminal frame of the user's own machine that the user opened as its owner, after each init and when it changes. It grants nothing | `panes` `"focused"` \| `"every"` | — |
| `agent_session` | D→frame | a terminal's: the user pressed this session's row in D's list. The frame shows its conversation, alone unless it is on screen already, and keeps the key in the tab's own storage while it stays there, for a reload. A key the machine does not know leaves the conversation to the focused pane's session. D sends it after agent_panes, and only into a terminal frame of the user's own; where that is focused the conversation is the focused pane's all the same. The control plane never has it. It moves no focus on the machine, gives no keys and grants nothing: the engine opens the reading for the terminal's owner alone | `session` `session_key` | — |
| `sessions_ask` | D→frame | a terminal's, or the page without a terminal that a machine's own connection is made in (/__bb/machine): on true, the frame opens the machine's sessions stream on its connection, now or once there is one, and tells D what comes in sessions; on false it ends the stream and says no more. panes every: a session of each pane, which an engine that does not know it refuses, and the frame then asks without; absent, as before there was a choice. Sent again with on true when that changes: the stream is opened anew. D sends it only into a frame of the user's own machine that the user opened as its owner, into one frame a machine, and only while the account has the agent view on and something in D shows the list. It grants nothing: the engine admits the stream by the permit the connection already has | `on` boolean; `panes?` `"every"` | — |
| `overhang` | D→frame | a terminal's: how far the frame's element reaches below the pane, in CSS pixels, under what a phone's browser and system draw over the page's end: the grid and every control stay above it, and the frame only paints it, as it does its padding. 0, or no message: none. Sent after each init where there is any, and when it changes. The page's own layout, and nothing else | `px` integer 0..1000 | — |
| `agent_layout` | D→frame | a terminal's: the user asked for Agent, Terminal or both in the bar over the frame. It changes the layout and nothing more: it gives no keys. On a touch screen the terminal takes none until a press on its grid; elsewhere it may take those a focus after it gives, as a press in the frame would | `layout` `"agent"` \| `"terminal"` \| `"both"` | — |
| `screen` | D→frame | a terminal's: this browser may keep the terminal's last screen for a page loaded again. D sends it only into a terminal frame of the user's own machine that the user opened as its owner, after init, in a browser the user trusts, and where Lock is on at the machine only while it is open there: never a guest's, never an app's, never through a tab's shell. key is this terminal's alone, derived in D: the frame imports it as one nothing can export. saved is what D kept, sealed with that key; at is when it was sealed and is authenticated with it. The frame opens it and shows it until the connection's own screen comes, taking no input for it, or makes nothing of it: one that does not open, one an hour old, or one that comes after a connection's screen | `key` `b64_32`; `saved?` {at: `unix_ms`, sealed: `sealed_screen`} | — |
| `screen_off` | D→frame | a terminal's: this browser may keep its last screen no longer (the user stopped trusting it, turned the screens off, or Lock shut it out) while the one from before the page was loaded is still up. The frame takes that one off, forgets the key, and seals nothing more until another screen message. It carries nothing | none | — |
| `agent_push` | D→frame | a terminal's: this browser's push subscription, for the machine to tell this browser by a push notification, with Lem closed, that an agent's session waits or has finished, or that the machine's lock changed. D sends it only into a terminal frame of the user's own machine that the user opened as its owner: never a guest's, never an app's (an app frame makes nothing of it). Sent after each init while the user has push notifications on, and when they turn them on. The frame keeps it and gives it to the machine as the agent stream's push action each time that stream opens, inside the terminal's connection: the control plane never has it. endpoint is the push service's address for this browser (web.push.apple.com and no other host, no query, fragment or user, at most 512 bytes), p256dh the browser's public key, auth its 16-byte secret, each as the browser gave them; key is the private key D made in this browser for this subscription and subscribed with (RFC 8292), with which the machine signs what it sends: it is of use for this one subscription and nothing else. It grants nothing: the engine takes the action from the terminal's owner alone | `endpoint` `push_endpoint`; `p256dh` `p256_pub`; `auth` `push_auth`; `key` `b64_32` | — |
| `agent_unpush` | D→frame | a terminal's: the user turned push notifications off, or signs out: the frame forgets the subscription it was given and tells the machine to forget it (the agent stream's unpush action), now if that stream is open, else never: the browser has ended the subscription itself, and the push service tells the machine so. Sent only where agent_push is. It grants nothing | `endpoint` `push_endpoint` | — |
| `open_answer` | D→frame | a terminal's: what became of an open_ask, by its id. shown: the question is in D's own chrome; refused: it will not be; closed: it is gone, opened or not, which D does not say. The frame passes it on to the engine only for an ask it posted and D has not ended, on the stream that brought it; anything else is dropped | `id` `open_id`; `state` `"shown"` \| `"refused"` \| `"closed"` | — |
| `open_return` | D→frame | a terminal's: the address a sign-in ended on, which the user pasted into D's own question about that open_ask and sent by their press. D sends it only where the ask's address names one redirect_uri at localhost, 127.0.0.1 or [::1] with a port, and url is that one with nothing but a query added. The frame holds it to the same, and passes it on to the engine only for an ask it posted and D has not ended; anything else is dropped. It holds a secret: neither keeps, logs or sends it anywhere else | `id` `open_id`; `url` `open_url` | — |
| `go` | D→frame | an app's, open in a pane of D: the user clicked Open on D's question about a link to this app's port pressed in a terminal, and the content frame goes to path and hash. D sends it only after that click, never on its own and never from a tab's shell. The frame takes it only from the origin it accepted init from, after init, through the same check as init's path (app_path and app_hash again; the browser's URL parser must give back exactly them at the frame's own origin), and only while the label worker controls the frame, so the navigation is the worker's and never reaches the control plane; anything else is dropped. Nothing of it is sent anywhere else | `path` `app_path`; `hash?` `app_hash` | — |
| `screen_keep` | frame→D | a terminal's: the screen its connection shows now, sealed with the key D gave in screen, for D to keep in this browser in place of the one before; without sealed, D keeps none (the session ended, or the screen is too large). Only the cells in sight and the cursor's place are in it. D takes it only from a frame it gave a key, asks again whether the browser may keep it as it writes, and never opens it, logs it or sends it anywhere | `at` `unix_ms`; `sealed?` `sealed_screen` | — |
| `ready` | frame→D | the frame loaded; on a build mismatch D reloads it once | `build` `build` | — |
| `fp` | frame→D | answer to prepare; accepted only while D awaits it | `fp_b` `b64_32` | — |
| `answer` | frame→D | the frame's answer; D checks its fingerprint equals fp_b | `cid` `id16`; `sdp` `sdp` | — |
| `state` | frame→D | display only; never triggers a reconnect or a restart. path is the selected candidate pair's kind, sent with open (relay when either end of the pair is a relay candidate), and again with open when the browser selects another pair and when the connection's ICE is back after disconnected or a restart. disconnected: the open connection's ICE went disconnected; D shows that it is reconnecting and sends a signaling heartbeat, and asks for no restart on it (a hint only, which an app's script can forge) | `cid` `id16`; `s` `"open"` \| `"disconnected"` \| `"closed"` \| `"failed"`; `path?` `"direct"` \| `"relay"` | — |
| `copy_ask` | frame→D | a terminal's: a program tried to copy (OSC 52) right after the user's input there, and the machine is not allowed. It carries no text and grants nothing: D only shows its question in its own chrome | none | — |
| `open_ask` | frame→D | a terminal's: a program on the machine asks to open a web page, by the engine's open stream, never by anything it prints. Posted by the owner's typing frame in D alone, never in a view or a resource's own tab. It opens nothing and grants nothing: D holds the address to the same rules again, answers open_answer, and only the user's press on D's own question, which shows the whole address, opens it. url is the address as the frame's URL parser wrote it. D takes it only from a frame of the user's own terminal, one question a terminal at a time and a bounded number of them, and keeps it in the page's memory only | `id` `open_id`; `url` `open_url` | — |
| `open_gone` | frame→D | a terminal's: the engine withdrew an open_ask the frame had posted, as the program that asked no longer waits. D takes the question down unless another ask is on it, and answers nothing | `id` `open_id` | — |
| `open_returned` | frame→D | a terminal's: what became of an open_return, by the ask's id. ok: the program on the machine took it; otherwise it did not, or no longer waits. D takes it only for a sign-in it sent one for, and shows fixed words. It carries nothing the program said, and grants nothing | `id` `open_id`; `ok` boolean | — |
| `view_size` | frame→D | a terminal's view stream (offer mode view): the size the frame draws the owner's window at, sent on the view SYN reply and on each terminal tag 7. Display only: D may say the view is sized to the owner's window. Numbers only, each 2..1000; the frame sends none for a size outside them | `cid` `id16`; `cols` integer 2..1000; `rows` integer 2..1000 | — |
| `stream_end` | frame→D | a terminal's view stream ended: refused, the engine reset it before its SYN reply (an engine from before sharing, a version-1 session, a permit that does not view); ended, the engine ended it after (a FIN or a reset: the view guard, the owner, the terminal gone). Sent once per stream. Display only, and carries none of the engine's words: what the engine printed is in the terminal | `cid` `id16`; `reason` `"refused"` \| `"ended"` | — |
| `keys` | frame→D | a terminal's: its window took the keys (has true) or lost them (has false). On true D answers with focus only if this is the frame it gave the keys to, still shown and still holding them (a return to the browser window); a terminal sends nothing to its shell until a give or a press in it. On false D reads where the keys went at once. It grants nothing | `has` boolean | — |
| `focus_out` | frame→D | a terminal's: the user pressed the pane-mode chord (Ctrl+Shift+Space, a trusted keydown, taken before the view-mode branch and before xterm, so it reaches no program) while this frame had the keys and was armed; the frame cancels the key and sends this. It carries nothing. D takes it only from a terminal frame (an app frame's realm is app script's: dropped whatever it says), only while that frame's iframe is D's activeElement, document.hasFocus() is true and the frame holds the keys by D's own give, only in the Workspaces view with panes, at most 4 a second per frame (every one received counts); then D takes the keys into its own document and enters pane mode with that pane selected. A terminal frame can give away only its own keys, and no key typed in pane mode reaches any frame. It grants nothing | none | — |
| `content` | frame→D | an app's connection frame: whether its content frame has shown a document yet, sent when that changes. loading: the content frame is being made or its document is on its way; loaded: a document of the app has committed in it (parsed, not its load event, which waits for every image); failed: the label worker did not come up, or the content frame's navigation went past the worker twice. Display only, and carries nothing of the app's (no title, location or URL): D only shows a hint with a Reload the user may press, and never reloads, reconnects or counts anything on it, since app script shares the connection frame's realm and can forge it | `s` `"loading"` \| `"loaded"` \| `"failed"` | — |
| `copy_supported` | frame→D | a terminal's: the engine said in its SYN reply that it carries program copies ("copy":true); D then shows the machine's program-copy setting. It carries nothing and grants nothing | none | — |
| `kept` | frame→D | a terminal's: whether the screen on it is that of a connection that is gone (on true), kept until the next one's is drawn or its session is over (on false). D says Connecting… in the meantime, though the connection is open. Sent when it changes; a new document begins with none kept. Display only: it changes what D says of an open connection on that frame's own pane, and nothing else | `on` boolean | — |
| `agent_started` | frame→D | a terminal's that was sent agent_start: is typed as the first thing is typed there, the frame's line or the user's own keys, and done once the message was given to the session or the user dismissed it. D then holds nothing of it any more. It carries no text, and D takes it only from a frame it sent agent_start | `is` `"typed"` \| `"done"` | — |
| `agent_setup` | frame→D | a terminal's: whether its engine answers about the Claude Code plugin and Claude Code is on that machine; D then shows Agent view in the pane's menu, or no longer. Sent when it changes. It grants nothing and says nothing else | `on` boolean | — |
| `title` | frame→D | a terminal's: the title its program set (OSC 0 or 2, as tmux passes it: its set-titles), for the terminal's tab, sent when it changes, at most 4 a second (the frame keeps the last). Display text from another machine: the frame drops every character the text format refuses and cuts it to 120 bytes; D takes it only from a terminal frame, at most 4 a second per frame (the newest kept), cleans it again for its chrome, and shows it on a tab (or, with panes, a pane's header) of the user's own machine only, never a shared one: last, after its own label, the machine's name and its marks, in a style of its own, giving way before either loses a character (docs/protocol/terminal-status.md, accepted 2026-12-10). Empty: no title. It grants nothing | `s` string text 0..120 B | — |
| `link` | frame→D | a terminal's: the user pressed a link to this machine itself (http with the host localhost, 127.x.x.x, [::1] or 0.0.0.0, or the bare localhost:PORT or 127.0.0.1:PORT many tools print): Ctrl+click (Cmd+click on a Mac) on it, or Open on the frame's own question after a tap, or a click or Enter on one in a document the frame's viewer shows. The frame sends it only for a trusted event within a second of a trusted press in its own window, or when a trusted Enter, pressed with no modifier on the document's link that has the focus, is let go there (an app that opens takes the keys, so none may be down), never in a view (offer mode view), and only port and path: no host, scheme or other text of the link. port is the link's, 80 when it names none; path its path and query when not / and only when it fits app_path, else absent; hash its fragment when it has one and it fits app_hash, else absent. D takes it only from a terminal frame of the user's own machine (never a guest's), only while that frame's iframe is D's activeElement and document.hasFocus() is true, at most one a second per frame. With neither path nor hash, an app of that machine with that port opens beside the terminal at /, or comes forward if it is open. With either, D always asks first in its own chrome, showing the whole address, armed, even with the app open: only the user's click on its Open sends path and hash on, in the app's first init or, with its pane open, in go. With no app on that port, D asks in its own chrome before it makes one with its app.create, and the app then opens at path. path and hash go into the app's frame alone: never into app.create, a permit request, the stored layout, a log or an error report. It grants nothing by itself | `port` `port`; `path?` `app_path`; `hash?` `app_hash` | — |
| `at` | frame→D | an app's, only to a tab's own shell, never to D: where the content frame is now, its path and query and its fragment, read from its location on each load and in-page navigation, and sent when it changes. Nothing when the location does not fit app_path and app_hash, or is the frame's own start page. The shell writes it into its own address's fragment (#at=, with history.replaceState, never a new entry) and into its sessionStorage, so that a reload in the same tab opens the app there again without asking; an #at this tab did not write asks first. App script can forge it: it names only a page of the same app, which the app can open itself, and the shell takes nothing else from it. It grants nothing | `path` `app_path`; `hash?` `app_hash` | — |
| `sessions` | frame→D | answer to sessions_ask on, and again whenever it changes, at most 4 a second (the frame keeps the last): the machine's live agent sessions. s list: the whole list, in place of the one before; more, there are others. cannot: the machine gives no list on this connection (an engine without the stream, or one that refuses it, before it answered or after), which is not that it has no sessions. ended: the terminal the connection was opened through has ended, so the list has to be asked for through another. Display text from another machine: title is what the agent calls its session and folder where it began, at most 120 and 512 bytes, from which the frame drops every character the text format refuses; D takes the message only from a frame it asked, of the user's own machine, at most 4 a second per frame (the newest kept), cleans both again for its chrome, shows them as text only, and shows a row only by a terminal that machine has. They may tell what a conversation is about: D keeps them in memory alone, never as a terminal's name, in a stored layout, an address, a log or a request. Nothing the agent asked or said is in it. session and terminals are there when every pane was asked for: the session's key, and the terminals that show it, terminal the first. since is the machine's clock. agents are those set up there, of the ones the frame knows; without it there is none, or the machine cannot say. It grants nothing | and exactly one of {`s` `"list"`; `sessions` array of {terminal: `terminal_id`, title: string text 0..120 B, folder: string text 0..512 B, state: `"idle"` \| `"working"` \| `"blocked"`, since: `unix_ms`, session?: `session_key`, terminals?: array of `terminal_id` (1..8)} (0..64); `more` boolean; `agents?` array of `coding_agent` (1..16)} \| {`s` `"cannot"` \| `"ended"`} | — |
| `bell` | frame→D | a terminal's: its program rang the bell (BEL), at most one a second. D takes it only from a terminal frame, at most 4 a second per frame: a mark on the terminal's tab while the terminal is not the one being looked at, and, with the user's own Notifications on and the page hidden, a notification in D's fixed words. It carries nothing and grants nothing | none | — |
| `status` | frame→D | a terminal's: its program's state, from OSC 7501's root record (docs/protocol/terminal-status.md); none when there is none (cleared, or the terminal reset). While a coding agent's session in the terminal says its state, that one instead: working, blocked while it waits for an answer this page may give (never in a guest's page), done when a turn this page saw at work has ended, idle before. Sent when it changes, at most 4 a second (the frame keeps the last). D takes it only from a terminal frame, at most 4 a second per frame, and shows its own fixed word for it on the terminal's tab; nothing of the program's text (msg, title, app) is carried. It grants nothing | `s` `"none"` \| `"idle"` \| `"working"` \| `"blocked"` \| `"done"` \| `"error"` | — |
| `agent` | frame→D | a terminal's: what the bar over the frame is to show of its coding agent. state: none when the session has said none; layout: none when there is no conversation, both only where the frame has the width for the conversation beside the terminal, and asking where the terminal is shown in the conversation's place while the agent asks in it. Sent when it changes. D takes it only from a terminal frame, at most 4 a second per frame, and shows its own fixed word for the state; nothing of the session's text is carried. session: the key of the session it is of, where the engine gave the terminal's owner one: D finds its own row by it, takes it from a terminal the user opened as its owner alone, and keeps it in memory only. It grants nothing | `state` `"none"` \| `"idle"` \| `"busy"` \| `"waiting"` \| `"ended"` \| `"reconnecting"`; `layout` `"none"` \| `"agent"` \| `"terminal"` \| `"both"` \| `"asking"`; `session?` `session_key` | — |
| `pong` | frame→D | answer to ping. D counts it only from the frame it pinged (that iframe's window and origin, as every frame message) and only while a ping of its own is unanswered. Its absence, never its presence, makes D act: one ping unanswered for 5 s shows Not responding, and for an app's frame nothing more: its page may only be held, and is never loaded again for its silence. Two in a row make D load a terminal's frame again and connect anew, counted against the resource's reconnect limit (3 in 5 minutes), past which D takes the frame's document down and says the pane stopped. An app's script shares the frame's realm and can send or withhold it: it can cause no more than Not responding. It carries nothing and grants nothing | none | — |
| `timings` | frame→D | answer to timings_ask: a terminal's speed figures, durations measured in the frame and kept in its memory only. r: which renderer draws (xterm, or rows: the new terminal renderer). key: from a key typed at rest to the first animation frame after the output that followed it was drawn; open: from the frame document's start to the first animation frame after its first screen was drawn; back: from the frame shown again or a reconnect starting to the first animation frame after a current screen was drawn. opening: the page's own opening in steps, once any is known. Numbers and an enum only: no key, text or content. D takes it only from a terminal frame and only while an ask of its own is unanswered, and only shows it | `r` `"xterm"` \| `"rows"`; `key` `timing`; `open` `timing`; `back` `timing`; `opening?` `opening` | — |
| `clear` | D→clear page | sign-out cleanup; acted on only from window.parent === window.top with origin D | none | — |
| `cleared` | clear page→D | the origin's storage was cleared: caches and IndexedDB read back empty | none | — |
| `clear_failed` | clear page→D | a deletion timed out or storage did not read back empty; D keeps the origin pending | none | — |

## operation

Operation request document. sealed: the browser seals the document under the machine's secret (sealed_op); the CP relays the sealed bytes in operation.create.request and operation.request, with no key to them. not_after is when the browser stops waiting for an answer, by its clock: the machine runs nothing it opens past not_after + 30 s by its own clock, nor anything whose not_after is more than 10 minutes and 30 s ahead of it (one of the two clocks is off), and answers either with failed, code expired, so a request the relay held back cannot run late. The idempotency key is the document's key; the machine keys idempotency on the opened document. Cap: 8188 B per message.

Envelope: `kind` (the message name), beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `terminal.create` | browser→engine | create a terminal; target is the machine | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, cols: integer 2..1000, rows: integer 2..1000, cwd?: string path 1..4096 B} | — |
| `terminal.stop` | browser→engine | stop a terminal | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` `{}` | — |
| `app.create` | browser→engine | publish an app route; target is the machine | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, port: `port`, addr?: `"127.0.0.1"` \| `"::1"`, listener_uid?: one of integer 0..4294967295 \| `"none"`} | — |
| `app.discover`, from v3 | browser→engine | the owner's Connect an app asks which loopback ports the machine could serve now: run only when asked, nothing kept. Not read-only: listing reads tables only, but titles send one HTTP GET / to each of the owner's own listeners not on the engine's skip list on every request, and a listener that serves one client only (nc -l, a debugger waiting for its client) can be used up by it. The list comes back in the sealed reply's discovery. It grants nothing: connecting an entry is app.create, with all its checks | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"machine"`, id: `str16`}; `args` `{}` | — |
| `machine.update`, from v6 | browser→engine | the owner asked the machine to update Lem Engine to version, the release the control plane offers (me.response latest_engine_version), which the browser seals: the CP relays it with no key to it. A CP that cheats could get the key and send an update of its own, so the engine decides: it starts an update only to a version newer than its own, to a release candidate only over a candidate of the same version, and its installer then installs only a release signed with the key the machine pinned, refusing a downgrade or a change of a persisted format. The update runs as a service of its own, outside the engine, which restarts on the new version and names it in hello; open terminals keep running. succeeded means the update started, or the engine already runs version; failed carries why. Owner only, and only an engine whose session negotiated v6 is sent one | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"machine"`, id: `str16`}; `args` {version: `release_version`} | — |
| `lock.start`, from v11 | browser→engine | the owner turns Lock on at this machine. operation.create.request's lock holds a pass good at head and an operation proof under it; genesis shows that lock_id was made for its First (docs/protocol/lock.md). The chain up to head is handed over before, in lock_take; when that pass is the First itself and nothing follows it, there is nothing to hand over. With no chain up to head the answer is machine_behind, and the same request may be sent again after the hand-over. The machine writes the lock before it acts, makes a new operation secret and ends every connection; this reply is sealed under the old one. Refused: a machine with Lock on, a lock_id that was turned off here before, another account's | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"machine"`, id: `str16`}; `args` {lock_id: `b64_32`, head: `b64_32`, genesis: string base64url 172..172 B} | — |
| `terminals.restart`, from v14 | browser→engine | the owner restarts the program that holds the machine's terminals, which an update leaves running: every terminal open on the machine ends, and the engine starts the program of its own release. Only under a permit with act machine.operate_recent. It ends nothing when that program lacks nothing (inventory.snapshot terminals_lack), and then succeeds | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"machine"`, id: `str16`}; `args` `{}` | — |
| `app.delete` | browser→engine | remove an app route | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"app"`, id: `app_id`}; `args` `{}` | — |
| `terminal.rename` | browser→engine | rename a terminal in any state it is listed in (a stopped or exited one keeps a name); only its label and updated_at change: its session, streams and origin (derived from IDs) are untouched. A label another terminal on the machine holds is refused name_taken; the terminal's own name, in any case or spacing, is not | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` {label: `label`} | — |
| `app.rename` | browser→engine | rename an app; only its label and updated_at change: its route, origin (derived from IDs) and open connections are untouched. A label another app on the machine holds is refused name_taken; the app's own name, in any case or spacing, is not | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; `target` {kind: `"app"`, id: `app_id`}; `args` {label: `label`} | — |
| `service.create`, from v17 | browser→engine | name a loopback port of this machine for programs on the owner's other machines; target is the machine. The port is chosen, and held to the OS user that has it, as app.create does. The label is typed in lem connect, and one another service on the machine has is refused name_taken. It gives nobody access and is not among the apps | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `typed_name`, port: `port`, addr?: `"127.0.0.1"` \| `"::1"`, listener_uid?: one of integer 0..4294967295 \| `"none"`} | — |
| `service.delete`, from v17 | browser→engine | remove a service, with every machine's access to it in the same write: their connections end now, and the machine has a new access_rev if any had access | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"service"`, id: `service_id`}; `args` `{}` | — |
| `service.rename`, from v17 | browser→engine | rename a service; only its label and updated_at change. Who has access keeps it, and what another machine calls the service in lem connect stays. A name another service on the machine has is refused name_taken | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"service"`, id: `service_id`}; `args` {label: `typed_name`} | — |
| `link.grant`, from v17 | browser→engine | the owner gives one of their machines access to a service here. Only under a permit with act machine.operate_recent. Refused: another rev than the machine's (changed); a grantee that is this machine, or whose key is of an algorithm the engine does not implement; an end that has passed or is more than 90 days on; a grant_id in use, whatever its values; more than 256. display is what the owner calls the machine, for lem status here, and goes no further | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"service"`, id: `service_id`}; `args` {rev: `access_rev`, grant_id: `machine_grant_id`, grantee: `machine_grantee`, not_after: `unix_ms`, display: `label`} | — |
| `link.renew`, from v17 | browser→engine | move the end of a machine's access later, to at most 90 days on. It never gives access: what is not held or has ended is refused. An end no later than the present one changes nothing and succeeds. With Lock on, access that a new epoch ended comes back only with keep, which the owner pressed Keep access for | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"service"`, id: `service_id`}; `args` {rev: `access_rev`, grant_id: `machine_grant_id`, not_after: `unix_ms`, keep?: `true`} | — |
| `link.revoke`, from v17 | browser→engine | take a machine's access away and end its connections now. It names no rev, for taking away is never late, and succeeds for a grant_id the machine does not hold; either way the machine has a new access_rev, so nothing sealed before it runs after it | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"service"`, id: `service_id`}; `args` {grant_id: `machine_grant_id`} | — |
| `link.set`, from v17 | browser→engine | the other half of link.grant, at the machine that connects: which machine has the service, held to the key given here or, with none given, to the one the network's list has for it, and refused where that list has it not, the two names lem connect takes, and the local port if the owner turned one on. The same link_id with the same host and resource takes the new names, port and end; anything else is refused as in link.grant, and so are names another service here has. What a new epoch ended holds neither its ID nor its names | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"machine"`, id: `str16`}; `args` {rev: `access_rev`, link_id: `machine_grant_id`, host: `link_host`, resource: `service_id`, name: `typed_name`, machine_name: `typed_name`, not_after: `unix_ms`, listen?: `listen`} | — |
| `link.remove`, from v17 | browser→engine | this machine stops trusting the other for that service. Like link.revoke in the rest | `key` `str16`; `not_after` integer 0..2^53−1; `target` {kind: `"machine"`, id: `str16`}; `args` {link_id: `machine_grant_id`} | — |
| `share.grant`, from v2 | cp→engine | a machine with Lock on takes it only from the owner's browser, sealed and proven as any operation is there, and answers the CP's own with success only when it holds that very share so proven. Otherwise: the owner confirmed a share, after a fresh re-authentication: the only operation that adds or widens access, and the owner's alone. The CP builds the document from the share it holds; the engine adds the share to its own list, or, for the same grant_id with the same grantee, resource and role, sets its new not_after (renew or shorten) and closes every connection the new value no longer admits. Any other change is a new share. Refused: a grantee who is the owner, a resource that does not exist or is not active, a grant_id that was revoked (a tombstone) or names another grantee, resource or role, not_after not after now or past the role's longest (terminal.typist 30 days, others 90 days, CP time). The role goes with the target's kind (the variants): terminal.viewer or terminal.typist on a terminal, app.user on an app. display is the grantee's name for the one-line notice in the terminal; the CP sends none on an app grant, and an engine ignores one. Only an engine whose session negotiated v2 is sent one; an app grant only one whose session negotiated v4, and an engine refuses an app grant, and an app guest permit, on a session below 4. repin (v4, an app grant only) is the owner's Continue sharing (share.repin.request): it names a share the engine holds, with the same grantee, resource, role and not_after, and the engine pins the program that serves the app's port now as the one guests may use, which clears held; it never adds a share (no such share, or any other value changed, is invalid_argument) and never changes not_after. An app must be running to be shared or repinned: when nothing of the app's listener UID listens on its port, or the program serving it cannot be told, the engine refuses the grant or the repin unavailable (retryable; nothing is recorded, and a refused repin keeps the old pin), so no pin is ever taken later | `key` `str16`; `not_after?` integer 0..2^53−1, from v10; and exactly one of {`target` {kind: `"app"`, id: `app_id`}, from v4; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"app.user"`, not_after: `unix_ms`, display?: string text 1..128 B, repin?: `true`}} \| {`target` {kind: `"terminal"`, id: `terminal_id`}; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"terminal.viewer"` \| `"terminal.typist"`, not_after: `unix_ms`, display?: string text 1..128 B}} | — |

## Types

| Type | Definition |
|---|---|
| `access_rev` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. which state of the machine's access from and to other machines this is: 16 random bytes, new at each start of the engine and whenever something was taken away, was altered or has ended. link.grant, link.renew and link.set name the one the browser read, and with any other nothing is written and the answer is changed |
| `anchors` | array of {kid: `str16`, pub: `b64_32`} (1..8) |
| `app_discovery` | {v: `1`, listeners: array of `discovered_listener` (0..200), truncated: boolean}. app.discover's answer, the plaintext of operation.result sealed: the TCP listeners the engine could serve as an app now, one per port: the engine user's own first, then other users', each by port; truncated when there were more than 200, other users' cut first. Ports already an app on the machine and the engine's own sockets are left out |
| `app_hash` | string `^#[\x21-\x7e]{1,511}$` 0..512 B. an app page's fragment in its content frame, with its #: printable ASCII without whitespace or control characters (a browser's URL parser percent-encodes the rest), at most 512 bytes. It never reaches the machine or the control plane: a browser sends no fragment |
| `app_id` | string `^app_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `app_path` | string `^/(?:(?:(?:[!"$&-\-0->@-\[\]\^`-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABDEabde]))(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*\\|\.(?:[!"$&-\-0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*\\|\.\.(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))+\\|_(?:[!"$&-.0->@-\[\]\^`-~](?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*)?\\|__(?:[!"$&-.0->@AC-KM-\[\]-ac-km-~](?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*)?\\|__[Bb](?:[!"$&-.0->@AC-HJ-\[\]-ac-hj-~](?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*)?\\|__[Ll](?:[!"$&-.0->@-DF-\[\]-df-~](?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*)?\\|__[Ll][Ee](?:[!"$&-.0->@-LN-\[\]-ln-~](?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*)?)(?:/(?:(?:[!"$&-\-0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*\\|\.(?:[!"$&-\-0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))*\\|\.\.(?:[!"$&-.0->@-\[\]-~]\\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\\|2[0-9A-Da-d]\\|5[0-9ABD-Fabd-f]))+)?)*)?(?:\?(?:[!"$&-\[\]-~]\\|%[0-9A-Fa-f]{2})*)?$` 0..2048 B. an app's path and query in its content frame: starts with / and not //, printable ASCII without #, \ or whitespace, at most 2048 bytes; a % is always %XX, never %2e, %2f or %5c; no . or .. segment; its first segment never begins __bb, __bi or __lem in any case, nor with a % that could spell one |
| `audit_reason` | `"size"` \\| `"malformed"` \\| `"header"` \\| `"signature"` \\| `"claims"` \\| `"binding"` \\| `"time"` \\| `"epoch"` \\| `"revoked"` \\| `"replay"` \\| `"scope"` \\| `"resource"` \\| `"principal"` \\| `"operation"` \\| `"lease"` \\| `"device"`. the permit check's reason codes, for the CP's audit only and never relayed to a browser |
| `b64_32` | string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`. 32 bytes in base64url |
| `b64_64` | string `^[A-Za-z0-9_-]{85}[AQgw]$`. 64 bytes in base64url (an Ed25519 signature) |
| `build` | string `^[0-9a-f]{12}$`. the runtime build stamp |
| `candidate` | string `^(candidate:[\x20-\x7e]+)?$` 0..2048 B. an ICE candidate attribute value (no a= prefix); empty marks the end of candidates. Every candidate belongs to the single data m-line: receivers add it with sdpMid "0" and sdpMLineIndex 0 |
| `coding_agent` | `"claude-code"` \\| `"opencode"`. a coding agent Lem has a plugin for, by the name its sessions have |
| `colour` | string `^#[0-9a-f]{6}$`. a colour, #rrggbb in lower case |
| `discovered_listener` | {port: `port`, addr: `"127.0.0.1"` \\| `"::1"`, foreign: boolean, uid?: integer 0..4294967295, user?: `printable64`, process?: string `^[\x20-\x7e]{1,64}$`, title?: string text 1..120 B}. one port: addr is the address app.create would pin, by its own precedence less the connect; foreign when the listener is not the engine's user's, with uid and user when it is one other user (absent when several users listen); process, a process name only (no command line, arguments, environment or path), and title, the first <title> of the page its GET / answered, made plain (at most 80 characters): both only for the engine's user's own listeners and only when the engine could get them. title is text a local program chose: shown as text, never as markup or a link |
| `family` | `"v4"` \\| `"v6"` |
| `https_url` | string `^https://[\x21-\x7e]{1,500}$` |
| `ice_server` | {urls: array of string `^(stun\\|turn\\|turns):[\x21-\x7e]{1,250}$` (1..4), username?: string `^[\x21-\x7e]{1,256}$`, credential?: string `^[\x21-\x7e]{1,256}$`} |
| `ice_servers` | array of `ice_server` (0..8). TURN credentials reach the resource frame, whose origin app script shares, so they are short-lived and never cross machines: the CP hands one user's still-valid credential for a machine and pool to that user's other connections and restarts on the same machine while at least half its lifetime (and the handshake deadline) remains, and mints a new one otherwise; only a new one counts against the mint limits |
| `id16` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. 16 random bytes in base64url (jti, cid, sid, state_id) |
| `inventory_item` | one of {ref: {kind: `"terminal"`, id: `terminal_id`}, label: `label`, name?: string base64url 123..123 B, from v12, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, state: `"starting"` \\| `"running"` \\| `"stopping"` \\| `"stopped"` \\| `"exited"` \\| `"lost"` \\| `"failed"`, exit_code?: integer 0..255, attached: integer 0..64, last_attached_at?: `unix_ms`, unavailable?: boolean} \\| {ref: {kind: `"app"`, id: `app_id`}, label: `label`, name?: string base64url 123..123 B, from v12, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, upstream: {kind: `"loopback"`, port: `port`, family: `family`}, published: boolean, reachability: `"reachable"` \\| `"unreachable"` \\| `"foreign_listener"`} \\| {ref: {kind: `"service"`, id: `service_id`}, label: `"Service"`, name?: string base64url 123..123 B, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, upstream: {kind: `"loopback"`, port: `port`, family: `family`}}, from v17. what an inventory reports per resource, an allowlist. name is what the user calls it, sealed by the machine (Sealed names): base64url of 92 bytes, which the CP has no key to. Beside a name label is a constant, Terminal or App, and says nothing the ref does not: it stays because a dashboard loaded before there were sealed names refuses an item without one. An engine from v12 sends the constant at every version |
| `key_alg` | string `^[A-Za-z0-9-]{1,32}$`. a signature algorithm by its fully-specified JOSE name (RFC 9864). Ed25519 is the only one implemented; a record that names another is refused |
| `key_fingerprint` | string `^[A-Z2-7]{4}(-[A-Z2-7]{4}){4}$`. the human fingerprint |
| `key_version` | integer 1..4294967295 |
| `label` | string label 1..64 B. UTF-8, no control or bidi characters, no # |
| `lacking` | string `^[a-z_]{1,32}$`. something the program that holds the terminals cannot do: agents (the Agent view), folders and fronts (the folder a terminal works in), colours and frames (how its screen is drawn). A reader passes over a word it does not know |
| `link_host` | one of `pinned_machine` \\| {machine: `str16`}. the machine with the service, by its key or by its ID alone. By its ID alone it is held to the key that the list of the machines in the owner's network has for it, as that list is at each connection, and is not reached while the list has it not |
| `listen` | {port: integer 1024..65535, kind: `"tcp"` \\| `"http"`}. the local port, on 127.0.0.1 |
| `lock_code` | `"pass_required"` \\| `"pass_ended"` \\| `"machine_behind"` \\| `"browser_behind"` \\| `"clock"` \\| `"ask_again"` \\| `"unreadable"` \\| `"unwritable"`. why a machine with Lock on refused, sent only to a browser that sent lock: pass_required, no pass good for this machine was shown; pass_ended, the one shown is over; machine_behind, the browser has seen a state this machine has not, so it hands over the Changes or finds a fork; browser_behind, the machine has moved on, so the browser reads its lock and tries again; clock, the two clocks differ too much; ask_again, what was shown was not sealed to this machine's present key, so the browser reads the lock and asks for the secret anew; unreadable, the machine cannot read its own lock file and admits nobody until lem lock off is run on it; unwritable, its disk takes no write or gives no read, a full one say, so it admits nobody until that is put right, with nothing to do about Lock. Signed by nobody: a hint for what to ask next, never an answer |
| `lock_machine_grant` | {id: `machine_grant_id`, resource: `service_id`, grantee: `machine_grantee`, not_after: `unix_ms`, ended?: `true`}. a machine's access to a service as the machine with the service holds it. ended: it lets nobody in until the owner keeps it |
| `lock_machine_link` | {id: `machine_grant_id`, host: `link_host`, resource: `service_id`, name?: string base64url 123..123 B, listen?: `listen`, not_after: `unix_ms`, ended?: `true`}. what this machine may reach on another, whole: the port and the names too, which are otherwise the CP's word. name is sealed as in inventory.snapshot, for the CP can ask for a report as well. ended: it is not used until the owner keeps it |
| `lock_report` | {state: `"off"` \\| `"on"` \\| `"joining"` \\| `"unreadable"` \\| `"unwritable"`, key: `p256_pub`, lock_id?: `b64_32`, head?: `b64_32`, seq?: integer 1..1281, first?: `lock_signed`, genesis?: string base64url 172..172 B, changes?: array of `lock_signed` (0..1280), more?: `true`, refused?: `"fork"` \\| `"gap"` \\| `"refused"` \\| `"ended"` \\| `"unreadable"` \\| `"unwritable"`, shares?: array of `lock_share` (0..256), shares_cut?: `true`, reads?: integer 2..255, names_key?: string base64url 80..80 B, machine_grants?: array of `lock_machine_grant` (0..256), from v17, machine_grants_cut?: `true`, from v17, links?: array of `lock_machine_link` (0..256), from v17, links_cut?: `true`, from v17, roster_refused?: `"fork"` \\| `"gap"` \\| `"refused"` \\| `"unreadable"` \\| `"unwritable"`, from v17, roster_seq?: integer 0..4294967295, from v17, roster_head?: string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v17, roster?: string base64url 14..30732 B, from v17}. the plaintext of lock.result: what the machine holds of Lock. state unreadable: its lock file is damaged; unwritable: its disk or memory fails and it does not know its lock, so it says neither on nor off. key is the P-256 key to seal lock_shown and lock_take to, a new one with each new operation secret. With a chain, on or turned off: its lock ID, head and sequence number, and the Changes after the one the request named, first and genesis with them when it named none; more, when they did not fit, so the browser asks again from the last it got. refused says why Changes handed over were not taken: fork, the machine took another Change for the same state; gap, they start at a state the machine has not reached; refused, they are not good; ended, they are of a lock that was turned off here or taken off with lem lock off, which does not start again; unwritable, its disk did not take them. state joining: the machine was added with this lock and lets nobody in until its chain has reached the head it was added with, which head names while seq is absent. shares come in the last part, the one without more: every share the machine holds, with Lock on or off. shares is absent when the machine could not read them. shares_cut: they did not all fit, and those left out come after the ones shown, which has the ones in force first. machine_grants and links, the access of other machines here and this machine's to others, come with shares and as shares do, each with its own cut, only when the request had machines. A chain on offer (lock_take) is not reported. reads and names_key come only when the request had names. reads is the newest version of Lock's statements this engine takes, whatever its lock is; an engine from before names has none. names_key is the key the passkeys' names are sealed under, while Lock is on and the machine has it: AES-256-GCM, a nonce of 12 first, under HKDF-SHA-256(operation secret, info lem-lock-names-wrap-v1 ‖ 0x00 ‖ the machine binding and epoch of a sealed operation), with the lock ID as associated data. roster_refused says why the roster in lock_take was not taken, though the Changes were: fork, the machine holds another with its number; gap, it has no chain to judge it by; refused, it is not good; unreadable and unwritable, as in state. With refused it is absent, for the roster was not looked at. roster_seq and roster_head come only when the request had roster, and not where the lock could not be read: which signed list of the machines in the owner's network the machine holds, 0 and no head for none. roster is that list, in the last part, where the request named another head |
| `lock_share` | {id: `share_id`, resource: `resource_id`, grantee: `str16`, role: `share_role`, not_after: `unix_ms`, held?: `"listener_changed"`, ended?: `true`}. a share as the machine holds it: grantee is a user ID, not_after the very end it holds, which a repin must name, held as in inventory.snapshot. ended: it lets no guest in until the owner proves it again with a share.grant |
| `lock_shown` | string base64url 2..32000 B. what a browser shows a machine that may have Lock on: its pass and its proof for this one connection, operation or secret request, sealed to the machine's lock key (lock_report) so that a relay learns neither. A browser that has none sends one zero byte, AA, which says only that it can read a lock_code. See docs/protocol/lock.md |
| `lock_signed` | string base64url 14..30732 B. a statement one of the owner's passkeys signed, in the encoding of docs/protocol/lock.md |
| `lock_take` | {head: `b64_32`, first?: `lock_signed`, genesis?: string base64url 172..172 B, changes: array of `lock_signed` (0..64), names_key?: `b64_32`, roster?: string base64url 14..30732 B, from v17}. the plaintext a browser seals to a machine's lock key to hand it Changes it missed: all of them are taken or none, and the last must make head. A long run goes in several, each naming the head it ends at. first and genesis come before the first Change to a machine whose report says joining and names no seq: the lock it was added with. To a machine with Lock off, first and genesis of a lock it does not have begin a chain on offer, and takes that follow it go on from there: the machine verifies it, keeps it in memory for 10 minutes from the last part, and is otherwise as it was until a lock.start names its lock ID and head. names_key is the key the lock's passkeys' names are sealed under, only for a machine whose report said it reads 2 and is on: it keeps the key if it is the one its state names, and otherwise says nothing of it. roster: the signed list of the machines in the owner's network, only for a machine whose report had roster_seq. It is taken after the Changes, and not looked at where they were refused. On a session below version 17 a take that has it is refused whole |
| `machine_grant_id` | string `^mgr_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. one machine's access to one service of another: mgr_ and a ULID. The machine with the service holds it as a grant, the other as the record of whom to trust there |
| `machine_grantee` | one of {kind: `"machine"`, machine: `str16`, key_version: `key_version`, alg: `key_alg`, key_id: `b64_32`} \\| {kind: `"network"`}. who has the access: one machine by its key, or every machine in the owner's network. The second names none: at each use the machine with the service looks for the one that asks, by its ID, key version and key, in the list it goes by then, which is the signed one with Lock on and the CP's network.roster with Lock off |
| `machine_id` | string `^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a machine ID in the only form the CP mints, m_ and a ULID; messages older than workspace_state version 2 take any str16 |
| `op_error` | {code: one of `"not_found"` \\| `"permission_denied"` \\| `"invalid_argument"` \\| `"unsupported"` \\| `"unavailable"` \\| `"not_resolvable"` \\| `"foreign_listener"` \\| `"busy"` \\| `"idempotency_mismatch"` \\| `"interrupted"` \\| `"state_unavailable"` \\| `"too_large"` \\| `"name_taken"` \\| `"internal"` \\| `"expired"` \\| `"counter_behind"` \\| `"changed"`, from v17, message: string text 1..256 B, retryable: boolean, listener?: one of {uid: integer 0..4294967295, user?: string `^[\x21-\x7e]{1,64}$`} \\| `"none"`}. changed: something was taken away or altered since the browser read the rev the operation names; nothing was written, and the browser reads the lists again. name_taken: the label of a create or a rename is already another terminal's (or app's) on that machine, compared case-insensitively after trimming; final, and message names it (R). expired: the machine opened the request past its not_after, or one too far ahead of its own clock; final, and nothing ran. counter_behind: the request's counter is below the machine's window for this browser, whose count went back; nothing ran, and the reply's ctr_max is where the machine's count is |
| `op_id` | string `^op_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `op_reply` | {key?: `str16`, state: `op_state`, op_id?: `op_id`, target?: `target`, error?: `op_error`, discovery?: `app_discovery`, rev?: string `^[A-Za-z0-9_-]{21}[AQgw]$`, from v17}. the plaintext of sealed: the machine's one answer to one request; a request refused before it was opened has no key. queued or running: the operation with this key goes on, and the answer to it or to a later request for the same key carries the outcome. discovery: app.discover's list, on its success only. rev: the access_rev as it is then, in the answer to a link.* operation and to no other, for a page loaded before refuses an answer with a member it does not know. Rendered as text, never markup |
| `op_state` | `"queued"` \\| `"running"` \\| `"succeeded"` \\| `"failed"` |
| `open_id` | string `^[0-9a-f]{32}$`. one ask to open a page, by the engine's own number for it |
| `open_url` | string `^https?://[\x21\x22\x24-\x2e\x30-\x3e\x41-\x5b\x5d-\x7e]+(?:[/?#][\x21-\x7e]*)?$` 0..8192 B. an address a program wants opened, as the browser's URL parser writes it: http or https, printable ASCII, no user name or password |
| `opening` | {files?: integer 0..600000, signal?: integer 0..600000, connect?: integer 0..600000, screen?: integer 0..600000}. a terminal frame's own opening, in whole milliseconds a step: files, the document's start to its ready (the page and its files); signal, to the host's offer, the last before the session (the permit and the signalling); connect, to the session's handshake (the connection); screen, to the first animation frame after the first screen was drawn, only when the page stayed shown. A step is present once both its ends were |
| `origin` | string origin. serialized https origin |
| `p256_pub` | string `^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$`. an uncompressed P-256 public key, 0x04 ‖ X ‖ Y (65 bytes), in base64url |
| `peer_signature` | {alg: `key_alg`, key: string base64url 2..5462 B, sig: string base64url 2..10923 B}. a requesting machine's key and its signature over lem-connect-peer-v1, which binds the permit, the grant and both certificates |
| `permit` | string `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$` 0..16384 B. compact JWS |
| `pinned_machine` | {machine: `str16`, key_version: `key_version`, alg: `key_alg`, key_id: `b64_32`}. a machine as another holds it: by its key, whose ID is the RFC 7638 thumbprint |
| `platform` | {os?: string `^[a-z0-9_.-]{1,32}$`, engine_version?: `printable64`}. what a machine being enrolled tells the CP of itself; its name is not here, it is sealed in the ceremony |
| `port` | integer 1..65535 |
| `principal` | {iss: `origin`, sub: `str16`, ten: `str16`} |
| `printable64` | string `^[\x21-\x7e]{1,64}$` |
| `proto_version` | integer 1..65535 |
| `push_auth` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. a push subscription's 16-byte secret in base64url |
| `push_endpoint` | string `^https://web\.push\.apple\.com/[\x21\x22\x24-\x3e\x41-\x5b\x5d-\x7e]{1,485}$`. a browser's push endpoint at Apple's push service: no other host, no port, user, query or fragment, at most 512 bytes |
| `release_version` | string `^(0\\|[1-9][0-9]{0,8})\.(0\\|[1-9][0-9]{0,8})\.(0\\|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?$`. a release version without its v: X.Y.Z, or X.Y.Z-rc.N for a release candidate |
| `reply_sig` | string `^[A-Za-z0-9_-]{85}[AQgw]$`. the machine's Ed25519 signature over lem-sealed-reply-v2 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ u32 epoch ‖ the request hash ‖ SHA-256(sealed): the browser opens no reply the machine key did not sign for its own request |
| `resource_id` | string `^(trm\\|app)_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `resource_ref` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} \\| {kind: `"service"`, id: `service_id`} |
| `sdp` | string `^[\x20-\x7e\r\n]+$` 0..65536 B. printable ASCII, CR and LF only |
| `sealed` | string base64url 43728..43728 B. an operation's reply, sealed by the machine under its secret: base64url of nonce[12] ‖ AES-256-GCM over u32 length ‖ op_reply ‖ zeros to 32768 bytes, the request hash its associated data (protocol/device-v1-vectors.json, operation). Every reply is this one size |
| `sealed_names` | {revision: `u53`, sealed: string base64url 5462..174763 B}. what the user calls their machines, terminals, apps and workspaces, as a browser of theirs sealed it (Sealed names): base64url of 4096, 8192, 16384, 32768, 65536 or 131072 bytes. revision counts its writes. The CP has no key to it |
| `sealed_op` | string base64url 10960..10960 B. an operation as the owner's browser sealed it under the machine's secret: base64url of nonce[12] ‖ AES-256-GCM over u32 length ‖ the operation document ‖ zeros to 8192 bytes. Every request is this one size, so the bytes do not tell one operation from another |
| `sealed_screen` | string `^[A-Za-z0-9_-]+$` 38..65536 B. a terminal's screen sealed in the browser, in base64url: a 12-byte IV, then AES-256-GCM's ciphertext and tag |
| `sealed_workspace` | {revision: `u53`, sealed: string base64url 5462..43691 B}. the layout, sealed and counted in the same way, of 32768 bytes at most |
| `sealed_wraps` | string base64url 30..26430 B. the set of wraps of the key both documents are sealed under (Sealed names): base64url of its generation, its id and at most 200 wraps, one per machine. The CP reads the generation, the id and which machine each wrap is for, and cannot open one |
| `secret_epk` | string `^[A-Za-z0-9_-]{86}[AEIMQUYcgkosw048]$`. base64url of an uncompressed P-256 public key (65 bytes) a browser made for one request for its machine's secret |
| `secret_sealed` | string `^[A-Za-z0-9_-]{166}[AEIMQUYcgkosw048]$`. base64url of the machine's one-time P-256 public key (65) ‖ nonce (12) ‖ AES-256-GCM of K_m (32 + 16): K_m sealed to the browser's secret_epk |
| `service_id` | string `^svc_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `session_key` | string `^[0-9a-f]{16}$`. a live agent session of a machine, by the random digits its engine made for it: opaque, and of no use anywhere but to that engine |
| `share_grantee` | {kind: `"user"`, sub: `str16`}. a Lem user, by user ID; publishing's grantee kinds come with its own version |
| `share_id` | string `^shr_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a share: shr_ and a ULID |
| `share_item` | {id: `share_id`, machine_id: `str16`, machine_alias?: `label`, resource: `resource_id`, resource_label?: `label`, upstream?: {port: `port`, family: `family`}, role: `share_role`, state: `share_state`, lifetime: `u53`, created_at: `unix_ms`, invite_expires_at: `unix_ms`, email?: string text 3..254 B, addressed?: boolean, joined_notice?: boolean, owner_id: `str16`, owner_name: string text 1..128 B, owner_email?: string text 3..254 B, owner_provider: string text 1..64 B, grantee_id?: `str16`, grantee_name?: string text 1..128 B, grantee_email?: string text 3..254 B, grantee_provider?: string text 1..64 B, grantee_since?: `unix_ms`, not_after?: `unix_ms`, held?: `"listener_changed"`, ended_at?: `unix_ms`, end_reason?: `"resource_gone"` \\| `"machine_removed"` \\| `"lost_on_machine"` \\| `"owner_disabled"` \\| `"grantee_disabled"` \\| `"sharing_off"`}. one share as the owner or the grantee sees it. lifetime is how long, in seconds, the grant lives once given (the owner's confirm, or the acceptance of an invitation bound to an address); not_after is when it ends, CP time, once active. email is the address an invitation is bound to, shown to the owner only. addressed is true, to either party, while the invitation's acceptance will give access with no confirm by the owner: bound to an address, and made under a session the control plane kept; a link invitation, one made before that, and a share past acceptance wait for (or had) the owner's confirm and have none. joined_notice, to the owner only, is true while the share is active, was given on its acceptance, and the owner has not dismissed the notice of it (POST /v1/shares/{share_id}/dismiss). owner_email and grantee_email are present only when a provider trusted for email (email_verified_trusted) verified them, and never, for the other party, once the share is in a final state; grantee_* are present once someone accepted or declined, and 30 days after a share ended only grantee_id remains. Names and emails are as the CP knows them, never text the other party typed. resource_label is, to the grantee, the name the owner shared the resource under (share.create.request shared_name), which the CP can read, and absent once the share has ended; to the owner, that name too. machine_alias is present to the owner only: to a grantee the machine is the owner's, with no name of its own. resource is a terminal (role terminal.viewer or terminal.typist) or an app (role app.user). upstream, an app share's only, is the app's port and address family as the owner's machine last reported it (the guest's frame needs it for init): to the owner, and to the grantee only while the share is active; absent for a terminal and once the app is gone from the machine's inventory. held, an active app share's only, to both parties, is present while the machine's engine reports the grant held (inventory.snapshot grants held): listener_changed, another program serves the app's port, and the guest's requests are refused until it is the pinned program again or the owner continues sharing (POST /v1/shares/{share_id}/repin) |
| `share_role` | `"terminal.viewer"` \\| `"terminal.typist"` \\| `"app.user"`. a share's role: Can view, Can type, Can use |
| `share_state` | `"invited"` \\| `"accepted"` \\| `"active"` \\| `"declined"` \\| `"cancelled"` \\| `"invite_expired"` \\| `"revoked"` \\| `"left"` \\| `"expired"` \\| `"ended"`. a share's place in its lifecycle: invited and accepted are pending; active is granted on the machine; the rest are final |
| `str16` | string `^[\x21-\x7e]{1,255}$`. 1-255 printable ASCII, the str16 grammar (machine, user, tenant, enrollment IDs, kid, opk) |
| `tab_jwk` | {kty: `printable64`, crv: `printable64`, x: string `^[A-Za-z0-9_-]{1,88}$`, y: string `^[A-Za-z0-9_-]{1,88}$`, d?: string `^[A-Za-z0-9_-]{1,88}$`, ext?: boolean, key_ops?: array of `printable64` (0..8)}. the tab key's public JWK as WebCrypto exports it. The CP takes it only with kty EC, crv P-256, x and y of 32 bytes each forming a point on the curve, and no d; it computes the RFC 7638 thumbprint itself |
| `tab_nonce` | string `^[A-Za-z0-9_-]{74}[AEIMQUYcgkosw048]$`. a tab nonce, 56 bytes in base64url: 16 random bytes, the issue time (8 bytes, big-endian Unix milliseconds) and HMAC-SHA-256 under a key the CP draws at start over the t host, the time and the random bytes. Opaque to the browser |
| `tab_sig` | string `^[A-Za-z0-9_-]{1,200}$`. a signature by the tab's key, base64url: ECDSA P-256 with SHA-256 in the IEEE P1363 form WebCrypto produces (r ‖ s, 64 bytes). The CP refuses any other length, DER included, only after it has spent the nonce or code the signature was for |
| `target` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} \\| {kind: `"machine"`, id: `str16`} \\| {kind: `"service"`, id: `service_id`}, from v17. a resource, or the machine itself for *.create |
| `term_look` | {bg: `colour`, fg: `colour`, cursor: `colour`, sel: string `^#[0-9a-f]{6}(?:[0-9a-f]{2})?$`, ansi: array of `colour` (16..16), font?: string `^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$`, size?: integer 6..28, lh: integer 100..200, weight: integer 100..900, pad: integer 0..32, shape: `"block"` \\| `"bar"` \\| `"underline"`, agent?: {scheme: `"light"` \\| `"dark"` \\| `"terminal"`, size: integer 12..20, mono: boolean}}. how a terminal is drawn, as this browser keeps it: the background, text, cursor and selection colours (the selection's with an alpha where it lets the text show through) and the 16 of the palette; a font's name, tried before the page's own monospace fonts, letters, digits, spaces and . _ + - only, so that it never ends the quotes it is put in; the size in pixels (absent: the page's own, which a phone fits to its width), the line height in hundredths, the weight, the padding round the grid in pixels, and the cursor's shape; agent, how its Agent view is drawn: in the app's light or dark colours, or in the terminal's (scheme), its text size in pixels, and whether code is in the terminal's font (mono); absent, the app's light at 14 pixels. Only names and numbers: the colours of light and dark are the frame's own. The frame sets each through xterm.js's options and the style properties of its own elements, never into style text |
| `terminal_id` | string `^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `timing` | {n: integer 0..256, p50: integer 0..600000, p95: integer 0..600000}. one kind of a terminal frame's speed figures: n durations kept (the last 256 at most), their median and 95th percentile in whole milliseconds, both 0 when n is 0 |
| `transport` | `"auto"` \\| `"relay"` |
| `typed_name` | string `^[a-z0-9][a-z0-9-]{0,30}$`. a name typed in lem connect |
| `u53` | integer 0..2^53−1 |
| `ulid` | string `^[0-7][0-9A-HJKMNP-TV-Z]{25}$`. 26-character ULID, canonical upper-case Crockford base32 |
| `unix_ms` | integer 0..2^53−1. Unix time in milliseconds |
| `workspace_cell` | {workspace: integer 0..19, parent?: integer 0..14, weight: integer 1000..10000, split?: `"row"` \\| `"column"`, pane?: `workspace_tab_id`, away?: integer 1..19}. one node of a workspace's split tree: with split a split (row: children left to right; column: top to bottom), with pane a leaf showing that pane, with neither the empty pane. workspace is the index of its workspace; parent the position of its parent among that workspace's cells, absent for the root; weight its share of its parent in ten-thousandths (the root's 10000). A pane may have a leaf in several workspaces: it is live in the one without away, and away counts the others from the most recently live, 1; when the live leaf goes, 1 is live |
| `workspace_item` | {id: `workspace_tab_id`, name?: string text 1..32 B}. one workspace of version 2: its own ID, made by the dashboard, and the name the user gave it, at most 32 UTF-8 bytes; unnamed, the dashboard labels it by its panes |
| `workspace_pane` | one of {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"terminal"`, ref: `terminal_id`, share_id?: `share_id`} \\| {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"app"`, ref: `app_id`, share_id?: `share_id`}. one pane of version 2, a view of one resource: its own ID (a version-1 tab's, migrated), the resource, and share_id when it is another user's resource through a share. No names. A share_id grants nothing: a connection through it is authorised when it is asked for |
| `workspace_state` | one of {v: `1`, tabs: array of `workspace_tab` (0..50), layout: `"single"` \\| `"split"` \\| `"stack"`, panes: array of string `^(?:[A-Za-z0-9_-]{8,32})?$` (2..2), focus: integer 0..1} \\| {v: `2`, workspaces: array of `workspace_item` (0..20), panes: array of `workspace_pane` (0..50), cells: array of `workspace_cell` (0..120)}. the user's workspace document, version 1 or 2. Version 1: the tabs in order, the layout, the tab in each pane and the pane in focus; beyond the schema the CP refuses a state whose tab IDs repeat, whose panes name a tab it lacks or the same tab twice, or whose single layout has a second pane or focus 1. Version 2: the workspaces in order, the panes, and every workspace's split tree as flat cells, grouped by workspace and in pre-order, so the document stays four levels deep; beyond the schema the CP refuses a version-2 state unless every rule holds: workspace IDs and pane IDs distinct, and no pane ID a workspace ID; every workspace has cells, grouped in ascending order; each tree in pre-order from a root of weight 10000, every parent an earlier split of the same workspace; a cell at most one of split and pane, a split 2 to 8 children of weights summing to 10000, a child split in the other direction; at most 8 leaves and 1 empty leaf a workspace; every leaf's pane present, and at most 50 leaves with a pane; every pane live in exactly one leaf (one without away), its other leaves away 1, 2 and on with no number missing or repeated, at most one leaf of it a workspace, and away on no other cell; no terminal and no shared resource (kind, machine_id and ref) in two panes, whatever share it is reached through, and no share_id in two panes; the user's own app may be in several |
| `workspace_tab` | one of {id: `workspace_tab_id`, machine_id: `str16`, kind: `"terminal"`, ref: `terminal_id`} \\| {id: `workspace_tab_id`, machine_id: `str16`, kind: `"app"`, ref: `app_id`}. a tab: its own ID and the resource it shows. No names: the dashboard takes them from the inventory |
| `workspace_tab_id` | string `^[A-Za-z0-9_-]{8,32}$`. a workspace tab's own ID, made by the dashboard; apart from the resource it shows, so one app can have two tabs |

## Control-channel close codes

| Code | Meaning |
|---|---|
| 4000 | Reconnect and authenticate again: the session's age limit, a changed anchor set, the CP restarting, or a socket that fell behind |
| 4001 | Any authentication failure, unknown machine included |
| 4002 | Protocol: oversize, malformed, unknown type or member, other `v`, or over 1,200 messages a minute besides those that the `connection.request`s and `connection.restart`s sent to the engine call for, of at most 1,024 bytes each |
| 4003 | No common version. The engine retries on its normal backoff, which a 4003 session never resets |
| 4009 | Superseded by a newer session of the same machine |
| 4010 | Machine revoked: the engine stops retrying |

## Signaling close codes

The CP closes `/v1/signaling` with only these. Before the upgrade it answers with a `problem`
instead: 401 `unauthenticated`, 403 `forbidden_origin`, or 429 `rate_limited` (8 sockets per session).

| Code | Meaning | The dashboard |
|---|---|---|
| 4000 | The CP is restarting, or this socket fell behind | Reconnects with backoff. Its connections are no longer extended and end within their lease (300 s); the dashboard reconnects each once signaling and its machine are back, or takes an established one back by an ICE restart |
| 4001 | The session ended: sign-out, expiry, revocation or a disabled user | Does not reconnect; ends its connections at once; signs in again |
| 4002 | Protocol: oversize, malformed, unknown type or member, other `v`, or over 1,200 messages a minute; or an upgrade naming no `user` | Does not reconnect: it is a bug. Ends its connections at once |
| 4003 | The upgrade's `user` is not the session's user (another tab signed in as someone else) | Does not reconnect; ends the page's sign-in, saying so |

## The page's user (dashboard requests)

The session cookie is shared by every tab, while a page is built for the user it loaded as, so
every cookie-authenticated request names that user and the CP refuses it unless it is the
session's user:

- HTTP sends the header `Lem-User: <user id>`; the `/v1/signaling` upgrade, whose headers a
  browser cannot set, sends `?user=<user id>`.
- Checked after the Origin rule and the session (401 first), before the route's handler: another
  user is 403 `user_mismatch`, none (absent, empty or repeated) is 400 `bad_request`; on an upgrade
  the socket is closed at once with 4003 or 4002 instead.
- Exempt: `GET /v1/me`, from which the page learns its user. `POST /auth/logout` is bound by its
  `?session=` instead; navigations and engine routes carry no such header.
- `user_mismatch` ends the page's sign-in: the dashboard tries nothing again.

## Versions (control channel)

Self-hosted engines upgrade apart from the CP, so this is the one hop that negotiates a version.

- `auth.challenge`, `auth.response`, `auth.ok`, `hello`, `hello_ack`
  are **frozen at v1 forever** on `/v1/engine/control`: every release of either end sends and
  accepts them exactly as defined here. They carry the negotiation, so a change to them moves the
  channel to a new endpoint; a retired endpoint answers the upgrade 410 Gone while a supported
  release still dials it, and the engine retries on its normal backoff, never reset.
- `hello.proto` lists every version the engine speaks; `hello_ack.proto` is the one the CP chose.
  From then on both ends send only that version's messages and members, with `v` equal to it.
  No common version: the CP closes 4003 instead of `hello_ack`, and an engine given a version it did
  not list closes 4003 too.
- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.
  What is marked "from vN" is refused, like an unknown member, in a message of an earlier version.
- Versions are cumulative, and the CP offers 1 to 7 and 10 to 17: 8 and 9 are retired, offered by
  nobody. Below 10 the CP sends no sealed operation and no `secret.request`: only `machine.update`,
  in the clear, so an engine that cannot read a sealed one can still be updated from the dashboard;
  any other operation asked of it is 409 `engine_outdated`.
- An operation document carries no `v`: it is checked at the version of the session that carries
  it (`wire.ValidateOperationAt`), and without one (`wire.Validate`) at the newest.

| Version | For | Marked "from vN" |
|---|---|---|
| 2 | sharing between Lem users | `inventory.snapshot.grants`, `inventory.snapshot.attached_by`, `policy.revoke.grants`, operation `share.grant` |
| 3 | app discovery | operation `app.discover` |
| 4 | sharing apps | `inventory.snapshot.grants[].held`, `inventory.snapshot.attached_by[]` as {resource: `app_id`, sub: `str16`, mode: `"use"`}, `share.grant.target` |
| 5 | the ICE restart | control `connection.restart`, control `connection.disconnected` |
| 6 | updating the engine from the dashboard | operation `machine.update` |
| 7 | the agent view | control `agent_view` |
| 8 | retired | |
| 9 | retired | |
| 10 | sealed operations: the control plane relays operations it holds no key to, answered under the machine's signature | control `secret.request`, control `secret.result`, `terminal.create.not_after`, `terminal.stop.not_after`, `app.create.not_after`, `app.discover.not_after`, `machine.update.not_after`, `app.delete.not_after`, `terminal.rename.not_after`, `app.rename.not_after`, `share.grant.not_after` |
| 11 | Lock: what a browser shows a machine that asks for a pass, why it was refused, and the machine's lock | `operation.request.lock`, `operation.result.lock`, `secret.request.lock`, `secret.result.lock`, control `lock.request`, control `lock.result`, `connection.answer.lock`, `connection.error.lock`, `connection.closed.lock`, operation `lock.start` |
| 12 | sealed names: a terminal's and an app's name, as the machine sealed it | `inventory_item.name` |
| 13 | the names of a lock's passkeys: a browser asks for the key that opens them, as the machine sealed it | `lock.request.names` |
| 14 | restarting terminals left running from an older release, and what they lack | `inventory.snapshot.terminals_lack`, operation `terminals.restart` |
| 15 | a permit for the machine's list of agent sessions and nothing else | a connection permit with act `sessions.list` |
| 16 | the control plane's copy of a lock's signed Changes | control `lock.place`, control `lock.ask`, control `lock.changes` |
| 17 | one machine reaching a service of another | `target` as {kind: `"service"`, id: `service_id`}, `op_error.code` as `"changed"`, `inventory_item` as {ref: {kind: `"service"`, id: `service_id`}, label: `"Service"`, name?: string base64url 123..123 B, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, upstream: {kind: `"loopback"`, port: `port`, family: `family`}}, `op_reply.rev`, `lock_take.roster`, `lock_report.machine_grants`, `lock_report.machine_grants_cut`, `lock_report.links`, `lock_report.links_cut`, `lock_report.roster_refused`, `lock_report.roster_seq`, `lock_report.roster_head`, `lock_report.roster`, `inventory.snapshot.attached_by[]` as {resource: `service_id`, sub: `str16`, machine: `str16`, mode: `"use"`}, `inventory.snapshot.access_rev`, `inventory.snapshot.machine_grants`, `inventory.snapshot.links`, `lock.request.machines`, `lock.request.roster`, `lock.place.roster`, `lock.ask.roster`, control `lock.roster`, control `network.roster`, `policy.revoke.machine_grants`, `connection.answer.peer`, control `peer.connect`, control `peer.connection`, control `peer.offer`, control `peer.answer`, control `peer.ice`, control `peer.established`, control `peer.closed`, control `peer.restart`, control `peer.error`, operation `service.create`, operation `service.delete`, operation `service.rename`, operation `link.grant`, operation `link.renew`, operation `link.revoke`, operation `link.set`, operation `link.remove`, a connection permit with act `service.connect` |

Version 2 also brings guest permits (`pv` 2, `grt`, `terminal.view`) and version 4 app guest
permits (`app.open` under `grt`): the CP sends what a version adds, and mints those permits, only on
a session that chose it; a request that needs a later one is 409 `engine_outdated`.

## Routing rules (control plane)

- The CP relays a host's connection messages only for a `cid` it assigned to **that machine**, and
  only to the signaling socket that holds it; a browser's only for that session's own `cid`s.
- A host's `operation.result` is routed by (machine, `request_id`) to the request, and relayed to
  the session that asked under the key its `operation.create.request` named. `reason` (and
  `connection.error.reason`) stays in the CP's audit: the CP never copies it into any relayed text.
- A result goes to the session's sockets open when it arrives and is not kept. A browser that may
  have missed one sends the same sealed bytes again under the same key: the engine answers it with
  the reply it gave, keyed on the request hash, or from its operation log, keyed on the document.
- The CP checks that `hello.machine_id` is the machine that authenticated. It holds no key to a sealed
  operation: it mints the permit over the sealed bytes and relays them unchanged.

## Admission

A machine admits whoever the control plane's permit names: the owner, or a guest under a share the
machine holds, on the browser certificate the permit binds (`cnf`). The browser checks the host's
offer against the machine key `connection.create.response` names (`host_key`).

- **M_host** = `lem-connect-host-v1` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖
  SHA-256(permit)[32] ‖ 0x01 ‖ fp_H[32]. `connection.offer` carries `hp`, Ed25519 by the machine key.

## Sealed operations (control v10)

What the control plane relays and stores of an operation says that one happened, on which machine
and when, and nothing of which. This is no wall against a control plane that cheats: it signs the
permit that names the key K_m is sealed to, so it could name its own and obtain K_m.

Its permit names act `machine.operate` on the machine and binds the sealed bytes by
their hash. For an operation that ends every terminal of the machine, `terminals.restart`, the act is
`machine.operate_recent`, which the CP mints only after a recent sign-in, as for removing the machine: the
engine runs that operation under no other act, and no other operation under that one.

- **K_m**, the machine's secret: 32 random bytes the engine makes and keeps. A browser asks for it
  with a P-256 key made for the one request (`secret.request`); the permit binds that key, and the
  machine seals K_m to it and signs the answer (`lem-secret-reply-v2`). The browser keeps it for the page.
- **Keys**: HKDF-SHA-256(K_m, no salt, info, 32 bytes), info = `lem-op-args-v1` (requests) or
  `lem-op-reply-v1` (replies) ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv ‖ u32 epoch.
- **Request** = nonce[12] ‖ AES-256-GCM(u32 length ‖ document ‖ zeros), 8192 bytes padded, no
  associated data: every request is 8220 bytes, whatever it asks. The document's `not_after` is
  read on the machine's own clock: a request held past it does not run.
- **The host's check**, before it opens anything: the permit, used once, bound to the request's
  hash; a request it already answered gets the same answer, and one still running the clear
  refusal, so the browser asks again and gets how it ended. Only then does it open the request and
  run the document's kind on its target, for the owner only.
- **Reply** = nonce[12] ‖ AES-256-GCM(u32 length ‖ `op_reply` ‖ zeros), 32768 bytes padded, the
  request hash its associated data; `sig` = Ed25519(E, `lem-sealed-reply-v2` ‖ 0x00 ‖ str16 cp_origin ‖
  str16 machine_id ‖ u32 mkv ‖ u32 epoch ‖ RequestHash(request)[32] ‖ SHA-256(sealed)[32]). Every
  request gets exactly one reply, refusals included, each 32796 bytes. The browser opens none the
  machine key did not sign for a request it sent.
- The CP's own `share.grant` comes in the clear under act `share.grant`, and is answered in the clear.
- Vectors: `protocol/sealed-v1-vectors.json`, `operation` and `secret`.

## Sealed names

The names of machines, terminals, apps and workspaces, and the layout, sealed by the user's machines and
browsers. `/v1/sealed` stores the documents and the wraps, and from v12 the CP takes the names in an engine's
inventory sealed. No browser sends any yet, and the names of machines and workspaces and the layout are still
stored in the clear.

**In an inventory item** `name` is the sealed name, of kind terminal or app and the ref's id, and `label` is a
constant, `Terminal` or `App`. It is there only because a dashboard loaded before there were sealed names
refuses an item without a label, and a member has a first version here but no last. An engine that seals names
sends the constant at every version: a control plane that chose a lower one gets no name, not a readable one.
The CP stores the constant whatever came as the label, at every version: an engine from before v12 has its
terminals and apps listed without their names. That dashboard would also refuse a member it
does not know, so `name` is in `resource.list.response` only for a page that asks with `?names=1`.
Where the names of all the items do not fit in one message, the engine, and the CP in its answer, leave them
off first the terminals that ended, the longest ago first, and then the items longest unchanged.

**What the control plane still sees**: which machines, terminals and apps there are, their ids, kinds and
states; how many wraps there are and for which machines; that a document changed, when, how often and
from which session; its size as one of six steps; when a name is sealed anew.

**What this does not stop**: a control plane that cheats. The claim is that names are stored encrypted and not
read, not that they could not be. It could:

- serve a page that hands over the keys: it serves the page that does the opening;
- name a key of its own in the permit K_m is sealed to, obtain K_m and open everything here. A machine with Lock on stops
  this one: it seals K_m only to a key that a browser with its owner's pass signed for;
- enrol a machine of its own in the account: browsers give every machine they meet a wrap, so that one gets the real A;
- serve a set of a later generation whose A it knows, wrapped for a machine whose K_m it knows. That a K_m opened a set
  proves only that its maker knew one, and what a browser then writes is under that A;
- keep two histories of a document and pass a browser from one to the other at a higher version: a write is lost and nothing
  shows it. Only an older version, and other bytes under the same one, are refused;
- keep a new A from being stored, so that the one before stays in use.

**Whoever has one machine of the account** has its K_m, so with the control plane's help A: they can read every name
and write both documents. Removing the machine takes its wrap away and not the A it could have had: only a new A does
that.

`scope` = str16 cp_origin ‖ str16 account (the user id); `ref` = str16 machine_id ‖ u32 mkv ‖ u32 epoch. A domain
is its text ‖ 0x00. Every key is HKDF-SHA-256 with no salt, 32 bytes, for one purpose; every sealed value is
nonce[12] ‖ AES-256-GCM, the nonce random. Random nonces allow a key 2^32 seals (NIST SP 800-38D, 8.3). Nothing
counts them: a machine seals a name when it is given or changed and keeps the result, and a document is sealed
when it changes, and again when its write is refused, so both stay far below. Whatever does not open is
refused with one error that does not say why.

- **N_m**, a machine's name key = HKDF(K_m, `lem-names-v1` ‖ str16 cp_origin ‖ ref).
- **A name** = 64 bytes, the UTF-8 of a `label` and zeros, sealed under N_m, the associated data
  `lem-sealed-name-v1` ‖ scope ‖ ref ‖ str16 kind ‖ str16 id: kind `terminal` or `app` with the resource's id, or
  `host` with the machine's. Always 92 bytes. The control plane can show an earlier name of the same resource.
- **A**, the account key: 32 random bytes a browser makes. id = HKDF(A, `lem-account-id-v1` ‖ scope ‖ u32 generation,
  16 bytes). The control plane has A only wrapped, once per machine, and any one machine's K_m opens it. No
  engine handles it.
- **The wraps** = u32 generation ‖ id[16] ‖ u16 count ‖ the wraps by machine id, one each, 200 at most and 19822 bytes:
  u8 kind (1, a machine; no other is taken) ‖ ref ‖ A sealed under HKDF(K_m, `lem-account-wrap-v1` ‖ str16 cp_origin ‖
  ref), the associated data `lem-sealed-wrap-v1` ‖ scope ‖ u32 generation ‖ id ‖ u8 kind ‖ ref. They are stored with
  `names`.
- **A document**, `names` or `workspace` = id[16] ‖ u32 version ‖ (u32 length ‖ plaintext ‖ zeros) sealed under HKDF(A,
  `lem-account-doc-v1` ‖ scope ‖ u32 generation ‖ str16 document), the associated data `lem-sealed-doc-v1` ‖ scope ‖ str16
  document ‖ id ‖ u32 version. Its whole length is the least of 4096, 8192, 16384, 32768, 65536 and 131072 bytes that holds it.
- **`names`** = u16 count ‖ the machines by id, 750 at most: ref ‖ N_m[32] ‖ E[32] ‖ u16 length ‖ name, epoch 0 and N_m zero
  until a browser has had the machine's secret. **`workspace`** = the JSON of `workspace_state`.
- **Versions**: a writer takes one above the newest it has seen, and the control plane stores a write only over the revision
  it was made against. A browser writes only over the document it last read or wrote, never over one it has not read or
  could not open, and refuses a version below the newest it has seen, and other bytes under that
  version. One that has seen nothing takes what it is given, however old.
- **Two first browsers**: each may make an A; the control plane keeps the first set stored and refuses the other. A browser
  takes A only from the stored set, through a machine, whether or not it made it, so both end with the same.
- **A new A** takes the next generation. A browser takes a set of a higher generation once a machine's K_m has opened
  it (which proves no more than is said above), and never one of a lower, or another A of the same. Under a replaced A
  it writes nothing and makes no wrap.
- **What a browser keeps**, in IndexedDB until sign-out in this browser or another account's sign-in, and when the
  session ended elsewhere, until the dashboard next loads: the two document keys, and A sealed under a key of the
  browser's own, which nothing can export and which is used for nothing else, the associated data
  `lem-browser-wrap-v1` ‖ scope ‖ u32 generation ‖ id. With it the browser makes the wrap of a machine it meets later
  while every other is off. It is never sent. **Its cost**: script running in the dashboard's page can use it to
  obtain A with every machine off. If it is missing, a machine gives A again.
- Vectors: `protocol/names-v1-vectors.json`.

## Lock (control v11)

A machine with Lock on admits a browser by a pass and a proof, `lock_shown`, and the CP's word
admits nobody. What is in it, and what the machine checks, is docs/protocol/lock.md. The CP
relays it, keeps none of it and learns no more from it than that it is there; a `lock_code` tells
it, as it tells the browser, why a machine refused. What the CP does keep of a lock comes from the
owner's machines alone, from v16: docs/protocol/lock.md, "The control plane's copy".

- **Limits of the copy**: 4 MiB of one lock, and 30 `lock.changes` a minute from a machine, 60 from an
  account's machines together, checked one after another. What is past them, or has waited 3 s for
  the others, is dropped, and the session stays.
- A machine with Lock off reads no `lock` and behaves as if it were not there.
- An older browser sends no `lock` and is told no code: it gets the plain refusal at once.

## Adding a machine

A machine is installed and enrolled in one ceremony. Either side makes `rid[16]` and `s[16]` and
shows them; the person carries them to the other. `rid` names the meeting point at the CP
(`link.*`), `s` never reaches it.

- **From the dashboard**: the browser opens `rid` with `link.open.request` and shows the install
  line with the token `lem1_<base64url(rid ‖ s)>` appended; `install.sh` hands it to `lem install` in
  the environment. k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 mac` | `lem-link-v1 enc`).
- **From the bare install line**: the installer makes `rid` and `s` and writes the link
  `https://<cp>/add#k=<base64url(rid ‖ s)>` and a QR code of it to the controlling terminal only.
  k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 shown mac` | `lem-link-v1 shown enc`):
  a secret made for one way in opens nothing in the other. The page moves the fragment out of the
  address before anything else, so no request, log or `Referer` carries it.
- Sealing is AES-256-GCM under k_enc: nonce[12] ‖ ciphertext and tag, the associated data the
  sender's label ‖ rid.
- **Machine → browser** (`enrollment.start.request`, relayed as `link.hello.response`): keys =
  E[32] ‖ str16 "" ‖ u32 0, a machine not enrolled yet; sealed = `{hostname}`; mac =
  HMAC-SHA-256(k_mac, `lem-link-v1 responder` ‖ rid ‖ str16 "machine" ‖ keys ‖ SHA-256(sealed)).
  The CP learns E, the platform and nothing of the name.
- The browser checks mac and shows the hostname as a name the person can change, and a short code.
  The machine's terminal shows the same code while it waits: base32(SHA-256(E)), its first 8 characters
  in two groups, so a person sees a machine that is not theirs. Nothing more happens
  until they press Add. `link.claim.request` then has the CP file the enrollment under its
  account and fix the machine id. **Browser → machine** (`link.reply.request`, read with
  `enrollment.reply.request`): sealed = `{name, enrol}`, enrol = `{machine_id, key_version, owner,
  tenant}`; mac = HMAC-SHA-256(k_mac, `lem-link-v1 initiator` ‖ rid ‖ keys ‖ SHA-256(sealed)).
- The machine checks mac, signs `M_confirm` for the owner and tenant enrol names, and takes the
  confirmation only if its machine id, key version and owner are enrol's. Its terminal shows the
  browser's name from the reply and the account as the CP reports it; it asks nothing.
- One answer per `rid` at each end: the CP keeps one first message and one reply for it, ten
  minutes, and a second start with it is `conflict`. A machine already enrolled is never
  enrolled again this way.
- Vectors: `protocol/sealed-v1-vectors.json`, `link`.

## ICE restart

An established connection's ICE path is replaced without a new connection: DTLS, SCTP and the data
channel stay, nothing in flight is lost and no permit is spent. The host stays the only offerer.

- The dashboard sends `connection.restart {cid}` on the signaling socket it has now. A socket that
  closes leaves its connections with the CP, not extended, until their lease lapses or a restart
  takes them back; revocation still finds them.
- The CP takes one back only for the same user, sign-in, tab session and key, from the connection's
  own socket or one whose socket closed; established, within its lease, no restart in flight (10 s)
  but one whose path the host has said is lost again, which the new one takes the place of,
  and none in the last 5 s, on an engine session at v5. It re-checks what a lease extension
  checks and revokes on the host a connection that fails. Anything else gets the uniform
  `connection.error {code: rejected}`, as an unknown `cid` does.
- Accepted, the CP mints fresh ICE servers charged as a new connection's (relay only with no relay to
  give is refused), extends the lease, answers `connection.restarting` and sends the host
  `connection.restart`. A connection has 6 in 5 minutes; one that completes is given back.
- The host paces restarts a second shorter (9 s, 4 s), so it never refuses one the CP accepted; any
  refusal ends the connection. It keeps its certificate and transport policy, and sends a new
  `connection.offer` with the same fp_H and a fresh `hp`. The dashboard checks both; the host takes
  one `connection.answer` whose fp_B is `cnf`, and ends the connection on any other.
- The offer, the answer and up to 100 candidates each way are counted again from each restart.
- The host then sends stream-0 `session.ping`; on its `session.pong` it checks again that the
  peer's certificate is `cnf` and, for relay only, that the selected pair is relayed, and only then
  sends `connection.established`. ICE alone never does.
- `connection.disconnected` is at most once per connection in 5 s, and ends nothing. During a
  restart it is sent only once the answer is in. A loss that comes sooner is told once those 5 s
  are over, if the path is still lost.

## Display text

The `text`, `label` and `path` formats refuse U+0000–U+001F, U+007F–U+009F, U+00AD, U+061C, U+180E, U+200B–U+200F, U+2028–U+202E, U+2060–U+2064, U+2066–U+2069, U+FDD0–U+FDEF, U+FEFF, U+E0000–U+E007F and the last two code points of every plane. `label` and `path` also refuse `#`; `path`
refuses `;` and must start with `/`.

- **Text a user types** (labels, aliases) is refused when it breaks the rule.
- **Text from an identity provider** (names, emails) is stripped of those characters by the CP
  (`wire.SanitizeText`), never refused, so a name with ZWNJ or a ZWJ emoji cannot break
  enrollment or sign-in.

## ICE candidates

Every candidate belongs to the offer's single data m-line (BUNDLE): a receiver adds it with
`sdpMid: "0"` and `sdpMLineIndex: 0`. `candidate` is the attribute value without `a=`; an empty one
ends the candidates. Receivers accept at most 100 per `cid`. The CP passes on a browser's only as
RFC 8839 writes one and of at most 512 bytes; what it cannot pass on in time it drops, and the
engine's session stays.

## Data-plane frames (not seen by the control plane)

These travel inside the DTLS data channel between the host and the resource frame.

| Name | Direction | When | Fields |
|---|---|---|---|
| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `"session.hello"`; `cid` `id16` |
| `session.ping` | host→frame | in an ICE restart, once the host took the restart's answer: an SWSP control frame, SYN\|FIN | `type` `"session.ping"`; `n` 16 random bytes, base64url |
| `session.ping` | host→frame | on a direct path, at most once in 2 s. The host looks for its acknowledgment by the data channel; the frame does not answer | `type` `"session.ping"`, no `n` |
| `session.pong` | frame→host | the answer to a `session.ping` with an `n`; the host takes one whose `n` is the restart's | `type` `"session.pong"`; `n` as received |

The browser sends nothing before `session.hello` with its own `cid`, and closes the connection if
the first frame is anything else. A peer that speaks first gets one stream-0 frame,
`{"type":"error","message":"protocol: frame before session.hello"}`, and is closed 250 ms later;
nothing it sent is read.

Stream limits, so no peer can hold the host's memory or descriptors: a connection at most 64 open
streams and 16 MiB received and not yet taken (1 MiB per stream, its window); one resource's
connections together 128 streams and 16 MiB; one host's app connections 512 streams, no new app
stream while they hold 64 MiB, and past 128 MiB a frame only for a stream holding under 64 KiB.
Terminal connections are outside the host-wide limits, so no app can refuse a terminal anything.
A SYN past a limit is reset `{code: "busy", message: "busy"}` before admission, and a frame past a
byte limit resets its stream the same way: the reset names no limit.

### Terminal stream

SYN `{"type":"terminal","resource":<trm_ id>,"mode":"control"|"view","cols","rows"[,"copy":false][,"follow":true]}`.
`"copy":false` declines the program's copies (OSC 52): the engine starts no watch and hands this
attachment none; absent or true takes them, any other value is `invalid_argument`. `"follow":true`
asks that a control stream be told the terminal's size (tag 7) as a view is: the frame draws at that
size and asks with tag 4 only for its own; absent or false, it is sent no size; any other value is
`invalid_argument`. The engine's SYN
reply says what it takes beyond tags 0 to 4: `"scroll":true` tag 5 (never on a view), `"follow":true`
a control stream it sends tag 7 (never on a view, which is sent it in any case),
`"history":true` tag 6, `"copy":true` it carries program copies, `"colours":true` it takes tag 14 (never
on a view), `"files":true` the page may put files on the machine through it (the owner's control
stream only: below), and with it `"folder_checked":true` a dropped file's SYN must name the folder
shown, `"read":true` it may read a file through it and `"list":true` list a folder (below);
`"files_restart":true`, on the owner's control stream without `files`, says the only reason is a
terminal service too old to say where a terminal works, which its restart replaces;
`"agent_setup":true` the page may ask about the agent view's plugin (the owner's control stream
only: below); `"open":true` it may take what the terminal's programs want opened (the owner's
control stream only: below); empty, none of them.
`"mode":"view"` (control v2) is read-only: the engine passes only tag 6 from the frame and drops
every other, opens at the window's own size (never the SYN's) and replies `"cols","rows"`, and on
a window resize sends tag 7 before resizing the view. DAT payloads start with a tag byte;
integers are little-endian.

| Tag | Direction | Payload |
|---|---|---|
| 0 stdin | frame→engine | the bytes typed |
| 1 stdout | engine→frame | the attach client's output (the frame takes 2, stderr, alike; the engine sends none) |
| 4 resize | frame→engine | cols u16, rows u16 (clamped to 2..1000) |
| 5 scroll | frame→engine | lines i16: > 0 back into the pane's history, < 0 forward, 0 the live screen |
| 6 history | frame→engine | exactly 12 bytes: op u8 (1 open, 2 page, 3 close), snap u32, from u32, lines u16 (1..1000; 0 for close) |
| 6 history | engine→frame | op u8, snap u32, total u32, from u32, count u16, flags u8 (1 alternate screen, 2 unavailable, 4 gone, 8 cut), then count lines ended by `\n`; at most 32 KiB in all |
| 7 size | engine→frame | view streams, and control streams whose reply said follow: exactly 5 bytes, cols u16, rows u16 (each 2..1000) |
| 14 colours | frame→engine | streams whose reply said colours: exactly 58 bytes, RGB u8 triples of the page's default foreground, background and cursor, then its palette's colours 0 to 15 |

Tag 6: open snapshots the active pane's history and screen, page reads it from the newest line
back (from counts the lines already read), close drops it. Text is SGR and characters only, each
answer starting from the default attributes; answers come in request order, one DAT each, none for
close. Vectors: `protocol/vectors/wire/terminal-history.json`, `terminal-size.json`.

### File and folder streams

A picture pasted into a terminal, or files dropped on it, go to the machine one file a stream. Only
for the owner's own permit to type in that terminal: a guest's, one that may type included, is reset
`not_found` before the engine looks further, as for a terminal that does not exist. No `mode`.

SYN `{"type":"file","resource":<trm_ id>,"into":"paste"|"here"[,"session"],"folder","name","size"}`, no
other member; `folder` with `here` only, and required there by an engine whose terminal SYN reply
says `"folder_checked":true`; the page sends it to such an engine only, and to one without the
marker today's SYN, which that engine takes. `paste` puts the file in
`~/.lem/pasted`, named for when it came with the name's extension, deleted after seven days;
`here` in the terminal's folder, that of its program in front or, where that is a multiplexer Lem
follows (herdr) and says it, of its pane in focus, under its name without control or format
characters, `/` or a leading dash or space. `folder` is the absolute path the page showed for the
drop, as the folder stream gave it: the engine looks the terminal's folder up again and, when it
is another, resets `folder_changed` and writes nothing, so a file never lands anywhere the user was
not shown. The folder is opened through no link at all, on the way or itself (the terminal's
folder comes from the kernel with every link resolved), and must be a folder the user owns, or
`permission_denied`. size is at most 1 GiB
(`too_large`). The engine answers an empty SYN and takes exactly size bytes of DATs and a FIN;
its FIN is `{"path":<absolute path>}`. The file is written under a temporary name and given its
own only when whole: a new file always, the first of name, name-2, name-3... that nothing has, a
link included, and never with an execute bit. A reset either way, a short or long file, or the
connection ending leaves nothing. `session`, with `here` only, is the key of a session in this terminal
(the agent stream's, below): for one in a pane the folder is then the one its agent works in,
whatever has the focus, which the engine reads from the agent's process and holds `folder` to as it
does the terminal's. A key that the agent stream would refuse resets `not_found`, and one that is
no key `invalid_argument`, as `session` itself does at an engine of before it: the page then asks
without it. An agent's folder that is gone or cannot be read is `unsupported`: no other takes its
place. A folder whose name has a control or format character is `unsupported` too, since the page
types the path; no permission to write there is `permission_denied`.

SYN `{"type":"folder","resource":<trm_ id>[,"session"]}` asks where a dropped file would go: an empty SYN
and a FIN `{"folder","home"}`, both absolute, or a reset.

SYN `{"type":"read","resource":<trm_ id>,"path"[,"whole":true]}`, no other member, reads one
file through the terminal, for the same permit only and only where the terminal's SYN reply said
`"read":true`: a path in its output, shown or downloaded. path is absolute, under `~/`, or relative
to the folder of the terminal's program in front; one that has a control or format character, or
U+FFFD, is `invalid_argument`. Only a regular file is read: a link as the last step, a folder, a
device, a FIFO or a socket is `unsupported`, and none of them is opened; links in the folders on
the way are followed. No permission to read is `permission_denied`, no such file `not_found`. The
engine answers a SYN `{"path","home","size","bytes"}`, path the open file's own absolute path
(every link on the way resolved, which the viewer shows) and size its
size when opened, then, when bytes is true, that many bytes of DATs, and a FIN: a file that grows
meanwhile is read to that size. bytes is true for `"whole":true`, a download, and otherwise only up
to 5 MiB: past it the viewer offers the download alone. The engine sends a DAT only while the
connection holds under 128 KiB not yet sent, so the terminal's output waits behind no more of a file.

SYN `{"type":"list","resource":<trm_ id>[,"path"]}`, no other member, lists one folder through
the terminal, for the same permit only and only where the terminal's SYN reply said `"list":true`:
the Files panel. No path is the terminal's folder, as for a drop, `"~"` the user's home,
and any other path is absolute; one that has a control or format character, or U+FFFD, is
`invalid_argument`. No link is followed anywhere on the way (home itself is opened as the system
names it): a link is `unsupported`, as is anything but a folder; no permission is
`permission_denied`, no such folder `not_found`. The engine answers an empty SYN, then a JSON
document as DATs, and a FIN: `{"path","home","entries":[{"name","kind","size","mtime"}],"more","unnamed"}`,
path the folder's own absolute path, kind `dir`, `file`, `link` or `other`, size a file's bytes (0
for the rest), mtime seconds since 1970. Each name is looked at itself: a link is said to be one,
never where it points. A name that is not UTF-8 or has a control or format character is left out
and counted in unnamed. At most 2000 names and 512 KiB in all: past either, more is true. The engine sends
a DAT only while the connection holds under 128 KiB not yet sent, as for a read.

SYN `{"type":"agent","resource":<trm_ id>,"v":1[,"session"][,"from":{"epoch","seq"}]}`, no other member, reads the
coding agent that runs in the terminal, for a permit to type in it, the owner's or a guest's, and
only where the terminal's SYN reply said `"agent":true`, which it says whether or not one runs. A
guest's opens only while they are attached to type and ends with the last such attachment; a fifth
of one guest's is `unavailable`. The engine answers `{"v":1}`; its DATs are then one run of bytes,
JSON objects of at most 1024 KiB each on a line of its own, and a DAT may end anywhere in one.

| `kind` | Members | |
|---|---|---|
| start | epoch (16 hexadecimal digits), resumed, cut, can, session | first, and again whenever the session changes: unless resumed, all that came before is void. session is `{agent,version,id,cwd,key?}`, or null while no agent runs, key for the terminal's owner alone (below); can names the actions it takes; cut says older items are missing |
| ready | | all there was has been sent |
| message | seq, id, at, role, text, done, source?, agent?, cut? | a whole message: role `user`, `assistant`, `thinking`, or `summary`, the agent's own of what it no longer holds; not done, deltas follow; source, of a user's, `terminal`, `lem` or `other`; agent, the id of the tool whose subagent it is of, or of that subagent where the tool is not known |
| delta | seq, id, text | more of message id |
| tool | seq, id, at, name, input?, state, agent?, cut? | a tool's call: state `writing`, `running`, `done`, `failed`, `refused` or `stopped` |
| result | seq, id, state, text, patch?, cut? | of tool id, with its new state; patch is a list of `{oldStart,oldLines,newStart,newLines,lines}` |
| question | seq, id, at, tool, state, questions, answers?, by? | what the agent asks the person about its call of tool id: questions is a list of `{question,header,multi,only?,options}`, each option `{label,description}`; only, that nothing but its options answers it: a page offers no words of one's own, and no two labels are the same, none is blank and none has a control character but tab and newline; state `open`, `answered` or `gone`; answers, once answered, the labels or words given to each question, by its words; by `terminal` or `lem` |
| approval | seq, id, at, tool, name, input?, reason, state, choices, plan?, by?, cut? | whether the agent may make its call of tool id, as name and input: state `open`, `allowed`, `denied` or `gone`; choices of `allow` and `deny`; plan, Markdown, when it is a plan. One that cannot be shown whole, its input past 64 KiB (a plan's included) or nested deeper than 32, is cut, without the input, and offers `deny` alone; its plan is kept up to 128 KiB. An open one sent again under its id asks the same, or the link ends |
| state | seq, status, waiting_for?, model?, mode?, context?, queue? | the last one counts: status `idle`, `busy` or `waiting`, then for `permission`, `input` or `dialog`; mode is the permission mode by the agent's name for it; context is `{used,max}`, the tokens of the last request and of the window, used possibly above max; queue is what waits for the turn's end, `{id,text}` by the action that brought it, its text's beginning alone |
| commands | seq, commands | the last one counts: the slash commands the session has, each `{name,description}`, at most 1000 |
| choices | seq, models, modes | the last one counts: the models and permission modes the session takes, each `{name,label}`, at most 64 of each |
| outcome | re, ok, code? | of the page's action re, once |

A message, tool, question or approval takes the place of the one with its id; a question or approval
that is no longer open stays so. seq grows within an epoch; `from` is the
epoch and a seq up to which the page has everything, and is answered by what changed since. What
comes before ready is in the order of the conversation and not of seq, so it counts only once ready
has come: a page cut off before that opens without from. A message's text is cut
at 128 KiB, a result's at 64 KiB and a tool's input left out past 64 KiB (cut is then true); a name or label is
at most 256 bytes and a command's description 1 KiB, and a list is refused whole past a line; of a session
the engine keeps 8192 KiB and 4000 items, in memory only. A page with more than 4096 KiB waiting for it is reset
`unavailable`. Everything in an event is the agent's own text, to be drawn as text. An engine whose
owner's account has no agent view resets `not_found`, an open stream too.

key is the session's in the list of sessions (below, `session`). Without `session` a reading is of what
the terminal shows: with a multiplexer Lem follows (herdr) in front, the session of its focused pane,
and a new start comes as the focus moves. `session` names one by its key, for the terminal's owner
alone: that one is read whatever pane has the focus, through /clear and /resume and a link that broke,
and once it has ended the start has a null session. It must be this terminal's own, or one that a list
of every pane has under this terminal. Any other key, a guest's use of one included, resets
`not_found`, and one that is no key `invalid_argument`, as `session` itself does at an engine of before
it. An epoch is the session's, so `from` counts in either reading of it.

The page's DATs are one run of bytes the same way, each line an action of at most 256 KiB with
exactly these members. id is the page's own, 1 to 64 of `A-Z a-z 0-9 _ - . :`, with at least 64 random
bits: it is new each time and no other page's. epoch is that of the session it showed as the user
acted.

| `do` | Members | |
|---|---|---|
| send | id, epoch, text, files? | a message: it starts a turn, or goes into the one that runs |
| queue | id, epoch, text, files? | a message that waits for the end of the turn that runs, and has no outcome until then |
| interrupt | id, epoch | stops the turn that runs |
| decide | id, epoch, approval, allow, comment? | answers an open approval, with words for the agent when it is not allowed |
| decide | id, epoch, question, answers | answers an open question: answers has each of its questions, by its words, with one label or the person's own words, or for a question with multi as many as it has; for one with only, nothing but its labels, byte for byte and each once, else `invalid` |
| set | id, epoch, model or mode | changes the session's model or mode to one of those its last choices named |
| command | id, epoch, name, args? | runs one of the slash commands its last commands named, without the slash; args, at most 16 KiB, is handed to the agent's own command runner as data: Lem types nothing and runs no shell, and a command does with its args what it does when typed |
| push | id, endpoint, p256dh, auth, key | gives the machine a browser of the owner's to tell, by a push notification, that an agent waits or has finished, or that the machine's lock changed: the browser's own push subscription |
| unpush | id, endpoint | the machine forgets that browser |

push and unpush are the machine's and no session's: they have no epoch, and never reach an agent. They are
the owner's alone, on any terminal of the machine: anyone else's is `unsupported`, as is either on a
machine that sends no push. endpoint is the push service's address for the browser: https, the host
`web.push.apple.com` and no other, no port, user, query or fragment, at most 512 bytes; p256dh is the
browser's public key (an uncompressed P-256 point, base64url, 87 characters), auth its secret (16
bytes, 22 characters), and key the private key the page made for this subscription and subscribed
with (a P-256 scalar, 32 bytes, 43 characters; RFC 8292): else `invalid`. They go from the page to the
machine inside the connection and the control plane never has them, nor any part in what follows.
The machine keeps at most 8, on its own disk, readable by its user alone; it forgets one on unpush,
when the push service says it is gone, and after 90 days in which nothing was delivered to it. It
sends the notification itself: fixed words ("A session needs you", "A session finished", and those
for its lock, docs/protocol/lock.md) sealed to the browser (RFC 8291), under a token it signs with key.

files, only where can names `attach`, are 1 to 16 absolute paths of at most 4 KiB each, files the page
put on the machine first over the file stream; with files, text may be empty. Only the owner's
permit may name any, and each must be a regular file in the paste folder under a name Lem gave it,
or under the folder the terminal works in or the one that the agent of the session read works in,
reached through no link: else the outcome is
`invalid`, `unsupported` for anyone but the owner or a terminal that is gone, `failed` when the
terminal service does not say in time where the terminal works or that folder's name cannot be
typed, and nothing is sent. The check keeps guests from handing the agent files and keeps the
paths to what Lem wrote or those folders hold; it keeps nothing from the owner, whose
agent may read their files anyway. can names `attach` to the owner's page alone. The agent is
given the paths after the message's text, each one word as a shell reads it, as a terminal types a
file dropped on it; a path that would begin the message is quoted, as a message that begins with `/`
would be a command.

set and command are the terminal owner's alone too, and name what the session offered byte for byte:
anything else is `unsupported`. The only modes offered are `Build` and `Plan`, OpenCode's agents `build`
and `plan`, with whatever rules the person's settings or the repository's give them: choices' modes is
empty for any other coding agent, and never names another of OpenCode's agents. A
command that lets the agent do more without asking (`plan`, `sandbox`) is left out of commands and is
`unsupported`, with or without its slash, in any case, whatever its arguments.

decide is the terminal owner's alone: anyone else's is `unsupported`, and their start's can never names it. The
agent's own dialog in the terminal stays open beside it, and the first answer counts: an answer after
the other, or for a card that is not open, is `gone`.

Who may is asked anew for each. An action is done once or not at all, never again by itself, and has
one outcome: ok once the agent has taken it, or the code of why it was not done: `invalid`,
`unsupported` (not in can, or a message that begins with `/`), `gone` (that epoch is over, or no turn
runs), `busy` (32 wait already, or the agent takes none), `stopped` (the user stopped the agent in the
terminal, and it takes no message from elsewhere until one typed there starts a turn) or `failed`.
`unknown`, or a start that is not resumed or the stream's end before the outcome, leaves open whether it
was. Control
characters but tab and newline are left out of a text. A line that is no action, or an id given
before, resets `invalid_argument`.

### Sessions stream

Lists the machine's live agent sessions, those of all its terminals, for the owner's own permit to
type in any one of them, or from v15 for the owner's permit with act `sessions.list` on the machine.
The connection needs no terminal attached. Anyone else, a guest who may type included, and everyone
while the account has no agent view, is reset `not_found`. No `mode`.

A permit with act `sessions.list` opens this stream and no other, one at a time: any other type, or a
terminal's ID here, is reset `not_found`, and one beside an open stream `busy`. The engine takes at
most 16 such connections, of the 64 it has open or pending.

SYN `{"type":"sessions","resource":<trm_ id, or the machine's>,"v":1[,"panes"]}`, whichever the permit
names, no other member. `panes` is `focused`, as it is without it, or `every`: in a terminal
multiplexer Lem follows (herdr), the session of its focused pane alone or that of each pane. Any other
value resets `invalid_argument`, as `panes` itself does at an engine of before it, before any answer:
the page asks once more without it. The engine answers `{"v":1}`; its
DATs are then one run of bytes, JSON objects of at most 64 KiB each on a line of its own, and a DAT may
end anywhere in one. Each is the whole list and takes the place of the one before: the first comes at
once, another when it changed, at most two a second. The page sends nothing: a DAT resets
`invalid_argument`. A FIN means the terminal asked through has ended, not that there are no sessions;
asked through the machine, the list outlives every terminal.

`{"sessions":[{["session",]"terminal",["terminals",]"title","folder","state","since"}],"more"[,"agents"]}`

- `terminal` is the trm_ id of the terminal that shows the session, once in a list without `every`.
- `session` and `terminals` are there with `every` alone, which has each session once. `session` is its
  key: 16 hexadecimal digits the engine made at random for the agent's process, the same until that
  ends, whatever conversation it has, and new after the engine starts again. `terminals` are the 1 to 8
  terminals that show it, the one made first first, which is `terminal`: for a pane, those whose
  multiplexer has it, in focus or not. One that no terminal shows is not listed.
- `title` is what the agent calls the session, at most 120 bytes; until it has one, or where that
  cannot be told, the folder's own name.
- `folder` is the folder the session began in, at most 512 bytes: a longer one is its end, after `…`.
  It is to be shown, not opened: a control or format character in it is left out.
- `state` is `idle`, `working` or `blocked`, which waits for a person; `since` is when that began, by
  the machine's clock, or when the engine first heard of the session if that is later.
- At most 64 rows: `blocked` first, then `working`, then `idle`, the newest of each first. `more` says
  that there are others.
- `agents` are the coding agents on the machine that have Lem's plugin, by the names their sessions
  have: `claude-code`, `opencode`. Without it there is none, or the engine cannot say.

An engine without this stream resets it `not_found` before any answer, so `{"v":1}` and an empty list
is a machine with no sessions, and a reset in place of `{"v":1}` one that cannot say. Title and folder
are untrusted text, and may tell what a conversation is about: they are in this stream alone, in no
log or file of the engine's and nothing the control plane is sent, and neither is which agents there
are. Nothing the agent asked or said is in it. A title is the one the agent's plugin last sent, kept
in memory only. Where Claude Code's sent none the engine reads it, only while a page reads this
stream, from a file that Claude Code has for each process of its own; it runs nothing for them.

### Agent setup stream

Adds Lem's plugin to one of the user's coding agents on this machine, or removes it: its files in
Lem's own folder, and what makes the agent load them. For Claude Code that is two entries in its
`settings.json`, for another agent one link among its plugins. For the owner's own permit to type in
the terminal only, and only where its SYN reply said `"agent_setup":true`; anyone else, and everyone
while the account has no agent view, is reset `not_found`. No `mode`.

SYN `{"type":"agent-setup","resource":<trm_ id>[,"agent"],"do"[,"digest"]}`, no other member, one ask
a stream. `agent` is `claude-code`, as it is without it, or `opencode`; another resets
`invalid_argument`, as `agent` itself does at an engine of before it:

| `do` | `digest` | |
|---|---|---|
| `state` | none | what there is now |
| `plan-install`, `plan-remove` | none | the same, and exactly what would change; writes nothing |
| `install`, `remove` | the plan's | does what that plan said |

The engine answers an empty SYN, a JSON document as DATs, and a FIN:
`{"state"[,"why"][,"version"][,"claude"][,"agents"][,"plan"][,"error"]}`. The document is untrusted text
to the page.

- `state`, as it is after the ask: `no_claude`, `not_installed`, `installed`, `outdated` (the files
  are another engine's) or `broken`, with `why`: `settings` (they cannot be read, or name only half of
  it), `off` (switched off in Claude), `files` (not as Lem wrote them) or `record` (Lem does not know
  that it was agreed to). `version` is the agent's, when it can be told, and `claude` the same for
  Claude Code.
- Another agent's `state` is `no_agent` in place of `no_claude`, and its `why` is `folder` (its folder
  for plugins cannot be used), `old` (it is too old for the plugin, which does nothing), `files` or
  `record`; with `not_installed` it is the `error` that a `plan-install` would have.
- `agents`, with the answer to `state` for Claude Code: each agent found on the machine, as
  `{"agent","state"[,"why"][,"version"]}`.
- `plan`: `{"action","settings"[,"target"][,"creates"][,"deletes"],"changes","folder","files","digest"}`.
  `settings` is the file and `target` where it leads when it is a link; `creates` and `deletes` say the
  file itself comes or goes. Each of `changes` is `{"path":[key,key][,"old"][,"new"]}`, an absent
  member an entry that is not there. `folder` is the plugin's, with `files`, each
  `{"name","size","sha256"}`, written whole or removed. Nothing else of the settings is told.
  Another agent's is `{"action"[,"link"],"folder","files","digest"}`: `link` is made, and leads to
  `folder`, or is removed; without it a removal leaves what stands there, as it is not Lem's.
- `error`, when the ask was refused: `changed` (this is not what was last shown on this connection, or
  no longer what would change: ask for the plan and show it again), `busy`, `no_claude`, `old_claude`, `not_installed`, `settings_invalid` (not plain
  JSON, comments among it), `settings_unsafe` (not a regular file of this user's alone, or not
  writable), `conflict` (an entry of another `lem`, or something else in the link's place, is there), or
  `failed`. Another agent has `no_agent` and `old_agent`, and `unsafe`: its program is where other
  users can write, or its folder for plugins is a link or not this user's.

The digest covers the settings file's whole text and mode, the new text, and the plugin's files, or
the link, what stands in its place and the folders on the way to it, and the plugin's files:
when any of it is different at the `install` or `remove`, nothing is written. It is good for one
`install` or `remove`, whatever comes of it, on the connection that asked for the plan, and until
the engine is asked for another plan.

The plugin connects to Lem on `session.start` in an interactive Claude Code terminal session.
If Claude Code was running during installation, exit it and run `claude --continue` in the same
terminal. Reloading plugins alone does not start a session. An OpenCode that is running takes up a
link that is made, changed or removed at once.

`lem install` and `lem update` add the plugin to each agent on the machine that has none, by the same
plan, without this stream: running them is the yes, and they print what they changed. They do so
before the engine starts, and an install once the machine is enrolled.

An engine that starts replaces the plugin's files with its own where they and the record of the yes
are still there and the plugin is on in Claude, or its link is there. It adds the plugin as well to an
agent that has none, such as one that came since or that only the new version knows, and says so in
its log. It does both beside its work, which waits for neither.

None of them adds it where the user took the plugin out (here or with `lem plugin remove`), where it
was agreed to before, where Claude Code's version cannot be told, or once Lem was installed with
`--no-plugin`. `lem plugin add` adds it to one agent at the machine all the same.

Two things the engine does not see, and `installed` is said all the same: settings an organization
manages for Claude Code, which can block the marketplace or the plugin; and a `CLAUDE_CONFIG_DIR` or
`OPENCODE_CONFIG_DIR` set only in the user's shell, where the agent reads another folder than the one
the engine changes.

### Service stream

One TCP connection to a service of this machine, for another machine of the owner's under its access
(control v17). SYN exactly `{"type":"tcp","resource":<svc_ id>}`: with any other member, for another
service, or from anyone's browser, the owner's included, it is reset `not_found`. A service is named
and never addressed. The engine dials the loopback address and port the owner recorded, where the OS
user recorded with them listens at that moment. It answers `{}`, or resets the stream in fixed words:
`unavailable` where nothing listens, `foreign_listener` where another user does.

- DATs each way are the bytes as they are, and where one ends says nothing. `MORE` is refused.
- A FIN ends one of the two ways: the engine shuts its side of the socket for writing at the asking
  machine's, and sends its own once the service has.
- A reset, or the end of the connection, before the asking machine's FIN cuts the socket off (RST), so
  that the service never takes a part for the whole. A socket that breaks is a reset, never a FIN.
- What waits for a service that does not read is bounded in bytes, however small the pieces: by the
  stream's window, and for a service by 8 MiB from one machine and by 16 MiB from all the machines
  connected to it together. Past either the stream is reset `busy`.
- The owner's machines together hold at most 128 streams on one machine, and 32 MiB of what waits,
  which neither the owner's browsers nor a guest's share. Past the 32 MiB a stream is reset `busy`
  once more than 64 KiB wait on it, so that all 128 come to 40 MiB at most.
- One machine holds at most 64 of those streams and 16 MiB of what waits, over all services, so that it
  does not keep the others out. Past either a stream is reset `busy`.

### Open stream

What the programs in a terminal want opened: a program runs Lem's helper with a web address, as it
would the system's opener, and the owner is asked in their browser. For the owner's own permit to
type in the terminal only, and only where its SYN reply said `"open":true`; anyone else, a guest who
may type included, is reset `not_found`. No `mode`. A connection has one: a second ends the first.

SYN `{"type":"open","resource":<trm_ id>,"v":1}`, no other member. The engine answers `{"v":1}`; the
DATs each way are then one run of bytes, JSON objects each on a line of its own, and a DAT may end
anywhere in one.

| Direction | Line | |
|---|---|---|
| engine→frame | `{"id","url"}` | an ask: `id` is 32 hexadecimal digits, `url` the address as the program gave it; with `url` empty, ask `id` is withdrawn, and its question goes |
| engine→frame | `{"id","returned"}` | what became of the page's `return`: `true`, the program took it |
| frame→engine | `{"id","state"}` | `shown`, the question is there; `refused`, it will not be; `closed`, it is gone, whatever came of it |
| frame→engine | `{"id","return"}` | the address the sign-in of ask `id` ended on |

- A line of the frame's is at most 8448 bytes, its end included. One that is neither of these resets
  `invalid_argument`, and one about an ask that is over is ignored.
- The address is http or https with no user name or password and no control character, and with a host
  as a browser writes it itself but for capitals: a name in ASCII with no dot at its end, an IPv4
  address in four decimal parts or an IPv6 address in its short form. So of the machine's own the page
  is left `localhost`, names under it, `127.0.0.0/8`, `0.0.0.0` and `[::1]` to tell from others. At most
  8 KiB; frame and dashboard check it again. Vectors: `protocol/vectors/wire/open-ask.json`. One that
  carries a loopback address to return to in its query or fragment is not asked about, but for a
  sign-in as below.
- A sign-in that returns to the machine: an https address with one `redirect_uri` that is http, at
  `localhost`, `127.0.0.1` or `[::1]` with a port, and has no query. It is asked about only while that
  port is the helper's own process's or one's above it in the terminal, by the kernel's word. The
  person's browser ends on an address that is nothing on their device; they paste it into the
  question, and the page sends it as `return`. It is taken when it is the `redirect_uri`, as a browser
  writes it, so without port 80, with nothing but a query added. The engine then makes one GET of it,
  on the machine, to the same process at the same port, follows nothing, and says only whether the
  answer's status was below 400. Once an ask, and within the ask's ten minutes. Such an ask outlives
  its stream: on a new one of that terminal the page may still send its `return`, or `closed`, until
  those are over or another ask takes its place.
- The terminal is the one the helper, or else the nearest process above it, runs in, by the kernel's
  word and the terminal service's. Nothing a program prints makes an ask.
- One page is asked: the one, of the owner's attached to type, that was typed in last. When that page
  has no such stream, none is. Nor is one while a guest who may type is attached, and shortly after.
- The helper ends with 0 once the page says `shown`, and with 127, by which a program knows that there
  is no opener, when there is no page to ask, on `refused`, and after 2 seconds without an answer. An
  ask that no helper waits for any more and that has no answer is withdrawn. A page that knows nothing
  of that refuses it like any address that is none, which is ignored.
- A terminal has one ask open at a time, until `closed`, the stream's end or ten minutes: the same
  address again in that page counts as shown, and any other ask is refused. A terminal's asks are at
  most three at once and then one every 20 seconds, the machine's ten in ten minutes.
- Either address may hold a secret: it is in this stream alone, in no log or file of the engine's and
  nothing the control plane is sent.

### Terminal stream: a snapshot stream

An engine that keeps each terminal's screen and scrollback itself says `"snapshot":true` in its SYN
reply, beside `"copy"` and a view's `"cols","rows"`, and never `"scroll"` or `"history"`: the
frame goes by `snapshot` alone and ignores those two with it. What a stream is, its first SYN reply
says: a later one changes nothing. On such a stream the frame sends tag
0 (what the user types, pastes, and the mouse and focus reports a program asked for) and tag 4,
never tag 5 or 6, and a view sends nothing. It sends no answer to anything the output asks (device
attributes, status and cursor reports, mode and setting requests, version, colour and clipboard
queries): the engine answers those from its own terminal state, once, however many frames are
attached. That goes with the bytes: output of a snapshot stream is never answered, into whatever
stream is open when the frame's terminal reaches it, and tmux's output is answered only into the
stream it came on. Tags 0 to 4, 7 and 14 are as above.

Tag 14 is sent when the stream opens and again when the page's colours change; one of any other
length is dropped, a view's is dropped, and the engine passes on the latest no more often than four
times a second. The engine answers OSC 10, 11, 12 and 4 (colours 16 to 255 the standard cube and
greys) from the colours of the window in use, the attachment that typed last, or before any
typed the last to send them; a colour the program set itself wins; with none given, no colour
query is answered. It answers device attributes (`ESC[?62;22c`, `ESC[>1;0;0c`), status
(`ESC[0n`), the cursor (`ESC[r;cR`; `CSI ? 6 n` with the page, `ESC[?r;c;1R`), modes (DECRQM, their
real state) and settings (DECRQSS), and nothing else: not the terminal's name and version, the
kitty keyboard flags, capabilities, the unit id, the answerback, the colour scheme, the window,
the title, or the clipboard, ever. `CSI > u`, `CSI = u` and `CSI < u` change nothing: the frame
encodes keys the older way alone.

The engine also sends:

| Tag | Direction | Payload |
|---|---|---|
| 8 snapshot | engine→frame | op u8: 1 begin and 3 end, nothing more; 2 chunk, then 1 or more bytes of the snapshot's text; at most 32 KiB in all |
| 9 notice | engine→frame | count u8 (1..8), then count items: kind u8, length u8, then length bytes |

Tag 8. A snapshot is begin, chunks, end, with no other DAT of the stream between them (the frame
drops a tag 1 that comes there, and a chunk or an end with no begin). The chunks together are VT
text that draws the terminal on an empty one of the stream's size: the title (OSC 2) and the
program's last OSC 7501 root record when there are any, the primary screen with its scrollback,
then the alternate screen when it is showing, the modes and the cursor. It holds no OSC 52 and no
query. Chunks may be cut between any two bytes of the text, and every DAT of a snapshot, its begin
and end too, counts against the stream's window until the frame's terminal has parsed it. A snapshot
ends where no sequence is open: the frame ends one that is, at a snapshot's end and at the end of
every stream, so nothing of a snapshot carries into what follows it. The first DATs after the SYN reply are a snapshot; tag 1 after its end carries
the program's output from the byte the snapshot was cut at. The engine may send another snapshot at
any time (a frame that fell behind): at each begin the frame empties its terminal, scrollback,
program state and the colours a program set (OSC 4, 10, 11, 12) included, and draws nothing until
the end, or until the stream ends. On a view the engine sends tag 7 before a begin whose size
differs from the last it gave; on a control stream that follows, before its first begin too. Output
after a tag 7 is drawn at its size.

Tag 9. One notice is one line of a fixed height, shown for 5 seconds outside the terminal's grid
and under the frame's own bars, in the frame's own words, which are never cut: where the line is too
long a name is cut inside its box, and where that is not enough the frame says the notice without
names ("3 joined, 2 left"). An item of an
unknown kind or a wrong length makes the whole DAT no notice. A notice is told, nothing more: it
grants and withholds nothing, and kind 6 changes no rule of program copy, which the engine and the
dashboard enforce by their own messages. The next notice shows no sooner than 5 seconds after the
last one went; of those that arrive before then the frame keeps the latest and drops the others, so
an engine puts what belongs together in one notice.

| Kind | Item's bytes | Shown as |
|---|---|---|
| 1 | a name | name joined (can type) |
| 2 | a name | name joined (viewing) |
| 3 | a name | name now viewing |
| 4 | a name | name left |
| 5 | a name | name left (could type) |
| 6 | none | program copy paused |
| 7 | count u16, 1 or more | count more left |
| 8 | count u16, 1 or more | count more viewing |
| 9 | none | output held until a program finishes a long sequence |
| 10 | none | this terminal was lost |
| 11 | none | this window's size is not the terminal's |

Kinds 9 to 11 are about the terminal, not about who is there. 9 follows a snapshot sent alone: the
screen as it stood before a string the program has not ended, with no output until it has, and then
another snapshot. 10 is the last DAT of a stream whose terminal is gone (its holder ended, or its screen
failed). 11 says the terminal is not the size this frame asked for: the size was refused, or another
attachment that can type set its own; the engine asks for this frame's size again when it next sends
input or a resize, and then sends a snapshot. A stream that follows, which shows the terminal's size,
is sent it only for a size of its own the engine refused. A frame older than these kinds takes a notice that holds
one for no notice, as it does any unknown kind.

A name is 1 to 160 bytes of UTF-8 with no C0 control or DEL. The frame shows it as text, never as
markup, in a box of its own with no quotes: the box is what says where a name starts and ends. Of a
name the frame keeps letters (Unicode Lu, Ll, Lt, Lo, and the modifier letters that are ordinary
parts of names, such as the Japanese iteration and length marks and the Arabic tatweel; not the
spacing modifiers), decimal digits, at most 2 combining marks (Mn, Mc) after a letter or digit, the
space, and `- . _ @ +`. That keeps out markup, separators and the plainest lookalikes of quotes; it
does not claim that no kept letter draws like a quote, a bar or a parenthesis, which letters of
several scripts do. A name is cut to 40 characters, and shown as someone when no letter or digit is
left. Vectors: `protocol/vectors/wire/terminal-snapshot.json`, `terminal-notice.json`.

### Terminal stream: frames

A frame may ask for the screen as frames of its rows, ready to draw, in place of snapshots and
output: `"frames":{"v":[1],"from":{"epoch":E,"seq":N}}` in the SYN, the versions it reads and the
frame it holds (E its screen's epoch, 16 hexadecimal digits; `from` may be left out), which the
first frame may build on. An engine whose terminal service makes one of those versions says
`"frames":{"v":1}` in its reply, and the stream is then one of frames; otherwise it is as above.
Off unless both ask. The first frame comes whether or not anything changed.

| Tag | Direction | Payload |
|---|---|---|
| 10 frames | engine→frame | last u8 (1 on a frame's last piece), then a piece of a frame of the row stream (`protocol/vectors/rows-v1.json`); at most 32 KiB with its head |
| 11 frames ack | frame→engine | exactly 12 bytes: seq u64, the frame drawn; draw u16, how often the frame draws, in milliseconds; flags u8 (1: the frame's rows are not the screen's, send a whole frame) |
| 12 copy | engine→frame | flags u8 (1 on the last piece; 2 with no text, alone: the copy was too long to take and nothing was copied), then a piece of a program's copy (OSC 52): its text, UTF-8, at most 100 KiB in all (`protocol/vectors/wire/terminal-frames-copy.json`) |
| 13 bell | engine→frame | nothing |

A program's copy, or word that it was too long, goes only to the owner's frame that typed a moment ago, under the same rule,
limits and rate as on a stream of output: never to a view or a guest's, never at an attach or with
a whole frame, and no query is ever answered. It comes before the frame that shows the output it
came in. The frame asks before it puts the text on the clipboard as it does today. The bell goes
to every stream of frames, at most one in 200 ms, dropped rather than kept waiting, never at an
attach.

A frame builds on the frame before it, in order; several may be on their way, and other DATs of
the stream may come between the pieces of one. The engine sends one at once after the frame's
typing, one a draw otherwise, and holds back while what is unacked passes what the link took in
its last round trip. A view's stream passes no ack: the engine acks a view's frames as its
connection sends them. An ack of a frame not on its way is counted, and many end the stream; a
whole frame asked for is sent no more often than every two seconds.

On a stream of frames tag 6 carries history and find (`protocol/vectors/rows-history-v1.json`):
frame→engine an ask whole in one DAT, at most 278 bytes with its tag; engine→frame an answer in
pieces, each last u8 then bytes, as a frame's. Views send asks too: tag 6 is the one a view's
stream passes. A page is at most 256 rows and an answer of a find at most 512 hits.

## App discovery's answer

`app.discover` is an operation like every other: its list of the machine's listening ports, their
owners and process names comes back in the sealed reply's `discovery`, one `app_discovery` (Types),
validated after the reply opens. A title is text a local program chose: shown as text, never as
markup or a link. The engine keeps no answer.

## Sharing apps (control v4)

A user shares one app with another Lem user, role `app.user` ("Can use", action `app.open`), through
the same grants, invitations, confirm, revocation and expiry as terminals. The app sees a guest's
request exactly as the owner's: from loopback, with no header naming the guest.

**The version gate.** Engines at v2 and v3 accept an app grant without the controls below, so:

- The CP sends an app `share.grant` (grant or `repin`) and mints an app guest permit only on a
  session at v4 or later (`wire.EncodeOperationAt` refuses one below). Below it, confirming an app
  share is 409 `engine_outdated` (503 `unavailable` while the machine is offline) and the share stays
  `accepted`; a guest's `connection.create.request` for the app is the uniform `not_found`. When such a
  session authenticates, the CP revokes every active app share's grant of that machine before the
  session is routable, and reconciliation ends them `lost_on_machine`. Reconciliation with a session
  below v4 revokes every app grant the engine reports, whatever the CP holds.
- An engine at v4 or later refuses, on a session below it, an app `share.grant` (`scope`) and an app
  guest permit (`principal`), and ends the app guest leases admitted before the session changed.
- The deployment's own gate is `me.response` `app_sharing` (frames cross-site with the dashboard).
  It decides the routes, never the version. Off, app shares stay listed but give no access.

**`share.grant` on an app.** `not_after` at most 90 days after the operation; `display` is not
sent. With the grant the engine pins, for guests only, the program serving the app's port (a hash of
its executable path, working directory and arguments, never sent anywhere). Nothing listening, or a
program it cannot tell, refuses the grant `unavailable` and records nothing. A renewal keeps its pin.

**`repin`** (`args.repin: true`, app grants only) is the owner's Continue sharing. It must name a share
the engine holds with the same `grant_id`, grantee, resource, role and `not_after`, else
`invalid_argument` and nothing changes, so a repin never adds, renews or shortens a share. It pins the
program serving the port now and clears `held`. Only the owner's operation repins; `false` is not a
value.

**`held`** (`listener_changed`) is set while a guest's dial found the port served by another program than the
pinned one, or could not tell: guests fail closed. It clears when the pinned program serves again or
on a `repin`. A held grant stays active for the owner.

**App streams**, on an engine at v4:

- A guest's request while held: HTTP gets `502` with the plain-text body `app changed`; a WebSocket SYN is
  reset `{code: "unavailable", message: "app changed"}`.
- `CONNECT`, `TRACE` and `TRACK` are reset `invalid_argument` for everyone.
- Every request header named `Lem-*`, `X-Lem-*`, `Forwarded`, `X-Forwarded-*` or `X-Real-IP` (any
  case) is removed, whoever sent it.
- Upstream connections are pooled per app and per principal: a guest's request never rides one
  opened for anyone else.
- Guests' limits, inside the stream limits above: all guests of an app at most 96 of its 128 streams,
  so the owner keeps the rest; one guest at most 64 on one app; guests on one engine at most 256 of its
  512, and no new guest app stream while guests hold 32 MiB. Past one, the SYN is reset `busy`.

## Own tabs

A resource opens in its own browser tab under Lem's bar: a shell on a third label kind,
`t<core>.<suffix>[:port]`, framing the resource's unchanged `a` or `r` origin. Only the CP knows `t`
hosts (Host `^[art][a-z2-7]{20}\.<suffix>$`); frames and the engine never see one. Own tabs are on only
where the deployment enables them and its frames are cross-site with its dashboard (`me.response`
`own_tab`); elsewhere every route below is the uniform `not_found` and a `t` document the refusal page.

**Dashboard routes** (cookie, `Origin`, `Lem-User`): `POST /v1/tabs` mints a code, `POST /v1/tabs/copy`
lowers open tabs' program copy, `GET /v1/tabs/resolve/{label}` names a `t` label's resource.

**The `t` host** reads and sets no cookie; the shell keeps `run` in one of its own. A top-level `GET` or `HEAD` navigation (`Sec-Fetch-Dest:
document`, `Sec-Fetch-Mode: navigate`, no `Service-Worker`) on any path gets the shell; its files and
API are under `/__lem/tab/`; nothing else is served. Every API route requires `Sec-Fetch-Site:
same-origin` exactly (only the socket's upgrade may omit it), and `POST` and the upgrade an `Origin`
equal to the request's own `t` origin; there is no CORS.

| Route | Body | Answer | Requires |
|---|---|---|---|
| `POST /__lem/tab/nonce` | `tab.nonce.request` | `tab.nonce.response` | the caps |
| `POST /__lem/tab/session` | `tab.session.request` | `tab.token.response` | code, `o`, signature `session` |
| `POST /__lem/tab/token` | `tab.token.request` | `tab.token.response` | signature `token` |
| `GET /__lem/tab/me` | | `tab.me.response` | read token |
| `GET /__lem/tab/presence` | | `presence.response`, this resource only; `shares` in the owner's own tab only | read token |
| `POST /__lem/tab/connections` | `tab.connection.create.request` | `connection.create.response` | signature `connect` |
| `GET /__lem/tab/signaling` | the signaling channel | | signature `socket` (`tab.auth`) |
| `POST /__lem/tab/shares/{share_id}/revoke` | `tab.revoke.request` | 204 | the owner's tab session, signature `revoke` |

**Signatures.** Each open makes a non-exportable ECDSA P-256 key; `jkt` is its RFC 7638 thumbprint
(SHA-256, base64url). A signature is the 64-byte IEEE P1363 form (`r ‖ s`); DER and other lengths are
refused. The signed string is UTF-8, fields joined by LF with no trailing LF: `lem-tab/1 <purpose>`,
the `t` origin (from the request's Host), then:

| Purpose | Fields |
|---|---|
| `session` | `base64url(SHA-256(the code's 32 bytes))` |
| `token` | the nonce |
| `connect` | the nonce, `fp_b`, `transport`, and `replaces` when the body has it |
| `socket` | the nonce of the socket's `tab.challenge` |
| `revoke` | the nonce, `share_id` |

Every signed field is checked against its format before it is signed or verified, so no field can
hold LF.

A nonce is spent by any request that presents it, whether the signature verifies or not, and is good
60 s at its own host only. A `jwk` is taken only as `EC` `P-256`, on the curve, with no `d`. A code's
binding is `base64url(SHA-256(o ‖ jkt))`, `o` the open's 32 secret bytes, `jkt` the thumbprint's 32.

**Answers.** An unknown key is 404 `unknown_key` on the token route and the uniform `not_found` on
the others, as is a signature that does not verify; a spent, expired, forged or other host's nonce is
409 `conflict`; a missing or expired read token is 401 `unauthenticated`; past a cap, 429
`rate_limited`, `scope` `network` when the cap is the wider network's. A key a later open replaced gets
`tab.token.response` `rekeyed` on the token route and no power anywhere. The caps:

- 120 requests a minute per client address (IPv6 /64) and 600 per wider network (IPv4 /24, IPv6
  /48), over the nonce and signed routes, counting only requests past the fetch checks; an address at
  its cap is refused before its network is charged. Each table holds 100,000 keys; with the network
  table full, the networks it does not hold share 6,000 a minute.
- 600 live nonces per wider network.
- 240 reads a minute per tab session, 60 per read token.
- 20 codes per user at once; 4 live read tokens per tab session (another ends the oldest); 64 tab
  sessions per sign-in (a 65th ends the least recently used, `replaced`).

Every 429 of the tab API, and the socket's 503, carries `Retry-After`.

**The tab's signaling socket.** The CP sends `tab.challenge`; the shell answers `tab.auth` within 5 s.
The socket then carries the signaling connection messages and heartbeat for its own tab session's
connections under its key, and `tab.copy`; never `operation.result`. It closes 4000 when a later open
re-keyed the tab session or the CP restarts, 4001 when the tab session ended, 4002 for no or a bad
`tab.auth`, past 8 sockets of one tab session or 64 of one sign-in's, or a contract violation.
Before the upgrade: 404 `not_found` without own tabs, 403 `forbidden_origin` for another `Origin` or
`Sec-Fetch-Site`, 429 past the caps or while 4 sockets of the address (16 of its network) await
`tab.auth`, and 503 `unavailable` while 4,096 in all do.

**The run.** The key is in the browser's storage and outlasts the browser closing, which the session
cookie of a short session does not. So the shell draws `run`, 16 random bytes, once in a run of the
browser, keeps it in a cookie of its own without an end, and sends it with the exchange, every signed
request and `tab.auth`. The CP keeps the exchange's, hashed, and while the session is a short one
answers any other, or none, as a tab session that is `signed_out`. In a long session it does not look.

**Endings.** A tab session ends with its sign-in (`signed_out`, or `expired`), its share (`share_ended`), its machine
(`gone`) or a 65th tab session (`replaced`); a sign-out turns the sign-in's `replaced` and `gone` rows into `signed_out`.
Ending one revokes its read tokens and connections and closes its sockets at once. Ended rows are kept
30 days, so a tab loaded later learns why.

## Frames

Every `message` event is taken only from the expected window and origin, with no ports transferred,
and then checked against the schema (`acceptFrameEvent` in `lem-wire.js`).
