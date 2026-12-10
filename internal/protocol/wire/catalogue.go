// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package wire

import (
	"fmt"
	"sort"
	"strings"
)

// Catalogue renders docs/protocol/messages.md from the schema. A test
// fails if the committed file differs, so the document cannot drift from
// the contract.
func Catalogue() []byte {
	s := theSchema
	var b strings.Builder
	w := func(format string, args ...any) { fmt.Fprintf(&b, format, args...) }
	w("# Lem wire messages (v%d)\n\n", s.Version)
	w("<!-- Generated from internal/protocol/wire/schema.json by internal/protocol/wire/gen. Do not edit. -->\n\n")
	w("Every message that crosses a boundary between the control plane (CP), the host engine (Lem Engine), the\n")
	w("dashboard (D) and a resource frame. The contract is `internal/protocol/wire/schema.json`; the Go\n")
	w("types are `internal/protocol/wire`, the browser validator is `internal/control/web/lem-wire.js`,\n")
	w("and golden examples are in `protocol/vectors/wire/`.\n\n")
	w("**Rules for every channel.** A message is one JSON object (a `postMessage` value for frames), at\n")
	w("most %d levels deep, with no member duplicated even under ASCII case folding. Unknown message\n", s.MaxDepth)
	w("types and unknown members are refused. Integers are canonical and non-negative. Lengths are UTF-8\n")
	w("bytes. Binary values are unpadded base64url. Times are Unix milliseconds. No field carries\n")
	w("terminal bytes, HTTP content or secrets other than the CP's own (TURN credentials, permits).\n\n")

	w("## Summary\n\n| Channel | Messages | Cap | Version |\n|---|---|---|---|\n")
	total := 0
	for _, c := range s.Channels {
		total += len(c.Messages)
		ver := "`v: 1` in every message"
		if c.Discriminator == "" {
			ver = "`/v1/` in the path"
		} else if c.Name == ChanOperation {
			ver = "the carrying channel's"
		}
		w("| [%s](#%s) | %d | %s | %s |\n", c.Name, anchor(c.Name), len(c.Messages), size(c.MaxBytes), ver)
	}
	w("| **total** | **%d** | | |\n\n", total)

	for _, c := range s.Channels {
		w("## %s\n\n", c.Name)
		w("%s. %s. Defined by %s. Cap: %s per message", c.Title, c.Transport, c.ADR, size(c.MaxBytes))
		if c.CapNote != "" {
			w(", %s", c.CapNote)
		}
		w(".\n\n")
		if c.Discriminator != "" {
			env := []string{fmt.Sprintf("`%s` (the message name)", c.Discriminator)}
			for _, f := range c.Envelope {
				env = append(env, fmt.Sprintf("`%s` %s", f.Name, describe(f.Spec)))
			}
			w("Envelope: %s, beside the message's own members.\n\n", strings.Join(env, ", "))
		} else {
			w("No envelope: the endpoint names the body.\n\n")
		}
		w("| Name | Direction | When | Fields | Cap | ADR |\n|---|---|---|---|---|---|\n")
		for _, m := range c.Messages {
			when := m.When
			if m.Endpoint != "" {
				when = "`" + m.Endpoint + "`" + map[bool]string{true: ". " + m.When, false: ""}[m.When != ""]
			}
			fields := []string{}
			if m.Empty {
				fields = append(fields, "empty body")
			}
			for _, f := range m.Fields {
				opt := ""
				if m.Optional[f.Name] {
					opt = "?"
				}
				fields = append(fields, fmt.Sprintf("`%s%s` %s", f.Name, opt, describe(f.Spec)))
			}
			if len(m.Variants) > 0 {
				alts := make([]string, len(m.Variants))
				for i, v := range m.Variants {
					vs := make([]string, len(v.Fields))
					for j, f := range v.Fields {
						opt := ""
						if v.Optional[f.Name] {
							opt = "?"
						}
						vs[j] = fmt.Sprintf("`%s%s` %s", f.Name, opt, describe(f.Spec))
					}
					alts[i] = "{" + strings.Join(vs, "; ") + "}"
				}
				fields = append(fields, "and exactly one of "+strings.Join(alts, " \\| "))
			}
			if len(fields) == 0 {
				fields = append(fields, "none")
			}
			capS := "—"
			if m.MaxBytes > 0 {
				capS = size(m.MaxBytes)
			}
			name := "`" + m.Name + "`"
			if m.Since > 0 {
				name += fmt.Sprintf(", from v%d", m.Since)
			}
			w("| %s | %s | %s | %s | %s | %s |\n", name, m.Dir, esc(when), strings.Join(fields, "; "), capS, m.ADR)
		}
		w("\n")
	}

	w("## Types\n\n| Type | Definition |\n|---|---|\n")
	types := append([]Field(nil), s.Types...)
	sort.SliceStable(types, func(i, j int) bool { return types[i].Name < types[j].Name })
	for _, t := range types {
		d := describeInline(t.Spec)
		if t.Spec.Doc != "" {
			d += ". " + t.Spec.Doc
		}
		w("| `%s` | %s |\n", t.Name, esc(d))
	}
	w("\n## Control-channel close codes\n\n| Code | Meaning |\n|---|---|\n")
	w("| 4000 | Re-authenticate: session limit (24 h) or a changed anchor set |\n")
	w("| 4001 | Any authentication failure, unknown machine included |\n")
	w("| 4002 | Protocol: oversize, malformed, unknown type or member, other `v` |\n")
	w("| 4003 | No common version. The engine retries on its normal backoff (1 s doubling to 60 s, ±20 %%) and a 4003 session never resets that backoff, so it settles at one attempt a minute |\n")
	w("| 4009 | Superseded by a newer session of the same machine |\n")
	w("| 4010 | Machine revoked: the engine stops retrying |\n")
	w("\n## Signaling close codes\n\n")
	w("The CP closes `/v1/signaling` with only these. Before the upgrade it answers with a `problem`\n")
	w("instead: 401 `unauthenticated`, 403 `forbidden_origin`, or 429 `rate_limited` (8 sockets per session).\n\n")
	w("| Code | Meaning | The dashboard |\n|---|---|---|\n")
	w("| 4000 | The CP is restarting, or this socket fell behind (its send queue filled) | Reconnects with backoff. The connections this socket opened are no longer extended and end within their lease (300 s, ADR-0002 §10); the dashboard keeps each meanwhile and reconnects it once signaling and its machine are back (ADR-0002 notes N.12), or takes an established one back on its new socket by an ICE restart (ADR-0017, \"ICE restart\" below) |\n")
	w("| 4001 | The session ended: sign-out, expiry, revocation or a disabled user | Does not reconnect; ends its connections at once; signs in again |\n")
	w("| 4002 | Protocol: oversize, malformed, unknown type or member, other `v`, or over 1200 messages a minute; or an upgrade naming no `user` (closed at once) | Does not reconnect automatically: it is a bug. Ends its connections at once |\n")
	w("| 4003 | The upgrade's `user` is not the session's user: the browser signed in as someone else in another tab (closed at once) | Does not reconnect; ends the page's sign-in, saying so |\n")

	w("\n## The page's user (dashboard requests)\n\n")
	w("The session cookie is the browser's, shared by every tab, while a dashboard page is built for the\n")
	w("user it loaded as. So every cookie-authenticated request names that user, and the CP refuses it\n")
	w("unless it is the session's user (ADR-0003 implementation notes §H):\n\n")
	w("- an HTTP request sends the header `Lem-User: <user id>`; a WebSocket upgrade (`/v1/signaling`),\n")
	w("  whose headers a browser cannot set, sends `?user=<user id>`;\n")
	w("- checked after the Origin rule and the session (401 first), before the route's handler: another\n")
	w("  user is 403 `user_mismatch`, none (absent, empty or repeated) is 400 `bad_request`; on an\n")
	w("  upgrade, the socket is closed at once with 4003 or 4002 instead;\n")
	w("- exempt: `GET /v1/me` alone, from which the page learns its user. `POST /auth/logout` is bound by\n")
	w("  its `?session=` instead; the sign-in, callback and step-up navigations and the engine routes carry\n")
	w("  no such header;\n")
	w("- `user_mismatch` from any request ends the page's sign-in: the dashboard tries nothing again.\n")
	w("  `workspace.put.request` and `connection.create.request` also name the user in their body.\n")

	w("\n## Versions and upgrades (control channel)\n\n")
	w("The control channel is the one hop across which the two ends upgrade independently: self-hosted\n")
	w("engines upgrade apart from the CP. The dashboard and frames are served by the CP itself.\n\n")
	w("- `auth.challenge`, `auth.response`, `auth.ok`, `hello` and `hello_ack` are **frozen at v1 forever**\n")
	w("  on `/v1/engine/control`: every version of either end sends and accepts them exactly as defined\n")
	w("  here, with `v: 1`. `hello_ack` is included because it is sent before the chosen version takes\n")
	w("  effect. The freeze takes effect at v0.1.4, the first release that serves the channel at this\n")
	w("  endpoint (`hello_ack` gained `origin_suffix` and `origin_port` before any release, ADR-0002\n")
	w("  implementation notes N1).\n")
	w("- A change to the frozen messages themselves cannot be negotiated, since `hello` carries the\n")
	w("  negotiation: it moves the channel to a new endpoint and retires the old one. v0.1.4 did that when\n")
	w("  it renamed their members, and `v` stayed 1: the freeze holds per endpoint, v1 at\n")
	w("  `/v1/engine/control` has only ever meant the renamed messages, and a 2 would buy nothing (no engine\n")
	w("  speaks the old ones there, and `hello.proto` holds 1 forever) (ADR-0002 §7.1). An engine that\n")
	w("  dials a retired endpoint gets 410 Gone on the upgrade request, before any message, and retries\n")
	w("  on its normal backoff, never reset.\n")
	w("- `hello.proto` lists every version the engine speaks (1 to 8 of them) and always contains 1.\n")
	w("- `hello_ack.proto` is the version the CP chose from that list. From then on both ends send only\n")
	w("  that version's message types and members, with `v` equal to it. Anything else is still refused\n")
	w("  (4002), because both ends know what they agreed.\n")
	w("- No common version: the CP closes with 4003 instead of sending `hello_ack`. An engine given a\n")
	w("  `hello_ack.proto` it did not list also closes with 4003. Neither reconnects faster than the normal\n")
	w("  backoff.\n")
	w("- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.\n")
	w("  A member marked \"from vN\" exists only in messages of version N and later: in an earlier one it is\n")
	w("  refused like an unknown member, so an end never sends it on a session that did not choose N.\n")
	w("- The versions: **1**, everything not marked otherwise; **2**, sharing between Lem users (ADR-0010\n")
	w("  §6.2): `policy.revoke.grants`, `inventory.snapshot.grants` and `attached_by`, the `share.grant`\n")
	w("  operation and guest permits (`pv` 2, `grt`, `terminal.view`), which the CP sends and mints only on\n")
	w("  a session that chose 2; **3**, app discovery (ADR-0004 §4.4): `operation.result.sealed`, which\n")
	w("  carries the answer of the `app.discover` operation sealed to the `reply_key` its document named.\n")
	w("  The CP sends `app.discover` only on a session that chose 3 (else the dashboard's request is 409\n")
	w("  `engine_outdated`), and the engine refuses it on any other; **4**, sharing apps (ADR-0013 §10.1):\n")
	w("  `share.grant` on an app (role `app.user`) and its `repin`, `inventory.snapshot.grants[].held`,\n")
	w("  `attached_by` entries for apps (mode `use`), and guest permits for apps (`app.open` under `grt`);\n")
	w("  see \"Sharing apps\" below; **5**, the ICE restart (ADR-0017): `connection.restart` and\n")
	w("  `connection.disconnected`, see \"ICE restart\" below. Versions are cumulative, so the CP offers 3\n")
	w("  only where it offers 2, 4 only where it offers 3, and 5 only where it offers 4, with sharing on\n")
	w("  (whether the deployment has `app_sharing` or not): offering 5 without sharing would admit\n")
	w("  sharing's messages too.\n")
	w("- An operation document carries no `v`: it is checked at the version of the session that carries\n")
	w("  it (`wire.ValidateOperationAt`, `DecodeOperationAt`, `EncodeOperationAt`), so a message or member\n")
	w("  marked \"from vN\" is refused in a document for a session below N. Checked without a session\n")
	w("  (`wire.Validate`) a document is taken at the newest version.\n")

	w("\n## Routing rules (control plane)\n\n")
	w("- The CP relays a host's `connection.offer`, `connection.ice`, `connection.error`,\n")
	w("  `connection.established` and `connection.closed` only for a `cid` it assigned to **that machine**,\n")
	w("  and only to the signaling session that opened it. A browser's `connection.answer`,\n")
	w("  `connection.ice` and `connection.client_error` are relayed only for that session's own `cid`s\n")
	w("  (ADR-0002 §9, N-24). A host's `connection.disconnected` goes, like them, only to the socket that\n")
	w("  holds the `cid`, and a restart moves a `cid` to another socket only under \"ICE restart\" below.\n")
	w("- A host's `operation.result` is routed by (machine, `request_id`) to the request, then by\n")
	w("  (machine, key) to the session that requested it. The relayed form carries `machine_id` and `key`\n")
	w("  and never `reason`, which stays in the CP's audit, as does `connection.error.reason`. The CP\n")
	w("  never copies a `reason` into `error.message` or any other relayed text. A refusal without `key`\n")
	w("  is relayed with the key the CP returned in `202 {key}` for that request.\n")
	w("- A result goes to the session's sockets open when it arrives and is not kept. A browser that may\n")
	w("  have missed one (its socket reopened, or no final result came) sends the same\n")
	w("  `operation.create.request` again: the same document bytes, so the same key. The CP signs it\n")
	w("  with a fresh permit and the engine answers from its operation log (ADR-0004 §3.4). A final\n")
	w("  result for a key ends the session's other routes for that key on that machine. A key-less\n")
	w("  final result ends only its own route, and is not relayed while the session holds another\n")
	w("  route for that machine and key.\n")
	w("- The CP checks that `hello.machine_id` is the machine that authenticated, and parses an operation\n")
	w("  document with the operation channel's schema before minting its permit. It relays the document's\n")
	w("  bytes unchanged.\n")

	w("\n## ICE restart (ADR-0017)\n\n")
	w("An established connection's ICE path can be replaced without a new connection: the DTLS and SCTP\n")
	w("associations, the data channel and its streams stay, so nothing in flight is lost and no permit\n")
	w("is spent. The host stays the only offerer.\n\n")
	w("- The dashboard sends signaling `connection.restart {cid}` on the socket it has now, possibly a new\n")
	w("  one. A signaling socket that closes leaves its established connections with the CP, not\n")
	w("  extended and relayed nothing, until their lease lapses or a restart takes them back; every\n")
	w("  revocation still finds them.\n")
	w("- The CP takes a connection back only for the same user, sign-in session and tab session and key\n")
	w("  (none for the dashboard's), from a socket that is the connection's own or from one whose own\n")
	w("  socket closed; established and within its lease; with no restart in flight (10 s) and none in\n")
	w("  the last 5 s; on an engine session at version 5. It then checks again everything a lease\n")
	w("  extension checks; a connection that fails it is revoked on its host. Anything else is answered\n")
	w("  with the uniform `connection.error {code: rejected}`, the same as for an unknown `cid`.\n")
	w("- Accepted, the CP mints fresh ICE servers for the connection's own pool and transport, charged\n")
	w("  as a new connection's (a relay-only connection with no relay to give is refused), extends the\n")
	w("  lease, answers `connection.restarting {cid, ice_servers}`, and sends the host\n")
	w("  `connection.restart {cid, ice_servers}` with the host's share of them, as on `connection.request`.\n")
	w("- The host restarts only a connection it holds established whose lease grants now, with no restart\n")
	w("  in flight and none in the last 5 s; any refusal ends the connection. It keeps its certificate and\n")
	w("  its ICE transport policy (relay only stays relay only), and sends a new `connection.offer` with the\n")
	w("  same fp_H and a fresh `hp`. The dashboard checks fp_H is unchanged and `hp` again; the host takes\n")
	w("  one `connection.answer` whose fp_B is `cnf`, and ends the connection on any other.\n")
	w("- The offer, the answer and up to 100 candidates each way are counted again from each restart.\n")
	w("- Once it took the answer, the host sends stream-0 `session.ping`. When its `session.pong` comes\n")
	w("  back, the host checks again that the peer's certificate is `cnf` and, for relay only, that the\n")
	w("  selected pair is relayed, and only then sends `connection.established`. ICE alone never does.\n")
	w("- The host sends `connection.disconnected {cid}` when an established connection's ICE goes\n")
	w("  disconnected, at most once per connection in 5 s and never during a restart; the CP relays it\n")
	w("  as signaling `connection.disconnected`, at most once per connection in 5 s. It ends nothing.\n")

	w("\n## Display text\n\n")
	w("The `text`, `label` and `path` formats refuse C0, DEL and C1 controls, bidi controls, the line and\n")
	w("paragraph separators, invisible characters (soft hyphen, zero-width space, ZWNJ, ZWJ, word joiner\n")
	w("and invisible operators, U+180E, the BOM), tag characters and noncharacters. `label` and `path`\n")
	w("also refuse `#`, and `path` refuses `;`.\n\n")
	w("- **Text a user types** (labels, aliases) is refused when it breaks the rule. The dashboard says why.\n")
	w("- **Text from an identity provider** (approver and tenant names, emails) is **sanitised by the CP**:\n")
	w("  refused characters are stripped (`wire.SanitizeText`), never refused. A name with ZWNJ (Persian)\n")
	w("  or a ZWJ emoji must not break enrollment or sign-in.\n")
	w("- LATER: a narrower rule, with ZWJ only between two emoji, tags only in a run after U+1F3F4, and ZWNJ\n")
	w("  only after a letter of a joining script. The alpha keeps the strict rule.\n")

	w("\n## ICE candidates\n\n")
	w("Every candidate belongs to the single data m-line of the offer (BUNDLE, one data channel section).\n")
	w("A receiver adds it with `sdpMid: \"0\"` and `sdpMLineIndex: 0` (`wire.ICEMid`, `wire.ICEMLineIndex`,\n")
	w("`iceCandidateInit` in `lem-wire.js`). `candidate` is the attribute value without `a=`; an empty one\n")
	w("marks the end of candidates. Receivers accept at most 100 per `cid`.\n")

	w("\n## Data-plane frames (not seen by the control plane)\n\n")
	w("These travel inside the DTLS data channel between the host and the resource frame, so no\n")
	w("contract channel above carries them and the control plane never sees or relays them.\n\n")
	w("| Name | Direction | When | Fields |\n|---|---|---|---|\n")
	w("| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `\"session.hello\"`; `cid` `id16` |\n")
	w("| `session.ping` | host→frame | in an ICE restart (ADR-0017), once the host took the restart's answer: an SWSP control frame, SYN\\|FIN | `type` `\"session.ping\"`; `n` 16 random bytes, base64url |\n")
	w("| `session.pong` | frame→host | the answer to `session.ping`, in the frame's open phase only; the host takes one whose `n` is the restart's and sends `connection.established` then | `type` `\"session.pong\"`; `n` as received |\n\n")
	w("The browser sends nothing on the data channel before it has received `session.hello` with its own\n")
	w("`cid`, and closes the connection if the first frame is anything else. A peer that speaks first\n")
	w("gets one stream-0 frame, `{\"type\":\"error\",\"message\":\"protocol: frame before session.hello\"}`,\n")
	w("and the host closes the connection 250 ms later; nothing that peer sent is read (ADR-0002 §9\n")
	w("step 6).\n\n")
	w("Stream limits (ADR-0004 §6.5): a connection holds at most 64 open streams and 16 MiB of received\n")
	w("data not yet taken (1 MiB per stream, its window); all connections to one resource together at\n")
	w("most 128 streams and 16 MiB; app connections of one host together at most 512 streams, and while\n")
	w("they hold 64 MiB no new app stream is admitted; past 128 MiB a frame is refused unless its stream\n")
	w("holds under 64 KiB. Terminal connections are outside the host-wide limits. A SYN beyond a limit\n")
	w("is reset `{code: \"busy\", message: \"busy\"}` before admission; a frame beyond a byte limit\n")
	w("resets its stream with the same `busy`. The reset names no limit.\n")

	w("\n### Terminal stream (ADR-0004 §4.1.3)\n\n")
	w("SYN `{\"type\":\"terminal\",\"resource\":<trm_ id>,\"mode\":\"control\"|\"view\",\"cols\",\"rows\"[,\"copy\":false]}`;\n")
	w("`\"copy\":false` declines the terminal's program copies (the browser has them Off for the machine):\n")
	w("the engine starts no watch for that attachment and hands it no copy. Absent (or true), the attachment\n")
	w("takes them; any other value is refused `invalid_argument`; an engine without program copy (v0.1.4 and\n")
	w("older) ignores the member. The engine's SYN reply says what it takes beyond tags 0 to 4:\n")
	w("`{\"scroll\":true}` tag 5, `\"history\":true` tag 6, `\"copy\":true` it carries program copies (an OSC 52\n")
	w("set in tag 1, ADR-0003 §7), whatever this attachment asked; an engine that takes none replies empty\n")
	w("(v0.1.4 takes tag 5 without saying so: the dashboard's `init` `scroll`). `\"mode\":\"view\"` (control\n")
	w("version 2, ADR-0010 §7.2) is a read-only attachment: the engine passes only tag 6 from the frame\n")
	w("(tags 0, 4, 5 and any other are dropped); it opens the attachment at the window's own size, never\n")
	w("the SYN's, and its reply carries that size, `\"cols\",\"rows\"`, for the frame to draw at. When the\n")
	w("window's size changes, the engine resizes the view's PTY itself and first sends tag 7 with the new\n")
	w("size; the frame redraws at it and sends nothing back. The frame opens a view stream when the\n")
	w("dashboard's `offer` for the connection says `\"mode\":\"view\"`. DAT payloads start with a tag\n")
	w("byte; integers are little-endian.\n\n")
	w("| Tag | Direction | Payload |\n|---|---|---|\n")
	w("| 0 stdin | frame→engine | the bytes typed |\n")
	w("| 1 stdout, 2 stderr | engine→frame | the attach client's output |\n")
	w("| 4 resize | frame→engine | cols u16, rows u16 (clamped to 2..1000) |\n")
	w("| 5 scroll | frame→engine | lines i16: > 0 back into the pane's history (tmux copy mode), < 0 forward, 0 the live screen; a pane in its alternate screen gets Up or Down keys |\n")
	w("| 6 history | frame→engine | exactly %d bytes: op u8 (1 open, 2 page, 3 close), snap u32, from u32, lines u16 (1..%d; 0 for close) |\n",
		HistoryRequestLen, MaxHistoryPage)
	w("| 6 history | engine→frame | op u8, snap u32, total u32, from u32, count u16, flags u8 (1 alternate screen, 2 unavailable, 4 gone, 8 cut), then count lines ended by `\\n`; at most %s in all |\n",
		size(MaxHistoryAnswer))
	w("| 7 size | engine→frame | view streams only: exactly %d bytes, cols u16, rows u16 (each 2..1000): the window's new size |\n\n", SizeLen)
	w("Tag 6 is the history view's: open takes a snapshot of the active pane's history and screen\n")
	w("(`capture-pane -p -e -J`), page reads it a page at a time from the newest line back (from counts\n")
	w("the lines already read), close drops it. The text is SGR and characters only, and each answer\n")
	w("starts from the default attributes. Answers come in request order, one DAT each; close has none.\n")
	w("Vectors: `protocol/vectors/wire/terminal-history.json` and, for tag 7,\n")
	w("`protocol/vectors/wire/terminal-size.json`. Limits and permits: ADR-0004 §4.1.3.\n")

	w("\n## App discovery's sealed answer (not readable by the control plane)\n\n")
	w("`app.discover` travels as every operation does, through the CP, but its answer must not be\n")
	w("readable there: the machine's listening ports, their owners and process names are the owner's\n")
	w("(ADR-0004 §4.4). The dashboard makes a P-256 key pair for each request (WebCrypto, private key\n")
	w("not extractable) and sends the public key as `args.reply_key`. The engine answers in\n")
	w("`operation.result.sealed`:\n\n")
	w("```\n")
	w("Z      = ECDH(e, R)                    e a fresh ephemeral key, E its public key, R = reply_key\n")
	w("okm    = HKDF-SHA256(Z, salt = E ‖ R, info = \"lem-app-discover-v1\" ‖ 0x00 ‖ key, 44 bytes)\n")
	w("sealed = E ‖ AES-256-GCM(okm[0:32], nonce = okm[32:44], plaintext, no associated data)\n")
	w("```\n\n")
	w("`key` is the document's idempotency key, so an answer opens only for the request it answers.\n")
	w("The plaintext is one `app_discovery` value (Types), validated against the schema after it opens:\n")
	w("at most 200 listeners, the engine user's own first, each the port, the address `app.create`\n")
	w("would pin, whether another user listens (with that UID and user name when it is one user) and,\n")
	w("for the engine's user's own listeners only, a process name and the page title its `GET /`\n")
	w("answered (fetched through the dial guard, bounded, made plain; ADR-0004 §4.4). The title is text\n")
	w("a local program chose: it is shown as text, never as markup or a link. The CP relays `sealed`\n")
	w("only on the result of the `app.discover` it relayed, to the session that asked, and keeps nothing\n")
	w("of it; the engine records no operation for it and keeps no answer. Vectors:\n")
	w("`protocol/app-discover-v1-vectors.json`.\n\n")
	w("`app.discover` is not read-only. Listing reads the listener tables only. Titles make one HTTP\n")
	w("`GET /` to each of the owner's own listeners not on the engine's skip list, each time the\n")
	w("dialog is opened or refreshed, and a listener that serves one client only (`nc -l`, a debugger\n")
	w("waiting for its client) can be used up by it.\n\n")
	w("The seal keeps the list from a passive or curious control plane (relay, logs, database). It does\n")
	w("not protect against an active, compromised one, which holds the permit signing key: it can mint\n")
	w("its own `app.discover` with its own `reply_key`, or seal a forged list to the page (ADR-0002,\n")
	w("compromised CP: full owner authority). The answer is not padded, so the CP sees its size and\n")
	w("timing.\n")

	w("\n## Sharing apps (control version 4)\n\n")
	w("A user shares one app with another Lem user, role `app.user` (\"Can use\", action `app.open`), as\n")
	w("terminals are shared: the same grant store, invitations, confirm, revocation and expiry (ADR-0013).\n")
	w("The app sees every guest request exactly as the owner's: from loopback, with no header naming the\n")
	w("guest.\n\n")
	w("**The version gate** (ADR-0013 §3 F1, §10.1). Engines at control versions 2 and 3 (from v0.1.7)\n")
	w("accept a `share.grant` on an app and admit its guests without any of the controls below, so:\n\n")
	w("- The CP sends `share.grant` on an `app_` target (a grant or a `repin`) and mints a guest permit for\n")
	w("  an app only on a session that negotiated 4. It builds the document with\n")
	w("  `wire.EncodeOperationAt(session version, …)`, which refuses an app grant below 4. On a machine\n")
	w("  whose session is below 4, confirming an app share is 409 `engine_outdated` (503 `unavailable`\n")
	w("  while the machine is offline), an acceptance gives nothing, and the share stays `accepted`;\n")
	w("  `share.repin.request` is `engine_outdated`; a guest's `connection.create.request` for the app is\n")
	w("  the uniform `not_found`, and a guest permit minted for one engine session is sent to no other.\n")
	w("  When a session below 4 authenticates, the CP revokes (`policy.revoke` `grants`) every active app\n")
	w("  share's grant of that machine before the session is routable.\n")
	w("- An engine at 4 refuses, on a session below 4, an app `share.grant` (permit refused, `scope`) and an\n")
	w("  app guest permit (`principal`), and ends the app guest leases admitted before the session changed\n")
	w("  (`protocol.Session.AppSharing`).\n")
	w("- Reconciliation with a session below 4 revokes (`policy.revoke` `grants`) every app grant the\n")
	w("  engine reports, whatever the CP holds, and an active app share of that machine ends\n")
	w("  `lost_on_machine`: no such engine should hold one, and none of its guests could be admitted.\n")
	w("- The deployment's own gate is `me.response` `app_sharing` (its resource frames cross-site with the\n")
	w("  dashboard, ADR-0013 §7.1). It decides the routes, never the version: a CP with sharing on\n")
	w("  offers 4 either way. With the gate off, app shares stay listed (an active one stays `active`), but\n")
	w("  give no access: no grant, repin or guest permit is made for an app.\n\n")
	w("**`share.grant` on an app.** Target `{\"kind\":\"app\",\"id\":<app_ id>}`, role `app.user` only;\n")
	w("`not_after` at most 90 days after the operation, CP time; `display` is not sent (an engine ignores\n")
	w("it: nothing is drawn inside an app). With the grant the engine pins, for guests only, the program\n")
	w("that serves the app's port: a hash of the listening process's executable path, working directory\n")
	w("and arguments, kept with the grant in the engine's state and never sent anywhere. An app must be\n")
	w("running to be shared: when nothing of its listener UID listens on the port, or the program serving\n")
	w("it cannot be told, the engine refuses the grant `unavailable` (retryable; nothing is recorded, so\n")
	w("a resend once the app runs is answered afresh). No pin is taken later. The CP's `503 unavailable`\n")
	w("on `share.confirm.request` and `share.repin.request` therefore means the machine is offline or the\n")
	w("app is not running. A renewal keeps its pin and needs no running app. A listener of another user,\n")
	w("or an app pinned `none`, has no readable process: no program pin, the listener UID pin alone\n")
	w("(ADR-0013 §5.2).\n\n")
	w("**`repin`** (`args.repin: true`, an app grant only) is the owner's Continue sharing\n")
	w("(`share.repin.request`). It names a share the engine holds, with the same `grant_id`, grantee,\n")
	w("resource, role and `not_after`; anything else (no such share, a tombstone, any value changed) is\n")
	w("`invalid_argument` and changes nothing, so a repin never adds, renews or shortens a share. It pins\n")
	w("the program that serves the port now and clears `held`; with the app not running it is refused\n")
	w("`unavailable`, as a grant, and the old pin stays. Only\n")
	w("the owner's operation does it: no control message can (ADR-0010 §6.2). `false` is not a value: a\n")
	w("plain grant or renewal omits the member.\n\n")
	w("**`held`.** `inventory.snapshot` `grants[].held` is `\"listener_changed\"` while a guest's dial found\n")
	w("the port served by a program other than the pinned one, or could not tell (a resolve that failed or\n")
	w("ran past discovery's bounds: guests fail closed). It clears by itself once the pinned program\n")
	w("serves the port again, or with a `repin`. A change bumps `inventory_seq` (debounced 1 s, as every\n")
	w("change). Only an app grant is ever held, and a held grant is still active: the owner's own requests\n")
	w("are untouched. The CP shows it on the active share's `share_item.held`, to both parties.\n\n")
	w("**Presence.** `attached_by` lists each connection that has had a stream to an app admitted, the\n")
	w("owner's included, as `{\"resource\":<app_ id>,\"sub\":<user ID>,\"mode\":\"use\"}`, until its lease\n")
	w("ends: one entry per connection, never per request. `presence.response` passes them on as for\n")
	w("terminals. Disconnecting one person is `policy.revoke` `permit_ids`, as for terminals.\n\n")
	w("**App streams** (the data plane; an engine at 4 on every session unless said):\n\n")
	w("- A guest's request while the grant is held: an HTTP stream gets `502` with\n")
	w("  `Content-Type: text/plain; charset=utf-8` and the body `app changed`; a WebSocket SYN is reset\n")
	w("  `{code: \"unavailable\", message: \"app changed\"}` (`wire.AppChangedText`). Open WebSockets of the old\n")
	w("  program ended with it.\n")
	w("- The methods `CONNECT`, `TRACE` and `TRACK` are refused for everyone: the SYN is reset\n")
	w("  `invalid_argument`. Browsers cannot send them (Fetch's forbidden methods).\n")
	w("- Every request header whose name starts with `Lem-` (any case) is removed from every app request,\n")
	w("  whoever sent it, as `X-Lem-*`, `Forwarded`, `X-Forwarded-*` and `X-Real-IP` already are. No header\n")
	w("  names the guest.\n")
	w("- Upstream connections are pooled per app and per principal: a guest's request never rides a\n")
	w("  connection opened for the owner or another guest.\n")
	w("- Guest limits, inside the stream limits above (guest streams count in those too): all guests of\n")
	w("  one app together at most 96 of its 128 streams, so the owner keeps 32; one guest at most 64 on\n")
	w("  one app; guests' app streams on one engine at most 256 of its 512; and while guests' received\n")
	w("  bytes not yet taken reach 32 MiB, across apps, no new guest app stream is admitted. A SYN past\n")
	w("  one is reset `busy` before admission; the reset names no limit.\n\n")
	w("**Browser ↔ CP.** `share.create.request` pairs an `app_` resource with `app.user` (the variants);\n")
	w("`share.confirm.request` and `share_role` take `app.user`; `share_item.resource` is a terminal's or\n")
	w("an app's ID, with `upstream` and `held` for an app; `presence.response` has app entries with mode\n")
	w("`use`; a guest's `connection.create.request` names the app share's `share_id` and its answer has no\n")
	w("`mode`; `share.repin.request` is Continue sharing; `me.response` `app_sharing` says whether apps can\n")
	w("be shared at all. The problem codes are the sharing routes' own: nothing new.\n")

	w("\n## Own tabs (ADR-0014)\n\n")
	w("A resource opens in its own browser tab under Lem's bar: a shell on a third label kind,\n")
	w("`t<core>.<suffix>[:port]` (the resource's own core, prefix `t`), framing the resource's unchanged\n")
	w("`a` or `r` origin. Only the CP knows `t` hosts: its Host regex is `^[art][a-z2-7]{20}\\.<suffix>$`;\n")
	w("`lem-label.js` keeps `[ar]`, since no frame runs on a `t` host, and the engine never sees one.\n")
	w("Nothing changes for the engine or the control channel.\n\n")
	w("**Where it is on.** Only where the deployment turns own tabs on (`LEM_OWN_TABS=1`, or `own_tabs`\n")
	w("`enabled` in the configuration file) and its resource frames are cross-site with its dashboard\n")
	w("(the site check app sharing uses): `me.response` then has `own_tab: true`. Anywhere else the\n")
	w("dashboard routes below and every `t` host API route are the uniform `not_found`, and a `t` host\n")
	w("document gets the refusal page.\n\n")
	w("**Dashboard routes** (cookie, `Origin`, `Lem-User`, as every dashboard route): `POST /v1/tabs`\n")
	w("(`tab.create.request`) mints a code; `POST /v1/tabs/copy` (`tab.copy.request`) lowers open tabs'\n")
	w("program copy; `GET /v1/tabs/resolve/{label}` (`tab.resolve.response`) names the resource of a `t`\n")
	w("label for the signed-in user.\n\n")
	w("**The `t` host.** No cookie is read or set there. A top-level document request\n")
	w("(`Sec-Fetch-Dest: document`, `Sec-Fetch-Mode: navigate`) on any path gets the shell; the shell's\n")
	w("own files are under `/__lem/tab/`; nothing else is served. The API is under `/__lem/tab/`: every\n")
	w("route requires `Sec-Fetch-Site: same-origin` exactly (the socket's upgrade alone may omit the\n")
	w("header, never send another value), and on `POST` and the upgrade an `Origin` equal to the\n")
	w("request's own `t` origin; it sends no CORS header, and answers with the API headers\n")
	w("(`Cache-Control: no-store`, `nosniff`, `Cross-Origin-Resource-Policy: same-origin`,\n")
	w("`Referrer-Policy: no-referrer`).\n\n")
	w("| Route | Body | Answer | Requires |\n|---|---|---|---|\n")
	w("| `POST /__lem/tab/nonce` | `tab.nonce.request` | `tab.nonce.response` | the caps |\n")
	w("| `POST /__lem/tab/session` | `tab.session.request` | `tab.token.response` | code, `o`, signature `session` |\n")
	w("| `POST /__lem/tab/token` | `tab.token.request` | `tab.token.response` | signature `token` |\n")
	w("| `GET /__lem/tab/me` | | `tab.me.response`, `owner_id` the resource's owner | read token |\n")
	w("| `GET /__lem/tab/presence` | | `presence.response`, this resource only; `shares` in the owner's own tab only | read token |\n")
	w("| `POST /__lem/tab/connections` | `tab.connection.create.request` | `connection.create.response` | signature `connect` |\n")
	w("| `GET /__lem/tab/signaling` | the signaling channel | | signature `socket` (`tab.auth`) |\n")
	w("| `POST /__lem/tab/shares/{share_id}/revoke` | `tab.revoke.request` | 204 | the owner's tab session, signature `revoke` |\n\n")
	w("**The key and its signatures.** Each open makes an ECDSA P-256 key the browser cannot export; `jkt`\n")
	w("is its RFC 7638 thumbprint (SHA-256, base64url). A signature is the 64-byte IEEE P1363 form\n")
	w("(`r ‖ s`); DER and any other length are refused. A signed string is UTF-8, fields joined by LF with\n")
	w("no trailing LF, `lem-tab/1 <purpose>` LF `<the t origin, from the request's Host>` LF and then:\n\n")
	w("| Purpose | Fields |\n|---|---|\n")
	w("| `session` | `base64url(SHA-256(the code's 32 bytes))`, the code decoded from base64url |\n")
	w("| `token` | the nonce |\n")
	w("| `connect` | the nonce, `fp_b`, `transport` |\n")
	w("| `socket` | the nonce of the socket's `tab.challenge` |\n")
	w("| `revoke` | the nonce, `share_id` |\n\n")
	w("Every signed field is checked against its format first (no field can hold LF). A nonce is spent\n")
	w("by any request that presents it, whether or not the signature verifies, and is good 60 s at the\n")
	w("host it was issued for only. A `jwk` is taken only with `kty` `EC`, `crv` `P-256`, a point on the\n")
	w("curve and no `d`. The binding a code carries is `base64url(SHA-256(o ‖ jkt))`, `o` the open's 32\n")
	w("secret bytes and `jkt` the thumbprint's 32 bytes.\n\n")
	w("**Answers.** A key no tab session at the host has held, or a signature that does not verify, is the\n")
	w("uniform `not_found`; a nonce that is spent, expired, forged or another host's is 409 `conflict`\n")
	w("(ask for a new one); a missing or expired read token is 401 `unauthenticated`; past the caps, 429\n")
	w("`rate_limited`, with `scope` `network` when the cap is the wider network's (the shell says \"too many\n")
	w("requests from your network\"). A key the tab session held before a later open re-keyed it gets\n")
	w("`tab.token.response` `rekeyed` and no power. The caps:\n\n")
	w("- 120 requests a minute per client address (per /64 for IPv6) and 600 per wider network (IPv4\n")
	w("  /24, IPv6 /48), over the nonce route and every signed route; an address at its own cap is\n")
	w("  refused before its network is charged. Counted are only requests that passed the\n")
	w("  `Sec-Fetch-Site` and `Origin` checks, and exchanges naming a code that exists. Each table holds\n")
	w("  100,000 keys: with the address table full the network's cap alone decides; with the network\n")
	w("  table full, the networks it does not hold share 6,000 a minute, which one of them can spend.\n")
	w("- 600 nonces per wider network presented and not yet expired; past it that network's nonces are\n")
	w("  409 `conflict` until its own expire.\n")
	w("- 240 reads (`me`, `presence`) a minute per tab session and 60 per read token. The shell asks each\n")
	w("  window its own token, polls `presence` every 2 s while shown (30 a minute) and reads `me` at load\n")
	w("  and after a refresh.\n")
	w("- 20 codes per user remembered at once (spent and expired ones too, for a minute after their\n")
	w("  expiry); a code's exchange refusals are audited twice at most (its first, and `spent` once).\n")
	w("- 4 live read tokens per tab session (a fifth ends the oldest); 64 live tab sessions per sign-in\n")
	w("  (a 65th ends the least recently used, `replaced`).\n\n")
	w("Every 429 of the tab API, and the socket's 503, carries `Retry-After` (60 s for a rate, 5 s for\n")
	w("sockets awaiting `tab.auth`). The shell reconnects its socket with jittered backoff spread over\n")
	w("several seconds, and asks for a nonce only when it is about to sign. A refused upgrade shows the\n")
	w("page no status, so `scope` reaches the shell only on `fetch` answers.\n\n")
	w("**The tab's signaling socket** (`GET /__lem/tab/signaling`). The CP sends `tab.challenge` first;\n")
	w("the shell answers `tab.auth` within 5 s. Then the socket carries the signaling channel's\n")
	w("connection messages and heartbeat for connections made under its tab session with its key only,\n")
	w("and `tab.copy`; never `operation.result`. Its close codes are the signaling channel's: 4000 when a\n")
	w("later open re-keyed the tab session (reconnect with the current key) or the CP restarts; 4001 when\n")
	w("the tab session ended (ask `/__lem/tab/token` why); 4002 for no `tab.auth` in 5 s, a bad one, a\n")
	w("ninth socket of one tab session (counted once `tab.auth` names it: the upgrade carries no\n")
	w("credential), a socket past 64 of one sign-in's tab sessions together, or a contract violation.\n")
	w("Before the upgrade it answers 404 `not_found` for anything but a `t` host with own tabs on, 403\n")
	w("`forbidden_origin` for another `Origin` or `Sec-Fetch-Site`, 429 `rate_limited` past the caps or\n")
	w("while 4 sockets of the client address (16 of its wider network: `scope` `network`) wait for their\n")
	w("`tab.auth`, and 503 `unavailable` while 4,096 tab sockets in all do.\n\n")
	w("**Endings.** A tab session ends with its sign-in (`signed_out`, written in the transaction that\n")
	w("revokes the sign-in; `expired` at its idle or absolute expiry), its share (`share_ended`), its\n")
	w("machine (`gone`) or a 65th tab session of the sign-in (`replaced`). A resource no longer in its\n")
	w("machine's inventory, or an owner who lost the machine, answers `gone` without ending the row. A\n")
	w("sign-out also turns the sign-in's rows ended `replaced` or `gone` into `signed_out`.\n")
	w("Ending one revokes its read tokens and its connections (`policy.revoke`) and closes its sockets at\n")
	w("once. Ended rows are kept 30 days, so a tab loaded later learns why.\n\n")
	w("**Frames.** `init.path` is an app frame's first path and query in its own tab, under the pattern\n")
	w("above; a terminal's `init` never has one.\n")

	w("\n## Decoding\n\n")
	w("- Go: only `wire.Decode` fills a message type. `encoding/json` into one returns `ErrUseDecode`,\n")
	w("  because it matches members case-insensitively and ignores unknown ones and the version.\n")
	w("- Browser: `validateText` for text (signaling, HTTP), and `acceptFrameEvent` for every `message`\n")
	w("  event. The latter checks `event.source`, `event.origin`, that no ports were transferred, and then\n")
	w("  the schema.\n")
	return []byte(b.String())
}

