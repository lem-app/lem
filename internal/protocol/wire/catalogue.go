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
			w("| `%s` | %s | %s | %s | %s | %s |\n", m.Name, m.Dir, esc(when), strings.Join(fields, "; "), capS, m.ADR)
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
	w("| 4000 | The CP is restarting, or this socket fell behind (its send queue filled) | Reconnects with backoff. The connections this socket opened are no longer extended and end within their lease (300 s, ADR-0002 §10); the dashboard keeps each meanwhile and reconnects it once signaling and its machine are back (ADR-0002 notes N.12) |\n")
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
	w("  `engine_outdated`), and the engine refuses it on any other. Versions are cumulative, so the CP\n")
	w("  offers 3 only where it offers 2, with sharing on.\n")

	w("\n## Routing rules (control plane)\n\n")
	w("- The CP relays a host's `connection.offer`, `connection.ice`, `connection.error`,\n")
	w("  `connection.established` and `connection.closed` only for a `cid` it assigned to **that machine**,\n")
	w("  and only to the signaling session that opened it. A browser's `connection.answer`,\n")
	w("  `connection.ice` and `connection.client_error` are relayed only for that session's own `cid`s\n")
	w("  (ADR-0002 §9, N-24).\n")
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
	w("| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `\"session.hello\"`; `cid` `id16` |\n\n")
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
	w(fmt.Sprintf("| 6 history | frame→engine | exactly %d bytes: op u8 (1 open, 2 page, 3 close), snap u32, from u32, lines u16 (1..%d; 0 for close) |\n",
		HistoryRequestLen, MaxHistoryPage))
	w(fmt.Sprintf("| 6 history | engine→frame | op u8, snap u32, total u32, from u32, count u16, flags u8 (1 alternate screen, 2 unavailable, 4 gone, 8 cut), then count lines ended by `\\n`; at most %s in all |\n",
		size(MaxHistoryAnswer)))
	w(fmt.Sprintf("| 7 size | engine→frame | view streams only: exactly %d bytes, cols u16, rows u16 (each 2..1000): the window's new size |\n\n", SizeLen))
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
