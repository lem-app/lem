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
| [control](#control) | 24 | 256 KiB | `v: 1` in every message |
| [signaling](#signaling) | 16 | 96 KiB | `v: 1` in every message |
| [http](#http) | 54 | 256 KiB | `/v1/` in the path |
| [frame](#frame) | 25 | 80 KiB | `v: 1` in every message |
| [operation](#operation) | 8 | 16 KiB | the carrying channel's |
| **total** | **127** | | |

## control

Engine ↔ control plane control channel. WSS /v1/engine/control; the engine dials with full TLS validation. Defined by ADR-0002 §7.1; ADR-0004 §9. Cap: 256 KiB per message.

Envelope: `type` (the message name), `v` integer 1..5, `id` `ulid`, beside the message's own members.

| Name | Direction | When | Fields | Cap | ADR |
|---|---|---|---|---|---|
| `auth.challenge` | cp→engine | first message after the socket opens; single use, valid 30 s | `challenge` `b64_32` | — | ADR-0002 §7.1 step 2 |
| `auth.response` | engine→cp | answer to auth.challenge; sig is Ed25519(M_auth) by the device key | `machine_id` `str16`; `key_version` `key_version`; `continuity_token?` `b64_32`; `engine_time` `unix_ms`; `sig` `b64_64` | — | ADR-0002 §7.1 step 3 |
| `auth.ok` | cp→engine | after the checks of §7.1 step 4 pass; carries the session's permit anchors (a changed set closes every socket with 4000, there is no separate trust update) | `continuity_next` `b64_32`; `permit_anchors` `anchors` | — | ADR-0002 §7.1 step 5, §11 |
| `hello` | engine→cp | after auth.ok; proto lists the versions the engine speaks and always holds 1. auth.*, hello and hello_ack are frozen at v1 forever on /v1/engine/control (v0.1.4 renamed their members by moving the channel to this endpoint, not by raising v: ADR-0002 §7.1) | `engine_version` `printable64`; `proto` array of `proto_version` (1..8), containing `1`; `machine_id` `str16`; `state_id` `id16`; `inventory_seq` `u53`; `degraded?` `"state_lost"` \| `"newer_schema"`; `capabilities` array of {provider: string `^[a-z0-9_.-]{1,32}$`, available: boolean, reason?: string text 1..128 B, version?: `printable64`, has: array of `"terminal.persistent"` \| `"terminal.survives_engine_restart"` \| `"terminal.view_only"` \| `"app.upstream.loopback"` \| `"app.upstream.container"` \| `"host.linger"` (0..8)} (0..8) | — | ADR-0004 §9; ADR-0002 §7.1 |
| `hello_ack` | cp→engine | answer to hello, frozen at v1 forever on /v1/engine/control because it is sent before the choice takes effect; proto is the chosen version, one the engine listed (else the engine closes 4003); from here on both sides send only that version's types and members. server_time anchors CP time (ADR-0002 §7.3), policy_epoch only ever raises policy_epoch_max. origin_suffix and origin_port are the CP's resource-origin configuration (ADR-0003 §3, §8.4), from which the engine computes an app's own origin for the Origin rule (ADR-0003 §6.2); origin_port is absent for 443, never 443 itself (engines refuse it with 4002, and lem-control refuses to start so configured) | `proto` `proto_version`; `server_time` `unix_ms`; `policy_epoch` `u53`; `origin_suffix` string `^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$` 0..200 B; `origin_port?` integer 1..65535 except 443 | — | ADR-0004 §9; ADR-0002 §7.3; ADR-0003 §6.2 |
| `engine.notice` | engine→cp | the engine detected something the owner should see; cp_clock_regression: a re-anchor moved CP time back by value ms, more than the 30 s tolerance (ADR-0002 §7.3) | `code` `"cp_clock_regression"`; `value` `u53` | — | ADR-0002 §7.3 (ruling A1) |
| `continuity.ack` | engine→cp | after continuity_next is persisted (fsync, rename, directory fsync); the CP routes nothing before it | none | — | ADR-0002 §7.1 step 6 |
| `heartbeat` | both | keepalive | `ts` `unix_ms` | — | ADR-0004 §9 |
| `inventory.snapshot` | engine→cp | after hello and whenever the reconciler sees a change (debounced 1 s); replaces the CP's view, never deletes. From v2 (sharing): grants is the engine's share list, the authority for who may connect (absent: none); attached_by is who is attached to each terminal now and how, the owner included (presence; absent: no one). It is a top-level list, not a member of each terminal item, because a list of objects there would nest five levels deep. From v4 (sharing apps, ADR-0013): a grant's held is listener_changed while a program other than the one pinned for guests serves the app's port, so the engine refuses the guests' requests (the owner's are untouched); absent, the grant is not held. An attached_by entry may name an app, with mode use: one per connection that has had a stream to the app admitted, the owner's included, until its lease ends (not one per request) | `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `grants?` array of {id: `share_id`, resource: `resource_id`, grantee: `share_grantee`, role: `share_role`, not_after: `unix_ms`, held?: `"listener_changed"`, from v4} (0..256), from v2; `attached_by?` array of one of {resource: `terminal_id`, sub: `str16`, mode: `"control"` \| `"view"`} \| {resource: `app_id`, sub: `str16`, mode: `"use"`}, from v4 (0..1024), from v2 | — | ADR-0004 §8, §9; ADR-0010 §6.2, §7.3; ADR-0013 §5.2, §9.1 |
| `inventory.ack` | cp→engine | after a snapshot is stored; carries seq and nothing else | `seq` `u53` | — | ADR-0004 §6.3, §9 |
| `operation.request` | cp→engine | the owner asked for an operation; request is base64url of the exact operation document bytes the CP hashed into the permit's rqh | `request` string base64url 2..21846 B; `permit` `permit` | — | ADR-0004 §9; ADR-0002 §8.2 |
| `operation.result` | engine→cp | on accept (queued/running) and on finish; also not_found for a refused request. request_id echoes the operation.request envelope id, so a refusal before the key is known is still correlated; reason is the §8.3 audit code of a refused permit or document and is never relayed. From v3 (app discovery): sealed is the succeeded app.discover's answer, sealed to the reply_key its document carried, so the CP relays bytes it cannot read; on no other result | `request_id` `ulid`; `key?` `str16`; `op_id?` `op_id`; `state` `op_state`; `target?` `target`; `error?` `op_error`; `reason?` `audit_reason`; `sealed?` string base64url 110..77824 B, from v3 | — | ADR-0004 §9; ADR-0002 §8.3; ADR-0004 §4.4 |
| `policy.revoke` | cp→engine | a revocation event (ADR-0002 §10 table); epoch only ever raises policy_epoch_max. From v2 (sharing): grants are shares the engine deletes, keeping each ID as a tombstone for 180 s of CP time so it is never added again, and closing every connection admitted under them (stop sharing, leave, block, account disabled, reconciliation) | `epoch` `u53`; `permit_ids` array of `id16` (0..1000); `grants?` array of `share_id` (0..1000), from v2 | — | ADR-0004 §9; ADR-0002 §10; ADR-0010 §6.2 |
| `lease.extend` | cp→engine | every 120 s while the connection's own user, session and opening signaling socket are valid | `cid` `id16` | — | ADR-0002 §10 |
| `connection.request` | cp→engine | a browser opened a connection (signaling connection.open); the only connection entry | `cid` `id16`; `permit` `permit`; `transport?` `transport`; `ice_servers` `ice_servers` | 16 KiB | ADR-0002 §9 |
| `connection.offer` | engine→cp | after the §8.3 checks pass; hp is Ed25519(M_host). From v5, once more per restart (connection.restart), with the same fp_H | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64` | — | ADR-0002 §9 |
| `connection.answer` | cp→engine | the browser's answer, relayed; once per offer | `cid` `id16`; `sdp` `sdp` | — | ADR-0002 §9 |
| `connection.ice` | both | trickled candidates, relayed; at most 100 per cid in each direction, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — | ADR-0002 §9; ADR-0003 §5 |
| `connection.error` | engine→cp | the host refused connection.request or closed during the handshake; reason is for the CP's audit and is never relayed | `cid` `id16`; `code` `"rejected"`; `reason` `audit_reason` | — | ADR-0002 §8.3 |
| `connection.established` | engine→cp | after the post-DTLS certificate check passes. After a restart (v5), only once the certificate is still cnf, a relay-only connection's pair is still relayed, and a stream-0 session.ping has had its session.pong: never on ICE alone | `cid` `id16` | — | ADR-0002 §9 |
| `connection.closed` | engine→cp | the host ended an established connection (lease end, revocation, peer close) | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"` | — | ADR-0003 §5 (CP-relayed host close) |
| `connection.restart`, from v5 | cp→engine | an ICE restart of an established connection (ADR-0017): the browser asked for it (signaling connection.restart) and the CP re-checked the connection's authorisation and re-homed it to the asking socket; ice_servers are fresh, minted for the restart and charged as a new connection's, as the host gets them on connection.request (the STUN entries alone unless the connection is relay only). The engine restarts only a connection it holds established, whose lease grants now, with no restart in flight and none in the last 5 s; it keeps the connection's certificate and ICE transport policy, sends a new connection.offer with the same fp_H and a fresh hp, and takes one connection.answer whose fp_B is cnf. A restart it refuses ends the connection | `cid` `id16`; `ice_servers` `ice_servers` | 16 KiB | ADR-0017 §2, §4 |
| `connection.disconnected`, from v5 | engine→cp | an established connection's ICE went disconnected on the host, at most once per connection in 5 s and never during a restart: the browser's word to ask for a restart (ADR-0017 §2, trigger c). It ends nothing and grants nothing | `cid` `id16` | — | ADR-0017 §2 |
| `disconnect` | both | before closing the socket with the same code | `code` `4000` \| `4001` \| `4002` \| `4003` \| `4009` \| `4010`; `reason` string `^[\x20-\x7e]{0,123}$` | — | ADR-0004 §9; ADR-0002 §7.1, App. B |

## signaling

Browser (dashboard) ↔ control plane signaling channel. WSS on cp_origin, cookie-authenticated, Origin must be the dashboard origin. Defined by ADR-0002 §9; ADR-0003 §5. Cap: 96 KiB per message.

Envelope: `type` (the message name), `v` `1`, `id` `ulid`, beside the message's own members.

| Name | Direction | When | Fields | Cap | ADR |
|---|---|---|---|---|---|
| `connection.open` | browser→cp | after POST /v1/connections returned cid; the CP then sends connection.request to the host. A guest connection (one under a share, terminal or app) is sent only to the engine session its permit was minted for: if the machine's engine reconnected between the create and the open, the open is rejected (connection.error, code rejected) and its permit revoked, and the client creates a new connection, with a fresh permit, to retry | `cid` `id16` | — | ADR-0002 §9 |
| `connection.offer` | cp→browser | the host's offer, routed only to the session that owns cid | `cid` `id16`; `sdp` `sdp`; `hp` `b64_64` | — | ADR-0002 §9 |
| `connection.answer` | browser→cp | after the browser verified HP and the frame answered with fp_B | `cid` `id16`; `sdp` `sdp` | — | ADR-0002 §9 |
| `connection.ice` | both | trickled candidates; at most 100 per cid | `cid` `id16`; `candidate` `candidate` | — | ADR-0002 §9 |
| `connection.error` | cp→browser | the host refused or the CP could not route; uniform, no reason | `cid` `id16`; `code` `"rejected"` | — | ADR-0002 §8.3 |
| `connection.established` | cp→browser | the host reported the connection established | `cid` `id16` | — | ADR-0002 §9 |
| `connection.closed` | cp→browser | the host ended the connection; a reconnect is the dashboard's decision (3 per resource per 5 min) | `cid` `id16`; `reason` `"lease"` \| `"revoked"` \| `"peer"` \| `"failed"` | — | ADR-0003 §5 |
| `connection.client_error` | browser→cp | the browser aborted: host identity check failed, or the answer's fingerprint was not fp_B | `cid` `id16`; `code` `"host_identity_check_failed"` \| `"answer_fingerprint_mismatch"` | — | ADR-0002 §9 |
| `connection.restart` | browser→cp | the dashboard asks for an ICE restart of an established connection it opened (ADR-0017): its signaling socket reopened, the browser came online, or the host said the connection's ICE went disconnected. The CP takes the connection back on this socket only for the same user, sign-in session and tab session and key (none for the dashboard's), established, within its lease, with no restart in flight and none in the last 5 s, on an engine session at version 5, and only after every check of the lease's extension passes again; then it answers connection.restarting and sends the host connection.restart. Anything else gets the uniform connection.error, the same for an unknown cid; a connection that is no longer allowed is also revoked | `cid` `id16` | — | ADR-0017 §2, §4 |
| `connection.restarting` | cp→browser | the CP accepted connection.restart: the fresh ICE servers for the restart (minted and charged as a new connection's; STUN only, as for a new connection, when the relay allowance is used up or unavailable and the connection is not relay only). The host's new connection.offer follows, then the same answer, ICE and established as on the first round, each at most as often | `cid` `id16`; `ice_servers` `ice_servers` | — | ADR-0017 §2 |
| `connection.disconnected` | cp→browser | the host said an established connection's ICE went disconnected (control connection.disconnected), relayed only to the socket that holds the connection, at most once per connection in 5 s. A hint for the dashboard to ask for a restart; it ends nothing | `cid` `id16` | — | ADR-0017 §2 |
| `operation.result` | cp→browser | the engine's operation.result, relayed to the session that requested the operation and to no other. error.message comes from the engine (format-checked on intake): the dashboard renders it as text, never as markup. sealed is relayed as the engine sent it, on an app.discover's result only | `machine_id` `str16`; `key` `str16`; `op_id?` `op_id`; `state` `op_state`; `target?` `target`; `error?` `op_error`; `sealed?` `sealed` | — | ADR-0004 §9 (relay: this contract); ADR-0004 §4.4 |
| `heartbeat` | both | keepalive | `ts` `unix_ms` | — | this contract |
| `tab.challenge` | cp→browser | the CP's first frame on a tab's signaling socket (GET /__lem/tab/signaling on a t host, ADR-0014 §5.2), before anything else is sent or taken: a nonce for this socket only, valid 60 s, accepted on this socket and nowhere else | `nonce` `tab_nonce` | — | ADR-0014 §5.2 |
| `tab.auth` | browser→cp | the shell's answer to tab.challenge, within 5 s, else the socket is closed 4002 and nothing was sent on it: jkt names the tab session's current key and sig is that key's signature over "lem-tab/1 socket" LF <the t origin> LF <the challenge's nonce>. Anything else first, a key the tab session does not hold now, or a bad signature closes the socket (4002; 4001 when the tab session has ended). From then on the socket carries the signaling channel's connection messages and heartbeat for connections made under this tab session with this key only, and tab.copy; its authority is fixed here and no later message adds to it | `jkt` `b64_32`; `sig` `tab_sig` | — | ADR-0014 §5.2 |
| `tab.copy` | cp→browser | the owner lowered program copy for the machine in the dashboard (tab.copy.request): this tab session's copy mode is now copy, never higher than it was. The shell passes it to its terminal frame as the dashboard's copy message does | `copy` `"off"` \| `"ask"` | — | ADR-0014 §9 |

## http

HTTP API bodies (enrollment, dashboard). HTTPS on cp_origin, JSON bodies; errors are application/problem+json (the problem body). Defined by ADR-0002 §4, §6, §9; ADR-0004 §9. Cap: 256 KiB per message.

No envelope: the endpoint names the body.

| Name | Direction | When | Fields | Cap | ADR |
|---|---|---|---|---|---|
| `enrollment.start.request` | engine→cp | `POST /v1/enrollments`. the engine generated its key; unauthenticated, rate limited | `device_pub` `b64_32`; `hints` `hints` | 4 KiB | ADR-0002 §6 |
| `enrollment.start.response` | cp→engine | `201` | `enrollment_id` `str16`; `device_code` `b64_32`; `user_code` `user_code`; `verification_uri` `https_url`; `enroll_challenge` `b64_32`; `expires_in` integer 1..600; `interval` integer 1..60 | — | ADR-0002 §6 |
| `enrollment.exchange.request` | engine→cp | `POST /v1/enrollments/exchange`. polled every interval; slow_down adds 5 s; pending states are problems (authorization_pending, slow_down, expired_token, access_denied) | `device_code` `b64_32` | 4 KiB | ADR-0002 §6 |
| `enrollment.exchange.response` | cp→engine | `200`. the enrollment was approved; reveals the approver to the holder of device_code. approver.email is absent when the provider sent none: the engine then warns that the account has no email address, shows the issuer and owner_user_id as the identity, and refuses non-interactive enrollment; email_verified is then false | `enrollment_id` `str16`; `approver` {name: string text 1..128 B, email?: string text 3..254 B, email_verified: boolean, issuer: `https_url`}; `tenant` {id: `str16`, name: string text 1..64 B}; `owner_user_id` `str16`; `replaces_machine_id?` `str16` | — | ADR-0002 §6 |
| `enrollment.confirm.request` | engine→cp | `POST /v1/enrollments/confirm`. after the local yes or the --expect-* match; sig is Ed25519(M_confirm) | `device_code` `b64_32`; `decision` `"accept"` \| `"reject"`; `sig` `b64_64` | 4 KiB | ADR-0002 §6 |
| `enrollment.confirm.response` | cp→engine | `200 (accept; reject answers 204 with no body)`. the Machine was created | `machine_id` `str16`; `key_version` `key_version`; `owner` `principal`; `continuity_token` `b64_32`; `permit_anchors` `anchors` | — | ADR-0002 §6 |
| `enrollment.lookup.request` | browser→cp | `POST /v1/enrollments/lookup`. the signed-in human typed a user_code; counts towards the failure limit | `user_code` `user_code` | 4 KiB | ADR-0002 §6 (approval page) |
| `enrollment.lookup.response` | cp→browser | `200`. what the approval page shows before approving; start_network is the IPv4 /24 or the IPv6 /48 the start came from, never the address | `enrollment_id` `str16`; `hints` `hints`; `key_fingerprint` `key_fingerprint`; `start_network` string `^[0-9a-f.:/]{3,49}$`; `expires_at` `unix_ms` | — | ADR-0002 §6 |
| `enrollment.approve.request` | browser→cp | `POST /v1/enrollments/approve (answers 204)`. approval with step-up and the Origin check; enrollment_id echoes the lookup, so the human approves exactly what was shown; the replaced machine comes from this body, never from the URL. Exactly one of: alias, for a new machine; or replaces_machine_id, and no alias, because a replacement keeps the machine's alias (ADR-0002 §11) | `user_code` `user_code`; `enrollment_id` `str16`; `tenant_id` `str16`; and exactly one of {`alias` `label`} \| {`replaces_machine_id` `str16`} | 4 KiB | ADR-0002 §6, §11 |
| `connection.create.request` | browser→cp | `POST /v1/connections → 201 connection.create.response (403 user_mismatch)`. the top page decided to connect to one resource (never on a frame message). user_id names the user the page was built for, the one its resource origins are labelled with: anyone but the session's user is refused (403 user_mismatch) before the machine is looked up, and no permit, TURN credential or connection is made, so a page left open as one user never frames another's resource after the browser's session changed. share_id is present exactly when the user connects to another user's terminal or app shared with them (Shared with me): the CP mints a guest permit naming that share (grt) only if the share is active and unexpired, the session's user is its grantee, and machine_id and resource are the share's; anything else, an owner naming a share among it, is the uniform not_found. A guest permit for an app (app.open) is minted only while the machine's engine session negotiated v4 and the deployment has app sharing on (me.response app_sharing); otherwise the request is the uniform not_found (ADR-0013 §10.1). Without share_id the request is the owner's, as before, and a share never authorises it. replaces is the cid of an attempt the page gave up before it connected (the fallback to the relay, a reconnect): the CP forgets that connection and revokes its permit on the engine before anything is counted, only when it is the same user's, the same session's, made the same way (on the dashboard, or under the same tab session and key), to the same machine, resource and share, and never established; otherwise replaces is ignored without a word and the request is decided as if it named nothing | `user_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `fp_b` `b64_32`; `transport` `transport`; `share_id?` `share_id`; `replaces?` `id16` | 4 KiB | ADR-0002 §9; ADR-0003 §3; ADR-0010 §6.2, §6.4 |
| `connection.create.response` | cp→browser | `201`. the permit was minted. relay is present when ice_servers holds no relay for the user: exhausted, the user's monthly relay allowance of the connection's pool is used up (own for a connection to the user's own machine, shared for one with share_id: ADR-0015 §8.4; the other pool is unaffected); unavailable, the relay meter is not reporting and no one relays (ADR-0006 Appendix C.7). A relay-only request gets the problem relay_exhausted or unavailable instead. mode is present exactly on a guest connection to a terminal (a request with share_id): the stream mode the frame must open the terminal in, view under Can view (terminal.view), control under Can type (terminal.attach); the engine refuses any other. A guest connection to an app (Can use, app.open) carries no mode, as the owner's does not | `cid` `id16`; `permit` `permit`; `host_key` {pub: `b64_32`, key_version: `key_version`}; `ice_servers` `ice_servers`; `relay?` `"exhausted"` \| `"unavailable"`; `mode?` `"control"` \| `"view"` | — | ADR-0002 §9; ADR-0006 Appendix C; ADR-0010 §6.3 |
| `relay.usage.response` | cp→browser | `GET /v1/relay/usage → 200 (404 not_found when the deployment sets no allowance, or both of the user's allowances are unlimited)`. the signed-in user's relayed bytes this UTC month, in and out at both ends, and the monthly allowance, for each of the user's two relay pools whose allowance is not unlimited: own, connections to the user's own machines; shared, every connection through a share, to what others shared with the user (ADR-0015 §8.4: a pool apart, so a shared app cannot spend what the user's own machines need); and when the month resets (the next UTC month's start). A pool with an unlimited allowance is absent; at least one is present (both unlimited is the 404). The shape before the two pools ({used, allowance, resets_at}) is refused, so a dashboard and a control plane of different releases show no usage rather than a wrong one | `resets_at` `unix_ms`; and exactly one of {`own` {used: `u53`, allowance: `u53`}; `shared?` {used: `u53`, allowance: `u53`}} \| {`shared` {used: `u53`, allowance: `u53`}} | — | ADR-0006 Appendix C; ADR-0015 §8.4 |
| `operation.create.request` | browser→cp | `POST /v1/operations (answers 202 with operation.create.response)`. the owner asked for an operation; request is base64url of the operation document, hashed and relayed as is | `machine_id` `str16`; `request` string base64url 2..21846 B | 32 KiB | ADR-0004 §9; ADR-0002 §8.2 |
| `operation.create.response` | cp→browser | `202`. the request was relayed; results arrive as signaling operation.result | `key` `str16` | — | this contract |
| `machine.list.response` | cp→browser | `GET /v1/machines → 200`. the dashboard's machine list. engine_version is that of the machine's most recent hello, kept across restarts so an offline machine shows it too, absent before one (and after a re-key until the new key's engine says hello): display text only, compared with me.response's latest_engine_version and never acted on; updating is the owner's lem update on the machine (ADR-0005 §8.5) | `machines` array of {machine_id: `str16`, alias: `label`, status: `"active"` \| `"revoked"`, online: boolean, key_version: `key_version`, last_seen?: `unix_ms`, engine_version?: `printable64`} (0..1000) | — | ADR-0002 §4; ADR-0004 §8; ADR-0005 §8.5 |
| `resource.list.response` | cp→browser | `GET /v1/machines/{machine_id}/resources → 200 (409 not_reported before the machine's first snapshot)`. the CP's cached view of one machine; unknown lists resources absent since a state_id change. Labels come from the engine (format-checked on intake, as every engine message is): the dashboard renders them as text, never as markup | `machine_id` `str16`; `state_id` `id16`; `seq` `u53`; `resources` array of `inventory_item` (0..1000); `unknown` array of `resource_ref` (0..1000) | — | ADR-0004 §8, T37 |
| `me.response` | cp→browser | `GET /v1/me → 200 (401 unauthenticated when signed out)`. the dashboard's view of who is signed in: the user (email absent when the provider sent none), the personal tenant an approval names, whether approval can go ahead without a step-up, and cp_origin. session_id tells this sign-in session apart from another of the same user: sd_ and a truncated hash, under a domain tag, of the session identifier (sid) that the session's permits carry, so anyone holding one of its permits can compute it and it is not a secret; it is never the cookie or derived from it, and nothing looks a session up by it, so it is useless as a credential; the dashboard binds a pending logout to it, so a retry never ends a newer session (ADR-0003 §9.4). notices are the machines added to, or re-keyed in, the user's tenant in the last 14 days and after the seq the user last acknowledged (notice.ack.request), newest first, at most 20 (notices_more true when there were more: the newest are given): what the dashboard's banner shows on every session (ADR-0007 §3.4); seq is the confirmation's audit event id, which orders confirmations exactly, two in one second included; alias is the machine's alias at the confirmation, which a later rename does not change, and current_alias its alias now when it was renamed since; network is that of the browser that approved, absent when unknown. latest_engine_version is the release this control plane was built as, so a release whose engine is published: present only for a release build (vX.Y.Z, never a pre-release), absent otherwise; the dashboard shows a machine's engine as behind only when both versions parse and the engine's is lower. sharing is true when sharing between users is on (the sharing routes exist, ADR-0010), absent when it is off. app_sharing is true when apps can be shared too: sharing is on and the deployment's resource frames are cross-site with its dashboard (the registrable domain of cp_origin differs from that of the resource-origin suffix, ADR-0013 §7.1); absent otherwise, and then creating a share of an app is the uniform not_found. Never present without sharing. own_tab is true when resources can be opened in their own tab (ADR-0014): the deployment has own tabs on and its resource frames are cross-site with its dashboard; absent otherwise, and then POST /v1/tabs and every t host route are the uniform not_found. panes is true when the deployment's dashboard writes version-2 workspace documents (ADR-0015 step 2, LEM_PANES): the dashboard then migrates a stored version 1 and writes version 2; absent otherwise, and then it keeps version 1 and refuses a stored version 2. The control plane accepts either version whatever it says | `user` {id: `str16`, issuer: `https_url`, email?: string text 3..254 B, name: string text 1..128 B}; `tenant` {id: `str16`, name: string text 1..64 B}; `step_up_fresh` boolean; `cp_origin` `origin`; `session_id?` string `^sd_[A-Za-z0-9_-]{20}$`; `notices?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..20); `notices_more?` boolean; `latest_engine_version?` string `^v(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})\.(0\|[1-9][0-9]{0,8})$`; `sharing?` boolean; `app_sharing?` boolean; `own_tab?` boolean; `panes?` boolean | — | ADR-0002 §4; ADR-0003 §9.4; ADR-0007 §3.4; ADR-0005 §8.5; ADR-0010 §12; ADR-0013 §7.1; ADR-0014 §11; ADR-0015 §13 |
| `machine.revoke.request` | browser→cp | `POST /v1/machines/{machine_id}/revoke (answers 204)`. the owner removes a machine (ADR-0002 §10, §11): a live session and the Origin check, no step-up (ADR-0007 §3.3); idempotent, and the uniform not_found for anyone but the owner. The machine is revoked for good: its live connections close, its engine is closed with 4010 and its key is refused; it stays in machine.list with status revoked. The body is empty | empty body | — | ADR-0002 §10, §11; ADR-0007 §3.3 |
| `machine.rename.request` | browser→cp | `POST /v1/machines/{machine_id}/rename (answers 204; 409 alias_taken; 429 rate_limited past the user's 60 operations a minute, which renames share)`. the owner renames a machine: a live session and the Origin check, no step-up; the uniform not_found for anyone but the owner and for a removed machine. Works while the machine is offline: the alias is the control plane's, and the machine is never told it. Aliases are unique among a tenant's active machines (and the new machines approved but not yet confirmed), compared case-insensitively after trimming: another's is 409 alias_taken and changes nothing; the machine's own, in any case or spacing, is not. Audited with the old and the new alias; a machine notice keeps the alias the machine had at the time | `alias` `label` | 4 KiB | ADR-0002 §4, §11 (notes, rename) |
| `auth.logout.request` | browser→cp | `POST /auth/logout[?session={session_id}] (answers 204; 409 conflict when bound to another session)`. sign-out, sent with keepalive before teardown; the body is empty. ?session= binds it to the session it was decided for (me.response's session_id): when the cookie's live session is another one, a sign-in happened since, and nothing is revoked (409), so a delayed or retried logout never ends a newer session (ADR-0003 §9.4). A bound logout never sends the clearing Set-Cookie: the browser may hold a newer session's cookie by the time the answer arrives, and the revoked one is inert; an unbound logout clears the cookie | empty body | — | ADR-0002 §10; ADR-0003 §9.4 |
| `auth.logout_all.request` | browser→cp | `POST /auth/logout-all (answers 204)`. sign out everywhere (ADR-0007 §3.4): a live session and the Origin check; every live session of the user is revoked, this one included, and their connections end (other browsers get signaling close 4001). No Set-Cookie: the revoked cookie is inert, and the dashboard then runs its own sign-out teardown. The body is empty | empty body | — | ADR-0007 §3.4; ADR-0002 §10 |
| `session.list.response` | cp→browser | `GET /v1/sessions → 200`. the user's recent sign-ins: each live session, newest first, by its session_id (the sd_ discriminator of me.response, never the sid permits carry), with its sign-in time, the network it came from (absent when unknown), a browser and OS summary from a fixed vocabulary (absent when unknown), and whether it is the session asking. provider is the issuer's display name. There is no per-session revoke (ADR-0007 §3.4). machine_changes are the machines added to, or re-keyed in, the user's tenant in the last 90 days, acknowledged or not, newest first, as me.response's notices; machine_changes_more true when there were more than 50 (the newest are given): the banner's history, which dismissing it never hides | `provider` string text 1..64 B; `sessions` array of {session_id: string `^sd_[A-Za-z0-9_-]{20}$`, signed_in_at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`, agent?: string text 1..64 B, current: boolean} (0..100); `machine_changes?` array of {seq: `u53`, kind: `"added"` \| `"rekeyed"`, machine_id: `str16`, alias: `label`, current_alias?: string label 1..64 B, at: `unix_ms`, network?: string `^[0-9a-f.:/]{3,49}$`} (0..50); `machine_changes_more?` boolean | — | ADR-0007 §3.4 |
| `notice.ack.request` | browser→cp | `POST /v1/notices/ack (answers 204)`. the user dismisses the machine-notices banner (ADR-0007 §3.4): a live session and the Origin check. seq is that of the newest notice the banner showed; the CP records it for the user, bounded by the newest machine confirmation the tenant has at that moment and only ever moving forward, and me.response's notices then carry only confirmations with a greater seq, so a machine added or re-keyed later shows again. The history (session.list.response's machine_changes) is unchanged | `seq` `u53` | — | ADR-0007 §3.4 |
| `workspace.response` | cp→browser | `GET /v1/workspace → 200`. the user's workspace, the same on every device (docs/design/dashboard-workspace.md §4): a live session. revision counts the user's stored writes; 0 and an empty state (no tabs, single, no panes, focus 0) when the user has none. One document per user: a user never reads another's. user_id is the session's user, whose document this is: the dashboard drops a document for anyone but the user it shows | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — | docs/design/dashboard-workspace.md §4 |
| `workspace.put.request` | browser→cp | `PUT /v1/workspace → 200 workspace.put.response (409 workspace.conflict; 403 user_mismatch; 429 rate_limited past 60 stored writes or 240 attempts a minute)`. the dashboard writes the whole workspace, debounced: a live session and the Origin check. revision is the one it last read or wrote; the CP stores the state only if that is still the stored revision, and answers the next one, else 409 with what is stored. The body is read to at most 32768 bytes before it is parsed (ADR-0015 §4.2: the largest version-2 document is about 24 KB). machine_id, ref and share_id are checked for format only: a tab or pane naming another user's resource or a share gains nothing, since a connection is authorised when it is asked for (a forged share_id is not_found there). The CP accepts either version of the state, so a dashboard of an older build still writes version 1; it stores the state as it decodes it and answers it in the version stored. user_id names the user the dashboard writes for: anyone but the session's user is refused (403 user_mismatch) and nothing is stored, so a page left open as one user never writes over another's document after the browser's session changed | `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | 32 KiB | docs/design/dashboard-workspace.md §4; ADR-0015 §4.2-§4.3 |
| `workspace.put.response` | cp→browser | `PUT /v1/workspace → 200`. the state was stored: its revision | `revision` `u53` | — | docs/design/dashboard-workspace.md §4 |
| `workspace.conflict` | cp→browser | `PUT /v1/workspace → 409, application/problem+json`. the write named a revision other than the stored one (another device wrote since): the problem body with code conflict, and the session's user_id and the stored revision and state, so the dashboard adopts them without another read | `type` `"about:blank"`; `title` string text 1..64 B; `status` `409`; `code` `"conflict"`; `user_id` `str16`; `revision` `u53`; `state` `workspace_state` | — | docs/design/dashboard-workspace.md §4; RFC 9457 extension members |
| `share.create.request` | browser→cp | `POST /v1/shares → 201 share.create.response (401 reauth_required for terminal.typist, and for any invitation with an email, without a fresh re-authentication; 429 limit_reached past the owner's invitations a day, pending invitations or people on the resource)`. the owner invites someone to one terminal (ADR-0010 §8.1) or one app (ADR-0013): a live session and the Origin check; the uniform not_found for anyone but the machine's owner, for a resource the machine has not reported, and for an app on a deployment without app_sharing (me.response). The role goes with the resource's kind: terminal.viewer or terminal.typist for a terminal, app.user (Can use) for an app; any other pairing is bad_request. Creating an app share does not need the engine to speak v4: confirming or accepting it does (engine_outdated, ADR-0013 §10.1). email binds the invitation to a verified address at an email-trusted provider (compared case-insensitively), and the account with that address gets access as soon as it accepts, with no confirm (ADR-0010 §18): the owner's fresh re-authentication is asked here instead, and the access is given under the session that made the invitation, only while that session is still signed in (otherwise the owner confirms, as for a link); without it the invitation is link-only and the first signed-in user to accept it with the link is the one the owner confirms. lifetime is the grant's life once given, in seconds: by default 24 hours for terminal.typist and 7 days for terminal.viewer and app.user, at most 30 days for terminal.typist and 90 for the others. The invitation itself lasts 7 days. Creating one never says whether the address has a Lem account | `machine_id` `str16`; `lifetime?` integer 300..7776000; `email?` string text 3..254 B; and exactly one of {`resource` `terminal_id`; `role` `"terminal.viewer"` \| `"terminal.typist"`} \| {`resource` `app_id`; `role` `"app.user"`} | 4 KiB | ADR-0010 §5.2, §5.3, §8.1, §8.2, §9; ADR-0013 §4, §10.2 |
| `share.create.response` | cp→browser | `POST /v1/shares → 201`. the invitation exists: the share in state invited and its link token, 32 random bytes the CP keeps only hashed and never shows again. The owner sends the link themselves (no email in phase 1) | `share` `share_item`; `token` `b64_32` | — | ADR-0010 §5.2 |
| `share.response` | cp→browser | `POST /v1/shares/{share_id}/confirm, POST /v1/shares/{share_id}/repin, POST /v1/invitations/lookup, POST /v1/invitations/accept → 200`. one share, after the call changed or read it | `share` `share_item` | — | ADR-0010 §5.2 |
| `share.list.response` | cp→browser | `GET /v1/shares → 200`. the owner's sharing list: every share the user made, newest first, at most 500, in every state (history included) | `shares` array of `share_item` (0..500) | — | ADR-0010 §8.3 |
| `shared.list.response` | cp→browser | `GET /v1/shared → 200`. Shared with me: the shares granted to the user or accepted by them and awaiting the owner, those that ended in the last 14 days, and the invitations addressed to the user's verified email at an email-trusted provider: the newest 20, at most 3 of them from any one owner. invitations_total is how many such invitations there are in all, shown or not. Nothing else of an owner's is readable | `shares` array of `share_item` (0..500); `invitations_total` `u53` | — | ADR-0010 §6.4, §8.1, §8.3, §9 |
| `share.confirm.request` | browser→cp | `POST /v1/shares/{share_id}/confirm → 200 share.response (401 reauth_required; 409 conflict unless accepted, while another confirm of the share is in flight, or when the share is no longer what the body names; 409 engine_outdated when the machine's engine session does not speak sharing, or, for an app share, did not negotiate v4; 429 limit_reached past the owner's active shares; 503 unavailable while the machine is offline or does not answer, or, for an app share, while the app is not running or its program cannot be told: the engine refuses the grant unavailable)`. the owner gives access to the account that accepted (ADR-0010 §5.2): a fresh re-authentication, then share.grant to the machine; the share is active only once the engine acknowledged it. The body is what the owner's screen showed, copied from the share_item: grantee_id, role and lifetime (seconds); a share that no longer has exactly those is conflict before anything is sent, so the owner confirms only the person and the access they saw. The grant ends lifetime seconds from now. A retry after unavailable is safe: the engine answers the same operation once. An app share is confirmed only to an engine whose session negotiated v4 (engines at v2 and v3 accept an app grant without the controls that sharing an app needs, ADR-0013 §3 F1): below it the answer is engine_outdated and the share stays accepted | `grantee_id` `str16`; `role` `share_role`; `lifetime` `u53` | 4 KiB | ADR-0010 §5.2, §6.2; ADR-0013 §10.1 |
| `share.revoke.request` | browser→cp | `POST /v1/shares/{share_id}/revoke (answers 204)`. the owner ends a share: an invitation is cancelled, an accepted one declined, an active one revoked (Stop sharing). The engine is told at once (policy.revoke grants) or, offline, before anything else when it reconnects; the grantee's connections close. Idempotent; the uniform not_found for anyone but the owner. The body is empty | empty body | — | ADR-0010 §5.2, §6.5, §8.1 |
| `share.dismiss.request` | browser→cp | `POST /v1/shares/{share_id}/dismiss (answers 204)`. the owner dismisses the notice that a share was given on its acceptance (joined_notice). The uniform not_found for anyone but the owner, and for a share with no notice. The body is empty | empty body | — | ADR-0010 §18 |
| `share.repin.request` | browser→cp | `POST /v1/shares/{share_id}/repin → 200 share.response (401 reauth_required without a fresh re-authentication; 409 conflict unless the share is an active app share whose share_item is held, or while another repin or confirm of the share is in flight; 409 engine_outdated when the machine's engine session did not negotiate v4; 503 unavailable while the machine is offline or does not answer, or while the app is not running or its program cannot be told: the engine refuses the repin unavailable and keeps the old pin)`. the owner's Continue sharing for an app share that is held (ADR-0013 §5.2): the guests may use whatever program serves the app's port now. It widens access, so it is the owner's alone and needs the owner's fresh re-authentication, as a confirm; the uniform not_found for anyone but the owner. The CP sends the machine a share.grant with repin, built from the share it holds: the same grant_id, grantee, resource, role and not_after, so a repin never renews or shortens a share. When the engine answers succeeded the CP clears held at once, so the answer's share carries none; the engine's next inventory.snapshot is the authority again. A retry after unavailable is safe: a repin pins the program that serves the port when the engine applies it; a retry after one that succeeded (its answer lost) is conflict, since the share is no longer held: re-read the share. The body is empty: the CP never learns which program that is | empty body | — | ADR-0013 §5.2, §10.2 |
| `share.leave.request` | browser→cp | `POST /v1/shares/{share_id}/leave (answers 204)`. the grantee ends a share they accepted or hold (Leave); as revoke otherwise. Idempotent; the uniform not_found for anyone but the grantee. The body is empty | empty body | — | ADR-0010 §5.2, §8.1 |
| `invitation.request` | browser→cp | `POST /v1/invitations/lookup → 200 share.response; POST /v1/invitations/accept → 200 share.response; POST /v1/invitations/decline (answers 204)`. the invitee reads, accepts or declines an invitation, naming it by its link token or, for an invitation addressed to their verified email, by its ID (exactly one of the two). An unknown, spent or expired invitation is not_found; 429 rate_limited after 10 failed attempts in 10 minutes; 403 invitation_mismatch when the invitation is bound to another address, or the user's address is not verified by an email-trusted provider, or the user is its owner. Accepting binds the invitation to the user and spends the link. For a link invitation nothing is granted until the owner confirms. For one bound to the user's address, accepting gives access as the owner's confirm would (share.grant to the machine, under the owner's session that made the invitation): the answer's share is active, or, when that cannot happen now (the session signed out, the machine offline, the engine silent or too old, the owner's limit), accepted and waiting for the owner's confirm | `token?` `b64_32`; `share_id?` `share_id` | 4 KiB | ADR-0010 §5.2, §5.3, §8.1, §18; ADR-0011 §10.1 |
| `presence.response` | cp→browser | `GET /v1/machines/{machine_id}/presence (the owner), GET /v1/shared/{share_id}/presence (the grantee), GET /__lem/tab/presence (a tab session's read token: its one resource only, ADR-0014 §7.3) → 200`. who is attached to the machine's terminals, and connected to its apps, now and how, as its engine last reported (inventory.snapshot attached_by), the owner included: the owner gets every terminal and app, a grantee only the shared one. A terminal's entries have mode control or view; an app's have mode use (an engine session at v4 only reports them). name is as the CP knows the user, and only the owner and the grantees of active shares of that resource are named: any other attachment the engine reports has neither user_id nor name (someone the CP cannot name). Participants see each other (ADR-0010 §14 item 7): a grantee sees the owner and every other grantee of the resource by name. online is false when the machine's engine is not connected, or does not speak sharing: attached_by is then empty. shares is present only on GET /__lem/tab/presence for the owner's own tab, while sharing is on for the deployment, when its one resource has active shares (at most 500, the first by id): each with its id (what POST /__lem/tab/shares/{share_id}/revoke names), grantee_id (an entry whose user_id equals it is that share's grantee), grantee_name as the CP knows the person (absent: unnamed), role and state (active); a guest's tab never gets it, and no other resource's | `online` boolean; `shares?` array of {id: `share_id`, grantee_id: `str16`, grantee_name?: string text 1..128 B, role: `share_role`, state: `"active"`} (0..500); `attached_by` array of one of {resource: `terminal_id`, user_id?: `str16`, mode: `"control"` \| `"view"`, name?: string text 1..128 B} \| {resource: `app_id`, user_id?: `str16`, mode: `"use"`, name?: string text 1..128 B} (0..1024) | — | ADR-0010 §7.3, §8.3; ADR-0013 §9.1; ADR-0014 §7.3 |
| `report.create.request` | browser→cp | `POST /v1/reports → 201 report.create.response (404 not_found for a share the user is not a party to, and for a token that is no proof; 429 rate_limited past the intake's limits, or with a token past the user's 10 failed invitation attempts in 10 minutes, with the deployment's abuse contact; 400 bad_request)`. a party to a share (its owner, its grantee, or the invitee it is addressed to) reports it to the operator (ADR-0010 §9): the report names the share and the other party. Someone who opened a link invitation and has neither accepted nor declined it is a party by its link: token, the link's token as invitation.request takes it, for an invitation still invited and unexpired that they could accept with it. A token that proves nothing counts as a failed invitation attempt; the report never holds the token, and reporting does not spend the link. text is the reporter's own words, kept as given | `share_id` `share_id`; `reason` `"phishing"` \| `"malware"` \| `"csam"` \| `"copyright"` \| `"spam"` \| `"impersonation"` \| `"harassment"` \| `"other"`; `text?` string 0..4000 B; `token?` `b64_32` | 8 KiB | ADR-0010 §9, §17; ADR-0011 §12.3 |
| `report.create.response` | cp→browser | `POST /v1/reports → 201`. the report is stored | `id` string `^rpt[0-9A-HJKMNP-TV-Z]{26}$` | — | ADR-0010 §9 |
| `tab.create.request` | browser→cp | `POST /v1/tabs → 201 tab.create.response (403 user_mismatch; 429 rate_limited past 20 codes of the user remembered at once, spent and expired ones included)`. the dashboard's Open (its confirm page, or a Workspace open with its intent) for one resource in its own tab (ADR-0014 §4.2 step 5). Authorised exactly as connection.create.request: the machine's owner, or with share_id the grantee of an active, unexpired share of that resource (an app share only where app_sharing is on and the machine's engine session negotiated v4); anything else is the uniform not_found. binding is b = base64url(SHA-256(o ‖ jkt)) from the shell's pending open, open_id that open's i, both passed through from the /tab/<label> fragment. copy is the owner's program-copy mode for the machine in this browser (absent: off); a guest's tab is stored off whatever it says. The CP mints a code (32 random bytes, kept hashed, 60 s, single use) bound to the session, user, machine, resource, share, t host and binding. Only where own tabs are on (me.response own_tab); otherwise the route is the uniform not_found | `user_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id`; `copy?` `"off"` \| `"ask"` \| `"allow"`; `binding` `b64_32`; `open_id` `id16` | 4 KiB | ADR-0014 §4.2, §9 |
| `tab.create.response` | cp→browser | `201`. the code was minted. url is built by the CP alone: the resource's t origin for this user (scheme https, host t<core>.<suffix>[:port], core its label core), then /__lem/tab/land#i=<open_id>&c=<code>; the dashboard calls location.replace(url) | `url` `https_url` | — | ADR-0014 §4.2, §4.4 |
| `tab.copy.request` | browser→cp | `POST /v1/tabs/copy (answers 204)`. the owner lowered program copy for a machine in the dashboard: every live tab session of this browser session for that machine whose mode is higher takes copy and is told on its sockets (tab.copy). It never raises a mode; a raise reaches tabs opened after it | `machine_id` `str16`; `copy` `"off"` \| `"ask"` | 4 KiB | ADR-0014 §9 |
| `tab.resolve.response` | cp→browser | `GET /v1/tabs/resolve/{label} → 200`. the dashboard's /tab/<label> page asks which resource a t label names for the signed-in user (ADR-0014 §4.2 step 4): one of the user's own machines' resources as its engine last reported them, or the resource of a share the user is the grantee of and that is active (an app share only where app_sharing is on). Anything else, a label not exactly t[a-z2-7]{20} included, is the uniform not_found. A GET with no side effect; names come from the dashboard's own lists | `machine_id` `str16`; `resource` `resource_id`; `share_id?` `share_id` | — | ADR-0014 §4.2 |
| `tab.nonce.request` | browser→cp | `POST /__lem/tab/nonce → 200 tab.nonce.response (429 rate_limited past 120 requests a minute from the address, or 600 from its /24 or /48)`. a t host's tab API (ADR-0014 §5.2): Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a nonce for one signed request at this host. The CP keeps nothing when it issues one. The body is empty | empty body | — | ADR-0014 §5.2 |
| `tab.nonce.response` | cp→browser | `200`. valid 60 s, at the host it was issued for only, and spent by the first request that presents it, whether or not that request's signature verifies | `nonce` `tab_nonce` | — | ADR-0014 §5.2 |
| `tab.session.request` | browser→cp | `POST /__lem/tab/session → 200 tab.token.response (404 not_found)`. a t host's tab API (ADR-0014 §5.2): Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the exchange (ADR-0014 §4.2 step 6). code is the c of the landing fragment, o the open's secret, jwk the open's public key, sig its signature over "lem-tab/1 session" LF <the t origin> LF base64url(SHA-256(code)). The CP requires the code known, unexpired and unspent at this host, SHA-256(o ‖ thumbprint(jwk)) equal to its binding, the signature valid, its session live, its user active and the access still valid; any failure is the uniform not_found and spends the code. On success the tab session for (session, host) is created or re-keyed to this key, and a read token answered. With code alone (no record of the open in this browser) the code is spent and the answer is the same not_found whether or not it existed | `code` `b64_32`; `o?` `b64_32`; `jwk?` `tab_jwk`; `sig?` `tab_sig` | 4 KiB | ADR-0014 §4.2 |
| `tab.token.request` | browser→cp | `POST /__lem/tab/token → 200 tab.token.response (404 not_found: a key no tab session at this host has held, or a bad signature; 409 conflict: the nonce is spent, expired or not this host's, so ask for another)`. a t host's tab API (ADR-0014 §5.2): Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; a read token for the tab session whose current key is jkt, or why it ended. sig is that key's signature over "lem-tab/1 token" LF <the t origin> LF <nonce> | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB | ADR-0014 §5.2 |
| `tab.token.response` | cp→browser | `200`. state live: a read token, 32 random bytes kept hashed by the CP, for GET /__lem/tab/me and /__lem/tab/presence as Authorization: LemTab <token>, valid expires_in seconds (300), at most 4 live per tab session (a fifth ends the oldest); it can create nothing. Otherwise why the tab session ended: signed_out (sign-out, sign out everywhere, a disabled user), expired (the session's idle or absolute expiry), share_ended, gone (the machine removed or the resource deleted), replaced (a 65th tab session of the same sign-in); or rekeyed: the key named is one the tab session held before a later open re-keyed it, so it has no power and the shell asks again with its current key (ADR-0014 §8) | and exactly one of {`state` `"live"`; `token` `b64_32`; `expires_in` integer 1..300} \| {`state` `"signed_out"` \| `"expired"` \| `"share_ended"` \| `"gone"` \| `"replaced"` \| `"rekeyed"`} | — | ADR-0014 §5.2, §8 |
| `tab.me.response` | cp→browser | `GET /__lem/tab/me → 200 (401 unauthenticated without a live read token of this host)`. what the shell needs for its frame's init and its bar, from the tab session: user_id (the signed-in user), owner_id (the resource's owner: user_id itself in the owner's own tab, the share's owner in a guest's, as the Workspace's guest view has it from shared.list.response; a presence entry whose user_id equals it is the owner), machine_id and resource (kind its kind), upstream for an app, engine_version (the owner's only, as machine.list.response gives it, from which the shell computes a terminal's scroll as the dashboard does), the resource's label and the machine's alias (absent when the engine has not reported them), the signed-in account's name, for a share its share_id, role, the owner's name and held, and copy, the tab session's program-copy mode (always off for a share) | `user_id` `str16`; `owner_id` `str16`; `machine_id` `str16`; `resource` `resource_id`; `kind` `"terminal"` \| `"app"`; `upstream?` {port: `port`, family: `family`}; `engine_version?` `printable64`; `resource_label?` `label`; `machine_alias?` `label`; `account_name` string text 1..128 B; `share_id?` `share_id`; `role?` `share_role`; `owner_name?` string text 1..128 B; `held?` `"listener_changed"`; `copy` `"off"` \| `"ask"` \| `"allow"` | — | ADR-0014 §5.2, §7.1, §9 |
| `tab.connection.create.request` | browser→cp | `POST /__lem/tab/connections → 201 connection.create.response (404 not_found; 409 conflict: the nonce)`. a t host's tab API (ADR-0014 §5.2): Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; connection.create for the tab session's one resource, by the same code and checks as POST /v1/connections (limits, direct only, relay metering, a guest's caps and the app-sharing gate); user, machine, resource and share come from the tab session. replaces is as connection.create.request's: only a connection made under this tab session with this key is replaced. sig is the current key's signature over "lem-tab/1 connect" LF <the t origin> LF <nonce> LF <fp_b> LF <transport>, then LF <replaces> when replaces is present. The connection is extended only while its tab session, the parent session and the tab socket that opens it last, and is revoked when the key that made it is superseded | `fp_b` `b64_32`; `transport` `transport`; `replaces?` `id16`; `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB | ADR-0014 §5.2 |
| `tab.revoke.request` | browser→cp | `POST /__lem/tab/shares/{share_id}/revoke (answers 204; 404 not_found; 409 conflict: the nonce)`. a t host's tab API (ADR-0014 §5.2): Sec-Fetch-Site exactly same-origin, and on a POST Origin exactly the request's own t origin; no cookie is read; the owner's Stop sharing from a tab (ADR-0014 §7.3), as share.revoke.request: only from the owner's tab session for the share's resource; a guest's tab session, another resource's share or anything else is the uniform not_found. sig is the current key's signature over "lem-tab/1 revoke" LF <the t origin> LF <nonce> LF <share_id> | `nonce` `tab_nonce`; `jkt` `b64_32`; `sig` `tab_sig` | 4 KiB | ADR-0014 §5.2, §7.3 |
| `problem` | cp→any | `4xx/5xx, application/problem+json`. every error; an unknown and an unauthorised resource get the identical not_found body. contact is present only on an abuse report a limit turned away (POST /v1/reports, rate_limited): the deployment's abuse mailbox, to write to instead (ADR-0011 §12.3); absent when the deployment names none. limit is present only on limit_reached from the sharing routes: which limit was hit, as the entitlements name it (invitations_per_day, invitations_pending, shares, people_per_resource, guest_connections), or guest_connections_per_person (a grantee's own connections to one shared terminal or app, at most 2). scope is present only on rate_limited from a t host's API: network when the limit hit is the client's wider network's (IPv4 /24, IPv6 /48), which other clients there share, so the shell can say so; absent when it is the client's own. unknown_key (404) is answered only by a t host's token route, for a key no tab session at that host holds; any other 404 there, own tabs switched off included, is not_found | `type` `"about:blank"`; `title` string text 1..64 B; `status` integer 400..599; `code` `"bad_request"` \| `"unauthenticated"` \| `"reauth_required"` \| `"forbidden_origin"` \| `"not_found"` \| `"conflict"` \| `"too_large"` \| `"rate_limited"` \| `"unavailable"` \| `"not_reported"` \| `"relay_exhausted"` \| `"internal"` \| `"authorization_pending"` \| `"slow_down"` \| `"expired_token"` \| `"access_denied"` \| `"user_mismatch"` \| `"alias_taken"` \| `"invitation_mismatch"` \| `"limit_reached"` \| `"engine_outdated"` \| `"unknown_key"`; `contact?` string text 3..254 B; `limit?` `"invitations_per_day"` \| `"invitations_pending"` \| `"shares"` \| `"people_per_resource"` \| `"guest_connections"` \| `"guest_connections_per_person"`; `scope?` `"network"` | — | ADR-0002 §4; RFC 9457; ADR-0011 §10.1; ADR-0014 §5.2, §8 |

## frame

Dashboard (D) ↔ resource frame postMessage. window.postMessage with an exact targetOrigin; the receiver checks event.source and event.origin, and refuses unexpected ports. A frame's parent is D or, where own tabs are on, its own tab shell: the frame's own label with its prefix swapped to t (t<own core>.<suffix>, on https, at the configured port), computed from its own host (ADR-0014 §3.2), and only the top window: before init the frame posts ready to each admitted origin with that exact targetOrigin; from the accepted init on it takes messages from, and posts only to, the origin init came from (the clear page: the origin its clear came from). Defined by ADR-0003 §5, §9.4; ADR-0014 §3.2. Cap: 80 KiB per message, measured on the JSON text, where CR and LF take two bytes each: an SDP within its 64 KiB cap that is mostly line breaks can exceed the frame cap.

Envelope: `t` (the message name), `v` `1`, beside the message's own members.

| Name | Direction | When | Fields | Cap | ADR |
|---|---|---|---|---|---|
| `init` | D→frame | once; the frame recomputes its host from these IDs and does nothing unless it matches. kind agrees with the resource_id prefix, and upstream is sent for an app only. scroll (a terminal's): whether the machine's engine takes touch scroll (terminal DAT tag 5) by its version, absent when the version cannot tell; it only chooses between sending scrolls and showing a note (ADR-0004 §4.1.3). copy (a terminal's): whether this browser allows programs on the machine to copy to its clipboard (OSC 52); absent is not allowed. copy_off (a terminal's): true when this browser has program copy Off for the machine, so the frame's terminal SYN says "copy":false and the engine starts no watch for it; absent is not Off (ADR-0003 §7, §9.1). path (an app's, ADR-0014 §3.2): the content frame's first path and query, sent by a tab's shell only after the user chose it; absent is /. It starts with / and not //, is printable ASCII without #, \ or whitespace, at most 2048 bytes; a % is always %XX, never %2e, %2f or %5c; no . or .. segment; its first segment never begins __bb, __bi or __lem in any case, nor with a % that could spell one | `user_id` `str16`; `machine_id` `str16`; and exactly one of {`kind` `"terminal"`; `resource_id` `terminal_id`; `scroll?` boolean; `copy?` boolean; `copy_off?` boolean} \| {`kind` `"app"`; `resource_id` `app_id`; `upstream` {port: `port`, family: `family`}; `path?` string `^/(?:(?:(?:[!"$&-\-0->@-\[\]\^`-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABDEabde]))(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*\|\.(?:[!"$&-\-0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*\|\.\.(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))+\|_(?:[!"$&-.0->@-\[\]\^`-~](?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*)?\|__(?:[!"$&-.0->@AC-KM-\[\]-ac-km-~](?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*)?\|__[Bb](?:[!"$&-.0->@AC-HJ-\[\]-ac-hj-~](?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*)?\|__[Ll](?:[!"$&-.0->@-DF-\[\]-df-~](?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*)?\|__[Ll][Ee](?:[!"$&-.0->@-LN-\[\]-ln-~](?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*)?)(?:/(?:(?:[!"$&-\-0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*\|\.(?:[!"$&-\-0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))*\|\.\.(?:[!"$&-.0->@-\[\]-~]\|%(?:[013-46-9A-Fa-f][0-9A-Fa-f]\|2[0-9A-Da-d]\|5[0-9ABD-Fabd-f]))+)?)*)?(?:\?(?:[!"$&-\[\]-~]\|%[0-9A-Fa-f]{2})*)?$` 0..2048 B} | — | ADR-0003 §5, App. B; ADR-0014 §3.2 |
| `prepare` | D→frame | D decided to connect; the frame makes a fresh certificate and reports fp | none | — | ADR-0003 §5 |
| `offer` | D→frame | only after D verified HP. mode (a terminal's): view when the connection's permit only views (connection.create.response's mode is view, a guest's Can view share, ADR-0010 §7.2); absent, the connection controls (the owner's, or a guest's control permit). With view the frame opens its terminal stream as a view stream for this connection: it draws at the size the engine gives (SYN reply, terminal tag 7), scaled to fit, and sends nothing but history requests (tag 6); no typing, paste, resize, scroll or program copy. Any other value is no offer; an app frame given mode makes no connection | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers`; `transport` `transport`; `mode?` `"view"` | — | ADR-0003 §5; ADR-0010 §7.2 |
| `ice` | both | trickled candidates; at most 100 per cid, counted again from each restart | `cid` `id16`; `candidate` `candidate` | — | ADR-0003 §5; ADR-0017 §2 |
| `restart` | D→frame | an ICE restart of the frame's open connection (ADR-0017): the host's new offer for cid, after D verified HP again and that its fp_H is the original offer's, with the fresh ice_servers of signaling connection.restarting. The frame takes it only for its own cid, with its session open and no restart of its own in flight, and only when the offer's fp_H (strict grammar) is the one of the offer it opened the connection with; anything else ends the connection. It keeps its certificate and its ICE transport policy (relay only stays relay only, and its candidate filter applies), takes the fresh servers, and answers with answer (fp_b unchanged) and ice, at most 100 candidates each way again. Then it answers the host's stream-0 session.ping once with session.pong | `cid` `id16`; `sdp` `sdp`; `ice_servers` `ice_servers` | — | ADR-0017 §2, §4 |
| `close` | D→frame | D ends the connection | `cid` `id16`; `reason` `"user"` \| `"host"` \| `"revoked"` \| `"signout"` \| `"error"` | — | ADR-0003 §5 |
| `copy` | D→frame | a terminal's: this browser's decision for the machine changed (Allow in the dashboard's own chrome, or the machine's page); allow false also drops a write the frame holds. off true: program copy is Off for the machine, which the frame's next terminal SYN says ("copy":false); absent is not Off. The frame takes it only as it takes every D message (source window.parent, origin D). paused true: an own tab's Program copy switch is off (ADR-0014 §9): the frame writes and asks nothing, while allow and off still give the mode underneath, so the switch turned on again (paused absent) gives back exactly that mode and never more; absent is not paused | `allow` boolean; `off?` boolean; `paused?` boolean | — | ADR-0003 §9.1; ADR-0014 §9 |
| `focus` | D→frame | D gives the frame the keys (ADR-0015 §6: a press on the pane's cover, its Type in, a tab the user shows): the frame focuses itself (a terminal its grid, an app its content frame). It grants nothing and carries nothing; D marks the give before it sends, and a frame that takes the keys without one is struck. On Chromium and WebKit the keys D moves into a frame with its own iframe.focus() can be taken by a sibling frame with no change D can read (measured), so D does not move them itself | none | — | ADR-0015 §6 |
| `ready` | frame→D | the frame loaded; on a build mismatch D reloads it once | `build` `build` | — | ADR-0003 §5 |
| `fp` | frame→D | answer to prepare; accepted only while D awaits it | `fp_b` `b64_32` | — | ADR-0003 §5 |
| `answer` | frame→D | the frame's answer; D checks its fingerprint equals fp_b | `cid` `id16`; `sdp` `sdp` | — | ADR-0003 §5 |
| `state` | frame→D | display only; never triggers a reconnect or a restart. path is the selected candidate pair's kind, sent with open (relay when either end of the pair is a relay candidate), and again with open when the connection's ICE is back after disconnected or a restart. disconnected: the open connection's ICE went disconnected; D shows that it is reconnecting and sends a signaling heartbeat, and asks for no restart on it (ADR-0017 §2: a hint only, which an app's script can forge) | `cid` `id16`; `s` `"open"` \| `"disconnected"` \| `"closed"` \| `"failed"`; `path?` `"direct"` \| `"relay"` | — | ADR-0003 §5; path: 0003-implementation-notes.md; ADR-0017 §2 |
| `copy_ask` | frame→D | a terminal's: a program tried to copy (OSC 52) right after the user's input there, and the machine is not allowed. It carries no text and grants nothing: D only shows its question in its own chrome | none | — | ADR-0003 §9.1 |
| `view_size` | frame→D | a terminal's view stream (offer mode view): the size the frame draws the owner's window at, sent on the view SYN reply and on each terminal tag 7 (ADR-0010 §16 item 18). Display only: D may say the view is sized to the owner's window. Numbers only, each 2..1000; the frame sends none for a size outside them | `cid` `id16`; `cols` integer 2..1000; `rows` integer 2..1000 | — | ADR-0010 §16 item 19 |
| `stream_end` | frame→D | a terminal's view stream ended: refused, the engine reset it before its SYN reply (an engine from before sharing, a version-1 session, a permit that does not view); ended, the engine ended it after (a FIN or a reset: the view guard, the owner, the terminal gone). Sent once per stream. Display only, and carries none of the engine's words: what the engine printed is in the terminal | `cid` `id16`; `reason` `"refused"` \| `"ended"` | — | ADR-0010 §16 item 19 |
| `keys` | frame→D | a terminal's: its window took the keys (has true) or lost them (has false). On true D answers with focus only if this is the frame it gave the keys to, still shown and still holding them (a return to the browser window); a terminal sends nothing to its shell until a give or a press in it (ADR-0015 §6.6). On false D reads where the keys went at once. It grants nothing | `has` boolean | — | ADR-0015 §6.6 |
| `focus_out` | frame→D | a terminal's: the user pressed the pane-mode chord (Ctrl+Shift+Space, a trusted keydown, taken before the view-mode branch and before xterm, so it reaches no program) while this frame had the keys and was armed; the frame cancels the key and sends this. It carries nothing. D takes it only from a terminal frame (an app frame's realm is app script's: dropped whatever it says), only while that frame's iframe is D's activeElement, document.hasFocus() is true and the frame holds the keys by D's own give, only in the Workspaces view with panes, at most 4 a second per frame (every one received counts); then D takes the keys into its own document and enters pane mode with that pane selected. A terminal frame can give away only its own keys, and no key typed in pane mode reaches any frame. It grants nothing | none | — | ADR-0015 §6.4, §6.7 |
| `content` | frame→D | an app's connection frame: whether its content frame has shown a document yet, sent when that changes. loading: the content frame is being made or its document is on its way; loaded: a document of the app has committed in it (parsed, not its load event, which waits for every image); failed: the label worker did not come up, or the content frame's navigation went past the worker twice. Display only, and carries nothing of the app's (no title, location or URL): D only shows a hint with a Reload the user may press, and never reloads, reconnects or counts anything on it, since app script shares the connection frame's realm and can forge it | `s` `"loading"` \| `"loaded"` \| `"failed"` | — | ADR-0003 §5; 0003-implementation-notes.md I |
| `copy_supported` | frame→D | a terminal's: the engine said in its SYN reply that it carries program copies ("copy":true); D then shows the machine's program-copy setting. It carries nothing and grants nothing | none | — | ADR-0003 §7, §9.1 |
| `title` | frame→D | a terminal's: the title its program set (OSC 0 or 2, as tmux passes it: its set-titles), for the terminal's tab, sent when it changes, at most 4 a second (the frame keeps the last). Display text from another machine: the frame drops every character the text format refuses and cuts it to 120 bytes; D takes it only from a terminal frame, at most 4 a second per frame (the newest kept), cleans it again for its chrome, and shows it on a tab (or, with panes, a pane's header) of the user's own machine only, never a shared one: last, after its own label, the machine's name and its marks, in a style of its own, giving way before either loses a character (docs/protocol/terminal-status.md, accepted 2026-12-10). Empty: no title. It grants nothing | `s` string text 0..120 B | — | ADR-0015 §6.7, §10 |
| `bell` | frame→D | a terminal's: its program rang the bell (BEL), at most one a second. D takes it only from a terminal frame, at most 4 a second per frame: a mark on the terminal's tab while the terminal is not the one being looked at, and, with the user's own Notifications on and the page hidden, a notification in D's fixed words. It carries nothing and grants nothing | none | — | ADR-0015 §6.7, §10 |
| `status` | frame→D | a terminal's: its program's state, from OSC 7501's root record (docs/protocol/terminal-status.md); none when there is none (cleared, or the terminal reset). Sent when it changes, at most 4 a second (the frame keeps the last). D takes it only from a terminal frame, at most 4 a second per frame, and shows its own fixed word for it on the terminal's tab; nothing of the program's text (msg, title, app) is carried. It grants nothing | `s` `"none"` \| `"idle"` \| `"working"` \| `"blocked"` \| `"done"` \| `"error"` | — | ADR-0015 §6.7, §10 |
| `clear` | D→clear page | sign-out cleanup; acted on only from window.parent === window.top with origin D | none | — | ADR-0003 §9.4 |
| `cleared` | clear page→D | the origin's storage was cleared: caches and IndexedDB read back empty | none | — | ADR-0003 §9.4 |
| `clear_failed` | clear page→D | a deletion timed out or storage did not read back empty; D keeps the origin pending | none | — | ADR-0003 §9.4 |

## operation

Operation request document. opaque bytes: browser → CP (base64url in operation.create.request) → engine (in operation.request); rqh = SHA-256(D("lem-op-request-v1") ‖ bytes). Defined by ADR-0004 §3.4, §9; ADR-0002 §8.2. Cap: 16 KiB per message.

Envelope: `kind` (the message name), beside the message's own members.

| Name | Direction | When | Fields | Cap | ADR |
|---|---|---|---|---|---|
| `terminal.create` | browser→engine | create a terminal; target is the machine | `key` `str16`; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, cols: integer 2..1000, rows: integer 2..1000, cwd?: string path 1..4096 B} | — | ADR-0004 §3.2, §9 |
| `terminal.stop` | browser→engine | stop a terminal | `key` `str16`; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` `{}` | — | ADR-0004 §3.4, §9 |
| `app.create` | browser→engine | publish an app route; target is the machine | `key` `str16`; `target` {kind: `"machine"`, id: `str16`}; `args` {label: `label`, port: `port`, addr?: `"127.0.0.1"` \| `"::1"`, listener_uid?: one of integer 0..4294967295 \| `"none"`} | — | ADR-0004 §3.3, §9 |
| `app.discover`, from v3 | browser→engine | the owner's Connect an app asks which loopback ports the machine could serve now (ADR-0004 §4.4): run only when asked, nothing kept. Not read-only: listing reads tables only, but titles send one HTTP GET / to each of the owner's own listeners not on the engine's skip list on every request, and a listener that serves one client only (nc -l, a debugger waiting for its client) can be used up by it. reply_key is a P-256 key the dashboard made for this request alone; the engine seals its answer to it (operation.result sealed) and the CP relays what it cannot read. It grants nothing: connecting an entry is app.create, with all its checks. Only an engine whose session negotiated v3 is sent one | `key` `str16`; `target` {kind: `"machine"`, id: `str16`}; `args` {reply_key: `p256_pub`} | — | ADR-0004 §4.4, §9 |
| `app.delete` | browser→engine | remove an app route | `key` `str16`; `target` {kind: `"app"`, id: `app_id`}; `args` `{}` | — | ADR-0004 §3.4, §9 |
| `terminal.rename` | browser→engine | rename a terminal in any state it is listed in (a stopped or exited one keeps a name); only its label and updated_at change: its session, streams and origin (derived from IDs) are untouched. A label another terminal on the machine holds is refused name_taken; the terminal's own name, in any case or spacing, is not | `key` `str16`; `target` {kind: `"terminal"`, id: `terminal_id`}; `args` {label: `label`} | — | ADR-0004 §3.4, §9; notes R |
| `app.rename` | browser→engine | rename an app; only its label and updated_at change: its route, origin (derived from IDs) and open connections are untouched. A label another app on the machine holds is refused name_taken; the app's own name, in any case or spacing, is not | `key` `str16`; `target` {kind: `"app"`, id: `app_id`}; `args` {label: `label`} | — | ADR-0004 §3.4, §9; notes R |
| `share.grant`, from v2 | cp→engine | the owner confirmed a share, after a fresh re-authentication (ADR-0010 §5.2, §6.2): the only operation that adds or widens access, and the owner's alone. The CP builds the document from the share it holds; the engine adds the share to its own list, or, for the same grant_id with the same grantee, resource and role, sets its new not_after (renew or shorten) and closes every connection the new value no longer admits. Any other change is a new share. Refused: a grantee who is the owner, a resource that does not exist or is not active, a grant_id that was revoked (a tombstone) or names another grantee, resource or role, not_after not after now or past the role's longest (terminal.typist 30 days, others 90 days, CP time). The role goes with the target's kind (the variants): terminal.viewer or terminal.typist on a terminal, app.user on an app. display is the grantee's name for the one-line notice in the terminal; the CP sends none on an app grant, and an engine ignores one. Only an engine whose session negotiated v2 is sent one; an app grant only one whose session negotiated v4 (ADR-0013 §10.1), and an engine refuses an app grant, and an app guest permit, on a session below 4. repin (v4, an app grant only) is the owner's Continue sharing (share.repin.request): it names a share the engine holds, with the same grantee, resource, role and not_after, and the engine pins the program that serves the app's port now as the one guests may use, which clears held; it never adds a share (no such share, or any other value changed, is invalid_argument) and never changes not_after. An app must be running to be shared or repinned: when nothing of the app's listener UID listens on its port, or the program serving it cannot be told, the engine refuses the grant or the repin unavailable (retryable; nothing is recorded, and a refused repin keeps the old pin), so no pin is ever taken later | `key` `str16`; and exactly one of {`target` {kind: `"app"`, id: `app_id`}, from v4; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"app.user"`, not_after: `unix_ms`, display?: string text 1..128 B, repin?: `true`}} \| {`target` {kind: `"terminal"`, id: `terminal_id`}; `args` {grant_id: `share_id`, grantee: `share_grantee`, role: `"terminal.viewer"` \| `"terminal.typist"`, not_after: `unix_ms`, display?: string text 1..128 B}} | — | ADR-0010 §6.2, §6.3, §8.2; ADR-0013 §5.2, §10.1 |

## Types

| Type | Definition |
|---|---|
| `anchors` | array of {kid: `str16`, pub: `b64_32`} (1..8) |
| `app_discovery` | {v: `1`, listeners: array of `discovered_listener` (0..200), truncated: boolean}. app.discover's answer, the plaintext of operation.result sealed (ADR-0004 §4.4): the TCP listeners the engine could serve as an app now, one per port: the engine user's own first, then other users', each by port; truncated when there were more than 200, other users' cut first. Ports already an app on the machine and the engine's own sockets are left out |
| `app_id` | string `^app_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `audit_reason` | `"size"` \\| `"malformed"` \\| `"header"` \\| `"signature"` \\| `"claims"` \\| `"binding"` \\| `"time"` \\| `"epoch"` \\| `"revoked"` \\| `"replay"` \\| `"scope"` \\| `"resource"` \\| `"principal"` \\| `"operation"` \\| `"lease"`. ADR-0002 §8.3 reason codes, for the CP's audit only and never relayed to a browser |
| `b64_32` | string `^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$`. 32 bytes in base64url |
| `b64_64` | string `^[A-Za-z0-9_-]{85}[AQgw]$`. 64 bytes in base64url (an Ed25519 signature) |
| `build` | string `^[0-9a-f]{12}$`. the runtime build stamp |
| `candidate` | string `^(candidate:[\x20-\x7e]+)?$` 0..2048 B. an ICE candidate attribute value (no a= prefix); empty marks the end of candidates. Every candidate belongs to the single data m-line: receivers add it with sdpMid "0" and sdpMLineIndex 0 |
| `discovered_listener` | {port: `port`, addr: `"127.0.0.1"` \\| `"::1"`, foreign: boolean, uid?: integer 0..4294967295, user?: `printable64`, process?: string `^[\x20-\x7e]{1,64}$`, title?: string text 1..120 B}. one port: addr is the address app.create would pin, by its own precedence less the connect (ADR-0004 §3.3); foreign when the listener is not the engine's user's, with uid and user when it is one other user (absent when several users listen); process, a process name only (no command line, arguments, environment or path), and title, the first <title> of the page its GET / answered, made plain (at most 80 characters): both only for the engine's user's own listeners and only when the engine could get them. title is text a local program chose: shown as text, never as markup or a link |
| `family` | `"v4"` \\| `"v6"` |
| `hints` | {hostname?: string text 1..64 B, os?: string `^[a-z0-9_.-]{1,32}$`, engine_version?: `printable64`} |
| `https_url` | string `^https://[\x21-\x7e]{1,500}$` |
| `ice_server` | {urls: array of string `^(stun\\|turn\\|turns):[\x21-\x7e]{1,250}$` (1..4), username?: string `^[\x21-\x7e]{1,256}$`, credential?: string `^[\x21-\x7e]{1,256}$`} |
| `ice_servers` | array of `ice_server` (0..8). TURN credentials reach the resource frame, whose origin app script shares (ADR-0003 §7), so the CP mints them per connection and short-lived (ADR-0001) |
| `id16` | string `^[A-Za-z0-9_-]{21}[AQgw]$`. 16 random bytes in base64url (jti, cid, sid, state_id) |
| `inventory_item` | one of {ref: {kind: `"terminal"`, id: `terminal_id`}, label: `label`, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, state: `"starting"` \\| `"running"` \\| `"stopping"` \\| `"stopped"` \\| `"exited"` \\| `"lost"` \\| `"failed"`, exit_code?: integer 0..255, attached: integer 0..64, last_attached_at?: `unix_ms`, unavailable?: boolean} \\| {ref: {kind: `"app"`, id: `app_id`}, label: `label`, recovered?: boolean, created_at: `unix_ms`, updated_at: `unix_ms`, upstream: {kind: `"loopback"`, port: `port`, family: `family`}, published: boolean, reachability: `"reachable"` \\| `"unreachable"` \\| `"foreign_listener"`}. ADR-0004 §9 InventoryItem allowlist |
| `key_fingerprint` | string `^[A-Z2-7]{4}(-[A-Z2-7]{4}){4}$`. the ADR-0002 §5 human fingerprint |
| `key_version` | integer 1..4294967295 |
| `label` | string label 1..64 B. UTF-8, no control or bidi characters, no # |
| `machine_id` | string `^m_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a machine ID in the only form the CP mints, m_ and a ULID (ADR-0015 §4.2); messages older than workspace_state version 2 take any str16 |
| `op_error` | {code: `"not_found"` \\| `"permission_denied"` \\| `"invalid_argument"` \\| `"unsupported"` \\| `"unavailable"` \\| `"not_resolvable"` \\| `"foreign_listener"` \\| `"busy"` \\| `"idempotency_mismatch"` \\| `"interrupted"` \\| `"state_unavailable"` \\| `"too_large"` \\| `"name_taken"` \\| `"internal"`, message: string text 1..256 B, retryable: boolean, listener?: one of {uid: integer 0..4294967295, user?: string `^[\x21-\x7e]{1,64}$`} \\| `"none"`}. name_taken: the label of a create or a rename is already another terminal's (or app's) on that machine, compared case-insensitively after trimming; final, and message names it (ADR-0004 notes H, R) |
| `op_id` | string `^op_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `op_state` | `"queued"` \\| `"running"` \\| `"succeeded"` \\| `"failed"` |
| `origin` | string origin. serialized https origin (ADR-0002 §5) |
| `p256_pub` | string `^B[A-Za-z0-9_-]{85}[AEIMQUYcgkosw048]$`. an uncompressed P-256 public key, 0x04 ‖ X ‖ Y (65 bytes), in base64url |
| `permit` | string `^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$` 0..16384 B. compact JWS, ADR-0002 §8 |
| `port` | integer 1..65535 |
| `principal` | {iss: `origin`, sub: `str16`, ten: `str16`} |
| `printable64` | string `^[\x21-\x7e]{1,64}$` |
| `proto_version` | integer 1..65535 |
| `resource_id` | string `^(trm\\|app)_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `resource_ref` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} |
| `sdp` | string `^[\x20-\x7e\r\n]+$` 0..65536 B. printable ASCII, CR and LF only |
| `sealed` | string base64url 110..77824 B. a reply sealed to a p256_pub the request carried: base64url of E ‖ AES-256-GCM ciphertext and tag (protocol/app-discover-v1-vectors.json); only the holder of the request's private key can read it |
| `share_grantee` | {kind: `"user"`, sub: `str16`}. a Lem user, by user ID (ADR-0010 §5.1); publishing's grantee kinds come with its own version |
| `share_id` | string `^shr_[0-7][0-9A-HJKMNP-TV-Z]{25}$`. a share (ADR-0010 §5.1): shr_ and a ULID |
| `share_item` | {id: `share_id`, machine_id: `str16`, machine_alias?: `label`, resource: `resource_id`, resource_label?: `label`, upstream?: {port: `port`, family: `family`}, role: `share_role`, state: `share_state`, lifetime: `u53`, created_at: `unix_ms`, invite_expires_at: `unix_ms`, email?: string text 3..254 B, addressed?: boolean, joined_notice?: boolean, owner_id: `str16`, owner_name: string text 1..128 B, owner_email?: string text 3..254 B, owner_provider: string text 1..64 B, grantee_id?: `str16`, grantee_name?: string text 1..128 B, grantee_email?: string text 3..254 B, grantee_provider?: string text 1..64 B, grantee_since?: `unix_ms`, not_after?: `unix_ms`, held?: `"listener_changed"`, ended_at?: `unix_ms`, end_reason?: `"resource_gone"` \\| `"machine_removed"` \\| `"lost_on_machine"` \\| `"owner_disabled"` \\| `"grantee_disabled"` \\| `"sharing_off"`}. one share as the owner or the grantee sees it (ADR-0010 §5.2, §8.3). lifetime is how long, in seconds, the grant lives once given (the owner's confirm, or the acceptance of an invitation bound to an address); not_after is when it ends, CP time, once active. email is the address an invitation is bound to, shown to the owner only. addressed is true, to either party, while the invitation's acceptance will give access with no confirm by the owner: bound to an address, and made under a session the control plane kept (ADR-0010 §18); a link invitation, one made before that, and a share past acceptance wait for (or had) the owner's confirm and have none. joined_notice, to the owner only, is true while the share is active, was given on its acceptance, and the owner has not dismissed the notice of it (POST /v1/shares/{share_id}/dismiss). owner_email and grantee_email are present only when a provider trusted for email (email_verified_trusted) verified them, and never, for the other party, once the share is in a final state; grantee_* are present once someone accepted or declined, and 30 days after a share ended only grantee_id remains. Names and emails are as the CP knows them, never text the other party typed. resource is a terminal (role terminal.viewer or terminal.typist) or an app (role app.user, ADR-0013). upstream, an app share's only, is the app's port and address family as the owner's machine last reported it (the guest's frame needs it for init): to the owner, and to the grantee only while the share is active; absent for a terminal and once the app is gone from the machine's inventory. held, an active app share's only, to both parties, is present while the machine's engine reports the grant held (inventory.snapshot grants held): listener_changed, another program serves the app's port, and the guest's requests are refused until it is the pinned program again or the owner continues sharing (POST /v1/shares/{share_id}/repin) |
| `share_role` | `"terminal.viewer"` \\| `"terminal.typist"` \\| `"app.user"`. a share's role (ADR-0010 §2): Can view, Can type, Can use |
| `share_state` | `"invited"` \\| `"accepted"` \\| `"active"` \\| `"declined"` \\| `"cancelled"` \\| `"invite_expired"` \\| `"revoked"` \\| `"left"` \\| `"expired"` \\| `"ended"`. a share's place in its lifecycle (ADR-0010 §5.2): invited and accepted are pending; active is granted on the machine; the rest are final |
| `str16` | string `^[\x21-\x7e]{1,255}$`. 1-255 printable ASCII, the ADR-0002 §5 str16 grammar (machine, user, tenant, enrollment IDs, kid, opk) |
| `tab_jwk` | {kty: `printable64`, crv: `printable64`, x: string `^[A-Za-z0-9_-]{1,88}$`, y: string `^[A-Za-z0-9_-]{1,88}$`, d?: string `^[A-Za-z0-9_-]{1,88}$`, ext?: boolean, key_ops?: array of `printable64` (0..8)}. the tab key's public JWK as WebCrypto exports it. The CP takes it only with kty EC, crv P-256, x and y of 32 bytes each forming a point on the curve, and no d; it computes the RFC 7638 thumbprint itself |
| `tab_nonce` | string `^[A-Za-z0-9_-]{74}[AEIMQUYcgkosw048]$`. a tab nonce (ADR-0014 §5.2), 56 bytes in base64url: 16 random bytes, the issue time (8 bytes, big-endian Unix milliseconds) and HMAC-SHA-256 under a key the CP draws at start over the t host, the time and the random bytes. Opaque to the browser |
| `tab_sig` | string `^[A-Za-z0-9_-]{1,200}$`. a signature by the tab's key, base64url: ECDSA P-256 with SHA-256 in the IEEE P1363 form WebCrypto produces (r ‖ s, 64 bytes). The CP refuses any other length, DER included, only after it has spent the nonce or code the signature was for |
| `target` | one of {kind: `"terminal"`, id: `terminal_id`} \\| {kind: `"app"`, id: `app_id`} \\| {kind: `"machine"`, id: `str16`}. a resource, or the machine itself for *.create |
| `terminal_id` | string `^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$` |
| `transport` | `"auto"` \\| `"relay"` |
| `u53` | integer 0..2^53−1 |
| `ulid` | string `^[0-7][0-9A-HJKMNP-TV-Z]{25}$`. 26-character ULID, canonical upper-case Crockford base32 |
| `unix_ms` | integer 0..2^53−1. Unix time in milliseconds |
| `user_code` | string `^[BCDFGHJKLMNPQRSTVWXZ]{8}$`. 8 characters from BCDFGHJKLMNPQRSTVWXZ, normalised (no dash) |
| `workspace_cell` | {workspace: integer 0..19, parent?: integer 0..14, weight: integer 1000..10000, split?: `"row"` \\| `"column"`, pane?: `workspace_tab_id`}. one node of a workspace's split tree (ADR-0015 §4.2): with split a split (row: children left to right; column: top to bottom), with pane a leaf showing that pane, with neither the empty pane. workspace is the index of its workspace; parent the position of its parent among that workspace's cells, absent for the root; weight its share of its parent in ten-thousandths (the root's 10000) |
| `workspace_item` | {id: `workspace_tab_id`, name?: string text 1..32 B}. one workspace of version 2: its own ID, made by the dashboard, and the name the user gave it, at most 32 UTF-8 bytes; unnamed, the dashboard labels it by its panes |
| `workspace_pane` | one of {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"terminal"`, ref: `terminal_id`, share_id?: `share_id`} \\| {id: `workspace_tab_id`, machine_id: `machine_id`, kind: `"app"`, ref: `app_id`, share_id?: `share_id`}. one pane of version 2, a view of one resource: its own ID (a version-1 tab's, migrated), the resource, and share_id when it is another user's resource through a share. No names. A share_id grants nothing: a connection through it is authorised when it is asked for |
| `workspace_state` | one of {v: `1`, tabs: array of `workspace_tab` (0..50), layout: `"single"` \\| `"split"` \\| `"stack"`, panes: array of string `^(?:[A-Za-z0-9_-]{8,32})?$` (2..2), focus: integer 0..1} \\| {v: `2`, workspaces: array of `workspace_item` (1..20), panes: array of `workspace_pane` (0..50), cells: array of `workspace_cell` (1..120)}. the user's workspace document, version 1 or 2. Version 1: the tabs in order, the layout, the tab in each pane and the pane in focus; beyond the schema the CP refuses a state whose tab IDs repeat, whose panes name a tab it lacks or the same tab twice, or whose single layout has a second pane or focus 1. Version 2 (ADR-0015 §4.2): the workspaces in order, the panes, and every workspace's split tree as flat cells, grouped by workspace and in pre-order, so the document stays four levels deep; beyond the schema the CP refuses a version-2 state unless every rule of ADR-0015 §4.3 holds: workspace IDs and pane IDs distinct, and no pane ID a workspace ID; every workspace has cells, grouped in ascending order; each tree in pre-order from a root of weight 10000, every parent an earlier split of the same workspace; a cell at most one of split and pane, a split 2 to 8 children of weights summing to 10000, a child split in the other direction; at most 8 leaves and 1 empty leaf a workspace; every pane in exactly one leaf and every leaf's pane present; no terminal (machine_id and ref) in two panes, no share_id in two panes |
| `workspace_tab` | one of {id: `workspace_tab_id`, machine_id: `str16`, kind: `"terminal"`, ref: `terminal_id`} \\| {id: `workspace_tab_id`, machine_id: `str16`, kind: `"app"`, ref: `app_id`}. a tab: its own ID and the resource it shows. No names: the dashboard takes them from the inventory |
| `workspace_tab_id` | string `^[A-Za-z0-9_-]{8,32}$`. a workspace tab's own ID, made by the dashboard; apart from the resource it shows, so one app can have two tabs |

## Control-channel close codes

| Code | Meaning |
|---|---|
| 4000 | Re-authenticate: session limit (24 h) or a changed anchor set |
| 4001 | Any authentication failure, unknown machine included |
| 4002 | Protocol: oversize, malformed, unknown type or member, other `v` |
| 4003 | No common version. The engine retries on its normal backoff (1 s doubling to 60 s, ±20 %) and a 4003 session never resets that backoff, so it settles at one attempt a minute |
| 4009 | Superseded by a newer session of the same machine |
| 4010 | Machine revoked: the engine stops retrying |

## Signaling close codes

The CP closes `/v1/signaling` with only these. Before the upgrade it answers with a `problem`
instead: 401 `unauthenticated`, 403 `forbidden_origin`, or 429 `rate_limited` (8 sockets per session).

| Code | Meaning | The dashboard |
|---|---|---|
| 4000 | The CP is restarting, or this socket fell behind (its send queue filled) | Reconnects with backoff. The connections this socket opened are no longer extended and end within their lease (300 s, ADR-0002 §10); the dashboard keeps each meanwhile and reconnects it once signaling and its machine are back (ADR-0002 notes N.12), or takes an established one back on its new socket by an ICE restart (ADR-0017, "ICE restart" below) |
| 4001 | The session ended: sign-out, expiry, revocation or a disabled user | Does not reconnect; ends its connections at once; signs in again |
| 4002 | Protocol: oversize, malformed, unknown type or member, other `v`, or over 1200 messages a minute; or an upgrade naming no `user` (closed at once) | Does not reconnect automatically: it is a bug. Ends its connections at once |
| 4003 | The upgrade's `user` is not the session's user: the browser signed in as someone else in another tab (closed at once) | Does not reconnect; ends the page's sign-in, saying so |

## The page's user (dashboard requests)

The session cookie is the browser's, shared by every tab, while a dashboard page is built for the
user it loaded as. So every cookie-authenticated request names that user, and the CP refuses it
unless it is the session's user (ADR-0003 implementation notes §H):

- an HTTP request sends the header `Lem-User: <user id>`; a WebSocket upgrade (`/v1/signaling`),
  whose headers a browser cannot set, sends `?user=<user id>`;
- checked after the Origin rule and the session (401 first), before the route's handler: another
  user is 403 `user_mismatch`, none (absent, empty or repeated) is 400 `bad_request`; on an
  upgrade, the socket is closed at once with 4003 or 4002 instead;
- exempt: `GET /v1/me` alone, from which the page learns its user. `POST /auth/logout` is bound by
  its `?session=` instead; the sign-in, callback and step-up navigations and the engine routes carry
  no such header;
- `user_mismatch` from any request ends the page's sign-in: the dashboard tries nothing again.
  `workspace.put.request` and `connection.create.request` also name the user in their body.

## Versions and upgrades (control channel)

The control channel is the one hop across which the two ends upgrade independently: self-hosted
engines upgrade apart from the CP. The dashboard and frames are served by the CP itself.

- `auth.challenge`, `auth.response`, `auth.ok`, `hello` and `hello_ack` are **frozen at v1 forever**
  on `/v1/engine/control`: every version of either end sends and accepts them exactly as defined
  here, with `v: 1`. `hello_ack` is included because it is sent before the chosen version takes
  effect. The freeze takes effect at v0.1.4, the first release that serves the channel at this
  endpoint (`hello_ack` gained `origin_suffix` and `origin_port` before any release, ADR-0002
  implementation notes N1).
- A change to the frozen messages themselves cannot be negotiated, since `hello` carries the
  negotiation: it moves the channel to a new endpoint and retires the old one. v0.1.4 did that when
  it renamed their members, and `v` stayed 1: the freeze holds per endpoint, v1 at
  `/v1/engine/control` has only ever meant the renamed messages, and a 2 would buy nothing (no engine
  speaks the old ones there, and `hello.proto` holds 1 forever) (ADR-0002 §7.1). An engine that
  dials a retired endpoint gets 410 Gone on the upgrade request, before any message, and retries
  on its normal backoff, never reset.
- `hello.proto` lists every version the engine speaks (1 to 8 of them) and always contains 1.
- `hello_ack.proto` is the version the CP chose from that list. From then on both ends send only
  that version's message types and members, with `v` equal to it. Anything else is still refused
  (4002), because both ends know what they agreed.
- No common version: the CP closes with 4003 instead of sending `hello_ack`. An engine given a
  `hello_ack.proto` it did not list also closes with 4003. Neither reconnects faster than the normal
  backoff.
- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.
  A member marked "from vN" exists only in messages of version N and later: in an earlier one it is
  refused like an unknown member, so an end never sends it on a session that did not choose N.
- The versions: **1**, everything not marked otherwise; **2**, sharing between Lem users (ADR-0010
  §6.2): `policy.revoke.grants`, `inventory.snapshot.grants` and `attached_by`, the `share.grant`
  operation and guest permits (`pv` 2, `grt`, `terminal.view`), which the CP sends and mints only on
  a session that chose 2; **3**, app discovery (ADR-0004 §4.4): `operation.result.sealed`, which
  carries the answer of the `app.discover` operation sealed to the `reply_key` its document named.
  The CP sends `app.discover` only on a session that chose 3 (else the dashboard's request is 409
  `engine_outdated`), and the engine refuses it on any other; **4**, sharing apps (ADR-0013 §10.1):
  `share.grant` on an app (role `app.user`) and its `repin`, `inventory.snapshot.grants[].held`,
  `attached_by` entries for apps (mode `use`), and guest permits for apps (`app.open` under `grt`);
  see "Sharing apps" below; **5**, the ICE restart (ADR-0017): `connection.restart` and
  `connection.disconnected`, see "ICE restart" below. Versions are cumulative, so the CP offers 3
  only where it offers 2, 4 only where it offers 3, and 5 only where it offers 4, with sharing on
  (whether the deployment has `app_sharing` or not): offering 5 without sharing would admit
  sharing's messages too.
- An operation document carries no `v`: it is checked at the version of the session that carries
  it (`wire.ValidateOperationAt`, `DecodeOperationAt`, `EncodeOperationAt`), so a message or member
  marked "from vN" is refused in a document for a session below N. Checked without a session
  (`wire.Validate`) a document is taken at the newest version.

## Routing rules (control plane)

- The CP relays a host's `connection.offer`, `connection.ice`, `connection.error`,
  `connection.established` and `connection.closed` only for a `cid` it assigned to **that machine**,
  and only to the signaling session that opened it. A browser's `connection.answer`,
  `connection.ice` and `connection.client_error` are relayed only for that session's own `cid`s
  (ADR-0002 §9, N-24). A host's `connection.disconnected` goes, like them, only to the socket that
  holds the `cid`, and a restart moves a `cid` to another socket only under "ICE restart" below.
- A host's `operation.result` is routed by (machine, `request_id`) to the request, then by
  (machine, key) to the session that requested it. The relayed form carries `machine_id` and `key`
  and never `reason`, which stays in the CP's audit, as does `connection.error.reason`. The CP
  never copies a `reason` into `error.message` or any other relayed text. A refusal without `key`
  is relayed with the key the CP returned in `202 {key}` for that request.
- A result goes to the session's sockets open when it arrives and is not kept. A browser that may
  have missed one (its socket reopened, or no final result came) sends the same
  `operation.create.request` again: the same document bytes, so the same key. The CP signs it
  with a fresh permit and the engine answers from its operation log (ADR-0004 §3.4). A final
  result for a key ends the session's other routes for that key on that machine. A key-less
  final result ends only its own route, and is not relayed while the session holds another
  route for that machine and key.
- The CP checks that `hello.machine_id` is the machine that authenticated, and parses an operation
  document with the operation channel's schema before minting its permit. It relays the document's
  bytes unchanged.

## ICE restart (ADR-0017)

An established connection's ICE path can be replaced without a new connection: the DTLS and SCTP
associations, the data channel and its streams stay, so nothing in flight is lost and no permit
is spent. The host stays the only offerer.

- The dashboard sends signaling `connection.restart {cid}` on the socket it has now, possibly a new
  one. A signaling socket that closes leaves its established connections with the CP, not
  extended and relayed nothing, until their lease lapses or a restart takes them back; every
  revocation still finds them.
- The CP takes a connection back only for the same user, sign-in session and tab session and key
  (none for the dashboard's), from a socket that is the connection's own or from one whose own
  socket closed; established and within its lease; with no restart in flight (10 s) and none in
  the last 5 s; on an engine session at version 5. It then checks again everything a lease
  extension checks; a connection that fails it is revoked on its host. Anything else is answered
  with the uniform `connection.error {code: rejected}`, the same as for an unknown `cid`.
- Accepted, the CP mints fresh ICE servers for the connection's own pool and transport, charged
  as a new connection's (a relay-only connection with no relay to give is refused), extends the
  lease, answers `connection.restarting {cid, ice_servers}`, and sends the host
  `connection.restart {cid, ice_servers}` with the host's share of them, as on `connection.request`.
- The host restarts only a connection it holds established whose lease grants now, with no restart
  in flight and none in the last 5 s; any refusal ends the connection. It keeps its certificate and
  its ICE transport policy (relay only stays relay only), and sends a new `connection.offer` with the
  same fp_H and a fresh `hp`. The dashboard checks fp_H is unchanged and `hp` again; the host takes
  one `connection.answer` whose fp_B is `cnf`, and ends the connection on any other.
- The offer, the answer and up to 100 candidates each way are counted again from each restart.
- Once it took the answer, the host sends stream-0 `session.ping`. When its `session.pong` comes
  back, the host checks again that the peer's certificate is `cnf` and, for relay only, that the
  selected pair is relayed, and only then sends `connection.established`. ICE alone never does.
- The host sends `connection.disconnected {cid}` when an established connection's ICE goes
  disconnected, at most once per connection in 5 s and never during a restart; the CP relays it
  as signaling `connection.disconnected`, at most once per connection in 5 s. It ends nothing.

## Display text

The `text`, `label` and `path` formats refuse C0, DEL and C1 controls, bidi controls, the line and
paragraph separators, invisible characters (soft hyphen, zero-width space, ZWNJ, ZWJ, word joiner
and invisible operators, U+180E, the BOM), tag characters and noncharacters. `label` and `path`
also refuse `#`, and `path` refuses `;`.

- **Text a user types** (labels, aliases) is refused when it breaks the rule. The dashboard says why.
- **Text from an identity provider** (approver and tenant names, emails) is **sanitised by the CP**:
  refused characters are stripped (`wire.SanitizeText`), never refused. A name with ZWNJ (Persian)
  or a ZWJ emoji must not break enrollment or sign-in.
- LATER: a narrower rule, with ZWJ only between two emoji, tags only in a run after U+1F3F4, and ZWNJ
  only after a letter of a joining script. The alpha keeps the strict rule.

## ICE candidates

Every candidate belongs to the single data m-line of the offer (BUNDLE, one data channel section).
A receiver adds it with `sdpMid: "0"` and `sdpMLineIndex: 0` (`wire.ICEMid`, `wire.ICEMLineIndex`,
`iceCandidateInit` in `lem-wire.js`). `candidate` is the attribute value without `a=`; an empty one
marks the end of candidates. Receivers accept at most 100 per `cid`.

## Data-plane frames (not seen by the control plane)

These travel inside the DTLS data channel between the host and the resource frame, so no
contract channel above carries them and the control plane never sees or relays them.

| Name | Direction | When | Fields |
|---|---|---|---|
| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `"session.hello"`; `cid` `id16` |
| `session.ping` | host→frame | in an ICE restart (ADR-0017), once the host took the restart's answer: an SWSP control frame, SYN\|FIN | `type` `"session.ping"`; `n` 16 random bytes, base64url |
| `session.pong` | frame→host | the answer to `session.ping`, in the frame's open phase only; the host takes one whose `n` is the restart's and sends `connection.established` then | `type` `"session.pong"`; `n` as received |

The browser sends nothing on the data channel before it has received `session.hello` with its own
`cid`, and closes the connection if the first frame is anything else. A peer that speaks first
gets one stream-0 frame, `{"type":"error","message":"protocol: frame before session.hello"}`,
and the host closes the connection 250 ms later; nothing that peer sent is read (ADR-0002 §9
step 6).

Stream limits (ADR-0004 §6.5): a connection holds at most 64 open streams and 16 MiB of received
data not yet taken (1 MiB per stream, its window); all connections to one resource together at
most 128 streams and 16 MiB; app connections of one host together at most 512 streams, and while
they hold 64 MiB no new app stream is admitted; past 128 MiB a frame is refused unless its stream
holds under 64 KiB. Terminal connections are outside the host-wide limits. A SYN beyond a limit
is reset `{code: "busy", message: "busy"}` before admission; a frame beyond a byte limit
resets its stream with the same `busy`. The reset names no limit.

### Terminal stream (ADR-0004 §4.1.3)

SYN `{"type":"terminal","resource":<trm_ id>,"mode":"control"|"view","cols","rows"[,"copy":false]}`;
`"copy":false` declines the terminal's program copies (the browser has them Off for the machine):
the engine starts no watch for that attachment and hands it no copy. Absent (or true), the attachment
takes them; any other value is refused `invalid_argument`; an engine without program copy (v0.1.4 and
older) ignores the member. The engine's SYN reply says what it takes beyond tags 0 to 4:
`{"scroll":true}` tag 5, `"history":true` tag 6, `"copy":true` it carries program copies (an OSC 52
set in tag 1, ADR-0003 §7), whatever this attachment asked; an engine that takes none replies empty
(v0.1.4 takes tag 5 without saying so: the dashboard's `init` `scroll`). `"mode":"view"` (control
version 2, ADR-0010 §7.2) is a read-only attachment: the engine passes only tag 6 from the frame
(tags 0, 4, 5 and any other are dropped); it opens the attachment at the window's own size, never
the SYN's, and its reply carries that size, `"cols","rows"`, for the frame to draw at. When the
window's size changes, the engine resizes the view's PTY itself and first sends tag 7 with the new
size; the frame redraws at it and sends nothing back. The frame opens a view stream when the
dashboard's `offer` for the connection says `"mode":"view"`. DAT payloads start with a tag
byte; integers are little-endian.

| Tag | Direction | Payload |
|---|---|---|
| 0 stdin | frame→engine | the bytes typed |
| 1 stdout, 2 stderr | engine→frame | the attach client's output |
| 4 resize | frame→engine | cols u16, rows u16 (clamped to 2..1000) |
| 5 scroll | frame→engine | lines i16: > 0 back into the pane's history (tmux copy mode), < 0 forward, 0 the live screen; a pane in its alternate screen gets Up or Down keys |
| 6 history | frame→engine | exactly 12 bytes: op u8 (1 open, 2 page, 3 close), snap u32, from u32, lines u16 (1..1000; 0 for close) |
| 6 history | engine→frame | op u8, snap u32, total u32, from u32, count u16, flags u8 (1 alternate screen, 2 unavailable, 4 gone, 8 cut), then count lines ended by `\n`; at most 32 KiB in all |
| 7 size | engine→frame | view streams only: exactly 5 bytes, cols u16, rows u16 (each 2..1000): the window's new size |

Tag 6 is the history view's: open takes a snapshot of the active pane's history and screen
(`capture-pane -p -e -J`), page reads it a page at a time from the newest line back (from counts
the lines already read), close drops it. The text is SGR and characters only, and each answer
starts from the default attributes. Answers come in request order, one DAT each; close has none.
Vectors: `protocol/vectors/wire/terminal-history.json` and, for tag 7,
`protocol/vectors/wire/terminal-size.json`. Limits and permits: ADR-0004 §4.1.3.

## App discovery's sealed answer (not readable by the control plane)

`app.discover` travels as every operation does, through the CP, but its answer must not be
readable there: the machine's listening ports, their owners and process names are the owner's
(ADR-0004 §4.4). The dashboard makes a P-256 key pair for each request (WebCrypto, private key
not extractable) and sends the public key as `args.reply_key`. The engine answers in
`operation.result.sealed`:

```
Z      = ECDH(e, R)                    e a fresh ephemeral key, E its public key, R = reply_key
okm    = HKDF-SHA256(Z, salt = E ‖ R, info = "lem-app-discover-v1" ‖ 0x00 ‖ key, 44 bytes)
sealed = E ‖ AES-256-GCM(okm[0:32], nonce = okm[32:44], plaintext, no associated data)
```

`key` is the document's idempotency key, so an answer opens only for the request it answers.
The plaintext is one `app_discovery` value (Types), validated against the schema after it opens:
at most 200 listeners, the engine user's own first, each the port, the address `app.create`
would pin, whether another user listens (with that UID and user name when it is one user) and,
for the engine's user's own listeners only, a process name and the page title its `GET /`
answered (fetched through the dial guard, bounded, made plain; ADR-0004 §4.4). The title is text
a local program chose: it is shown as text, never as markup or a link. The CP relays `sealed`
only on the result of the `app.discover` it relayed, to the session that asked, and keeps nothing
of it; the engine records no operation for it and keeps no answer. Vectors:
`protocol/app-discover-v1-vectors.json`.

`app.discover` is not read-only. Listing reads the listener tables only. Titles make one HTTP
`GET /` to each of the owner's own listeners not on the engine's skip list, each time the
dialog is opened or refreshed, and a listener that serves one client only (`nc -l`, a debugger
waiting for its client) can be used up by it.

The seal keeps the list from a passive or curious control plane (relay, logs, database). It does
not protect against an active, compromised one, which holds the permit signing key: it can mint
its own `app.discover` with its own `reply_key`, or seal a forged list to the page (ADR-0002,
compromised CP: full owner authority). The answer is not padded, so the CP sees its size and
timing.

## Sharing apps (control version 4)

A user shares one app with another Lem user, role `app.user` ("Can use", action `app.open`), as
terminals are shared: the same grant store, invitations, confirm, revocation and expiry (ADR-0013).
The app sees every guest request exactly as the owner's: from loopback, with no header naming the
guest.

**The version gate** (ADR-0013 §3 F1, §10.1). Engines at control versions 2 and 3 (from v0.1.7)
accept a `share.grant` on an app and admit its guests without any of the controls below, so:

- The CP sends `share.grant` on an `app_` target (a grant or a `repin`) and mints a guest permit for
  an app only on a session that negotiated 4. It builds the document with
  `wire.EncodeOperationAt(session version, …)`, which refuses an app grant below 4. On a machine
  whose session is below 4, confirming an app share is 409 `engine_outdated` (503 `unavailable`
  while the machine is offline), an acceptance gives nothing, and the share stays `accepted`;
  `share.repin.request` is `engine_outdated`; a guest's `connection.create.request` for the app is
  the uniform `not_found`, and a guest permit minted for one engine session is sent to no other.
  When a session below 4 authenticates, the CP revokes (`policy.revoke` `grants`) every active app
  share's grant of that machine before the session is routable.
- An engine at 4 refuses, on a session below 4, an app `share.grant` (permit refused, `scope`) and an
  app guest permit (`principal`), and ends the app guest leases admitted before the session changed
  (`protocol.Session.AppSharing`).
- Reconciliation with a session below 4 revokes (`policy.revoke` `grants`) every app grant the
  engine reports, whatever the CP holds, and an active app share of that machine ends
  `lost_on_machine`: no such engine should hold one, and none of its guests could be admitted.
- The deployment's own gate is `me.response` `app_sharing` (its resource frames cross-site with the
  dashboard, ADR-0013 §7.1). It decides the routes, never the version: a CP with sharing on
  offers 4 either way. With the gate off, app shares stay listed (an active one stays `active`), but
  give no access: no grant, repin or guest permit is made for an app.

**`share.grant` on an app.** Target `{"kind":"app","id":<app_ id>}`, role `app.user` only;
`not_after` at most 90 days after the operation, CP time; `display` is not sent (an engine ignores
it: nothing is drawn inside an app). With the grant the engine pins, for guests only, the program
that serves the app's port: a hash of the listening process's executable path, working directory
and arguments, kept with the grant in the engine's state and never sent anywhere. An app must be
running to be shared: when nothing of its listener UID listens on the port, or the program serving
it cannot be told, the engine refuses the grant `unavailable` (retryable; nothing is recorded, so
a resend once the app runs is answered afresh). No pin is taken later. The CP's `503 unavailable`
on `share.confirm.request` and `share.repin.request` therefore means the machine is offline or the
app is not running. A renewal keeps its pin and needs no running app. A listener of another user,
or an app pinned `none`, has no readable process: no program pin, the listener UID pin alone
(ADR-0013 §5.2).

**`repin`** (`args.repin: true`, an app grant only) is the owner's Continue sharing
(`share.repin.request`). It names a share the engine holds, with the same `grant_id`, grantee,
resource, role and `not_after`; anything else (no such share, a tombstone, any value changed) is
`invalid_argument` and changes nothing, so a repin never adds, renews or shortens a share. It pins
the program that serves the port now and clears `held`; with the app not running it is refused
`unavailable`, as a grant, and the old pin stays. Only
the owner's operation does it: no control message can (ADR-0010 §6.2). `false` is not a value: a
plain grant or renewal omits the member.

**`held`.** `inventory.snapshot` `grants[].held` is `"listener_changed"` while a guest's dial found
the port served by a program other than the pinned one, or could not tell (a resolve that failed or
ran past discovery's bounds: guests fail closed). It clears by itself once the pinned program
serves the port again, or with a `repin`. A change bumps `inventory_seq` (debounced 1 s, as every
change). Only an app grant is ever held, and a held grant is still active: the owner's own requests
are untouched. The CP shows it on the active share's `share_item.held`, to both parties.

**Presence.** `attached_by` lists each connection that has had a stream to an app admitted, the
owner's included, as `{"resource":<app_ id>,"sub":<user ID>,"mode":"use"}`, until its lease
ends: one entry per connection, never per request. `presence.response` passes them on as for
terminals. Disconnecting one person is `policy.revoke` `permit_ids`, as for terminals.

**App streams** (the data plane; an engine at 4 on every session unless said):

- A guest's request while the grant is held: an HTTP stream gets `502` with
  `Content-Type: text/plain; charset=utf-8` and the body `app changed`; a WebSocket SYN is reset
  `{code: "unavailable", message: "app changed"}` (`wire.AppChangedText`). Open WebSockets of the old
  program ended with it.
- The methods `CONNECT`, `TRACE` and `TRACK` are refused for everyone: the SYN is reset
  `invalid_argument`. Browsers cannot send them (Fetch's forbidden methods).
- Every request header whose name starts with `Lem-` (any case) is removed from every app request,
  whoever sent it, as `X-Lem-*`, `Forwarded`, `X-Forwarded-*` and `X-Real-IP` already are. No header
  names the guest.
- Upstream connections are pooled per app and per principal: a guest's request never rides a
  connection opened for the owner or another guest.
- Guest limits, inside the stream limits above (guest streams count in those too): all guests of
  one app together at most 96 of its 128 streams, so the owner keeps 32; one guest at most 64 on
  one app; guests' app streams on one engine at most 256 of its 512; and while guests' received
  bytes not yet taken reach 32 MiB, across apps, no new guest app stream is admitted. A SYN past
  one is reset `busy` before admission; the reset names no limit.

**Browser ↔ CP.** `share.create.request` pairs an `app_` resource with `app.user` (the variants);
`share.confirm.request` and `share_role` take `app.user`; `share_item.resource` is a terminal's or
an app's ID, with `upstream` and `held` for an app; `presence.response` has app entries with mode
`use`; a guest's `connection.create.request` names the app share's `share_id` and its answer has no
`mode`; `share.repin.request` is Continue sharing; `me.response` `app_sharing` says whether apps can
be shared at all. The problem codes are the sharing routes' own: nothing new.

## Own tabs (ADR-0014)

A resource opens in its own browser tab under Lem's bar: a shell on a third label kind,
`t<core>.<suffix>[:port]` (the resource's own core, prefix `t`), framing the resource's unchanged
`a` or `r` origin. Only the CP knows `t` hosts: its Host regex is `^[art][a-z2-7]{20}\.<suffix>$`;
`lem-label.js` keeps `[ar]`, since no frame runs on a `t` host, and the engine never sees one.
Nothing changes for the engine or the control channel.

**Where it is on.** Only where the deployment turns own tabs on (`LEM_OWN_TABS=1`, or `own_tabs`
`enabled` in the configuration file) and its resource frames are cross-site with its dashboard
(the site check app sharing uses): `me.response` then has `own_tab: true`. Anywhere else the
dashboard routes below and every `t` host API route are the uniform `not_found`, and a `t` host
document gets the refusal page.

**Dashboard routes** (cookie, `Origin`, `Lem-User`, as every dashboard route): `POST /v1/tabs`
(`tab.create.request`) mints a code; `POST /v1/tabs/copy` (`tab.copy.request`) lowers open tabs'
program copy; `GET /v1/tabs/resolve/{label}` (`tab.resolve.response`) names the resource of a `t`
label for the signed-in user.

**The `t` host.** No cookie is read or set there. A top-level document request
(`Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate`) on any path gets the shell; the shell's
own files are under `/__lem/tab/`; nothing else is served. The API is under `/__lem/tab/`: every
route requires `Sec-Fetch-Site: same-origin` exactly (the socket's upgrade alone may omit the
header, never send another value), and on `POST` and the upgrade an `Origin` equal to the
request's own `t` origin; it sends no CORS header, and answers with the API headers
(`Cache-Control: no-store`, `nosniff`, `Cross-Origin-Resource-Policy: same-origin`,
`Referrer-Policy: no-referrer`).

| Route | Body | Answer | Requires |
|---|---|---|---|
| `POST /__lem/tab/nonce` | `tab.nonce.request` | `tab.nonce.response` | the caps |
| `POST /__lem/tab/session` | `tab.session.request` | `tab.token.response` | code, `o`, signature `session` |
| `POST /__lem/tab/token` | `tab.token.request` | `tab.token.response` | signature `token` |
| `GET /__lem/tab/me` | | `tab.me.response`, `owner_id` the resource's owner | read token |
| `GET /__lem/tab/presence` | | `presence.response`, this resource only; `shares` in the owner's own tab only | read token |
| `POST /__lem/tab/connections` | `tab.connection.create.request` | `connection.create.response` | signature `connect` |
| `GET /__lem/tab/signaling` | the signaling channel | | signature `socket` (`tab.auth`) |
| `POST /__lem/tab/shares/{share_id}/revoke` | `tab.revoke.request` | 204 | the owner's tab session, signature `revoke` |

**The key and its signatures.** Each open makes an ECDSA P-256 key the browser cannot export; `jkt`
is its RFC 7638 thumbprint (SHA-256, base64url). A signature is the 64-byte IEEE P1363 form
(`r ‖ s`); DER and any other length are refused. A signed string is UTF-8, fields joined by LF with
no trailing LF, `lem-tab/1 <purpose>` LF `<the t origin, from the request's Host>` LF and then:

| Purpose | Fields |
|---|---|
| `session` | `base64url(SHA-256(the code's 32 bytes))`, the code decoded from base64url |
| `token` | the nonce |
| `connect` | the nonce, `fp_b`, `transport` |
| `socket` | the nonce of the socket's `tab.challenge` |
| `revoke` | the nonce, `share_id` |

Every signed field is checked against its format first (no field can hold LF). A nonce is spent
by any request that presents it, whether or not the signature verifies, and is good 60 s at the
host it was issued for only. A `jwk` is taken only with `kty` `EC`, `crv` `P-256`, a point on the
curve and no `d`. The binding a code carries is `base64url(SHA-256(o ‖ jkt))`, `o` the open's 32
secret bytes and `jkt` the thumbprint's 32 bytes.

**Answers.** A key no tab session at the host has held, or a signature that does not verify, is the
uniform `not_found`; a nonce that is spent, expired, forged or another host's is 409 `conflict`
(ask for a new one); a missing or expired read token is 401 `unauthenticated`; past the caps, 429
`rate_limited`, with `scope` `network` when the cap is the wider network's (the shell says "too many
requests from your network"). A key the tab session held before a later open re-keyed it gets
`tab.token.response` `rekeyed` and no power. The caps:

- 120 requests a minute per client address (per /64 for IPv6) and 600 per wider network (IPv4
  /24, IPv6 /48), over the nonce route and every signed route; an address at its own cap is
  refused before its network is charged. Counted are only requests that passed the
  `Sec-Fetch-Site` and `Origin` checks, and exchanges naming a code that exists. Each table holds
  100,000 keys: with the address table full the network's cap alone decides; with the network
  table full, the networks it does not hold share 6,000 a minute, which one of them can spend.
- 600 nonces per wider network presented and not yet expired; past it that network's nonces are
  409 `conflict` until its own expire.
- 240 reads (`me`, `presence`) a minute per tab session and 60 per read token. The shell asks each
  window its own token, polls `presence` every 2 s while shown (30 a minute) and reads `me` at load
  and after a refresh.
- 20 codes per user remembered at once (spent and expired ones too, for a minute after their
  expiry); a code's exchange refusals are audited twice at most (its first, and `spent` once).
- 4 live read tokens per tab session (a fifth ends the oldest); 64 live tab sessions per sign-in
  (a 65th ends the least recently used, `replaced`).

Every 429 of the tab API, and the socket's 503, carries `Retry-After` (60 s for a rate, 5 s for
sockets awaiting `tab.auth`). The shell reconnects its socket with jittered backoff spread over
several seconds, and asks for a nonce only when it is about to sign. A refused upgrade shows the
page no status, so `scope` reaches the shell only on `fetch` answers.

**The tab's signaling socket** (`GET /__lem/tab/signaling`). The CP sends `tab.challenge` first;
the shell answers `tab.auth` within 5 s. Then the socket carries the signaling channel's
connection messages and heartbeat for connections made under its tab session with its key only,
and `tab.copy`; never `operation.result`. Its close codes are the signaling channel's: 4000 when a
later open re-keyed the tab session (reconnect with the current key) or the CP restarts; 4001 when
the tab session ended (ask `/__lem/tab/token` why); 4002 for no `tab.auth` in 5 s, a bad one, a
ninth socket of one tab session (counted once `tab.auth` names it: the upgrade carries no
credential), a socket past 64 of one sign-in's tab sessions together, or a contract violation.
Before the upgrade it answers 404 `not_found` for anything but a `t` host with own tabs on, 403
`forbidden_origin` for another `Origin` or `Sec-Fetch-Site`, 429 `rate_limited` past the caps or
while 4 sockets of the client address (16 of its wider network: `scope` `network`) wait for their
`tab.auth`, and 503 `unavailable` while 4,096 tab sockets in all do.

**Endings.** A tab session ends with its sign-in (`signed_out`, written in the transaction that
revokes the sign-in; `expired` at its idle or absolute expiry), its share (`share_ended`), its
machine (`gone`) or a 65th tab session of the sign-in (`replaced`). A resource no longer in its
machine's inventory, or an owner who lost the machine, answers `gone` without ending the row. A
sign-out also turns the sign-in's rows ended `replaced` or `gone` into `signed_out`.
Ending one revokes its read tokens and its connections (`policy.revoke`) and closes its sockets at
once. Ended rows are kept 30 days, so a tab loaded later learns why.

**Frames.** `init.path` is an app frame's first path and query in its own tab, under the pattern
above; a terminal's `init` never has one.

## Decoding

- Go: only `wire.Decode` fills a message type. `encoding/json` into one returns `ErrUseDecode`,
  because it matches members case-insensitively and ignores unknown ones and the version.
- Browser: `validateText` for text (signaling, HTTP), and `acceptFrameEvent` for every `message`
  event. The latter checks `event.source`, `event.origin`, that no ports were transferred, and then
  the schema.
