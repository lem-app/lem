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
| [control](#control) | 29 | 256 KiB | `v: 1` in every message |
| [signaling](#signaling) | 19 | 96 KiB | `v: 1` in every message |
| [http](#http) | 65 | 256 KiB | `/v1/` in the path |
| [frame](#frame) | 43 | 80 KiB | `v: 1` in every message |
| [operation](#operation) | 9 | 8188 B | the carrying channel's |
| **total** | **165** | | |

## control

Engine ↔ control plane control channel. WSS /v1/engine/control; the engine dials with full TLS validation. Cap: 256 KiB per message.

Envelope: `type` (the message name), `v` integer 1..10, `id` `ulid`, beside the message's own members.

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
| `inventory.snapshot` | engine→cp | after hello and whenever the reconciler sees a change (debounced 1 s); replaces the CP's view, never deletes. From v2 (sharing): grants is the engine's share list, the authority for who may connect (absent: none); attached_by is who is attached to each terminal now and how, the owner included (presence; absent: no one). It is a top-level list, not a member of each terminal item, because a list of objects there would nest five levels deep. From v4 (sharing apps): a grant's held is listener_changed while a program other than the one pinned for guests serves the app's port, so the engine refuses the guests' requests (the owner's are untouched); absent, the grant is not held. An attached_by entry may name an app, with mode use: one per connection that has had a stream to the app admitted, the owner's included, until its lease ends (not one per request) | `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `grants?` array of {id: `share_id`, resource: `resource_id`, grantee: `share_grantee`, role: `share_role`, not_after: `unix_ms`, held?: `"listener_changed"`, from v4} (0..256), from v2; `attached_by?` array of one of {resource: `terminal_id`, sub: `str16`, mode: `"control"` \| `"view"`} \| {resource: `app_id`, sub: `str16`, mode: `"use"`}, from v4 (0..1024), from v2 | — |
| `inventory.ack` | cp→engine | after a snapshot is stored; carries seq and nothing else | `seq` `u53` | — |
| `operation.request` | cp→engine | a browser on the machine's roster asked for an operation; request is the sealed bytes the browser sent, which the CP hashed into the permit's rqh (act machine.operate, res the machine) and cannot read. dk names the browser's signing key (SHA-256 of its uncompressed P-256 key), dp is its ECDSA P-256 signature, r ‖ s, over M_op = lem-op-device-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ the request hash ‖ dk ‖ u32 rs ‖ rh ‖ u64 ctr; rs and rh are the roster head it signed under, rc as in connection.answer, and ctr its counter for this machine. The engine takes it only when the permit holds, dk is on its roster at rh, dp verifies, and it never took ctr from dk before (it keeps the highest and the 64 below it on disk, so no restart gives one back); then it opens the request and runs what it says. Without the five it runs nothing: a request with none of them can only be the CP's own (share.grant, request then the document in the clear), refused in the clear. The engine also refuses a request of any size but the sealed one. Before v9 the CP sends none | `request` string base64url 2..21846 B; `permit` `permit`; `dk?` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v9; `dp?` string `^[A-Za-z0-9_-]{85}[AQgw]$`, from v9; `rs?` integer 0..4294967295, from v9; `rh?` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v9; `ctr?` integer 1..2^53−1, from v9; `rc?` array of `roster_entry` (1..32), from v9 | — |
| `operation.result` | engine→cp | the one answer to an operation.request: request_id echoes its envelope id. A request a browser proved is answered sealed: sealed is the reply under the machine's secret and sig the machine's signature over it and the request, so the CP relays bytes it can neither read nor make; a refusal once its counter is taken is sealed too, and so is the answer to a proof whose counter is below the machine's window (counter_behind, with ctr_max), which takes no counter and runs nothing. Anything refused before that, busy included, is answered in the clear with state failed and error not_found, signed by nobody: the CP relays it to no browser, which keeps waiting for a signed answer. A request with no proof at all, which only the CP itself can have sent (share.grant), is answered in the clear: state failed and error not_found, the CP's own request refused. reason, the audit code of a request refused before it was opened (the permit, the proof or the counter), is never relayed | `request_id` `ulid`; `reason?` `audit_reason`; and exactly one of {`sealed` `sealed`; `sig` `reply_sig`} \| {`key?` `str16`; `op_id?` `op_id`; `state` `op_state`; `target?` `target`; `error?` `op_error`} | — |
| `secret.request`, from v9 | cp→engine | a browser on the machine's roster asks for the machine's secret, K_m, under the same permit as an operation (act machine.operate on the machine; its rqh is SHA-256(lem-secret-request-v1 ‖ 0x00 ‖ epk)). dp is the browser's P-256 signature over lem-secret-request-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ epk ‖ dk ‖ u32 rs ‖ rh ‖ u64 ctr, and the machine takes ctr from the same counter as operations. Only then does it answer with K_m sealed to epk | `epk` `secret_epk`; `permit` `permit`; `dk` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `dp` string `^[A-Za-z0-9_-]{85}[AQgw]$`; `rs` integer 0..4294967295; `rh` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `ctr` integer 1..2^53−1; `rc?` array of `roster_entry` (1..32) | — |
| `secret.result`, from v9 | engine→cp | the one answer to a secret.request: sealed is K_m sealed to its epk, epoch which of the machine's secrets it is, and sig the machine's Ed25519 signature over lem-secret-reply-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ u32 epoch ‖ epk ‖ dk ‖ u64 ctr ‖ SHA-256(sealed). A request the machine refused is answered with reason alone, which the CP keeps for its audit and relays to no browser. A proof whose counter is below the machine's window for that browser is answered with ctr_max, the machine's count, and sig over lem-secret-behind-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ epk ‖ dk ‖ u64 ctr ‖ u64 ctr_max: no counter is taken and no secret given | `request_id` `ulid`; and exactly one of {`sealed` `secret_sealed`; `epoch` integer 1..4294967295; `sig` `reply_sig`} \| {`ctr_max` integer 1..2^53−1; `sig` `reply_sig`} \| {`reason` `audit_reason`} | — |
| `policy.revoke` | cp→engine | a revocation event; epoch only ever raises policy_epoch_max. From v2 (sharing): grants are shares the engine deletes, keeping each ID as a tombstone for 180 s of CP time so it is never added again, and closing every connection admitted under them (stop sharing, leave, block, account disabled, reconciliation) | `epoch` `u53`; `permit_ids` array of `id16` (0..1000); `grants?` array of `share_id` (0..1000), from v2 | — |
| `agent_view`, from v7 | cp→engine | once per session, right after hello_ack and before the session is routable: whether the agent view is on for the account that owns the machine, false also when the CP could not read it. The engine starts off, holds the last value in memory while it has no session, and is off on a session below v7. It admits nobody: who may open what stays the permit's | `on` boolean | — |
| `lease.extend` | cp→engine | every 120 s while the connection's own user, session and opening signaling socket are valid | `cid` `id16` | — |
| `connection.request` | cp→engine | a browser opened a connection (signaling connection.open); the only connection entry. From v10 rc is the account's roster as its browsers last stored it with the control plane, from a checkpoint or the first entry: before it judges the request the host takes the entries that follow its own head, each the very next entry and signed by a browser on the roster before it, so a browser removed there is refused at once. The control plane makes none of them; it can only send an older roster, which changes nothing | `cid` `id16`; `permit` `permit`; `transport?` `transport`; `ice_servers` `ice_servers`; `rc?` array of `roster_entry` (1..64), from v10 | 192 KiB |
| `connection.offer` | engine→cp | after the host's permit checks pass, which need a pinned roster: a machine nobody approved in its terminal (lem approve) refuses every connection.request with reason device; hp is Ed25519(M_host). From v5, once more per restart (connection.restart), with the same fp_H. From v8 the first offer carries rc, the whole roster the machine holds, first entry first: a browser whose own roster it extends takes the longer one, so browsers learn of each other through the machines they share, and the browser knows which entries the machine lacks. From v8 every offer carries rs and rh, the sequence and hash of the roster head the machine holds as it sends it, and hp covers them (M_host ends u32 rs ‖ rh[32]); a first offer's rc ends at exactly that head, so the relay can neither put another validly signed chain in its place nor drop entries from it unseen | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64`; `rs?` integer 0..4294967295, from v8; `rh?` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v8; `rc?` array of `roster_entry` (1..64), from v8 | — |
| `connection.answer` | cp→engine | the browser's answer, relayed; once per offer. From v8 it carries the device proof, as the browser sent it: dk names the browser's signing key (SHA-256 of the uncompressed P-256 key), dp is its ECDSA P-256 signature, r ‖ s, over M_dev, and rs and rh are the sequence and hash of the roster head the browser signed under. The host builds M_dev from its own values (the permit it verified, its own certificate, the permit's cnf, the roster head it pinned) and takes the answer only when dk is on that roster at that head and dp verifies; an answer without all four, on any session, ends the connection, and so does one after a restart that does not prove again with the same dk. The CP relays the four unchanged and can make none of them. rc, when the browser's roster is longer than the one the offer showed, is the entries the machine lacks, in order: the host takes them only when each is the very next entry of its own roster (the same root, the next sequence, the hash of the entry before, signed by a browser already on it) and they end at exactly rs and rh; it then keeps the longer roster and never goes back. A browser behind the machine (a lower rs) is admitted when it is still on the machine's roster and rh is what that roster was at rs; a verified proof under any other head is a roster fork, which the machine refuses and records for its terminal. dg, from a resource's own tab, which runs at another origin and cannot reach the browser's key: base64url of sig[64] ‖ u64 not_after_ms ‖ the tab's uncompressed P-256 key[65] ‖ o[32] ‖ str16 t_origin. dp is then by the tab's key over the same M_dev, and sig is the ECDSA P-256 signature of the browser dk names over M_dg (lem-device-delegate-v1: the control plane's origin, t_origin, SHA-256(o ‖ the RFC 7638 thumbprint of the tab's key), the machine, the resource, not_after_ms, dk, rs, rh). The host builds M_dg from its own values and the permit's resource, so a delegation opens that one resource on that one machine and nothing else, for as long as dk is on the machine's roster; not_after_ms 0 is no end of its own | `cid` `id16`; `sdp` `sdp`; `rc?` array of `roster_entry` (1..64), from v8; `dk?` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v8; `dp?` string `^[A-Za-z0-9_-]{85}[AQgw]$`, from v8; `rs?` integer 0..4294967295, from v8; `rh?` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`, from v8; `dg?` string `^[A-Za-z0-9_-]{228,568}$`, from v8 | — |
| `connection.ice` | both | trickled candidates, relayed; at most 100 per cid in each direction, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — |
| `connection.error` | engine→cp | the host refused connection.request or closed during the handshake; reason is for the CP's audit and is never relayed | `cid` `id16`; `code` `"rejected"`; `reason` `audit_reason` | — |
| `connection.established` | engine→cp | after the post-DTLS certificate check passes. After a restart (v5), only once the certificate is still cnf, a relay-only connection's pair is still relayed, and a stream-0 session.ping has had its session.pong: never on ICE alone | `cid` `id16` | — |
| `connection.closed` | engine→cp | the host ended an established connection (lease end, revocation, peer close) | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"` | — |
| `connection.restart`, from v5 | cp→engine | an ICE restart of an established connection: the browser asked for it (signaling connection.restart) and the CP re-checked the connection's authorisation and re-homed it to the asking socket; ice_servers are fresh, minted for the restart and charged as a new connection's, as the host gets them on connection.request (the STUN entries alone unless the connection is relay only). The engine restarts only a connection it holds established, whose lease grants now, with no restart in flight and none in the last 5 s; it keeps the connection's certificate and ICE transport policy, sends a new connection.offer with the same fp_H and a fresh hp, and takes one connection.answer whose fp_B is cnf. A restart it refuses ends the connection | `cid` `id16`; `ice_servers` `ice_servers` | 16 KiB |
| `connection.disconnected`, from v5 | engine→cp | an established connection's ICE went disconnected on the host, at most once per connection in 5 s and never during a restart: the browser's word to ask for a restart (trigger c). It ends nothing and grants nothing | `cid` `id16` | — |
| `disconnect` | both | before closing the socket with the same code | `code` `4000` \| `4001` \| `4002` \| `4003` \| `4009` \| `4010`; `reason` string `^[\x20-\x7e]{0,123}$` | — |
| `roster.deliver`, from v10 | cp→engine | an owner's browser asked for its roster to reach this machine (signaling roster.deliver), as after it removed a browser: rc is the account's roster as its browsers last stored it, from a checkpoint or the first entry. The host takes the entries that follow its own head exactly as for connection.request rc, ending a removed browser's connections and its tabs' at once, and answers roster.ack whatever it took. The control plane makes no entry; it can only send an older roster, or none, and the browser then sees no acknowledgement of the removal | `rc` `roster_chain` | 192 KiB |
| `roster.ack`, from v10 | engine→cp | the roster head this machine holds, signed by its key: answering roster.deliver, after it took a longer roster any other way, and once a session is routable. sig is Ed25519 over M_ack = "lem-roster-ack-v1" ‖ 0x00 ‖ str16 machine_id ‖ u32 kv ‖ u32 pn ‖ root ‖ u32 rs ‖ rh, root the roster's own and pn how often lem approve replaced the machine's roster (0 until then). The control plane stores the latest and relays it to the owner's browsers, which verify it against the machine key they pinned; it can withhold one but forge none, and a machine's head only moves forward, so an old one proves only an older head | `rs` integer 0..4294967295; `rh` `b64_32`; `kv` `key_version`; `pn` integer 0..4294967295; `sig` `b64_64` | — |

## signaling

Browser (dashboard) ↔ control plane signaling channel. WSS on cp_origin, cookie-authenticated, Origin must be the dashboard origin. Cap: 96 KiB per message.

Envelope: `type` (the message name), `v` `1`, `id` `ulid`, beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `connection.open` | browser→cp | after POST /v1/connections returned cid; the CP then sends connection.request to the host. A guest connection (one under a share, terminal or app) is sent only to the engine session its permit was minted for: if the machine's engine reconnected between the create and the open, the open is rejected (connection.error, code rejected) and its permit revoked, and the client creates a new connection, with a fresh permit, to retry | `cid` `id16` | — |
| `connection.offer` | cp→browser | the host's offer, routed only to the session that owns cid; rs, rh and rc, the roster head hp covers and the roster the machine holds, are relayed as the host sent them. The browser takes no offer without rs and rh | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64`; `rs?` integer 0..4294967295; `rh?` `b64_32`; `rc?` `roster_chain` | — |
| `connection.answer` | browser→cp | after the browser verified HP against the machine key it pinned and the frame answered with fp_B: the answer and the browser's device proof over M_dev (dk, dp, and the roster head it signed under, rs and rh), which the CP relays to the host unchanged. A restart's answer is proven again. rc is the roster entries the machine lacks, when the browser's roster is longer than the offer's. dg is sent by a resource's own tab in place of a proof by the browser's key: the delegation the dashboard signed for that tab's key when it opened the tab, relayed unchanged | `cid` `id16`; `sdp` `sdp`; `dk` `b64_32`; `dp` `b64_64`; `rs` integer 0..4294967295; `rh` `b64_32`; `rc?` `roster_chain`; `dg?` `delegation` | — |
| `connection.ice` | both | trickled candidates; at most 100 per cid | `cid` `id16`; `candidate` `candidate` | — |
| `connection.error` | cp→browser | the host refused or the CP could not route; uniform, no reason | `cid` `id16`; `code` `"rejected"` | — |
| `connection.established` | cp→browser | the host reported the connection established | `cid` `id16` | — |
| `connection.closed` | cp→browser | the host ended the connection; a reconnect is the dashboard's decision (3 per resource per 5 min) | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"` | — |
| `connection.client_error` | browser→cp | the browser aborted: host identity check failed, or the answer's fingerprint was not fp_B | `cid` `id16`; `code` `"host_identity_check_failed"` \| `"answer_fingerprint_mismatch"` | — |
| `connection.restart` | browser→cp | the dashboard asks for an ICE restart of an established connection it opened: its signaling socket reopened, the browser came online, or the host said the connection's ICE went disconnected. The CP takes the connection back on this socket only for the same user, sign-in session and tab session and key (none for the dashboard's), established, within its lease, with no restart in flight and none in the last 5 s, on an engine session at version 5, and only after every check of the lease's extension passes again; then it answers connection.restarting and sends the host connection.restart. Anything else gets the uniform connection.error, the same for an unknown cid; a connection that is no longer allowed is also revoked | `cid` `id16` | — |
| `connection.restarting` | cp→browser | the CP accepted connection.restart: the fresh ICE servers for the restart (minted and charged as a new connection's; STUN only, as for a new connection, when the relay allowance is used up or unavailable and the connection is not relay only). The host's new connection.offer follows, then the same answer, ICE and established as on the first round, each at most as often | `cid` `id16`; `ice_servers` `ice_servers` | — |
| `connection.disconnected` | cp→browser | the host said an established connection's ICE went disconnected (control connection.disconnected), relayed only to the socket that holds the connection, at most once per connection in 5 s. A hint for the dashboard to ask for a restart; it ends nothing | `cid` `id16` | — |
| `operation.result` | cp→browser | the engine's operation.result, relayed to the session that requested the operation and to no other, under the key that request named. The browser opens it only when sig verifies under the machine key it pinned, for a request it sent | `machine_id` `str16`; `key` `str16`; `sealed` `sealed`; `sig` `reply_sig` | — |
| `secret.result` | cp→browser | the engine's answer to a secret.request, relayed to the session that asked as it came; the browser takes it only when sig verifies under the machine key it pinned and the epk it asked with; ctr_max in place of sealed and epoch: its counter was behind, and it counts past ctr_max from then on | `machine_id` `str16`; `key` `str16`; `sig` `reply_sig`; and exactly one of {`sealed` `secret_sealed`; `epoch` integer 1..4294967295} \| {`ctr_max` integer 1..2^53−1} | — |
| `heartbeat` | both | keepalive | `ts` `unix_ms` | — |
| `tab.challenge` | cp→browser | the CP's first frame on a tab's signaling socket (GET /__lem/tab/signaling on a t host), before anything else is sent or taken: a nonce for this socket only, valid 60 s, accepted on this socket and nowhere else | `nonce` `tab_nonce` | — |
| `tab.auth` | browser→cp | the shell's answer to tab.challenge, within 5 s, else the socket is closed 4002 and nothing was sent on it: jkt names the tab session's current key and sig is that key's signature over "lem-tab/1 socket" LF <the t origin> LF <the challenge's nonce>. Anything else first, a key the tab session does not hold now, or a bad signature closes the socket (4002; 4001 when the tab session has ended). From then on the socket carries the signaling channel's connection messages and heartbeat for connections made under this tab session with this key only, and tab.copy; its authority is fixed here and no later message adds to it | `jkt` `b64_32`; `sig` `tab_sig` | — |
| `tab.copy` | cp→browser | the owner lowered program copy for the machine in the dashboard (tab.copy.request): this tab session's copy mode is now copy, never higher than it was. The shell passes it to its terminal frame as the dashboard's copy message does | `copy` `"off"` \| `"ask"` | — |
| `roster.deliver` | browser→cp | a browser of the owner asks for the stored roster to reach one of its machines, as after it removed a browser and for each machine that has not acknowledged the removal: the CP sends that machine roster.deliver with the roster stored for the account (PUT /v1/roster), if the machine is the session user's and online on a session at v10; otherwise nothing, and no answer. At most 60 a minute per user; none from a tab's socket | `machine_id` `str16` | — |
| `roster.ack` | cp→browser | a machine's signed roster head (control roster.ack), relayed as the engine sent it to every signaling socket of the machine's owner. The browser verifies sig against the machine key it pinned for machine_id and kv, over its own roster's root, and drops one whose pn is below one it already took; a removal is confirmed on that machine when rs is at or after the removal and rh is the hash the browser's own roster has at rs | `machine_id` `str16`; `rs` integer 0..4294967295; `rh` `b64_32`; `kv` `key_version`; `pn` integer 0..4294967295; `sig` `b64_64` | — |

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
| `link.open.request` | browser→cp | `POST /v1/links (answers 204; 429 limit_reached)`. a browser that holds a roster shows a link token and opens its meeting point: rid is the token's public half, 16 random bytes; the other half is a secret the CP never sees. The CP keeps rid for the session's user for 10 minutes and relays, for that rid, one first message from whatever holds the token and one reply from this user's sessions; it keeps both in memory only. Everything in either message is authenticated or sealed with keys derived from the secret, so the CP can drop or delay them and nothing else. At most 4 open at once per user. enrol: the token is for a machine not enrolled yet, in an install line (POST /v1/links needs a recent sign-in then, 401 reauth_required): the machine's enrollment is filed under this user | `rid` `id16`; `enrol?` `true` | 256 B |
| `link.hello.request` | engine→cp | `POST /v1/link/hello (answers 204; 404 not_found; 409 conflict); a browser: POST /v1/links/{rid}/hello (the same answers), with its session, which must be the user's who opened rid`. lem approve on a machine, given a token: the machine's first message; or a browser being added to an account's roster, given the link another of the account's browsers shows (kind browser: keys is its signing key and its box key, 65 bytes each, the box key all zero while it has none; sealed holds its name for itself). No credential: rid is one a browser opened (else the uniform not_found), and only the first hello for it is kept (a second is 409 conflict). keys is the machine's key, id and key version (E ‖ str16 machine_id ‖ u32 key_version); mac authenticates kind, keys and sealed under the token's secret; sealed holds the machine's own name for itself | `rid` `id16`; `kind` `"machine"` \| `"browser"`; `keys` string base64url 52..392 B; `mac` `b64_32`; `sealed` string base64url 38..512 B | 2 KiB |
| `link.hello.response` | cp→browser | `GET /v1/links/{rid} → 200 (204 while no hello has come; 404 not_found)`. the browser that opened rid asks for the first message; only the user who opened it gets it, anyone else the uniform not_found. A machine that showed its own link (enrollment.start.request, shown) opened rid itself: any signed-in user who has the link gets its first message until one of them claims rid (link.claim.request), and then only that user. The browser checks mac with the token's secret before it reads anything else, and pins the machine's key from keys, never from anything the CP says of a machine | `kind` `"machine"` \| `"browser"`; `keys` string base64url 51..392 B; `mac` `b64_32`; `sealed` string base64url 38..512 B | — |
| `link.claim.request` | browser→cp | `POST /v1/links/{rid}/claim → 200 link.claim.response (401 reauth_required without a recent sign-in; 404 not_found; 409 conflict: another account claimed it, or the machine is enrolled)`. a browser checked a machine's first message and adds it: the CP files the machine's enrollment under this user in tenant_id, named alias, and fixes its machine id. For a line the user's own browser made, rid is already theirs; for a link a machine showed, the first claim takes it. The browser then names the id, key version, owner and tenant in its sealed reply, and the machine confirms exactly those | `tenant_id` `str16`; `alias` `label` | 512 B |
| `link.claim.response` | cp→browser | `200`. the machine id and key version the machine is to take; alias is the name the CP gave it: alias, or when another machine of the account has that name, alias with a number | `machine_id` `str16`; `key_version` `key_version`; `alias` `label` | — |
| `link.reply.request` | browser→cp | `POST /v1/links/{rid}/reply (answers 204; 404 not_found; 409 conflict)`. the browser's reply to a hello it verified, once: mac authenticates the hello's keys, the roster's root and head, the browser's own key name and sealed; sealed holds the browser's name for itself, its key name and the roster; to a browser, the roster has that browser added and sealed also holds the machines to trust, each with the key and name its own ceremony gave, and the origin suffix the replying browser pinned. 409 conflict before a hello or after a reply | `mac` `b64_32`; `sealed` string base64url 38..65536 B | 70000 B |
| `link.reply.poll.request` | engine→cp | `POST /v1/link/reply → 200 link.reply.response (400 authorization_pending; 404 not_found); a browser asks with GET /v1/links/{rid}/reply → 200 link.reply.response (204 while there is none; 404 not_found), with its session`. the machine asks for the reply to its hello, once a second; no credential. The reply is given once, and rid is forgotten with it | `rid` `id16` | 256 B |
| `link.reply.response` | cp→engine | `200`. the browser's reply, as it sent it. The machine opens sealed and checks mac with the token's secret; what its terminal then shows of the browser, and the roster it pins, come from this message alone | `mac` `b64_32`; `sealed` string base64url 38..65536 B | — |
| `connection.create.request` | browser→cp | `POST /v1/connections → 201 connection.create.response (403 user_mismatch)`. the top page decided to connect to one resource (never on a frame message). user_id names the user the page was built for, the one its resource origins are labelled with: anyone but the session's user is refused (403 user_mismatch) before the machine is looked up, and no permit, TURN credential or connection is made, so a page left open as one user never frames another's resource after the browser's session changed. share_id is present exactly when the user connects to another user's terminal or app shared with them (Shared with me): the CP mints a guest permit naming that share (grt) only if the share is active and unexpired, the session's user is its grantee, and machine_id and resource are the share's; anything else, an owner naming a share among it, is the uniform not_found. A guest permit for an app (app.open) is minted only while the machine's engine session negotiated v4 and the deployment has app sharing on (me.response app_sharing); otherwise the request is the uniform not_found. Without share_id the request is the owner's, as before, and a share never authorises it. replaces is the cid of an attempt the page gave up before it connected (the fallback to the relay, a reconnect): the CP forgets that connection and revokes its permit on the engine before anything is counted, only when it is the same user's, the same session's, made the same way (on the dashboard, or under the same tab session and key), to the same machine, resource and share, and never established; otherwise replaces is ignored without a word and the request is decided as if it named nothing | `user_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `fp_b` `b64_32`; `transport` `transport`; `share_id?` `share_id`; `replaces?` `id16` | 4 KiB |
| `connection.create.response` | cp→browser | `201`. the permit was minted. It names no machine key: the browser checks the host's offer against the key it pinned at the link ceremony, never one the CP sends. relay is present when ice_servers holds no relay for the user: exhausted, the user's monthly relay allowance of the connection's pool is used up (own for a connection to the user's own machine, shared for one with share_id; the other pool is unaffected); unavailable, the relay meter is not reporting and no one relays. A relay-only request gets the problem relay_exhausted or unavailable instead. mode is present exactly on a guest connection to a terminal (a request with share_id): the stream mode the frame must open the terminal in, view under Can view (terminal.view), control under Can type (terminal.attach); the engine refuses any other. A guest connection to an app (Can use, app.open) carries no mode, as the owner's does not | `cid` `id16`; `permit` `permit`; `ice_servers` `ice_servers`; `relay?` `"exhausted"` \| `"unavailable"`; `mode?` `"control"` \| `"view"` | — |
| `relay.usage.response` | cp→browser | `GET /v1/relay/usage → 200 (404 not_found when the deployment sets no allowance, or both of the user's allowances are unlimited)`. the signed-in user's relayed bytes this UTC month, in and out at both ends, and the monthly allowance, for each of the user's two relay pools whose allowance is not unlimited: own, connections to the user's own machines; shared, every connection through a share, to what others shared with the user (a pool apart, so a shared app cannot spend what the user's own machines need); and when the month resets (the next UTC month's start). A pool with an unlimited allowance is absent; at least one is present (both unlimited is the 404). The shape before the two pools ({used, allowance, resets_at}) is refused, so a dashboard and a control plane of different releases show no usage rather than a wrong one | `resets_at` `unix_ms`; and exactly one of {`own` {used: `u53`, allowance: `u53`}; `shared?` {used: `u53`, allowance: `u53`}} \| {`shared` {used: `u53`, allowance: `u53`}} | — |
| `operation.create.request` | browser→cp | `POST /v1/operations (answers 202 with operation.create.response; 409 page_outdated without the proof)`. a browser on the machine's roster asks for an operation. key routes the answer back; the CP relays request and the proof as they are. dk names the browser's signing key (SHA-256 of its uncompressed P-256 key), dp is its ECDSA P-256 signature, r ‖ s, over M_op = lem-op-device-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ the request hash ‖ dk ‖ u32 rs ‖ rh ‖ u64 ctr; rs and rh are the roster head it signed under, rc as in connection.answer, and ctr its counter for this machine. | `machine_id` `str16`; `key` `str16`; `request` `sealed_op`; `dk` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `dp` string `^[A-Za-z0-9_-]{85}[AQgw]$`; `rs` integer 0..4294967295; `rh` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `ctr` `op_counter`; `rc?` array of `roster_entry` (1..32) | 96 KiB |
| `operation.create.response` | cp→browser | `202`. the request was relayed; results arrive as signaling operation.result | `key` `str16` | — |
| `secret.create.request` | browser→cp | `POST /v1/secrets (answers 202 with secret.create.response)`. a browser on the machine's roster that holds no secret for it, or one it suspects is replaced, asks the machine for it: see the control channel's secret.request | `machine_id` `str16`; `key` `str16`; `epk` `secret_epk`; `dk` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `dp` string `^[A-Za-z0-9_-]{85}[AQgw]$`; `rs` integer 0..4294967295; `rh` string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`; `ctr` `op_counter`; `rc?` array of `roster_entry` (1..32) | 96 KiB |
| `secret.create.response` | cp→browser | `202`. the request was relayed; the answer comes on signaling as secret.result under key | `key` `str16` | — |
| `machine.list.response` | cp→browser | `GET /v1/machines → 200`. the dashboard's machine list. engine_version is that of the machine's most recent hello, kept across restarts so an offline machine shows it too, absent before one (and after a re-key until the new key's engine says hello): display text only, compared with me.response's latest_engine_version and never acted on: the engine decides what it installs (machine.update) | `machines` array of {machine_id: `str16`, alias: `label`, status: `"active"` \| `"revoked"`, online: boolean, key_version: `key_version`, last_seen?: `unix_ms`, engine_version?: `printable64`} (0..1000) | — |
| `resource.list.response` | cp→browser | `GET /v1/machines/{machine_id}/resources → 200 (409 not_reported before the machine's first snapshot)`. the CP's cached view of one machine; unknown lists resources absent since a state_id change. Labels come from the engine (format-checked on intake, as every engine message is): the dashboard renders them as text, never as markup | `machine_id` `str16`; `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `unknown` array of `resource_ref` (0..1000) | — |
| `me.response` | cp→browser | `GET /v1/me → 200 (401 unauthenticated when signed out)`. the dashboard's view of who is signed in: the user (email absent when the provider sent none), the personal tenant an approval names, whether approval can go ahead without a step-up, and cp_origin. session_id tells this sign-in session apart from another of the same user: sd_ and a truncated hash, under a domain tag, of the session identifier (sid) that the session's permits carry, so anyone holding one of its permits can compute it and it is not a secret; it is never the cookie or derived from it, and nothing looks a session up by it, so it is useless as a credential; the dashboard binds a pending logout to it, so a retry never ends a newer session. notices are the machines added to, or re-keyed in, the user's tenant in the last 14 days and after the seq the user last acknowledged (notice.ack.request), newest first, at most 20 (notices_more true when there were more: the newest are given): what the dashboard's banner shows on every session; seq is the confirmation's audit event id, which orders confirmations exactly, two in one second included; alias is the machine's alias at the confirmation, which a later rename does not change, and current_alias its alias now when it was renamed since; network is that of the browser that approved, absent when unknown. latest_engine_version is the release this control plane was built as, so a release whose engine is published: present only for a release build (vX.Y.Z, never a pre-release), absent otherwise; the dashboard shows a machine's engine as behind only when both versions parse and the engine's is lower. sharing is true when sharing between users is on (the sharing routes exist), absent when it is off. app_sharing is true when apps can be shared too: sharing is on and the deployment's resource frames are cross-site with its dashboard (the registrable domain of cp_origin differs from that of the resource-origin suffix); absent otherwise, and then creating a share of an app is the uniform not_found. Never present without sharing. own_tab is true when resources can be opened in their own tab: the deployment has own tabs on and its resource frames are cross-site with its dashboard; absent otherwise, and then POST /v1/tabs and every t host route are the uniform not_found. panes is always true: the dashboard migrates a stored version 1 and writes version 2. It stays for a dashboard loaded before LEM_PANES was retired, which keeps version 1 without it and refuses a stored version 2. The control plane accepts either version whatever it says. agent_view is true when the agent view is on for this account; absent means off. The page only reads it: the engine is told by agent_view on its own control session | `user` {id: `str16`, issuer: `https_url`, email?: string text 3..254 B, name: string text 1..128 B}; `tenant` {id: `str16`, name: string text 1..64 B}; `step_up_fresh` boolean; `cp_origin` `origin`; `session_id?` string `^sd_[A-Za-z0-9_-]{20}$`; `notices?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..20); `notices_more?` boolean; `latest_engine_version?` string `^v(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})$`; `sharing?` boolean; `app_sharing?` boolean; `own_tab?` boolean; `agent_view?` boolean; `panes?` boolean | — |
| `machine.revoke.request` | browser→cp | `POST /v1/machines/{machine_id}/revoke (answers 204)`. the owner removes a machine: a live session and the Origin check, no step-up; idempotent, and the uniform not_found for anyone but the owner. The machine is revoked for good: its live connections close, its engine is closed with 4010 and its key is refused; it stays in machine.list with status revoked. The body is empty | empty body | — |
| `machine.rename.request` | browser→cp | `POST /v1/machines/{machine_id}/rename (answers 204; 409 alias_taken; 429 rate_limited past the user's 60 operations a minute, which renames share)`. the owner renames a machine: a live session and the Origin check, no step-up; the uniform not_found for anyone but the owner and for a removed machine. Works while the machine is offline: the alias is the control plane's, and the machine is never told it. Aliases are unique among a tenant's active machines (and the new machines approved but not yet confirmed), compared case-insensitively after trimming: another's is 409 alias_taken and changes nothing; the machine's own, in any case or spacing, is not. Audited with the old and the new alias; a machine notice keeps the alias the machine had at the time | `alias` `label` | 4 KiB |
| `auth.logout.request` | browser→cp | `POST /auth/logout[?session={session_id}] (answers 204; 409 conflict when bound to another session)`. sign-out, sent with keepalive before teardown; the body is empty. ?session= binds it to the session it was decided for (me.response's session_id): when the cookie's live session is another one, a sign-in happened since, and nothing is revoked (409), so a delayed or retried logout never ends a newer session. A bound logout never sends the clearing Set-Cookie: the browser may hold a newer session's cookie by the time the answer arrives, and the revoked one is inert; an unbound logout clears the cookie | empty body | — |
| `auth.logout_all.request` | browser→cp | `POST /auth/logout-all (answers 204)`. sign out everywhere: a live session and the Origin check; every live session of the user is revoked, this one included, and their connections end (other browsers get signaling close 4001). No Set-Cookie: the revoked cookie is inert, and the dashboard then runs its own sign-out teardown. The body is empty | empty body | — |
| `session.list.response` | cp→browser | `GET /v1/sessions → 200`. the user's recent sign-ins: each live session, newest first, by its session_id (the sd_ discriminator of me.response, never the sid permits carry), with its sign-in time, the network it came from (absent when unknown), a browser and OS summary from a fixed vocabulary (absent when unknown), and whether it is the session asking. provider is the display name of the issuer this session signed in with. connected lists the slugs of the configured issuers the user has an identity at, in configuration order (each can sign in to this account; a user has at most one identity per issuer and at least one in all). There is no per-session revoke. machine_changes are the machines added to, or re-keyed in, the user's tenant in the last 90 days, acknowledged or not, newest first, as me.response's notices; machine_changes_more true when there were more than 50 (the newest are given): the banner's history, which dismissing it never hides | `provider` string text 1..64 B; `sessions` array of {session_id: string `^sd_[A-Za-z0-9_-]{20}$`, signed_in_at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`, agent?: string text 1..64 B, current: boolean} (0..100); `machine_changes?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..50); `machine_changes_more?` boolean; `connected?` array of string `^[a-z0-9][a-z0-9-]{0,31}$` (0..16) | — |
| `identity.disconnect.request` | browser→cp | `POST /v1/identities/{provider}/disconnect (answers 204; 404 not_found for a provider that is not configured or not connected; 409 conflict for the user's last identity)`. the user disconnects a sign-in provider in Settings: a live session and the Origin check. provider is the issuer's slug. The identity is detached from the user, every live session it signed in ends (this one too, when it signed in with it) and their connections close; the user keeps at least one identity. A provider is connected by GET /auth/link?issuer={provider} from the dashboard, a navigation that starts that provider's sign-in bound to this session: its callback attaches the identity to this session's user, or refuses one that is another user's. The body is empty | empty body | — |
| `notice.ack.request` | browser→cp | `POST /v1/notices/ack (answers 204)`. the user dismisses the machine-notices banner: a live session and the Origin check. seq is that of the newest notice the banner showed; the CP records it for the user, bounded by the newest machine confirmation the tenant has at that moment and only ever moving forward, and me.response's notices then carry only confirmations with a greater seq, so a machine added or re-keyed later shows again. The history (session.list.response's machine_changes) is unchanged | `seq` `u53` | — |
| `workspace.response` | cp→browser | `GET /v1/workspace → 200`. the user's workspace, the same on every device: a live session. revision counts the user's stored writes; 0 and an empty state (no tabs, single, no panes, focus 0) when the user has none. One document per user: a user never reads another's. user_id is the session's user, whose document this is: the dashboard drops a document for anyone but the user it shows | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — |
| `workspace.put.request` | browser→cp | `PUT /v1/workspace → 200 workspace.put.response (409 workspace.conflict; 403 user_mismatch; 429 rate_limited past 60 stored writes a minute by the signing browser or by the session, 240 attempts a minute by the session, or, for a write that adds browsers, 6 browsers added to the account a minute)`. the dashboard writes the whole workspace, debounced: a live session and the Origin check. revision is the one it last read or wrote; the CP stores the state only if that is still the stored revision, and answers the next one, else 409 with what is stored. The body is read to at most 32768 bytes before it is parsed (the largest version-2 document is about 24 KB). machine_id, ref and share_id are checked for format only: a tab or pane naming another user's resource or a share gains nothing, since a connection is authorised when it is asked for (a forged share_id is not_found there). The CP accepts either version of the state, so a dashboard of an older build still writes version 1; it stores the state as it decodes it and answers it in the version stored. user_id names the user the dashboard writes for: anyone but the session's user is refused (403 user_mismatch) and nothing is stored, so a page left open as one user never writes over another's document after the browser's session changed | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | 32 KiB |
| `workspace.put.response` | cp→browser | `PUT /v1/workspace → 200`. the state was stored: its revision | `revision` `u53` | — |
| `workspace.conflict` | cp→browser | `PUT /v1/workspace → 409, application/problem+json`. the write named a revision other than the stored one (another device wrote since): the problem body with code conflict, and the session's user_id and the stored revision and state, so the dashboard adopts them without another read | `type` `"about:blank"`; `title` string text 1..64 B; `status` `409`; `code` `"conflict"`; `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — |
| `roster.response` | cp→browser | `GET /v1/roster → 200`. the account's roster of browsers as its browsers last stored it, and acks, the latest signed roster head (roster.ack) of each of the session user's machines that sent one: a live session. version counts the stored writes, 0 with nothing stored and then no entries. The control plane parses nothing in an entry and can forge none: each is signed by a browser on the roster before it, and a browser takes only entries that extend the roster it holds, so an older version served here changes nothing and a forked one is reported as a roster conflict | `version` `u53`; `entries?` `roster_chain`; `acks?` array of {machine_id: `str16`, rs: integer 0..4294967295, rh: `b64_32`, kv: `key_version`, pn: integer 0..4294967295, sig: `b64_64`} (0..1024) | — |
| `roster.put.request` | browser→cp | `PUT /v1/roster → 200 roster.put.response (401 reauth_required for a replace without a fresh re-authentication; 409 roster.conflict; 429 rate_limited past 60 stored writes a minute signed by one browser, or 240 attempts a minute from one session)`. a browser on the roster stores the chain it holds after adding to it, or one longer than the stored one: a live session and the Origin check. version is the one it last read or wrote; stored only if that is still the stored version, else 409 with what is stored. Stored only when it verifies and extends the stored chain (over an empty slot, a chain from its first entry); with replace, any chain that verifies, from its first entry or a checkpoint, and only from a session with a fresh re-authentication: how a browser restores its account's list when the slot holds a chain no browser of the account continues, or is empty under a chain that starts at a checkpoint. The writes counted are the browser's that signed the chain's last entry. The body is read to at most 196608 bytes and the chain stored is at most 128 KiB. Machines get it with each connection request (connection.request rc) | `version` `u53`; `entries` `roster_chain`; `replace?` boolean | 192 KiB |
| `roster.put.response` | cp→browser | `PUT /v1/roster → 200`. the chain was stored: its version | `version` `u53` | — |
| `roster.conflict` | cp→browser | `PUT /v1/roster → 409, application/problem+json`. the write named a version other than the stored one: the problem body with code conflict, and the stored version and chain | `type` `"about:blank"`; `title` string text 1..64 B; `status` `409`; `code` `"conflict"`; `version` `u53`; `entries?` `roster_chain` | — |
| `share.create.request` | browser→cp | `POST /v1/shares → 201 share.create.response (401 reauth_required for terminal.typist, and for any invitation with an email, without a fresh re-authentication; 429 limit_reached past the owner's invitations a day, pending invitations or people on the resource)`. the owner invites someone to one terminal or one app: a live session and the Origin check; the uniform not_found for anyone but the machine's owner, for a resource the machine has not reported, and for an app on a deployment without app_sharing (me.response). The role goes with the resource's kind: terminal.viewer or terminal.typist for a terminal, app.user (Can use) for an app; any other pairing is bad_request. Creating an app share does not need the engine to speak v4: confirming or accepting it does (engine_outdated). email binds the invitation to a verified address at an email-trusted provider (compared case-insensitively), and the account with that address gets access as soon as it accepts, with no confirm: the owner's fresh re-authentication is asked here instead, and the access is given under the session that made the invitation, only while that session is still signed in (otherwise the owner confirms, as for a link); without it the invitation is link-only and the first signed-in user to accept it with the link is the one the owner confirms. lifetime is the grant's life once given, in seconds: by default 24 hours for terminal.typist and 7 days for terminal.viewer and app.user, at most 30 days for terminal.typist and 90 for the others. The invitation itself lasts 7 days. Creating one never says whether the address has a Lem account | `machine_id` `str16`; `lifetime?` integer 300..7776000; `email?` string text 3..254 B; and exactly one of {`resource` `terminal_id`; `role` `"terminal.viewer"` \| `"terminal.typist"`} \| {`resource` `app_id`; `role` `"app.user"`} | 4 KiB |
| `share.create.response` | cp→browser | `POST /v1/shares → 201`. the invitation exists: the share in state invited and its link token, 32 random bytes the CP keeps only hashed and never shows again. The owner sends the link themselves (no email in phase 1) | `share` `share_item`; `token` `b64_32` | — |
| `share.response` | cp→browser | `POST /v1/shares/{share_id}/confirm, POST /v1/shares/{share_id}/repin, POST /v1/invitations/lookup, POST /v1/invitations/accept → 200`. one share, after the call changed or read it | `share` `share_item` | — |
| `share.list.response` | cp→browser | `GET /v1/shares → 200`. the owner's sharing list: every share the user made, newest first, at most 500, in every state (history included) | `shares` array of `share_item` (0..500) | — |
| `shared.list.response` | cp→browser | `GET /v1/shared → 200`. Shared with me: the shares granted to the user or accepted by them and awaiting the owner, those that ended in the last 14 days, and the invitations addressed to the user's verified email at an email-trusted provider: the newest 20, at most 3 of them from any one owner. invitations_total is how many such invitations there are in all, shown or not. Nothing else of an owner's is readable | `shares` array of `share_item` (0..500); `invitations_total` `u53` | — |
| `share.confirm.request` | browser→cp | `POST /v1/shares/{share_id}/confirm → 200 share.response (401 reauth_required; 409 conflict unless accepted, while another confirm of the share is in flight, or when the share is no longer what the body names; 409 engine_outdated when the machine's engine session does not speak sharing, or, for an app share, did not negotiate v4; 429 limit_reached past the owner's active shares; 503 unavailable while the machine is offline or does not answer, or, for an app share, while the app is not running or its program cannot be told: the engine refuses the grant unavailable)`. the owner gives access to the account that accepted: a fresh re-authentication, then share.grant to the machine; the share is active only once the engine acknowledged it. The body is what the owner's screen showed, copied from the share_item: grantee_id, role and lifetime (seconds); a share that no longer has exactly those is conflict before anything is sent, so the owner confirms only the person and the access they saw. The grant ends lifetime seconds from now. A retry after unavailable is safe: the engine answers the same operation once. An app share is confirmed only to an engine whose session negotiated v4 (engines at v2 and v3 accept an app grant without the controls that sharing an app needs): below it the answer is engine_outdated and the share stays accepted | `grantee_id` `str16`; `role` `share_role`; `lifetime` `u53` | 4 KiB |
| `share.revoke.request` | browser→cp | `POST /v1/shares/{share_id}/revoke (answers 204)`. the owner ends a share: an invitation is cancelled, an accepted one declined, an active one revoked (Stop sharing). The engine is told at once (policy.revoke grants) or, offline, before anything else when it reconnects; the grantee's connections close. Idempotent; the uniform not_found for anyone but the owner. The body is empty | empty body | — |
| `share.dismiss.request` | browser→cp | `POST /v1/shares/{share_id}/dismiss (answers 204)`. the owner dismisses the notice that a share was given on its acceptance (joined_notice). The uniform not_found for anyone but the owner, and for a share with no notice. The body is empty | empty body | — |
| `share.repin.request` | browser→cp | `POST /v1/shares/{share_id}/repin → 200 share.response (401 reauth_required without a fresh re-authentication; 409 conflict unless the share is an active app share whose share_item is held, or while another repin or confirm of the share is in flight; 409 engine_outdated when the machine's engine session did not negotiate v4; 503 unavailable while the machine is offline or does not answer, or while the app is not running or its program cannot be told: the engine refuses the repin unavailable and keeps the old pin)`. the owner's Continue sharing for an app share that is held: the guests may use whatever program serves the app's port now. It widens access, so it is the owner's alone and needs the owner's fresh re-authentication, as a confirm; the uniform not_found for anyone but the owner. The CP sends the machine a share.grant with repin, built from the share it holds: the same grant_id, grantee, resource, role and not_after, so a repin never renews or shortens a share. When the engine answers succeeded the CP clears held at once, so the answer's share carries none; the engine's next inventory.snapshot is the authority again. A retry after unavailable is safe: a repin pins the program that serves the port when the engine applies it; a retry after one that succeeded (its answer lost) is conflict, since the share is no longer held: re-read the share. The body is empty: the CP never learns which program that is | empty body | — |
| `share.leave.request` | browser→cp | `POST /v1/shares/{share_id}/leave (answers 204)`. the grantee ends a share they accepted or hold (Leave); as revoke otherwise. Idempotent; the uniform not_found for anyone but the grantee. The body is empty | empty body | — |
| `invitation.request` | browser→cp | `POST /v1/invitations/lookup → 200 share.response; POST /v1/invitations/accept → 200 share.response; POST /v1/invitations/decline (answers 204)`. the invitee reads, accepts or declines an invitation, naming it by its link token or, for an invitation addressed to their verified email, by its ID (exactly one of the two). An unknown, spent or expired invitation is not_found; 429 rate_limited after 10 failed attempts in 10 minutes; 403 invitation_mismatch when the invitation is bound to another address, or the user's address is not verified by an email-trusted provider, or the user is its owner. Accepting binds the invitation to the user and spends the link. For a link invitation nothing is granted until the owner confirms. For one bound to the user's address, accepting gives access as the owner's confirm would (share.grant to the machine, under the owner's session that made the invitation): the answer's share is active, or, when that cannot happen now (the session signed out, the machine offline, the engine silent or too old, the owner's limit), accepted and waiting for the owner's confirm | `token?` `b64_32`; `share_id?` `share_id` | 4 KiB |
| `presence.response` | cp→browser | `GET /v1/machines/{machine_id}/presence (the owner), GET /v1/shared/{share_id}/presence (the grantee), GET /__lem/tab/presence (a tab session's read token: its one resource only) → 200`. who is attached to the machine's terminals, and connected to its apps, now and how, as its engine last reported (inventory.snapshot attached_by), the owner included: the owner gets every terminal and app, a grantee only the shared one. A terminal's entries have mode control or view; an app's have mode use (an engine session at v4 only reports them). name is as the CP knows the user, and only the owner and the grantees of active shares of that resource are named: any other attachment the engine reports has neither user_id nor name (someone the CP cannot name). Participants see each other: a grantee sees the owner and every other grantee of the resource by name. online is false when the machine's engine is not connected, or does not speak sharing: attached_by is then empty. shares is present only on GET /__lem/tab/presence for the owner's own tab, while sharing is on for the deployment, when its one resource has active shares (at most 500, the first by id): each with its id (what POST /__lem/tab/shares/{share_id}/revoke names), grantee_id (an entry whose user_id equals it is that share's grantee), grantee_name as the CP knows the person (absent: unnamed), role and state (active); a guest's tab never gets it, and no other resource's. typist_connected, present exactly when shares may be (the owner's own tab while sharing is on), whether or not there are active shares, is whether a guest has ever connected under a share of that terminal while its role was terminal.typist, whatever the share's state now | `online` boolean; `shares?` array of {id: `share_id`, grantee_id: `str16`, grantee_name?: string text 1..128 B, role: `share_role`, state: `"active"`} (0..500); `attached_by` array of one of {resource: `terminal_id`, user_id?: `str16`, mode: `"control"` \| `"view"`, name?: string text 1..128 B} \| {resource: `app_id`, user_id?: `str16`, mode: `"use"`, name?: string text 1..128 B} (0..1024); `typist_connected?` boolean | — |
| `report.create.request` | browser→cp | `POST /v1/reports → 201 report.create.response (404 not_found for a share the user is not a party to, and for a token that is no proof; 429 rate_limited past the intake's limits, or with a token past the user's 10 failed invitation attempts in 10 minutes, with the deployment's abuse contact; 400 bad_request)`. a party to a share (its owner, its grantee, or the invitee it is addressed to) reports it to the operator: the report names the share and the other party. Someone who opened a link invitation and has neither accepted nor declined it is a party by its link: token, the link's token as invitation.request takes it, for an invitation still invited and unexpired that they could accept with it. A token that proves nothing counts as a failed invitation attempt; the report never holds the token, and reporting does not spend the link. text is the reporter's own words, kept as given | `share_id` `share_id`; `reason` `"phishing"` \| `"malware"` \| `"csam"` \| `"copyright"` \| `"spam"` \| `"impersonation"` \| `"harassment"` \| `"other"`; `text?` string 0..4000 B; `token?` `b64_32` | 8 KiB |
| `report.create.response` | cp→browser | `POST /v1/reports → 201`. the report is stored | `id` string `^rpt[0-9A-HJKMNP-TV-Z]{26}$` | — |
| `tab.create.request` | browser→cp | `POST /v1/tabs → 201 tab.create.response (403 user_mismatch; 429 rate_limited past 20 codes of the user remembered at once, spent and expired ones included)`. the dashboard's Open (its confirm page, or a Workspace open with its intent) for one resource in its own tab. Authorised exactly as connection.create.request: the machine's owner, or with share_id the grantee of an active, unexpired share of that resource (an app share only where app_sharing is on and the machine's engine session negotiated v4); anything else is the uniform not_found. binding is b = base64url(SHA-256(o ‖ jkt)) from the shell's pending open, open_id that open's i, both passed through from the /tab/<label> fragment. copy is the owner's program-copy mode for the machine in this browser (absent: off); a guest's tab is stored off whatever it says. The CP mints a code (32 random bytes, kept hashed, 60 s, single use) bound to the session, user, machine, resource, share, t host and binding. Only where own tabs are on (me.response own_tab); otherwise the route is the uniform not_found | `user_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id`; `copy?` `"off"` \| `"ask"` \| `"allow"`; `binding` `b64_32`; `open_id` `id16` | 4 KiB |
| `tab.create.response` | cp→browser | `201`. the code was minted. url is built by the CP alone: the resource's t origin for this user (scheme https, host t<core>.<suffix>[:port], core its label core), then /__lem/tab/land#i=<open_id>&c=<code>; the dashboard calls location.replace(url) | `url` `https_url` | — |
| `tab.copy.request` | browser→cp | `POST /v1/tabs/copy (answers 204)`. the owner lowered program copy for a machine in the dashboard: every live tab session of this browser session for that machine whose mode is higher takes copy and is told on its sockets (tab.copy). It never raises a mode; a raise reaches tabs opened after it | `machine_id` `str16`; `copy` `"off"` \| `"ask"` | 4 KiB |
| `tab.resolve.response` | cp→browser | `GET /v1/tabs/resolve/{label} → 200`. the dashboard's /tab/<label> page asks which resource a t label names for the signed-in user: one of the user's own machines' resources as its engine last reported them, or the resource of a share the user is the grantee of and that is active (an app share only where app_sharing is on). Anything else, a label not exactly t[a-z2-7]{20} included, is the uniform not_found. A GET with no side effect; names come from the dashboard's own lists | `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id` | — |
| `tab.nonce.request` | browser→cp | `POST /__lem/tab/nonce → 200 tab.nonce.response (429 rate_limited past 120 requests a minute from the address, or 600 from its /24 or /48)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a nonce for one signed request at this host. The CP keeps nothing when it issues one. The body is empty | empty body | — |
| `tab.nonce.response` | cp→browser | `200`. valid 60 s, at the host it was issued for only, and spent by the first request that presents it, whether or not that request's signature verifies | `nonce` `tab_nonce` | — |
| `tab.session.request` | browser→cp | `POST /__lem/tab/session → 200 tab.token.response (404 not_found)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the exchange. code is the c of the landing fragment, o the open's secret, jwk the open's public key, sig its signature over "lem-tab/1 session" LF <the t origin> LF base64url(SHA-256(code)). The CP requires the code known, unexpired and unspent at this host, SHA-256(o ‖ thumbprint(jwk)) equal to its binding, the signature valid, its session live, its user active and the access still valid; any failure is the uniform not_found and spends the code. On success the tab session for (session, host) is created or re-keyed to this key, and a read token answered. With code alone (no record of the open in this browser) the code is spent and the answer is the same not_found whether or not it existed | `code` `b64_32`; `o?` `b64_32`; `jwk?` `tab_jwk`; `sig?` `tab_sig` | 4 KiB |
| `tab.token.request` | browser→cp | `POST /__lem/tab/token → 200 tab.token.response (404 not_found: a key no tab session at this host has held, or a bad signature; 409 conflict: the nonce is spent, expired or not this host's, so ask for another)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a read token for the tab session whose current key is jkt, or why it ended. sig is that key's signature over "lem-tab/1 token" LF <the t origin> LF <nonce> | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB |
| `tab.token.response` | cp→browser | `200`. state live: a read token, 32 random bytes kept hashed by the CP, for GET /__lem/tab/me and /__lem/tab/presence as Authorization: LemTab <token>, valid expires_in seconds (300), at most 4 live per tab session (a fifth ends the oldest); it can create nothing. Otherwise why the tab session ended: signed_out (sign-out, sign out everywhere, a disabled user), expired (the session's idle or absolute expiry), share_ended, gone (the machine removed or the resource deleted), replaced (a 65th tab session of the same sign-in); or rekeyed: the key named is one the tab session held before a later open re-keyed it, so it has no power and the shell asks again with its current key | and exactly one of {`state` `"live"`; `token` `b64_32`; `expires_in` integer 1..300} \| {`state` `"signed_out"` \| `"expired"` \| `"share_ended"` \| `"gone"` \| `"replaced"` \| `"rekeyed"`} | — |
| `tab.me.response` | cp→browser | `GET /__lem/tab/me → 200 (401 unauthenticated without a live read token of this host)`. what the shell needs for its frame's init and its bar, from the tab session: user_id (the signed-in user), owner_id (the resource's owner: user_id itself in the owner's own tab, the share's owner in a guest's, as the Workspace's guest view has it from shared.list.response; a presence entry whose user_id equals it is the owner), machine_id and resource (kind its kind), upstream for an app, engine_version (the owner's only, as machine.list.response gives it, from which the shell computes a terminal's scroll as the dashboard does), the resource's label and the machine's alias (absent when the engine has not reported them), the signed-in account's name, for a share its share_id, role, the owner's name and held, and copy, the tab session's program-copy mode (always off for a share) | `user_id` `str16`; `owner_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `kind` `"terminal"` \| `"app"`; `upstream?` {port: `port`, family: `family`}; `engine_version?` `printable64`; `resource_label?` `label`; `machine_alias?` `label`; `account_name` string text 1..128 B; `share_id?` `share_id`; `role?` `share_role`; `owner_name?` string text 1..128 B; `held?` `"listener_changed"`; `copy` `"off"` \| `"ask"` \| `"allow"` | — |
| `tab.connection.create.request` | browser→cp | `POST /__lem/tab/connections → 201 connection.create.response (404 not_found; 409 conflict: the nonce)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; connection.create for the tab session's one resource, by the same code and checks as POST /v1/connections (limits, direct only, relay metering, a guest's caps and the app-sharing gate); user, machine, resource and share come from the tab session. replaces is as connection.create.request's: only a connection made under this tab session with this key is replaced. sig is the current key's signature over "lem-tab/1 connect" LF <the t origin> LF <nonce> LF <fp_b> LF <transport>, then LF <replaces> when replaces is present. The connection is extended only while its tab session, the parent session and the tab socket that opens it last, and is revoked when the key that made it is superseded | `fp_b` `b64_32`; `transport` `transport`; `replaces?` `id16`; `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB |
| `tab.revoke.request` | browser→cp | `POST /__lem/tab/shares/{share_id}/revoke (answers 204; 404 not_found; 409 conflict: the nonce)`. a t host's tab API: Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the owner's Stop sharing from a tab, as share.revoke.request: only from the owner's tab session for the share's resource; a guest's tab session, another resource's share or anything else is the uniform not_found. sig is the current key's signature over "lem-tab/1 revoke" LF <the t origin> LF <nonce> LF <share_id> | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB |
| `problem` | cp→any | `4xx/5xx, application/problem+json`. every error; an unknown and an unauthorised resource get the identical not_found body. contact is present only on an abuse report a limit turned away (POST /v1/reports, rate_limited): the deployment's abuse mailbox, to write to instead; absent when the deployment names none. limit is present only on limit_reached from the sharing routes: which limit was hit, as the entitlements name it (invitations_per_day, invitations_pending, shares, people_per_resource, guest_connections), or guest_connections_per_person (a grantee's own connections to one shared terminal or app, at most 2). scope is present only on rate_limited from a t host's API: network when the limit hit is the client's wider network's (IPv4 /24, IPv6 /48), which other clients there share, so the shell can say so; absent when it is the client's own. unknown_key (404) is answered only by a t host's token route, for a key no tab session at that host holds; any other 404 there, own tabs switched off included, is not_found | `type` `"about:blank"`; `title` string text 1..64 B; `status` integer 400..599; `code` `"bad_request"` \| `"unauthenticated"` \| `"reauth_required"` \| `"forbidden_origin"` \| `"not_found"` \| `"conflict"` \| `"too_large"` \| `"rate_limited"` \| `"unavailable"` \| `"not_reported"` \| `"relay_exhausted"` \| `"internal"` \| `"authorization_pending"` \| `"slow_down"` \| `"expired_token"` \| `"access_denied"` \| `"user_mismatch"` \| `"alias_taken"` \| `"invitation_mismatch"` \| `"limit_reached"` \| `"engine_outdated"` \| `"unknown_key"` \| `"page_outdated"`; `contact?` string text 3..254 B; `limit?` `"invitations_per_day"` \| `"invitations_pending"` \| `"shares"` \| `"people_per_resource"` \| `"guest_connections"` \| `"guest_connections_per_person"`; `scope?` `"network"` | — |

## frame

Dashboard (D) ↔ resource frame postMessage. window.postMessage with an exact targetOrigin; the receiver checks event.source and event.origin, and refuses unexpected ports. A frame's parent is D or, where own tabs are on, its own tab shell: the frame's own label with its prefix swapped to t (t<own core>.<suffix>, on https, at the configured port), computed from its own host, and only the top window: before init the frame posts ready to each admitted origin with that exact targetOrigin; from the accepted init on it takes messages from, and posts only to, the origin init came from (the clear page: the origin its clear came from). Cap: 80 KiB per message, measured on the JSON text, where CR and LF take two bytes each: an SDP within its 64 KiB cap that is mostly line breaks can exceed the frame cap.

Envelope: `t` (the message name), `v` `1`, beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `init` | D→frame | once; the frame recomputes its host from these IDs and does nothing unless it matches. kind agrees with the resource_id prefix, and upstream is sent for an app only. scroll (a terminal's): whether the machine's engine takes touch scroll (terminal DAT tag 5) by its version, absent when the version cannot tell; it only chooses between sending scrolls and showing a note. copy (a terminal's): whether this browser allows programs on the machine to copy to its clipboard (OSC 52); absent is not allowed. copy_off (a terminal's): true when this browser has program copy Off for the machine, so the frame's terminal SYN says "copy":false and the engine starts no watch for it; absent is not Off. look (a terminal's): the appearance this browser draws terminals in (term_look); absent, the page's own. rows (a terminal's): true when this browser has the new terminal renderer on, so the frame asks the engine for frames of the screen and draws them itself, and takes the byte stream where the engine has none; absent is off. path (an app's): the content frame's first path and query, sent only after the user chose it: by a tab's shell (its question about a link, or its own address restored on a reload in the same tab), or by D after the user's click on its question about a link pressed in a terminal; absent is /. hash (an app's, only with path): that page's fragment (app_hash); the frame takes path and hash from the origin it accepted init from, holds them to app_path and app_hash again, and opens the content frame there only when the browser's URL parser gives back exactly them at its own origin, else at /. It starts with / and not //, is printable ASCII without #, \ or whitespace, at most 2048 bytes; a % is always %XX, never %2e, %2f or %5c; no . or .. segment; its first segment never begins __bb, __bi or __lem in any case, nor with a % that could spell one | `user_id` `str16`; `machine_id` `str16`; and exactly one of {`kind` `"terminal"`; `resource_id` `terminal_id`; `scroll?` boolean; `copy?` boolean; `copy_off?` boolean; `rows?` boolean; `look?` `term_look`} \| {`kind` `"app"`; `resource_id` `app_id`; `upstream` {port: `port`, family: `family`}; `path?` `app_path`; `hash?` `app_hash`} | — |
| `prepare` | D→frame | D decided to connect; the frame makes a fresh certificate and reports fp | none | — |
| `offer` | D→frame | only after D verified HP. mode (a terminal's): view when the connection's permit only views (connection.create.response's mode is view, a guest's Can view share); absent, the connection controls (the owner's, or a guest's control permit). With view the frame opens its terminal stream as a view stream for this connection: it draws at the size the engine gives (SYN reply, terminal tag 7), scaled to fit, and sends nothing but history requests (tag 6), and on a snapshot stream nothing at all; no typing, paste, resize, scroll or program copy. Any other value is no offer; an app frame given mode makes no connection | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers`; `transport` `transport`; `mode?` `"view"` | — |
| `ice` | both | trickled candidates; at most 100 per cid, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — |
| `restart` | D→frame | an ICE restart of the frame's open connection: the host's new offer for cid, after D verified HP again and that its fp_H is the original offer's, with the fresh ice_servers of signaling connection.restarting. The frame takes it only for its own cid, with its session open and no restart of its own in flight, and only when the offer's fp_H (strict grammar) is the one of the offer it opened the connection with; anything else ends the connection. It keeps its certificate and its ICE transport policy (relay only stays relay only, and its candidate filter applies), takes the fresh servers, and answers with answer (fp_b unchanged) and ice, at most 100 candidates each way again. Then it answers the host's stream-0 session.ping once with session.pong | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers` | — |
| `close` | D→frame | D ends the connection | `cid` `id16`; `reason` `"user"` \| `"host"` \| `"revoked"` \| `"signout"` \| `"error"` | — |
| `copy` | D→frame | a terminal's: this browser's decision for the machine changed (Allow in the dashboard's own chrome, or the machine's page); allow false also drops a write the frame holds. off true: program copy is Off for the machine, which the frame's next terminal SYN says ("copy":false); absent is not Off. The frame takes it only as it takes every D message (source window.parent, origin D). paused true: an own tab's Program copy switch is off: the frame writes and asks nothing, while allow and off still give the mode underneath, so the switch turned on again (paused absent) gives back exactly that mode and never more; absent is not paused | `allow` boolean; `off?` boolean; `paused?` boolean | — |
| `focus` | D→frame | D gives the frame the keys (a press on the pane's cover, its Type in, a tab the user shows): the frame focuses itself (a terminal its grid, an app its content frame). It grants nothing and carries nothing; D marks the give before it sends, and a frame that takes the keys without one is struck. On Chromium and WebKit the keys D moves into a frame with its own iframe.focus() can be taken by a sibling frame with no change D can read (measured), so D does not move them itself | none | — |
| `ping` | D→frame | D asks whether the frame's document still runs: every 5 s while the frame's connection is open and D's page is shown, none while it is hidden. The frame answers each with one pong, from the accepted init on. It carries nothing and grants nothing | none | — |
| `timings_ask` | D→frame | a terminal's: D asks for its speed figures, at most one a second while the user has its Terminal details open; reset true drops the figures first. The frame answers each with one timings. It grants nothing | `reset?` boolean | — |
| `look` | D→frame | a terminal's: this browser's terminal appearance changed (a setting, the device turning light or dark, a preview while the user chooses): the frame draws by it at once, and tells the machine its new colours where the stream takes them. A change of font, size, line height, weight or padding measures the grid again once the changes stop, so the program is told one size, not one at every step. init carries the same, so the first frame is drawn in it | `look` `term_look` | — |
| `wheel` | D→frame | a terminal's: the user turned the wheel over the pane's cover, which is over a frame without the keys: the frame turns it at that point as if it had been turned there. It gives no keys: typing stays where it is. x and y are in the frame, dx and dy how far, in hundredths of the event's own unit, towards the right and the end, or with left and up the other way; unit its deltaMode; wx and wy how much its wheelDelta is, where the browser has one. D sends it for a trusted event only, and none with Ctrl (the browser's zoom) | `x` integer 0..100000; `y` integer 0..100000; `dx` integer 0..10000000; `dy` integer 0..10000000; `unit` integer 0..2; `wx?` integer 0..1000000; `wy?` integer 0..1000000; `left?` boolean; `up?` boolean; `shift?` boolean; `alt?` boolean | — |
| `files` | D→frame | a terminal's: the user chose Files in its pane's menu. The frame opens its Files panel and takes the keys for it, but only on the owner's typing stream whose SYN reply offers listings (list); otherwise it says it cannot. It carries nothing and grants nothing: what the panel may list is the engine's to decide | none | — |
| `agent_ask` | D→frame | a terminal's: the user chose Agent view in its pane's menu. The frame opens its question about the Claude Code plugin and takes the keys for it, but only on the owner's typing stream whose SYN reply offers it (agent_setup). It carries nothing and grants nothing: only a person's press on the frame's own question, with the digest of what it showed, makes the engine change anything | none | — |
| `agent_bar` | D→frame | a terminal's: whether the pane's own bar shows what agent says. Only while it does (on true) does the frame leave its own bar out, so with a D that does not know agent the frame keeps it | `on` boolean | — |
| `agent_others` | D→frame | a terminal's: whether someone other than this page's user may type in this terminal: true in a guest's tab (a Workspace or its own); in the owner's Workspace while share.list.response has a share of this machine's terminal that may type and is invited, accepted or active; in the owner's own tab while its presence names an active share that may type. Sent when it changes, and again after each init while true. With on true the frame's agent view names a user message by where it was written, and says You only for what this page sent; never told, or false, every user message is the user's own. It carries no name, id or count, and grants nothing | `on` boolean | — |
| `agent_layout` | D→frame | a terminal's: the user pressed Agent or Terminal in the pane's own bar. It changes the layout and nothing more: it gives no keys, and the terminal takes none until a press on its grid | `layout` `"agent"` \| `"terminal"` | — |
| `agent_push` | D→frame | a terminal's: this browser's push subscription, for the machine to tell this browser by a push notification, with Lem closed, that an agent's session waits or has finished. D sends it only into a terminal frame of the user's own machine that the user opened as its owner: never a guest's, never an app's (an app frame makes nothing of it). Sent after each init while the user has push notifications on, and when they turn them on. The frame keeps it and gives it to the machine as the agent stream's push action each time that stream opens, inside the terminal's connection: the control plane never has it. endpoint is the push service's address for this browser (web.push.apple.com and no other host, no query, fragment or user, at most 512 bytes), p256dh the browser's public key, auth its 16-byte secret, each as the browser gave them; key is the private key D made in this browser for this subscription and subscribed with (RFC 8292), with which the machine signs what it sends: it is of use for this one subscription and nothing else. It grants nothing: the engine takes the action from the terminal's owner alone | `endpoint` `push_endpoint`; `p256dh` `p256_pub`; `auth` `push_auth`; `key` `b64_32` | — |
| `agent_unpush` | D→frame | a terminal's: the user turned push notifications off, or signs out: the frame forgets the subscription it was given and tells the machine to forget it (the agent stream's unpush action), now if that stream is open, else never: the browser has ended the subscription itself, and the push service tells the machine so. Sent only where agent_push is. It grants nothing | `endpoint` `push_endpoint` | — |
| `go` | D→frame | an app's, open in a pane of D: the user clicked Open on D's question about a link to this app's port pressed in a terminal, and the content frame goes to path and hash. D sends it only after that click, never on its own and never from a tab's shell. The frame takes it only from the origin it accepted init from, after init, through the same check as init's path (app_path and app_hash again; the browser's URL parser must give back exactly them at the frame's own origin), and only while the label worker controls the frame, so the navigation is the worker's and never reaches the control plane; anything else is dropped. Nothing of it is sent anywhere else | `path` `app_path`; `hash?` `app_hash` | — |
| `ready` | frame→D | the frame loaded; on a build mismatch D reloads it once | `build` `build` | — |
| `fp` | frame→D | answer to prepare; accepted only while D awaits it | `fp_b` `b64_32` | — |
| `answer` | frame→D | the frame's answer; D checks its fingerprint equals fp_b | `cid` `id16`; `sdp` `sdp` | — |
| `state` | frame→D | display only; never triggers a reconnect or a restart. path is the selected candidate pair's kind, sent with open (relay when either end of the pair is a relay candidate), and again with open when the connection's ICE is back after disconnected or a restart. disconnected: the open connection's ICE went disconnected; D shows that it is reconnecting and sends a signaling heartbeat, and asks for no restart on it (a hint only, which an app's script can forge) | `cid` `id16`; `s` `"open"` \| `"disconnected"` \| `"closed"` \| `"failed"`; `path?` `"direct"` \| `"relay"` | — |
| `copy_ask` | frame→D | a terminal's: a program tried to copy (OSC 52) right after the user's input there, and the machine is not allowed. It carries no text and grants nothing: D only shows its question in its own chrome | none | — |
| `view_size` | frame→D | a terminal's view stream (offer mode view): the size the frame draws the owner's window at, sent on the view SYN reply and on each terminal tag 7. Display only: D may say the view is sized to the owner's window. Numbers only, each 2..1000; the frame sends none for a size outside them | `cid` `id16`; `cols` integer 2..1000; `rows` integer 2..1000 | — |
| `stream_end` | frame→D | a terminal's view stream ended: refused, the engine reset it before its SYN reply (an engine from before sharing, a version-1 session, a permit that does not view); ended, the engine ended it after (a FIN or a reset: the view guard, the owner, the terminal gone). Sent once per stream. Display only, and carries none of the engine's words: what the engine printed is in the terminal | `cid` `id16`; `reason` `"refused"` \| `"ended"` | — |
| `keys` | frame→D | a terminal's: its window took the keys (has true) or lost them (has false). On true D answers with focus only if this is the frame it gave the keys to, still shown and still holding them (a return to the browser window); a terminal sends nothing to its shell until a give or a press in it. On false D reads where the keys went at once. It grants nothing | `has` boolean | — |
| `focus_out` | frame→D | a terminal's: the user pressed the pane-mode chord (Ctrl+Shift+Space, a trusted keydown, taken before the view-mode branch and before xterm, so it reaches no program) while this frame had the keys and was armed; the frame cancels the key and sends this. It carries nothing. D takes it only from a terminal frame (an app frame's realm is app script's: dropped whatever it says), only while that frame's iframe is D's activeElement, document.hasFocus() is true and the frame holds the keys by D's own give, only in the Workspaces view with panes, at most 4 a second per frame (every one received counts); then D takes the keys into its own document and enters pane mode with that pane selected. A terminal frame can give away only its own keys, and no key typed in pane mode reaches any frame. It grants nothing | none | — |
| `content` | frame→D | an app's connection frame: whether its content frame has shown a document yet, sent when that changes. loading: the content frame is being made or its document is on its way; loaded: a document of the app has committed in it (parsed, not its load event, which waits for every image); failed: the label worker did not come up, or the content frame's navigation went past the worker twice. Display only, and carries nothing of the app's (no title, location or URL): D only shows a hint with a Reload the user may press, and never reloads, reconnects or counts anything on it, since app script shares the connection frame's realm and can forge it | `s` `"loading"` \| `"loaded"` \| `"failed"` | — |
| `copy_supported` | frame→D | a terminal's: the engine said in its SYN reply that it carries program copies ("copy":true); D then shows the machine's program-copy setting. It carries nothing and grants nothing | none | — |
| `agent_setup` | frame→D | a terminal's: whether its engine answers about the Claude Code plugin and Claude Code is on that machine; D then shows Agent view in the pane's menu, or no longer. Sent when it changes. It grants nothing and says nothing else | `on` boolean | — |
| `title` | frame→D | a terminal's: the title its program set (OSC 0 or 2, as tmux passes it: its set-titles), for the terminal's tab, sent when it changes, at most 4 a second (the frame keeps the last). Display text from another machine: the frame drops every character the text format refuses and cuts it to 120 bytes; D takes it only from a terminal frame, at most 4 a second per frame (the newest kept), cleans it again for its chrome, and shows it on a tab (or, with panes, a pane's header) of the user's own machine only, never a shared one: last, after its own label, the machine's name and its marks, in a style of its own, giving way before either loses a character (docs/protocol/terminal-status.md, accepted 2026-12-10). Empty: no title. It grants nothing | `s` string text 0..120 B | — |
| `link` | frame→D | a terminal's: the user pressed a link to this machine itself (http with the host localhost, 127.x.x.x, [::1] or 0.0.0.0, or the bare localhost:PORT or 127.0.0.1:PORT many tools print): Ctrl+click (Cmd+click on a Mac) on it, or Open on the frame's own question after a tap, or a click or Enter on one in a document the frame's viewer shows. The frame sends it only for a trusted event within a second of a trusted press in its own window, or when a trusted Enter, pressed with no modifier on the document's link that has the focus, is let go there (an app that opens takes the keys, so none may be down), never in a view (offer mode view), and only port and path: no host, scheme or other text of the link. port is the link's, 80 when it names none; path its path and query when not / and only when it fits app_path, else absent; hash its fragment when it has one and it fits app_hash, else absent. D takes it only from a terminal frame of the user's own machine (never a guest's), only while that frame's iframe is D's activeElement and document.hasFocus() is true, at most one a second per frame. With neither path nor hash, an app of that machine with that port opens beside the terminal at /, or comes forward if it is open. With either, D always asks first in its own chrome, showing the whole address, armed, even with the app open: only the user's click on its Open sends path and hash on, in the app's first init or, with its pane open, in go. With no app on that port, D asks in its own chrome before it makes one with its app.create, and the app then opens at path. path and hash go into the app's frame alone: never into app.create, a permit request, the stored layout, a log or an error report. It grants nothing by itself | `port` `port`; `path?` `app_path`; `hash?` `app_hash` | — |
| `at` | frame→D | an app's, only to a tab's own shell, never to D: where the content frame is now, its path and query and its fragment, read from its location on each load and in-page navigation, and sent when it changes. Nothing when the location does not fit app_path and app_hash, or is the frame's own start page. The shell writes it into its own address's fragment (#at=, with history.replaceState, never a new entry) and into its sessionStorage, so that a reload in the same tab opens the app there again without asking; an #at this tab did not write asks first. App script can forge it: it names only a page of the same app, which the app can open itself, and the shell takes nothing else from it. It grants nothing | `path` `app_path`; `hash?` `app_hash` | — |
| `bell` | frame→D | a terminal's: its program rang the bell (BEL), at most one a second. D takes it only from a terminal frame, at most 4 a second per frame: a mark on the terminal's tab while the terminal is not the one being looked at, and, with the user's own Notifications on and the page hidden, a notification in D's fixed words. It carries nothing and grants nothing | none | — |
| `status` | frame→D | a terminal's: its program's state, from OSC 7501's root record (docs/protocol/terminal-status.md); none when there is none (cleared, or the terminal reset). While a coding agent's session in the terminal says its state, that one instead: working, blocked while it waits for an answer this page may give (never in a guest's page), done when a turn this page saw at work has ended, idle before. Sent when it changes, at most 4 a second (the frame keeps the last). D takes it only from a terminal frame, at most 4 a second per frame, and shows its own fixed word for it on the terminal's tab; nothing of the program's text (msg, title, app) is carried. It grants nothing | `s` `"none"` \| `"idle"` \| `"working"` \| `"blocked"` \| `"done"` \| `"error"` | — |
| `agent` | frame→D | a terminal's, on a touch screen under 600 px wide: what the bar of its coding agent's conversation shows, so that the pane's own bar can show it in its place. state: none when the session has said none; layout: none when there is no such bar, or none for the pane to show. Sent when it changes. D takes it only from a terminal frame, at most 4 a second per frame, and shows its own fixed word for the state; nothing of the session's text is carried. It grants nothing | `state` `"none"` \| `"idle"` \| `"busy"` \| `"waiting"` \| `"ended"` \| `"reconnecting"`; `layout` `"none"` \| `"agent"` \| `"terminal"` | — |
| `pong` | frame→D | answer to ping. D counts it only from the frame it pinged (that iframe's window and origin, as every frame message) and only while a ping of its own is unanswered. Its absence, never its presence, makes D act: one ping unanswered for 5 s shows Not responding, and for an app's frame nothing more: its page may only be held, and is never loaded again for its silence. Two in a row make D load a terminal's frame again and connect anew, counted against the resource's reconnect limit (3 in 5 minutes), past which D takes the frame's document down and says the pane stopped. An app's script shares the frame's realm and can send or withhold it: it can cause no more than Not responding. It carries nothing and grants nothing | none | — |
| `timings` | frame→D | answer to timings_ask: a terminal's speed figures, durations measured in the frame and kept in its memory only. r: which renderer draws (xterm, or rows: the new terminal renderer). key: from a key typed at rest to the first animation frame after the output that followed it was drawn; open: from the frame document's start to the first animation frame after its first screen was drawn; back: from the frame shown again or a reconnect starting to the first animation frame after a current screen was drawn. opening: the page's own opening in steps, once any is known. Numbers and an enum only: no key, text or content. D takes it only from a terminal frame and only while an ask of its own is unanswered, and only shows it | `r` `"xterm"` \| `"rows"`; `key` `timing`; `open` `timing`; `back` `timing`; `opening?` `opening` | — |
| `clear` | D→clear page | sign-out cleanup; acted on only from window.parent === window.top with origin D | none | — |
| `cleared` | clear page→D | the origin's storage was cleared: caches and IndexedDB read back empty | none | — |
| `clear_failed` | clear page→D | a deletion timed out or storage did not read back empty; D keeps the origin pending | none | — |

## operation

Operation request document. sealed: the browser seals the document under the machine's secret (sealed_op); the CP relays the sealed bytes in operation.create.request and operation.request and never sees these. not_after is when the browser stops waiting for an answer, by its clock: the machine runs nothing it opens past not_after + 30 s by its own clock, nor anything whose not_after is more than 10 minutes and 30 s ahead of it (one of the two clocks is off), and answers either with failed, code expired, so a request the relay held back cannot run late. The idempotency key is the document's key; the machine keys idempotency on the opened document. Cap: 8188 B per message.

Envelope: `kind` (the message name), beside the message's own members.

| Name | Direction | When | Fields | Cap |
|---|---|---|---|---|
| `terminal.create` | browser→engine | create a terminal; target is the machine | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, cols: integer 2..1000, rows: integer 2..1000, cwd?: string path 1..4096 B} | — |
| `terminal.stop` | browser→engine | stop a terminal | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` `{}` | — |
| `app.create` | browser→engine | publish an app route; target is the machine | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, port: `port`, addr?: `"127.0.0.1"` \| `"::1"`, listener_uid?: one of integer 0..4294967295 \| `"none"`} | — |
| `app.discover`, from v3 | browser→engine | the owner's Connect an app asks which loopback ports the machine could serve now: run only when asked, nothing kept. Not read-only: listing reads tables only, but titles send one HTTP GET / to each of the owner's own listeners not on the engine's skip list on every request, and a listener that serves one client only (nc -l, a debugger waiting for its client) can be used up by it. The list comes back in the sealed reply's discovery. It grants nothing: connecting an entry is app.create, with all its checks | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"machine"`, id: `str16`}; `args` `{}` | — |
| `machine.update`, from v6 | browser→engine | the owner asked the machine to update Lem Engine to version, the release the control plane offers (me.response latest_engine_version), which the browser seals: the CP can neither choose the version nor send one. The engine decides: it starts an update only to a version newer than its own, to a release candidate only over a candidate of the same version, and its installer then installs only a release signed with the key the machine pinned, refusing a downgrade or a change of a persisted format. The update runs as a service of its own, outside the engine, which restarts on the new version and names it in hello; open terminals keep running. succeeded means the update started, or the engine already runs version; failed carries why. Owner only, and only an engine whose session negotiated v6 is sent one | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"machine"`, id: `str16`}; `args` {version: `release_version`} | — |
| `app.delete` | browser→engine | remove an app route | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"app"`, id: `app_id`}; `args` `{}` | — |
| `terminal.rename` | browser→engine | rename a terminal in any state it is listed in (a stopped or exited one keeps a name); only its label and updated_at change: its session, streams and origin (derived from IDs) are untouched. A label another terminal on the machine holds is refused name_taken; the terminal's own name, in any case or spacing, is not | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` {label: `label`} | — |
| `app.rename` | browser→engine | rename an app; only its label and updated_at change: its route, origin (derived from IDs) and open connections are untouched. A label another app on the machine holds is refused name_taken; the app's own name, in any case or spacing, is not | `key` `str16`; `not_after` `unix_ms`; `target` {kind: `"app"`, id: `app_id`}; `args` {label: `label`} | — |
| `share.grant`, from v2 | cp→engine | the owner confirmed a share, after a fresh re-authentication: the only operation that adds or widens access, and the owner's alone. The CP builds the document from the share it holds; the engine adds the share to its own list, or, for the same grant_id with the same grantee, resource and role, sets its new not_after (renew or shorten) and closes every connection the new value no longer admits. Any other change is a new share. Refused: a grantee who is the owner, a resource that does not exist or is not active, a grant_id that was revoked (a tombstone) or names another grantee, resource or role, not_after not after now or past the role's longest (terminal.typist 30 days, others 90 days, CP time). The role goes with the target's kind (the variants): terminal.viewer or terminal.typist on a terminal, app.user on an app. display is the grantee's name for the one-line notice in the terminal; the CP sends none on an app grant, and an engine ignores one. Only an engine whose session negotiated v2 is sent one; an app grant only one whose session negotiated v4, and an engine refuses an app grant, and an app guest permit, on a session below 4. repin (v4, an app grant only) is the owner's Continue sharing (share.repin.request): it names a share the engine holds, with the same grantee, resource, role and not_after, and the engine pins the program that serves the app's port now as the one guests may use, which clears held; it never adds a share (no such share, or any other value changed, is invalid_argument) and never changes not_after. An app must be running to be shared or repinned: when nothing of the app's listener UID listens on its port, or the program serving it cannot be told, the engine refuses the grant or the repin unavailable (retryable; nothing is recorded, and a refused repin keeps the old pin), so no pin is ever taken later | `key` `str16`; `not_after` `unix_ms`; and exactly one of {`target` {kind: `"app"`, id: `app_id`}, from v4; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"app.user"`, not_after: `unix_ms`, display?: string text 1..128 B, repin?: `true`}} \| {`target` {kind: `"terminal"`, id: `terminal_id`}; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"terminal.viewer"` \| `"terminal.typist"`, not_after: `unix_ms`, display?: string text 1..128 B}} | — |

## Types

| Type | Definition |
|---|---|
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
| `colour` | string `^#[0-9a-f]{6}$`. a colour, #rrggbb in lower case |
| `delegation` | string `^[A-Za-z0-9_-]{228,568}$` |
| `discovered_listener` | {port: `port`, addr: `"127.0.0.1"` \\| `"::1"`, foreign: boolean, uid?: integer 0..4294967295, user?: `printable64`, process?: string `^[\x20-\x7e]{1,64}$`, title?: string text 1..120 B}. one port: addr is the address app.create would pin, by its own precedence less the connect; foreign when the listener is not the engine's user's, with uid and user when it is one other user (absent when several users listen); process, a process name only (no command line, arguments, environment or path), and title, the first <title> of the page its GET / answered, made plain (at most 80 characters): both only for the engine's user's own listeners and only when the engine could get them. title is text a local program chose: shown as text, never as markup or a link |
| `family` | `"v4"` \\| `"v6"` |
| `https_url` | string `^https://[\x21-\x7e]{1,500}$` |
| `ice_server` | {urls: array of string `^(stun\\|turn\\|turns):[\x21-\x7e]{1,250}$` (1..4), username?: string `^[\x21-\x7e]{1,256}$`, credential?: string `^[\x21-\x7e]{1,256}$`} |
| `ice_servers` | array of `ice_server` (0..8). TURN credentials reach the resource frame, whose origin app script shares, so the CP mints them per connection and short-lived |
| `id16` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. 16 random bytes in base64url (jti, cid, sid, state_id) |
| `inventory_item` | one of {ref: {kind: `"terminal"`, id: `terminal_id`}, label: `label`, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, state: `"starting"` \\| `"running"` \\| `"stopping"` \\| `"stopped"` \\| `"exited"` \\| `"lost"` \\| `"failed"`, exit_code?: integer 0..255, attached: integer 0..64, last_attached_at?: `unix_ms`, unavailable?: boolean} \\| {ref: {kind: `"app"`, id: `app_id`}, label: `label`, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, upstream: {kind: `"loopback"`, port: `port`, family: `family`}, published: boolean, reachability: `"reachable"` \\| `"unreachable"` \\| `"foreign_listener"`}. what an inventory reports per resource, an allowlist |
| `key_fingerprint` | string `^[A-Z2-7]{4}(-[A-Z2-7]{4}){4}$`. the human fingerprint |
| `key_version` | integer 1..4294967295 |
| `label` | string label 1..64 B. UTF-8, no control or bidi characters, no # |
| `machine_id` | string `^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a machine ID in the only form the CP mints, m_ and a ULID; messages older than workspace_state version 2 take any str16 |
| `op_counter` | integer 1..2^53−1. the browser's counter for this machine, one more for every operation it sends there; the machine takes each value once, and none 64 or more below the highest it took |
| `op_error` | {code: `"not_found"` \\| `"permission_denied"` \\| `"invalid_argument"` \\| `"unsupported"` \\| `"unavailable"` \\| `"not_resolvable"` \\| `"foreign_listener"` \\| `"busy"` \\| `"idempotency_mismatch"` \\| `"interrupted"` \\| `"state_unavailable"` \\| `"too_large"` \\| `"name_taken"` \\| `"internal"` \\| `"expired"` \\| `"counter_behind"`, message: string text 1..256 B, retryable: boolean, listener?: one of {uid: integer 0..4294967295, user?: string `^[\x21-\x7e]{1,64}$`} \\| `"none"`}. name_taken: the label of a create or a rename is already another terminal's (or app's) on that machine, compared case-insensitively after trimming; final, and message names it (R). expired: the machine opened the request past its not_after, or one too far ahead of its own clock; final, and nothing ran. counter_behind: the request's counter is below the machine's window for this browser, whose count went back; nothing ran, and the reply's ctr_max is where the machine's count is |
| `op_id` | string `^op_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `op_reply` | {key?: `str16`, state: `op_state`, op_id?: `op_id`, target?: `target`, error?: `op_error`, discovery?: `app_discovery`, ctr_max?: integer 1..2^53−1}. the plaintext of sealed: the machine's one answer to one request; a request refused before it was opened has no key. queued or running: the operation with this key goes on, and the answer to it or to a later request for the same key carries the outcome. discovery: app.discover's list, on its success only. Rendered as text, never markup |
| `op_state` | `"queued"` \\| `"running"` \\| `"succeeded"` \\| `"failed"` |
| `opening` | {files?: integer 0..600000, signal?: integer 0..600000, connect?: integer 0..600000, screen?: integer 0..600000}. a terminal frame's own opening, in whole milliseconds a step: files, the document's start to its ready (the page and its files); signal, to the host's offer, the last before the session (the permit and the signalling); connect, to the session's handshake (the connection); screen, to the first animation frame after the first screen was drawn, only when the page stayed shown. A step is present once both its ends were |
| `origin` | string origin. serialized https origin |
| `p256_pub` | string `^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$`. an uncompressed P-256 public key, 0x04 ‖ X ‖ Y (65 bytes), in base64url |
| `permit` | string `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$` 0..16384 B. compact JWS |
| `platform` | {os?: string `^[a-z0-9_.-]{1,32}$`, engine_version?: `printable64`}. what a machine being enrolled tells the CP of itself; its name is not here, it is sealed in the ceremony |
| `port` | integer 1..65535 |
| `principal` | {iss: `origin`, sub: `str16`, ten: `str16`} |
| `printable64` | string `^[\x21-\x7e]{1,64}$` |
| `proto_version` | integer 1..65535 |
| `push_auth` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. a push subscription's 16-byte secret in base64url |
| `push_endpoint` | string `^https://web\.push\.apple\.com/[\x21\x22\x24-\x3e\x41-\x5b\x5d-\x7e]{1,485}$`. a browser's push endpoint at Apple's push service: no other host, no port, user, query or fragment, at most 512 bytes |
| `release_version` | string `^(0\\|[1-9][0-9]{0,8})\.(0\\|[1-9][0-9]{0,8})\.(0\\|[1-9][0-9]{0,8})(-rc\.[1-9][0-9]{0,8})?$`. a release version without its v: X.Y.Z, or X.Y.Z-rc.N for a release candidate |
| `reply_sig` | string `^[A-Za-z0-9_-]{85}[AQgw]$`. the machine's Ed25519 signature over lem-sealed-reply-v1 ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 key_version ‖ the request hash ‖ SHA-256(sealed): the browser opens no reply its pinned machine key did not sign for its own request |
| `resource_id` | string `^(trm\\|app)_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `resource_ref` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} |
| `roster_chain` | array of `roster_entry` (1..64) |
| `roster_entry` | string `^\{[\x20-\x7e]+\}$` 0..16384 B. one entry of an account's roster of browsers, as the browser that made it signed it: the JSON text of the entry (a checkpoint lists every member and a box for each, so up to 16 KiB). The relay passes it on unread; its holder parses it strictly and takes it only when it extends the roster it holds |
| `sdp` | string `^[\x20-\x7e\r\n]+$` 0..65536 B. printable ASCII, CR and LF only |
| `sealed` | string base64url 43728..43728 B. an operation's reply, sealed by the machine under its secret: base64url of nonce[12] ‖ AES-256-GCM over u32 length ‖ op_reply ‖ zeros to 32768 bytes, the request hash its associated data (protocol/device-v1-vectors.json, operation). Every reply is this one size |
| `sealed_op` | string base64url 10960..10960 B. an operation as a browser sealed it under the machine's secret: base64url of nonce[12] ‖ AES-256-GCM over u32 length ‖ the operation document ‖ zeros to 8192 bytes. Every request is this one size, so the bytes do not tell one operation from another |
| `secret_epk` | string `^[A-Za-z0-9_-]{86}[AEIMQUYcgkosw048]$`. base64url of an uncompressed P-256 public key (65 bytes) a browser made for one request for its machine's secret |
| `secret_sealed` | string `^[A-Za-z0-9_-]{166}[AEIMQUYcgkosw048]$`. base64url of the machine's one-time P-256 public key (65) ‖ nonce (12) ‖ AES-256-GCM of K_m (32 + 16): K_m sealed to the browser's secret_epk |
| `share_grantee` | {kind: `"user"`, sub: `str16`}. a Lem user, by user ID; publishing's grantee kinds come with its own version |
| `share_id` | string `^shr_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a share: shr_ and a ULID |
| `share_item` | {id: `share_id`, machine_id: `str16`, machine_alias?: `label`, resource: `resource_id`, resource_label?: `label`, upstream?: {port: `port`, family: `family`}, role: `share_role`, state: `share_state`, lifetime: `u53`, created_at: `unix_ms`, invite_expires_at: `unix_ms`, email?: string text 3..254 B, addressed?: boolean, joined_notice?: boolean, typist_connected?: boolean, owner_id: `str16`, owner_name: string text 1..128 B, owner_email?: string text 3..254 B, owner_provider: string text 1..64 B, grantee_id?: `str16`, grantee_name?: string text 1..128 B, grantee_email?: string text 3..254 B, grantee_provider?: string text 1..64 B, grantee_since?: `unix_ms`, not_after?: `unix_ms`, held?: `"listener_changed"`, ended_at?: `unix_ms`, end_reason?: `"resource_gone"` \\| `"machine_removed"` \\| `"lost_on_machine"` \\| `"owner_disabled"` \\| `"grantee_disabled"` \\| `"sharing_off"`}. one share as the owner or the grantee sees it. lifetime is how long, in seconds, the grant lives once given (the owner's confirm, or the acceptance of an invitation bound to an address); not_after is when it ends, CP time, once active. email is the address an invitation is bound to, shown to the owner only. addressed is true, to either party, while the invitation's acceptance will give access with no confirm by the owner: bound to an address, and made under a session the control plane kept; a link invitation, one made before that, and a share past acceptance wait for (or had) the owner's confirm and have none. joined_notice, to the owner only, is true while the share is active, was given on its acceptance, and the owner has not dismissed the notice of it (POST /v1/shares/{share_id}/dismiss). typist_connected, to the owner only and only in the owner's list (GET /v1/shares), of a terminal share, is whether a guest has ever connected under it while its role was terminal.typist, whatever its state now; absent, it is not known. owner_email and grantee_email are present only when a provider trusted for email (email_verified_trusted) verified them, and never, for the other party, once the share is in a final state; grantee_* are present once someone accepted or declined, and 30 days after a share ended only grantee_id remains. Names and emails are as the CP knows them, never text the other party typed. resource is a terminal (role terminal.viewer or terminal.typist) or an app (role app.user). upstream, an app share's only, is the app's port and address family as the owner's machine last reported it (the guest's frame needs it for init): to the owner, and to the grantee only while the share is active; absent for a terminal and once the app is gone from the machine's inventory. held, an active app share's only, to both parties, is present while the machine's engine reports the grant held (inventory.snapshot grants held): listener_changed, another program serves the app's port, and the guest's requests are refused until it is the pinned program again or the owner continues sharing (POST /v1/shares/{share_id}/repin) |
| `share_role` | `"terminal.viewer"` \\| `"terminal.typist"` \\| `"app.user"`. a share's role: Can view, Can type, Can use |
| `share_state` | `"invited"` \\| `"accepted"` \\| `"active"` \\| `"declined"` \\| `"cancelled"` \\| `"invite_expired"` \\| `"revoked"` \\| `"left"` \\| `"expired"` \\| `"ended"`. a share's place in its lifecycle: invited and accepted are pending; active is granted on the machine; the rest are final |
| `str16` | string `^[\x21-\x7e]{1,255}$`. 1-255 printable ASCII, the str16 grammar (machine, user, tenant, enrollment IDs, kid, opk) |
| `tab_jwk` | {kty: `printable64`, crv: `printable64`, x: string `^[A-Za-z0-9_-]{1,88}$`, y: string `^[A-Za-z0-9_-]{1,88}$`, d?: string `^[A-Za-z0-9_-]{1,88}$`, ext?: boolean, key_ops?: array of `printable64` (0..8)}. the tab key's public JWK as WebCrypto exports it. The CP takes it only with kty EC, crv P-256, x and y of 32 bytes each forming a point on the curve, and no d; it computes the RFC 7638 thumbprint itself |
| `tab_nonce` | string `^[A-Za-z0-9_-]{74}[AEIMQUYcgkosw048]$`. a tab nonce, 56 bytes in base64url: 16 random bytes, the issue time (8 bytes, big-endian Unix milliseconds) and HMAC-SHA-256 under a key the CP draws at start over the t host, the time and the random bytes. Opaque to the browser |
| `tab_sig` | string `^[A-Za-z0-9_-]{1,200}$`. a signature by the tab's key, base64url: ECDSA P-256 with SHA-256 in the IEEE P1363 form WebCrypto produces (r ‖ s, 64 bytes). The CP refuses any other length, DER included, only after it has spent the nonce or code the signature was for |
| `target` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} \\| {kind: `"machine"`, id: `str16`}. a resource, or the machine itself for *.create |
| `term_look` | {bg: `colour`, fg: `colour`, cursor: `colour`, sel: string `^#[0-9a-f]{6}(?:[0-9a-f]{2})?$`, ansi: array of `colour` (16..16), font?: string `^[A-Za-z0-9][A-Za-z0-9 ._+-]{0,63}$`, size?: integer 6..28, lh: integer 100..200, weight: integer 100..900, pad: integer 0..32, shape: `"block"` \\| `"bar"` \\| `"underline"`, agent?: {scheme: `"light"` \\| `"dark"` \\| `"terminal"`, size: integer 12..20, mono: boolean}}. how a terminal is drawn, as this browser keeps it: the background, text, cursor and selection colours (the selection's with an alpha where it lets the text show through) and the 16 of the palette; a font's name, tried before the page's own monospace fonts, letters, digits, spaces and . _ + - only, so that it never ends the quotes it is put in; the size in pixels (absent: the page's own, which a phone fits to its width), the line height in hundredths, the weight, the padding round the grid in pixels, and the cursor's shape; agent, how its Agent view is drawn: in the app's light or dark colours, or in the terminal's (scheme), its text size in pixels, and whether code is in the terminal's font (mono); absent, the app's light at 14 pixels. Only names and numbers: the colours of light and dark are the frame's own. The frame sets each through xterm.js's options and the style properties of its own elements, never into style text |
| `terminal_id` | string `^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `timing` | {n: integer 0..256, p50: integer 0..600000, p95: integer 0..600000}. one kind of a terminal frame's speed figures: n durations kept (the last 256 at most), their median and 95th percentile in whole milliseconds, both 0 when n is 0 |
| `transport` | `"auto"` \\| `"relay"` |
| `u53` | integer 0..2^53−1 |
| `ulid` | string `^[0-7][0-9A-HJKMNP-TV-Z]{25}$`. 26-character ULID, canonical upper-case Crockford base32 |
| `unix_ms` | integer 0..2^53−1. Unix time in milliseconds |
| `workspace_cell` | {workspace: integer 0..19, parent?: integer 0..14, weight: integer 1000..10000, split?: `"row"` \\| `"column"`, pane?: `workspace_tab_id`}. one node of a workspace's split tree: with split a split (row: children left to right; column: top to bottom), with pane a leaf showing that pane, with neither the empty pane. workspace is the index of its workspace; parent the position of its parent among that workspace's cells, absent for the root; weight its share of its parent in ten-thousandths (the root's 10000) |
| `workspace_item` | {id: `workspace_tab_id`, name?: string text 1..32 B}. one workspace of version 2: its own ID, made by the dashboard, and the name the user gave it, at most 32 UTF-8 bytes; unnamed, the dashboard labels it by its panes |
| `workspace_pane` | one of {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"terminal"`, ref: `terminal_id`, share_id?: `share_id`} \\| {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"app"`, ref: `app_id`, share_id?: `share_id`}. one pane of version 2, a view of one resource: its own ID (a version-1 tab's, migrated), the resource, and share_id when it is another user's resource through a share. No names. A share_id grants nothing: a connection through it is authorised when it is asked for |
| `workspace_state` | one of {v: `1`, tabs: array of `workspace_tab` (0..50), layout: `"single"` \\| `"split"` \\| `"stack"`, panes: array of string `^(?:[A-Za-z0-9_-]{8,32})?$` (2..2), focus: integer 0..1} \\| {v: `2`, workspaces: array of `workspace_item` (1..20), panes: array of `workspace_pane` (0..50), cells: array of `workspace_cell` (1..120)}. the user's workspace document, version 1 or 2. Version 1: the tabs in order, the layout, the tab in each pane and the pane in focus; beyond the schema the CP refuses a state whose tab IDs repeat, whose panes name a tab it lacks or the same tab twice, or whose single layout has a second pane or focus 1. Version 2: the workspaces in order, the panes, and every workspace's split tree as flat cells, grouped by workspace and in pre-order, so the document stays four levels deep; beyond the schema the CP refuses a version-2 state unless every rule holds: workspace IDs and pane IDs distinct, and no pane ID a workspace ID; every workspace has cells, grouped in ascending order; each tree in pre-order from a root of weight 10000, every parent an earlier split of the same workspace; a cell at most one of split and pane, a split 2 to 8 children of weights summing to 10000, a child split in the other direction; at most 8 leaves and 1 empty leaf a workspace; every pane in exactly one leaf and every leaf's pane present; no terminal and no shared resource (kind, machine_id and ref) in two panes, whatever share it is reached through, and no share_id in two panes; the user's own app may be in several |
| `workspace_tab` | one of {id: `workspace_tab_id`, machine_id: `str16`, kind: `"terminal"`, ref: `terminal_id`} \\| {id: `workspace_tab_id`, machine_id: `str16`, kind: `"app"`, ref: `app_id`}. a tab: its own ID and the resource it shows. No names: the dashboard takes them from the inventory |
| `workspace_tab_id` | string `^[A-Za-z0-9_-]{8,32}$`. a workspace tab's own ID, made by the dashboard; apart from the resource it shows, so one app can have two tabs |

## Control-channel close codes

| Code | Meaning |
|---|---|
| 4000 | Reconnect and authenticate again: the session's age limit, a changed anchor set, the CP restarting, or a socket that fell behind |
| 4001 | Any authentication failure, unknown machine included |
| 4002 | Protocol: oversize, malformed, unknown type or member, other `v` |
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
  channel to a new endpoint; a retired endpoint answers the upgrade 410 Gone, and the engine
  retries on its normal backoff, never reset.
- `hello.proto` lists every version the engine speaks; `hello_ack.proto` is the one the CP chose.
  From then on both ends send only that version's messages and members, with `v` equal to it.
  No common version: the CP closes 4003 instead of `hello_ack`, and an engine given a version it did
  not list closes 4003 too.
- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.
  What is marked "from vN" is refused, like an unknown member, in a message of an earlier version.
- Versions are cumulative, and the CP offers every one up to 10: an engine admits no connection
  on a session below 8, where the device proof cannot be carried, and runs no operation on one
  below 9; the CP answers a request for one 409 `engine_outdated`.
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
| 8 | the device proof: a connection opens only with a signature from one of the owner's browsers | `connection.offer.rs`, `connection.offer.rh`, `connection.offer.rc`, `connection.answer.rc`, `connection.answer.dk`, `connection.answer.dp`, `connection.answer.rs`, `connection.answer.rh`, `connection.answer.dg` |
| 9 | the operation proof: an operation runs only on a signature from one of the owner's browsers, sealed both ways | `operation.request.dk`, `operation.request.dp`, `operation.request.rs`, `operation.request.rh`, `operation.request.ctr`, `operation.request.rc`, control `secret.request`, control `secret.result` |
| 10 | the account's roster delivered to machines, and their signed acknowledgements | `connection.request.rc`, control `roster.deliver`, control `roster.ack` |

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
  have missed one seals the same document again, with a new counter, and sends it under the same
  key: the engine answers it from its operation log, keyed on the opened document.
- The CP checks that `hello.machine_id` is the machine that authenticated. It cannot read an
  operation: it mints the permit over the sealed bytes and relays them and the proof unchanged.

## The device proof (control v8)

A permit says what the control plane allows; it opens nothing by itself. A machine admits a
connection only when one of the owner's own browsers also signed for it, with a key that never
leaves that browser and that the machine learned in its own terminal (`lem approve`).

- **Device key.** ECDSA P-256 with SHA-256, the signature as r ‖ s (64 bytes). `dk` is SHA-256 of
  the uncompressed public key (0x04 ‖ X ‖ Y). A person is shown the first 8 bytes of `dk` in
  base32, the first 12 characters in groups of four.
- **Roster.** The account's list of its browsers: a chain of entries, each
  `{root, seq, prev, op, device {sig, box}, epoch, boxes, by, sig}`, signed over
  `lem-roster-v1` ‖ 0x00 ‖ root[32] ‖ u32 seq ‖ prev[32] ‖ str16 op ‖ u16 k ‖ k × (sig[65] ‖ box[65]) ‖
  u32 epoch ‖ u16 n ‖ n × (to[32] ‖ SHA-256(sealed)[32]) ‖ by[32]; an entry's hash is SHA-256 of
  those bytes and the signature. The first entry has seq 0, a zero prev, op `add`, and is signed by
  the browser it adds. `box` is the browser's P-256 encryption key: every member has one.
- **Roster ops.** `add` (a member adds a browser; at most 32 members), `remove` (a member removes
  one, itself included but never the last; the epoch goes up by one), `checkpoint` (at every
  seq that is a multiple of 32 and nowhere else: `members`, the whole set in order, in place of
  `device`) and `machine` (a member pinned a machine: `machine {id, key, mkv}` in place of `device`,
  signed after `by` as str16 id ‖ key[32] ‖ u32 mkv). An optional `note` (at most 512 bytes) is
  signed after all that as SHA-256(note). A chain may begin at a checkpoint; a holder keeps and a
  message carries at most 64 entries, from the last checkpoint at least 32 behind the head.
- **Account key.** 32 random bytes per epoch, boxed in `boxes` to members:
  the first entry to itself, an `add` to the browser it adds, a `remove` (a new key) and a
  `checkpoint` to every member. A box is ep[65] ‖ AES-256-GCM, key and nonce the 44 bytes of
  HKDF-SHA-256(ECDH(e, box), salt ep ‖ box, info `lem-roster-box-v1` ‖ 0x00 ‖ root ‖ u32 epoch ‖ to).
  A note is nonce[12] ‖ AES-256-GCM under HKDF-SHA-256(key, salt root, info `lem-roster-note-v1`
  ‖ 0x00 ‖ u32 seq): the name and time a browser shows. Vectors: `protocol/roster-v1-vectors.json`.
- **Where a machine learns of a removal (control v10).** From the chain a browser's answer
  carries, from `connection.request` `rc`, the account's chain as stored at `GET /v1/roster`, and
  from `roster.deliver`, which a browser asks for after a removal: the machine takes what extends
  its head before it judges anything. A browser is admitted, its restart taken and a pop-out tab's
  delegation honoured only while it is on the machine's roster and was not removed after the head
  it signed under.
- **M_ack** = `lem-roster-ack-v1` ‖ 0x00 ‖ str16 machine_id ‖ u32 mkv ‖ u32 pn ‖ root[32] ‖ u32 rs ‖ rh[32],
  Ed25519 by the machine key: the head a machine holds (`roster.ack`), pn how often `lem approve
  --replace` replaced its roster. A browser verifies it over its own root and drops one with a lower
  pn than one it took. A removal at seq r is confirmed on a machine by an acknowledgement with
  rs ≥ r whose rh is the hash the browser's own roster has at rs.
- **M_dev** = `lem-connect-device-v1` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖
  SHA-256(permit)[32] ‖ str16 res ‖ str16 act ‖ fp_H ‖ fp_B ‖ dk[32] ‖ u32 roster_seq ‖
  hash(head)[32], the fingerprints as in M_host (0x01 and 32 bytes). `connection.answer` carries
  `dk`, `dp` (the signature), `rs` and `rh` (the head signed under).
- **M_host** = `lem-connect-host-v1` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖
  SHA-256(permit)[32] ‖ 0x01 ‖ fp_H[32] ‖ u32 roster_seq ‖ hash(head)[32], the head the machine
  holds as it sends the offer. `connection.offer` carries `hp` (Ed25519 by the machine key), and
  `rs` and `rh`, that head; the `rc` of a first offer ends at it.
- **The host's check**, before it applies the answer: a roster is pinned; `rs` and `rh` name a
  head of it (a later sequence only with the entries that reach it, an earlier one only with the
  hash the roster had there; another hash is a fork and refused); `dk` is on the roster the
  machine then holds; `dp` verifies over M_dev built from the host's own values. So
  a proof for another connection, certificate, resource, action, machine or roster is refused,
  and a machine with no roster refuses every `connection.request` (`reason: device`).
- **The browser's check** of `hp` uses the machine key and key version it pinned at the ceremony,
  never a key the CP sends, and the offer's `rs` and `rh`; with no pin it asks for no connection.
  A first offer's `rc` must then end at exactly that head, its last entry's seq and hash; any
  other chain was put there by the relay, and the browser answers nothing and judges no roster.
- A machine admits no guest permit and no `share.grant`: a guest holds no key the machine has seen.

## The operation proof (control v9)

An operation runs only on the word of a browser on the machine's roster, and the control plane
that relays it learns that one happened, on which machine and when, and nothing of which. Its
permit names act `machine.operate` on the machine and nothing else.

- **K_m**, the machine's secret: 32 random bytes the engine makes and keeps, handed to a browser
  only sealed inside the link ceremony (`km`), and from browser to browser the same way.
- **Keys**: HKDF-SHA-256(K_m, no salt, info, 32 bytes), info = `lem-op-args-v1` (requests) or
  `lem-op-reply-v1` (replies) ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv.
- **Request** = nonce[12] ‖ AES-256-GCM(u32 length ‖ document ‖ zeros), 8192 bytes padded, no
  associated data: every request is 8220 bytes, whatever it asks.
- **M_op** = `lem-op-device-v1` ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv ‖
  RequestHash(request)[32] ‖ dk[32] ‖ u32 roster_seq ‖ hash(head)[32] ‖ u64 ctr; `dp` is the
  browser's signature over it. `ctr` is the browser's counter for this machine, one more for every
  operation, kept in one IndexedDB transaction under a lock.
- **The host's check**, before it opens anything: the permit; the roster head as for a connection;
  `dp`; then `ctr`, never taken before from `dk` and not 64 or more below the highest taken, which
  is on disk before anything runs (RFC 4303 §3.4.3), so no restart gives one back. Only then does it
  open the request; it runs the document's kind on its target, for the owner only. A tab's
  delegation reaches no operation.
- **Reply** = nonce[12] ‖ AES-256-GCM(u32 length ‖ `op_reply` ‖ zeros), 32768 bytes padded, the
  request hash its associated data; `sig` = Ed25519(E, `lem-sealed-reply-v1` ‖ 0x00 ‖ str16 cp_origin ‖
  str16 machine_id ‖ u32 mkv ‖ RequestHash(request)[32] ‖ SHA-256(sealed)[32]). Every request gets
  exactly one reply, refusals included, each 32796 bytes. The browser opens none its pinned machine
  key did not sign for a request it sent.
- What the control plane still sees: that an operation was asked of a machine, by which browser
  (`dk`) and its counter, when, and when its reply came back.
- Vectors: `protocol/device-v1-vectors.json`, `operation`.

## Linking a machine

The browser shows `lem approve lem1_<base64url(rid[16] ‖ s[16])>`; the person runs it in the
machine's terminal. `rid` names the meeting point at the CP (`link.*`), `s` never reaches it.

- k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 mac` | `lem-link-v1 enc`), 32 bytes each.
- Sealing is AES-256-GCM under k_enc: nonce[12] ‖ ciphertext and tag, the associated data the
  sender's label (below) ‖ rid.
- **Machine → browser** (`link.hello.request`): keys = E[32] ‖ str16 machine_id ‖ u32 mkv; sealed =
  `{hostname, km}`; mac = HMAC-SHA-256(k_mac, `lem-link-v1 responder` ‖ rid ‖ str16 kind ‖ keys ‖
  SHA-256(sealed)). The browser pins E, mkv and K_m for machine_id.
- **Browser → machine** (`link.reply.request`): sealed = `{name, dk, roster, floors}` (the roster's
  entries; floors empty for a machine); mac = HMAC-SHA-256(k_mac, `lem-link-v1 initiator` ‖ rid ‖
  keys ‖ root[32] ‖ u32 head_seq ‖ hash(head)[32] ‖ dk[32] ‖ SHA-256(sealed)).
- The machine pins the roster once the reply checks out against the token, and its terminal
  shows the browser's name and fingerprint from that message; it asks nothing. A roster that
  continues the one already pinned is taken the same way. A token from a browser that none of
  the pinned roster's browsers added is refused; `lem approve --replace`, for a person who has
  lost every approved browser, needs a terminal, lists the browsers it drops and asks for the
  word `replace`.
- Vectors: `protocol/device-v1-vectors.json`.

## Adding a machine

A machine is installed, enrolled and linked in one ceremony, the one above with the machine not
enrolled yet. Either side makes `rid` and `s` and shows them; the person carries them to the other.

- **From the dashboard**: the browser opens `rid` with `link.open.request` `enrol` and shows the
  install line with the token appended; `install.sh` hands the token to `lem install` in the
  environment. Keys as above.
- **From the bare install line**: the installer makes `rid` and `s` and writes the link
  `https://<cp>/add#k=<base64url(rid ‖ s)>` and a QR code of it to the controlling terminal only.
  k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 shown mac` | `lem-link-v1 shown enc`):
  a secret made for one way in opens nothing in the other. The page moves the fragment out of the
  address before anything else, so no request, log or `Referer` carries it.
- **Machine → browser** (`enrollment.start.request`, relayed as `link.hello.response`): keys =
  E[32] ‖ str16 "" ‖ u32 0, a machine not enrolled yet; sealed = `{hostname}`; mac as above. The
  CP learns E, the platform and nothing of the name.
- The browser checks mac, then `link.claim.request` has the CP file the enrollment under its
  account and fix the machine id. **Browser → machine** (`link.reply.request`, read with
  `enrollment.reply.request`): sealed = `{name, dk, roster, floors, enrol}`, enrol = `{machine_id,
  key_version, owner, tenant}`; mac as above. Only a machine not enrolled takes enrol, and it
  must.
- The machine checks mac, signs `M_confirm` for the owner and tenant enrol names, takes the
  confirmation only if its machine id, key version and owner are enrol's, and pins the roster.
  Its terminal shows the browser's name and fingerprint from the reply, and the account as the
  CP reports it (`enrollment.confirm.response` `account`); it asks nothing.
- One answer per `rid` at each end: the CP keeps one first message and one reply for it, ten
  minutes, and a second start with it is `conflict`. A machine already enrolled is never
  enrolled again this way.

## The roster

An account's browsers are a chain of entries. The first is made by the first browser and signed
by itself; every later one adds one browser and is signed by a browser already on the chain:

    {root, seq, prev, op: "add", device: {sig, box}, epoch, boxes: [{to, sealed}], by, sig}
    M = `lem-roster-v1` ‖ 0x00 ‖ root[32] ‖ u32 seq ‖ prev[32] ‖ str16 op ‖ u16 1 ‖ sig[65] ‖ box[65]
        ‖ u32 epoch ‖ u16 n ‖ n × (to[32] ‖ SHA-256(sealed)[32]) ‖ by[32]
    sig = ECDSA-P256-SHA256(by's key, M), low s  hash(entry) = SHA-256(M)

- An entry is taken only as the very next one: the same root, seq one more, prev the hash of the
  entry before, the epoch unchanged, a browser not yet on the chain, at most 32 browsers, and a
  signature by a browser the entries before it put on the chain. Any other op is refused, never
  skipped. box is all zero and boxes empty while browsers hold no box key; a machine bounds
  boxes (at most one, for the added browser) and does not open them.
- A machine holds the whole chain from `lem approve` on and it only grows: `connection.offer`
  shows it (`rc`), and `connection.answer` brings the entries the machine lacks (`rc`) with a proof
  under the longer head. The machine verifies them against its own head, writes the longer chain
  to disk, and then checks the proof. Nothing takes it back to a shorter chain.
- A browser whose chain the offer's continues takes the longer one. One whose chain neither
  continues nor is continued by the machine's does not connect: the two have forked.
- What a machine can tell: an entry no member signed, an entry out of order, and a chain that is
  not its own are refused. A proof that verifies under a member's key but names a head the
  machine's chain never had is a fork, signed by that member: refused and recorded for
  `lem status`. What it cannot tell: that entries exist which nobody has shown it (it then admits
  the browsers it knows, and a browser it does not know brings its own entries), and which of two
  branches a member signed came first: it keeps the one it saw first. A fork takes a member's
  key; a relay can cause one only by keeping two of the account's browsers from learning of
  each other's entries.

## Adding a browser

A browser on the roster shows a link with the same token as above; the browser being added takes
it. No machine takes part.

- **New browser → browser** (`link.hello.request`, kind `browser`, `POST /v1/links/{rid}/hello`):
  keys = sig[65] ‖ box[65]; sealed = `{name}`; mac as for a machine, over kind `browser`.
- **Browser → new browser** (`link.reply.request`; read with `GET /v1/links/{rid}/reply`): the
  browser appends an entry adding the new one and answers sealed = `{name, dk, roster, floors,
  machines, suffix}`: the whole chain, each machine it trusts as `{machine_id, pub, key_version,
  hostname}`, and the origin suffix it pinned when its key was made; mac as above, over the new
  head. The new browser takes it only when the mac verifies, the chain verifies, it is itself on
  it and the suffix is the one its own page names; it then holds that chain and those machine
  keys. The first machine it connects to learns of it from its answer's `rc`.
- A browser keeps the origin suffix its key was made under (or was given here) with the key,
  and makes every frame and tab origin, and the tab origin a delegation signs, under it. A
  page that names another suffix, which is data its server put there, connects nothing.
- Both routes need the session of the user who opened rid; the token's secret is what each side
  believes.

## ICE restart

An established connection's ICE path is replaced without a new connection: DTLS, SCTP and the data
channel stay, nothing in flight is lost and no permit is spent. The host stays the only offerer.

- The dashboard sends `connection.restart {cid}` on the signaling socket it has now. A socket that
  closes leaves its connections with the CP, not extended, until their lease lapses or a restart
  takes them back; revocation still finds them.
- The CP takes one back only for the same user, sign-in, tab session and key, from the connection's
  own socket or one whose socket closed; established, within its lease, no restart in flight (10 s)
  and none in the last 5 s, on an engine session at v5. It re-checks what a lease extension
  checks and revokes on the host a connection that fails. Anything else gets the uniform
  `connection.error {code: rejected}`, as an unknown `cid` does.
- Accepted, the CP mints fresh ICE servers charged as a new connection's (relay only with no relay to
  give is refused), extends the lease, answers `connection.restarting` and sends the host
  `connection.restart`.
- The host paces restarts a second shorter (9 s, 4 s), so it never refuses one the CP accepted; any
  refusal ends the connection. It keeps its certificate and transport policy, and sends a new
  `connection.offer` with the same fp_H and a fresh `hp`. The dashboard checks both; the host takes
  one `connection.answer` whose fp_B is `cnf` and whose device proof is by the same browser, and
  ends the connection on any other.
- The offer, the answer and up to 100 candidates each way are counted again from each restart.
- The host then sends stream-0 `session.ping`; on its `session.pong` it checks again that the
  peer's certificate is `cnf` and, for relay only, that the selected pair is relayed, and only then
  sends `connection.established`. ICE alone never does.
- `connection.disconnected` is at most once per connection in 5 s, never during a restart, and ends
  nothing.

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
ends the candidates. Receivers accept at most 100 per `cid`.

## Data-plane frames (not seen by the control plane)

These travel inside the DTLS data channel between the host and the resource frame.

| Name | Direction | When | Fields |
|---|---|---|---|
| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `"session.hello"`; `cid` `id16` |
| `session.ping` | host→frame | in an ICE restart, once the host took the restart's answer: an SWSP control frame, SYN\|FIN | `type` `"session.ping"`; `n` 16 random bytes, base64url |
| `session.pong` | frame→host | the answer to `session.ping`; the host takes one whose `n` is the restart's | `type` `"session.pong"`; `n` as received |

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
only: below); empty, none of them.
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

SYN `{"type":"file","resource":<trm_ id>,"into":"paste"|"here","folder","name","size"}`, no
other member; `folder` with `here` only, and required there by an engine whose terminal SYN reply
says `"folder_checked":true`; the page sends it to such an engine only, and to one without the
marker today's SYN, which that engine takes. `paste` puts the file in
`~/.lem/pasted`, named for when it came with the name's extension, deleted after seven days;
`here` in the folder of the terminal's program in front, under its name without control or format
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
connection ending leaves nothing. A folder whose name has a control or format character is
`unsupported`, since the page types the path; no permission to write there is
`permission_denied`.

SYN `{"type":"folder","resource":<trm_ id>}` asks where a dropped file would go: an empty SYN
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
the Files panel. No path is the folder of the terminal's program in front, `"~"` the user's home,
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

SYN `{"type":"agent","resource":<trm_ id>,"v":1[,"from":{"epoch","seq"}]}`, no other member, reads the
coding agent that runs in the terminal, for a permit to type in it, the owner's or a guest's, and
only where the terminal's SYN reply said `"agent":true`, which it says whether or not one runs. A
guest's opens only while they are attached to type and ends with the last such attachment; a fifth
of one guest's is `unavailable`. The engine answers `{"v":1}`; its DATs are then one run of bytes,
JSON objects of at most 1024 KiB each on a line of its own, and a DAT may end anywhere in one.

| `kind` | Members | |
|---|---|---|
| start | epoch (16 hexadecimal digits), resumed, cut, can, session | first, and again whenever the session changes: unless resumed, all that came before is void. session is `{agent,version,id,cwd}`, or null while no agent runs; can names the actions it takes; cut says older items are missing |
| ready | | all there was has been sent |
| message | seq, id, at, role, text, done, source?, agent?, cut? | a whole message: role `user`, `assistant`, `thinking`, or `summary`, the agent's own of what it no longer holds; not done, deltas follow; source, of a user's, `terminal`, `lem` or `other`; agent, the id of the tool whose subagent it is of, or of that subagent where the tool is not known |
| delta | seq, id, text | more of message id |
| tool | seq, id, at, name, input?, state, agent?, cut? | a tool's call: state `writing`, `running`, `done`, `failed`, `refused` or `stopped` |
| result | seq, id, state, text, patch?, cut? | of tool id, with its new state; patch is a list of `{oldStart,oldLines,newStart,newLines,lines}` |
| question | seq, id, at, tool, state, questions, answers?, by? | what the agent asks the person about its call of tool id: questions is a list of `{question,header,multi,options}`, each option `{label,description}`; state `open`, `answered` or `gone`; answers, once answered, the labels or words given to each question, by its words; by `terminal` or `lem` |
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
| decide | id, epoch, question, answers | answers an open question: answers has each of its questions, by its words, with one label or the person's own words, or for a question with multi as many as it has |
| set | id, epoch, model or mode | changes the session's model to one of those its last choices named; mode is a member of the form, and no mode is offered (below) |
| command | id, epoch, name, args? | runs one of the slash commands its last commands named, without the slash; args, at most 16 KiB, is handed to the agent's own command runner as data: Lem types nothing and runs no shell, and a command does with its args what it does when typed |
| push | id, endpoint, p256dh, auth, key | gives the machine a browser of the owner's to tell, by a push notification, that an agent waits or has finished: the browser's own push subscription |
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
sends the notification itself: fixed words ("A session needs you", "A session finished") sealed to
the browser (RFC 8291), under a token it signs with key.

files, only where can names `attach`, are 1 to 16 absolute paths of at most 4 KiB each, files the page
put on the machine first over the file stream; with files, text may be empty. Only the owner's
permit may name any, and each must be a regular file in the paste folder under a name Lem gave it,
or under the folder the terminal works in, reached through no link: else the outcome is
`invalid`, `unsupported` for anyone but the owner or a terminal that is gone, `failed` when the
terminal service does not say in time where the terminal works or that folder's name cannot be
typed, and nothing is sent. The check keeps guests from handing the agent files and keeps the
paths to what Lem wrote or the terminal's folder holds; it keeps nothing from the owner, whose
agent may read their files anyway. can names `attach` to the owner's page alone. The agent is
given the paths after the message's text, each one word as a shell reads it, as a terminal types a
file dropped on it; a path that would begin the message is quoted, as a message that begins with `/`
would be a command.

set and command are the terminal owner's alone too, and name what the session offered byte for byte:
anything else is `unsupported`. No permission mode is offered: choices' modes is always empty, and a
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

### Agent setup stream

Adds Lem's plugin to the user's Claude Code on this machine, or removes it: its files in Lem's own
folder, and two entries in Claude's `settings.json`. For the owner's own permit to type in the
terminal only, and only where its SYN reply said `"agent_setup":true`; anyone else, and everyone
while the account has no agent view, is reset `not_found`. No `mode`.

SYN `{"type":"agent-setup","resource":<trm_ id>,"do"[,"digest"]}`, no other member, one ask a stream:

| `do` | `digest` | |
|---|---|---|
| `state` | none | what there is now |
| `plan-install`, `plan-remove` | none | the same, and exactly what would change; writes nothing |
| `install`, `remove` | the plan's | does what that plan said |

The engine answers an empty SYN, a JSON document as DATs, and a FIN:
`{"state"[,"why"][,"claude"][,"plan"][,"error"]}`. The document is untrusted text to the page.

- `state`, as it is after the ask: `no_claude`, `not_installed`, `installed`, `outdated` (the files
  are another engine's) or `broken`, with `why`: `settings` (they cannot be read, or name only half of
  it), `off` (switched off in Claude), `files` (not as Lem wrote them) or `record` (Lem does not know
  that it was agreed to). `claude` is Claude Code's version, when it can be told.
- `plan`: `{"action","settings"[,"target"][,"creates"][,"deletes"],"changes","folder","files","digest"}`.
  `settings` is the file and `target` where it leads when it is a link; `creates` and `deletes` say the
  file itself comes or goes. Each of `changes` is `{"path":[key,key][,"old"][,"new"]}`, an absent
  member an entry that is not there. `folder` is the plugin's, with `files`, each
  `{"name","size","sha256"}`, written whole or removed. Nothing else of the settings is told.
- `error`, when the ask was refused: `changed` (this is not what was last shown on this connection, or
  no longer what would change: ask for the plan and show it again), `busy`, `no_claude`, `old_claude`, `not_installed`, `settings_invalid` (not plain
  JSON, comments among it), `settings_unsafe` (not a regular file of this user's alone, or not
  writable), `conflict` (an entry of another `lem` is there), or `failed`.

The digest covers the settings file's whole text and mode, the new text, and the plugin's files:
when any of it is different at the `install` or `remove`, nothing is written. It is good for one
`install` or `remove`, whatever comes of it, on the connection that asked for the plan, and until
the engine is asked for another plan.

The plugin connects to Lem on `session.start` in an interactive Claude Code terminal session.
If Claude Code was running during installation, exit it and run `claude --continue` in the same
terminal. Reloading plugins alone does not start a session.

An engine that starts after an update replaces the plugin's files with its own where they and the
record of the yes are still there and the plugin is on in Claude; it writes nothing otherwise.

`lem install` on a machine with Claude Code adds the plugin by the same plan, without this stream,
once the machine is enrolled and Lem runs: running the installer is the yes, and it prints what it
changed. It does not where the user took the plugin out (here or with `lem plugin remove`), where it
was agreed to before, where Claude Code's version cannot be told, or with `--no-plugin`; `lem
update` never adds it.

Two things the engine does not see, and `installed` is said all the same: settings an organization
manages for Claude Code, which can block the marketplace or the plugin; and a `CLAUDE_CONFIG_DIR` set
only in the user's shell, where Claude reads other settings than the ones the engine changes.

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

**The `t` host** reads and sets no cookie. A top-level `GET` or `HEAD` navigation (`Sec-Fetch-Dest:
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

**Endings.** A tab session ends with its sign-in (`signed_out`, or `expired`), its share (`share_ended`), its machine
(`gone`) or a 65th tab session (`replaced`); a sign-out turns the sign-in's `replaced` and `gone` rows into `signed_out`.
Ending one revokes its read tokens and connections and closes its sockets at once. Ended rows are kept
30 days, so a tab loaded later learns why.

## Frames

Every `message` event is taken only from the expected window and origin, with no ports transferred,
and then checked against the schema (`acceptFrameEvent` in `lem-wire.js`).