func anchor(s string) string { return strings.ToLower(s) }

func size(n int) string {
	if n%1024 == 0 {
		return fmt.Sprintf("%d KiB", n/1024)
	}
	return fmt.Sprintf("%d B", n)
}

func esc(s string) string { return strings.ReplaceAll(s, "|", "\\|") }

// describe names a type reference, or describes an inline spec.
func describe(sp *Spec) string {
	if sp.Ref != "" {
		return "`" + sp.Ref + "`"
	}
	if sp.Since > 0 {
		return describeInline(sp) + fmt.Sprintf(", from v%d", sp.Since)
	}
	return describeInline(sp)
}

func describeInline(sp *Spec) string {
	switch {
	case sp.Ref != "":
		return "`" + sp.Ref + "`"
	case len(sp.OneOf) > 0:
		alts := make([]string, len(sp.OneOf))
		for i, o := range sp.OneOf {
			alts[i] = describe(o)
		}
		return "one of " + strings.Join(alts, " \\| ")
	case sp.Const != nil:
		return "`" + string(sp.Const) + "`"
	case len(sp.Enum) > 0:
		vals := make([]string, len(sp.Enum))
		for i, e := range sp.Enum {
			vals[i] = string(e)
		}
		return "`" + strings.Join(vals, "` \\| `") + "`"
	}
	switch sp.Type {
	case "string":
		parts := []string{"string"}
		if sp.Format != "" {
			parts = append(parts, sp.Format)
		}
		if sp.pattern != "" {
			parts = append(parts, "`"+esc(sp.pattern)+"`")
		}
		if sp.MaxLen > 0 {
			parts = append(parts, fmt.Sprintf("%d..%d B", sp.MinLen, sp.MaxLen))
		}
		return strings.Join(parts, " ")
	case "integer":
		lo, hi := "0", "2^53−1"
		if sp.Min != nil {
			lo = fmt.Sprint(*sp.Min)
		}
		if sp.Max != nil && *sp.Max != 9007199254740991 {
			hi = fmt.Sprint(*sp.Max)
		}
		out := "integer " + lo + ".." + hi
		for _, x := range sp.Except {
			out += fmt.Sprintf(" except %d", x)
		}
		return out
	case "boolean":
		return "boolean"
	case "array":
		n := "∞"
		if sp.MaxItems >= 0 {
			n = fmt.Sprint(sp.MaxItems)
		}
		out := fmt.Sprintf("array of %s (%d..%s)", describe(sp.Items), sp.MinItems, n)
		if sp.Contains != nil {
			out += ", containing `" + string(sp.Contains) + "`"
		}
		return out
	case "object":
		if len(sp.Fields) == 0 {
			return "`{}`"
		}
		parts := make([]string, len(sp.Fields))
		for i, f := range sp.Fields {
			opt := ""
			if sp.Optional[f.Name] {
				opt = "?"
			}
			parts[i] = f.Name + opt + ": " + describe(f.Spec)
		}
		return "{" + strings.Join(parts, ", ") + "}"
	}
	return "?"
}
