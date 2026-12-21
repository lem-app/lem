// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"fmt"
	"sort"
	"strings"

	"github.com/lem-app/lem/internal/protocol"
)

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
		w("%s. %s. Cap: %s per message", c.Title, c.Transport, size(c.MaxBytes))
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
		w("| Name | Direction | When | Fields | Cap |\n|---|---|---|---|---|\n")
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
			w("| %s | %s | %s | %s | %s |\n", name, m.Dir, esc(when), strings.Join(fields, "; "), capS)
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
	for _, c := range ControlCloses {
		w("| %d | %s |\n", c.Code, c.Meaning)
	}
	w("\n## Signaling close codes\n\n")
	w("The CP closes `/v1/signaling` with only these. Before the upgrade it answers with a `problem`\n")
	w("instead: 401 `unauthenticated`, 403 `forbidden_origin`, or 429 `rate_limited` (8 sockets per session).\n\n")
	w("| Code | Meaning | The dashboard |\n|---|---|---|\n")
	for _, c := range SignalingCloses {
		w("| %d | %s | %s |\n", c.Code, c.Meaning, c.Dashboard)
	}

	w("\n## The page's user (dashboard requests)\n\n")
	w("The session cookie is shared by every tab, while a page is built for the user it loaded as, so\n")
	w("every cookie-authenticated request names that user and the CP refuses it unless it is the\n")
	w("session's user:\n\n")
	w("- HTTP sends the header `Lem-User: <user id>`; the `/v1/signaling` upgrade, whose headers a\n")
	w("  browser cannot set, sends `?user=<user id>`.\n")
	w("- Checked after the Origin rule and the session (401 first), before the route's handler: another\n")
	w("  user is 403 `user_mismatch`, none (absent, empty or repeated) is 400 `bad_request`; on an upgrade\n")
	w("  the socket is closed at once with %d or %d instead.\n", SignalingUserMismatch, SignalingProtocol)
	w("- Exempt: `GET /v1/me`, from which the page learns its user. `POST /auth/logout` is bound by its\n")
	w("  `?session=` instead; navigations and engine routes carry no such header.\n")
	w("- `user_mismatch` ends the page's sign-in: the dashboard tries nothing again.\n")

	w("\n## Versions (control channel)\n\n")
	w("Self-hosted engines upgrade apart from the CP, so this is the one hop that negotiates a version.\n\n")
	frozen := []string{}
	for _, m := range s.channels[ChanControl].Messages {
		if m.Frozen {
			frozen = append(frozen, "`"+m.Name+"`")
		}
	}
	w("- %s\n", strings.Join(frozen, ", "))
	w("  are **frozen at v%d forever** on `/v1/engine/control`: every release of either end sends and\n", Version)
	w("  accepts them exactly as defined here. They carry the negotiation, so a change to them moves the\n")
	w("  channel to a new endpoint; a retired endpoint answers the upgrade 410 Gone, and the engine\n")
	w("  retries on its normal backoff, never reset.\n")
	w("- `hello.proto` lists every version the engine speaks; `hello_ack.proto` is the one the CP chose.\n")
	w("  From then on both ends send only that version's messages and members, with `v` equal to it.\n")
	w("  No common version: the CP closes %d instead of `hello_ack`, and an engine given a version it did\n", CloseVersion)
	w("  not list closes %d too.\n", CloseVersion)
	w("- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.\n")
	w("  What is marked \"from vN\" is refused, like an unknown member, in a message of an earlier version.\n")
	w("- Versions are cumulative, and the CP offers every one up to %d: an engine admits no connection\n", MaxVersion)
	w("  on a session below %d, where the device proof cannot be carried, and runs no operation on one\n", VersionDeviceProof)
	w("  below %d; the CP answers a request for one 409 `engine_outdated`.\n", VersionOperate)
	w("- An operation document carries no `v`: it is checked at the version of the session that carries\n")
	w("  it (`wire.ValidateOperationAt`), and without one (`wire.Validate`) at the newest.\n\n")
	w("| Version | For | Marked \"from vN\" |\n|---|---|---|\n")
	items := sinceItems(s)
	for v := Version + 1; v <= MaxVersion; v++ {
		name, ok := versionNames[v]
		if !ok || len(items[v]) == 0 {
			panic(fmt.Sprintf("wire: version %d has no name or nothing marked from it", v))
		}
		w("| %d | %s | %s |\n", v, name, strings.Join(items[v], ", "))
	}
	w("\nVersion %d also brings guest permits (`pv` %d, `grt`, `terminal.view`) and version %d app guest\n", VersionSharing, protocol.PermitVersionGuest, VersionAppSharing)
	w("permits (`app.open` under `grt`): the CP sends what a version adds, and mints those permits, only on\n")
	w("a session that chose it; a request that needs a later one is 409 `engine_outdated`.\n")

	w("\n## Routing rules (control plane)\n\n")
	w("- The CP relays a host's connection messages only for a `cid` it assigned to **that machine**, and\n")
	w("  only to the signaling socket that holds it; a browser's only for that session's own `cid`s.\n")
	w("- A host's `operation.result` is routed by (machine, `request_id`) to the request, and relayed to\n")
	w("  the session that asked under the key its `operation.create.request` named. `reason` (and\n")
	w("  `connection.error.reason`) stays in the CP's audit: the CP never copies it into any relayed text.\n")
	w("- A result goes to the session's sockets open when it arrives and is not kept. A browser that may\n")
	w("  have missed one seals the same document again, with a new counter, and sends it under the same\n")
	w("  key: the engine answers it from its operation log, keyed on the opened document.\n")
	w("- The CP checks that `hello.machine_id` is the machine that authenticated. It cannot read an\n")
	w("  operation: it mints the permit over the sealed bytes and relays them and the proof unchanged.\n")
	w("\n## The device proof (control v%d)\n\n", VersionDeviceProof)
	w("A permit says what the control plane allows; it opens nothing by itself. A machine admits a\n")
	w("connection only when one of the owner's own browsers also signed for it, with a key that never\n")
	w("leaves that browser and that the machine learned in its own terminal (`lem approve`).\n\n")
	w("- **Device key.** ECDSA P-256 with SHA-256, the signature as r ‖ s (64 bytes). `dk` is SHA-256 of\n")
	w("  the uncompressed public key (0x04 ‖ X ‖ Y). A person is shown the first 8 bytes of `dk` in\n")
	w("  base32, the first 12 characters in groups of four.\n")
	w("- **Roster.** The account's list of its browsers: a chain of entries, each\n")
	w("  `{root, seq, prev, op, device {sig, box}, epoch, boxes, by, sig}`, signed over\n")
	w("  `%s` ‖ 0x00 ‖ root[32] ‖ u32 seq ‖ prev[32] ‖ str16 op ‖ u16 k ‖ k × (sig[65] ‖ box[65]) ‖\n", protocol.DomainRoster)
	w("  u32 epoch ‖ u16 n ‖ n × (to[32] ‖ SHA-256(sealed)[32]) ‖ by[32]; an entry's hash is SHA-256 of\n")
	w("  those bytes and the signature. The first entry has seq 0, a zero prev, op `add`, and is signed by\n")
	w("  the browser it adds. `box` is the browser's P-256 encryption key: every member has one.\n")
	w("- **Roster ops.** `add` (a member adds a browser; at most %d members), `remove` (a member removes\n", protocol.MaxRosterMembers)
	w("  one, itself included but never the last; the epoch goes up by one), `checkpoint` (at every\n")
	w("  seq that is a multiple of %d and nowhere else: `members`, the whole set in order, in place of\n", protocol.RosterCheckpointEvery)
	w("  `device`) and `machine` (a member pinned a machine: `machine {id, key, mkv}` in place of `device`,\n")
	w("  signed after `by` as str16 id ‖ key[32] ‖ u32 mkv). An optional `note` (at most %d bytes) is\n", protocol.MaxRosterNoteBytes)
	w("  signed after all that as SHA-256(note). A chain may begin at a checkpoint; a holder keeps and a\n")
	w("  message carries at most %d entries, from the last checkpoint at least %d behind the head.\n", protocol.MaxRosterChain, protocol.RosterCheckpointEvery)
	w("- **Account key.** 32 random bytes per epoch, boxed in `boxes` to members:\n")
	w("  the first entry to itself, an `add` to the browser it adds, a `remove` (a new key) and a\n")
	w("  `checkpoint` to every member. A box is ep[65] ‖ AES-256-GCM, key and nonce the 44 bytes of\n")
	w("  HKDF-SHA-256(ECDH(e, box), salt ep ‖ box, info `lem-roster-box-v1` ‖ 0x00 ‖ root ‖ u32 epoch ‖ to).\n")
	w("  A note is nonce[12] ‖ AES-256-GCM under HKDF-SHA-256(key, salt root, info `lem-roster-note-v1`\n")
	w("  ‖ 0x00 ‖ u32 seq): the name and time a browser shows. Vectors: `protocol/roster-v1-vectors.json`.\n")
	w("- **Where a machine learns of a removal (control v%d).** From the chain a browser's answer\n", VersionRoster)
	w("  carries, from `connection.request` `rc`, the account's chain as stored at `GET /v1/roster`, and\n")
	w("  from `roster.deliver`, which a browser asks for after a removal: the machine takes what extends\n")
	w("  its head before it judges anything. A browser is admitted, its restart taken and a pop-out tab's\n")
	w("  delegation honoured only while it is on the machine's roster and was not removed after the head\n")
	w("  it signed under.\n")
	w("- **M_ack** = `%s` ‖ 0x00 ‖ str16 machine_id ‖ u32 mkv ‖ u32 pn ‖ root[32] ‖ u32 rs ‖ rh[32],\n", protocol.DomainRosterAck)
	w("  Ed25519 by the machine key: the head a machine holds (`roster.ack`), pn how often `lem approve\n")
	w("  --replace` replaced its roster. A browser verifies it over its own root and drops one with a lower\n")
	w("  pn than one it took. A removal at seq r is confirmed on a machine by an acknowledgement with\n")
	w("  rs ≥ r whose rh is the hash the browser's own roster has at rs.\n")
	w("- **M_dev** = `%s` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖\n", protocol.DomainConnectDevice)
	w("  SHA-256(permit)[32] ‖ str16 res ‖ str16 act ‖ fp_H ‖ fp_B ‖ dk[32] ‖ u32 roster_seq ‖\n")
	w("  hash(head)[32], the fingerprints as in M_host (0x01 and 32 bytes). `connection.answer` carries\n")
	w("  `dk`, `dp` (the signature), `rs` and `rh` (the head signed under).\n")
	w("- **M_host** = `%s` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖\n", protocol.DomainConnectHost)
	w("  SHA-256(permit)[32] ‖ 0x01 ‖ fp_H[32] ‖ u32 roster_seq ‖ hash(head)[32], the head the machine\n")
	w("  holds as it sends the offer. `connection.offer` carries `hp` (Ed25519 by the machine key), and\n")
	w("  `rs` and `rh`, that head; the `rc` of a first offer ends at it.\n")
	w("- **The host's check**, before it applies the answer: a roster is pinned; `rs` and `rh` name a\n")
	w("  head of it (a later sequence only with the entries that reach it, an earlier one only with the\n")
	w("  hash the roster had there; another hash is a fork and refused); `dk` is on the roster the\n")
	w("  machine then holds; `dp` verifies over M_dev built from the host's own values. So\n")
	w("  a proof for another connection, certificate, resource, action, machine or roster is refused,\n")
	w("  and a machine with no roster refuses every `connection.request` (`reason: device`).\n")
	w("- **The browser's check** of `hp` uses the machine key and key version it pinned at the ceremony,\n")
	w("  never a key the CP sends, and the offer's `rs` and `rh`; with no pin it asks for no connection.\n")
	w("  A first offer's `rc` must then end at exactly that head, its last entry's seq and hash; any\n")
	w("  other chain was put there by the relay, and the browser answers nothing and judges no roster.\n")
	w("- A machine admits no guest permit and no `share.grant`: a guest holds no key the machine has seen.\n")

	w("\n## The operation proof (control v%d)\n\n", VersionOperate)
	w("An operation runs only on the word of a browser on the machine's roster, and the control plane\n")
	w("that relays it learns that one happened, on which machine and when, and nothing of which. Its\n")
	w("permit names act `%s` on the machine and nothing else.\n\n", protocol.ActMachineOperate)
	w("- **K_m**, the machine's secret: 32 random bytes the engine makes and keeps, handed to a browser\n")
	w("  only sealed inside the link ceremony (`km`), and from browser to browser the same way.\n")
	w("- **Keys**: HKDF-SHA-256(K_m, no salt, info, 32 bytes), info = `lem-op-args-v1` (requests) or\n")
	w("  `lem-op-reply-v1` (replies) ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv.\n")
	w("- **Request** = nonce[12] ‖ AES-256-GCM(u32 length ‖ document ‖ zeros), %d bytes padded, no\n", protocol.OpArgsPadded)
	w("  associated data: every request is %d bytes, whatever it asks.\n", protocol.OpRequestLen)
	w("- **M_op** = `%s` ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv ‖\n", protocol.DomainOpDevice)
	w("  RequestHash(request)[32] ‖ dk[32] ‖ u32 roster_seq ‖ hash(head)[32] ‖ u64 ctr; `dp` is the\n")
	w("  browser's signature over it. `ctr` is the browser's counter for this machine, one more for every\n")
	w("  operation, kept in one IndexedDB transaction under a lock.\n")
	w("- **The host's check**, before it opens anything: the permit; the roster head as for a connection;\n")
	w("  `dp`; then `ctr`, never taken before from `dk` and not %d or more below the highest taken, which\n", protocol.OpCounterWindow)
	w("  is on disk before anything runs (RFC 4303 §3.4.3), so no restart gives one back. Only then does it\n")
	w("  open the request; it runs the document's kind on its target, for the owner only. A tab's\n")
	w("  delegation reaches no operation.\n")
	w("- **Reply** = nonce[12] ‖ AES-256-GCM(u32 length ‖ `op_reply` ‖ zeros), %d bytes padded, the\n", protocol.OpReplyPadded)
	w("  request hash its associated data; `sig` = Ed25519(E, `%s` ‖ 0x00 ‖ str16 cp_origin ‖\n", protocol.DomainSealedReply)
	w("  str16 machine_id ‖ u32 mkv ‖ RequestHash(request)[32] ‖ SHA-256(sealed)[32]). Every request gets\n")
	w("  exactly one reply, refusals included, each %d bytes. The browser opens none its pinned machine\n", protocol.OpReplyLen)
	w("  key did not sign for a request it sent.\n")
	w("- What the control plane still sees: that an operation was asked of a machine, by which browser\n")
	w("  (`dk`) and its counter, when, and when its reply came back.\n")
	w("- Vectors: `protocol/device-v1-vectors.json`, `operation`.\n")
	w("\n## Linking a machine\n\n")
	w("The browser shows `lem approve %s<base64url(rid[16] ‖ s[16])>`; the person runs it in the\n", protocol.LinkTokenPrefix)
	w("machine's terminal. `rid` names the meeting point at the CP (`link.*`), `s` never reaches it.\n\n")
	w("- k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 mac` | `lem-link-v1 enc`), 32 bytes each.\n")
	w("- Sealing is AES-256-GCM under k_enc: nonce[12] ‖ ciphertext and tag, the associated data the\n")
	w("  sender's label (below) ‖ rid.\n")
	w("- **Machine → browser** (`link.hello.request`): keys = E[32] ‖ str16 machine_id ‖ u32 mkv; sealed =\n")
	w("  `{hostname, km}`; mac = HMAC-SHA-256(k_mac, `lem-link-v1 responder` ‖ rid ‖ str16 kind ‖ keys ‖\n")
	w("  SHA-256(sealed)). The browser pins E, mkv and K_m for machine_id.\n")
	w("- **Browser → machine** (`link.reply.request`): sealed = `{name, dk, roster, floors}` (the roster's\n")
	w("  entries; floors empty for a machine); mac = HMAC-SHA-256(k_mac, `lem-link-v1 initiator` ‖ rid ‖\n")
	w("  keys ‖ root[32] ‖ u32 head_seq ‖ hash(head)[32] ‖ dk[32] ‖ SHA-256(sealed)).\n")
	w("- The machine pins the roster once the reply checks out against the token, and its terminal\n")
	w("  shows the browser's name and fingerprint from that message; it asks nothing. A roster that\n")
	w("  continues the one already pinned is taken the same way. A token from a browser that none of\n")
	w("  the pinned roster's browsers added is refused; `lem approve --replace`, for a person who has\n")
	w("  lost every approved browser, needs a terminal, lists the browsers it drops and asks for the\n")
	w("  word `replace`.\n")
	w("- Vectors: `protocol/device-v1-vectors.json`.\n")

	w("\n## Adding a machine\n\n")
	w("A machine is installed, enrolled and linked in one ceremony, the one above with the machine not\n")
	w("enrolled yet. Either side makes `rid` and `s` and shows them; the person carries them to the other.\n\n")
	w("- **From the dashboard**: the browser opens `rid` with `link.open.request` `enrol` and shows the\n")
	w("  install line with the token appended; `install.sh` hands the token to `lem install` in the\n")
	w("  environment. Keys as above.\n")
	w("- **From the bare install line**: the installer makes `rid` and `s` and writes the link\n")
	w("  `https://<cp>%s#k=<base64url(rid ‖ s)>` and a QR code of it to the controlling terminal only.\n", protocol.LinkAddPath)
	w("  k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 shown mac` | `lem-link-v1 shown enc`):\n")
	w("  a secret made for one way in opens nothing in the other. The page moves the fragment out of the\n")
	w("  address before anything else, so no request, log or `Referer` carries it.\n")
	w("- **Machine → browser** (`enrollment.start.request`, relayed as `link.hello.response`): keys =\n")
	w("  E[32] ‖ str16 \"\" ‖ u32 0, a machine not enrolled yet; sealed = `{hostname}`; mac as above. The\n")
	w("  CP learns E, the platform and nothing of the name.\n")
	w("- The browser checks mac, then `link.claim.request` has the CP file the enrollment under its\n")
	w("  account and fix the machine id. **Browser → machine** (`link.reply.request`, read with\n")
	w("  `enrollment.reply.request`): sealed = `{name, dk, roster, floors, enrol}`, enrol = `{machine_id,\n")
	w("  key_version, owner, tenant}`; mac as above. Only a machine not enrolled takes enrol, and it\n")
	w("  must.\n")
	w("- The machine checks mac, signs `M_confirm` for the owner and tenant enrol names, takes the\n")
	w("  confirmation only if its machine id, key version and owner are enrol's, and pins the roster.\n")
	w("  Its terminal shows the browser's name and fingerprint from the reply, and the account as the\n")
	w("  CP reports it (`enrollment.confirm.response` `account`); it asks nothing.\n")
	w("- One answer per `rid` at each end: the CP keeps one first message and one reply for it, ten\n")
	w("  minutes, and a second start with it is `conflict`. A machine already enrolled is never\n")
	w("  enrolled again this way.\n")

	w("\n## The roster\n\n")
	w("An account's browsers are a chain of entries. The first is made by the first browser and signed\n")
	w("by itself; every later one adds one browser and is signed by a browser already on the chain:\n\n")
	w("    {root, seq, prev, op: \"add\", device: {sig, box}, epoch, boxes: [{to, sealed}], by, sig}\n")
	w("    M = `lem-roster-v1` ‖ 0x00 ‖ root[32] ‖ u32 seq ‖ prev[32] ‖ str16 op ‖ u16 1 ‖ sig[65] ‖ box[65]\n")
	w("        ‖ u32 epoch ‖ u16 n ‖ n × (to[32] ‖ SHA-256(sealed)[32]) ‖ by[32]\n")
	w("    sig = ECDSA-P256-SHA256(by's key, M), low s  hash(entry) = SHA-256(M)\n\n")
	w("- An entry is taken only as the very next one: the same root, seq one more, prev the hash of the\n")
	w("  entry before, the epoch unchanged, a browser not yet on the chain, at most %d browsers, and a\n", protocol.MaxRosterMembers)
	w("  signature by a browser the entries before it put on the chain. Any other op is refused, never\n")
	w("  skipped. box is all zero and boxes empty while browsers hold no box key; a machine bounds\n")
	w("  boxes (at most one, for the added browser) and does not open them.\n")
	w("- A machine holds the whole chain from `lem approve` on and it only grows: `connection.offer`\n")
	w("  shows it (`rc`), and `connection.answer` brings the entries the machine lacks (`rc`) with a proof\n")
	w("  under the longer head. The machine verifies them against its own head, writes the longer chain\n")
	w("  to disk, and then checks the proof. Nothing takes it back to a shorter chain.\n")
	w("- A browser whose chain the offer's continues takes the longer one. One whose chain neither\n")
	w("  continues nor is continued by the machine's does not connect: the two have forked.\n")
	w("- What a machine can tell: an entry no member signed, an entry out of order, and a chain that is\n")
	w("  not its own are refused. A proof that verifies under a member's key but names a head the\n")
	w("  machine's chain never had is a fork, signed by that member: refused and recorded for\n")
	w("  `lem status`. What it cannot tell: that entries exist which nobody has shown it (it then admits\n")
	w("  the browsers it knows, and a browser it does not know brings its own entries), and which of two\n")
	w("  branches a member signed came first: it keeps the one it saw first. A fork takes a member's\n")
	w("  key; a relay can cause one only by keeping two of the account's browsers from learning of\n")
	w("  each other's entries.\n")

	w("\n## Adding a browser\n\n")
	w("A browser on the roster shows a link with the same token as above; the browser being added takes\n")
	w("it. No machine takes part.\n\n")
	w("- **New browser → browser** (`link.hello.request`, kind `browser`, `POST /v1/links/{rid}/hello`):\n")
	w("  keys = sig[65] ‖ box[65]; sealed = `{name}`; mac as for a machine, over kind `browser`.\n")
	w("- **Browser → new browser** (`link.reply.request`; read with `GET /v1/links/{rid}/reply`): the\n")
	w("  browser appends an entry adding the new one and answers sealed = `{name, dk, roster, floors,\n")
	w("  machines, suffix}`: the whole chain, each machine it trusts as `{machine_id, pub, key_version,\n")
	w("  hostname}`, and the origin suffix it pinned when its key was made; mac as above, over the new\n")
	w("  head. The new browser takes it only when the mac verifies, the chain verifies, it is itself on\n")
	w("  it and the suffix is the one its own page names; it then holds that chain and those machine\n")
	w("  keys. The first machine it connects to learns of it from its answer's `rc`.\n")
	w("- A browser keeps the origin suffix its key was made under (or was given here) with the key,\n")
	w("  and makes every frame and tab origin, and the tab origin a delegation signs, under it. A\n")
	w("  page that names another suffix, which is data its server put there, connects nothing.\n")
	w("- Both routes need the session of the user who opened rid; the token's secret is what each side\n")
	w("  believes.\n")

	w("\n## ICE restart\n\n")
	w("An established connection's ICE path is replaced without a new connection: DTLS, SCTP and the data\n")
	w("channel stay, nothing in flight is lost and no permit is spent. The host stays the only offerer.\n\n")
	w("- The dashboard sends `connection.restart {cid}` on the signaling socket it has now. A socket that\n")
	w("  closes leaves its connections with the CP, not extended, until their lease lapses or a restart\n")
	w("  takes them back; revocation still finds them.\n")
	w("- The CP takes one back only for the same user, sign-in, tab session and key, from the connection's\n")
	w("  own socket or one whose socket closed; established, within its lease, no restart in flight (10 s)\n")
	w("  and none in the last 5 s, on an engine session at v%d. It re-checks what a lease extension\n", VersionRestart)
	w("  checks and revokes on the host a connection that fails. Anything else gets the uniform\n")
	w("  `connection.error {code: rejected}`, as an unknown `cid` does.\n")
	w("- Accepted, the CP mints fresh ICE servers charged as a new connection's (relay only with no relay to\n")
	w("  give is refused), extends the lease, answers `connection.restarting` and sends the host\n")
	w("  `connection.restart`.\n")
	w("- The host paces restarts a second shorter (9 s, 4 s), so it never refuses one the CP accepted; any\n")
	w("  refusal ends the connection. It keeps its certificate and transport policy, and sends a new\n")
	w("  `connection.offer` with the same fp_H and a fresh `hp`. The dashboard checks both; the host takes\n")
	w("  one `connection.answer` whose fp_B is `cnf` and whose device proof is by the same browser, and\n")
	w("  ends the connection on any other.\n")
	w("- The offer, the answer and up to 100 candidates each way are counted again from each restart.\n")
	w("- The host then sends stream-0 `session.ping`; on its `session.pong` it checks again that the\n")
	w("  peer's certificate is `cnf` and, for relay only, that the selected pair is relayed, and only then\n")
	w("  sends `connection.established`. ICE alone never does.\n")
	w("- `connection.disconnected` is at most once per connection in 5 s, never during a restart, and ends\n")
	w("  nothing.\n")

	w("\n## Display text\n\n")
	w("The `text`, `label` and `path` formats refuse %s. `label` and `path` also refuse `#`; `path`\n", forbiddenRanges())
	w("refuses `;` and must start with `/`.\n\n")
	w("- **Text a user types** (labels, aliases) is refused when it breaks the rule.\n")
	w("- **Text from an identity provider** (names, emails) is stripped of those characters by the CP\n")
	w("  (`wire.SanitizeText`), never refused, so a name with ZWNJ or a ZWJ emoji cannot break\n")
	w("  enrollment or sign-in.\n")

	w("\n## ICE candidates\n\n")
	w("Every candidate belongs to the offer's single data m-line (BUNDLE): a receiver adds it with\n")
	w("`sdpMid: %q` and `sdpMLineIndex: %d`. `candidate` is the attribute value without `a=`; an empty one\n", ICEMid, ICEMLineIndex)
	w("ends the candidates. Receivers accept at most 100 per `cid`.\n")

	w("\n## Data-plane frames (not seen by the control plane)\n\n")
	w("These travel inside the DTLS data channel between the host and the resource frame.\n\n")
	w("| Name | Direction | When | Fields |\n|---|---|---|---|\n")
	w("| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `\"session.hello\"`; `cid` `id16` |\n")
	w("| `session.ping` | host→frame | in an ICE restart, once the host took the restart's answer: an SWSP control frame, SYN\\|FIN | `type` `\"session.ping\"`; `n` 16 random bytes, base64url |\n")
	w("| `session.pong` | frame→host | the answer to `session.ping`; the host takes one whose `n` is the restart's | `type` `\"session.pong\"`; `n` as received |\n\n")
	w("The browser sends nothing before `session.hello` with its own `cid`, and closes the connection if\n")
	w("the first frame is anything else. A peer that speaks first gets one stream-0 frame,\n")
	w("`{\"type\":\"error\",\"message\":\"protocol: frame before session.hello\"}`, and is closed 250 ms later;\n")
	w("nothing it sent is read.\n\n")
	w("Stream limits, so no peer can hold the host's memory or descriptors: a connection at most 64 open\n")
	w("streams and 16 MiB received and not yet taken (1 MiB per stream, its window); one resource's\n")
	w("connections together 128 streams and 16 MiB; one host's app connections 512 streams, no new app\n")
	w("stream while they hold 64 MiB, and past 128 MiB a frame only for a stream holding under 64 KiB.\n")
	w("Terminal connections are outside the host-wide limits, so no app can refuse a terminal anything.\n")
	w("A SYN past a limit is reset `{code: \"busy\", message: \"busy\"}` before admission, and a frame past a\n")
	w("byte limit resets its stream the same way: the reset names no limit.\n")

	w("\n### Terminal stream\n\n")
	w("SYN `{\"type\":\"terminal\",\"resource\":<trm_ id>,\"mode\":\"control\"|\"view\",\"cols\",\"rows\"[,\"copy\":false][,\"follow\":true]}`.\n")
	w("`\"copy\":false` declines the program's copies (OSC 52): the engine starts no watch and hands this\n")
	w("attachment none; absent or true takes them, any other value is `invalid_argument`. `\"follow\":true`\n")
	w("asks that a control stream be told the terminal's size (tag %d) as a view is: the frame draws at that\n", TagSize)
	w("size and asks with tag 4 only for its own; absent or false, it is sent no size; any other value is\n")
	w("`invalid_argument`. The engine's SYN\n")
	w("reply says what it takes beyond tags 0 to 4: `\"scroll\":true` tag 5 (never on a view), `\"follow\":true`\n")
	w("a control stream it sends tag %d (never on a view, which is sent it in any case),\n", TagSize)
	w("`\"history\":true` tag %d, `\"copy\":true` it carries program copies, `\"colours\":true` it takes tag %d (never\n", TagHistory, TagColours)
	w("on a view), `\"files\":true` the page may put files on the machine through it (the owner's control\n")
	w("stream only: below), and with it `\"folder_checked\":true` a dropped file's SYN must name the folder\n")
	w("shown, `\"read\":true` it may read a file through it and `\"list\":true` list a folder (below);\n")
	w("`\"files_restart\":true`, on the owner's control stream without `files`, says the only reason is a\n")
	w("terminal service too old to say where a terminal works, which its restart replaces;\n")
	w("`\"agent_setup\":true` the page may ask about the agent view's plugin (the owner's control stream\n")
	w("only: below); empty, none of them.\n")
	w("`\"mode\":\"view\"` (control v%d) is read-only: the engine passes only tag %d from the frame and drops\n", VersionSharing, TagHistory)
	w("every other, opens at the window's own size (never the SYN's) and replies `\"cols\",\"rows\"`, and on\n")
	w("a window resize sends tag %d before resizing the view. DAT payloads start with a tag byte;\n", TagSize)
	w("integers are little-endian.\n\n")
	w("| Tag | Direction | Payload |\n|---|---|---|\n")
	w("| 0 stdin | frame→engine | the bytes typed |\n")
	w("| 1 stdout | engine→frame | the attach client's output (the frame takes 2, stderr, alike; the engine sends none) |\n")
	w("| 4 resize | frame→engine | cols u16, rows u16 (clamped to 2..1000) |\n")
	w("| 5 scroll | frame→engine | lines i16: > 0 back into the pane's history, < 0 forward, 0 the live screen |\n")
	w("| %d history | frame→engine | exactly %d bytes: op u8 (%d open, %d page, %d close), snap u32, from u32, lines u16 (1..%d; 0 for close) |\n",
		TagHistory, HistoryRequestLen, HistoryOpen, HistoryPage, HistoryClose, MaxHistoryPage)
	w("| %d history | engine→frame | op u8, snap u32, total u32, from u32, count u16, flags u8 (%d alternate screen, %d unavailable, %d gone, %d cut), then count lines ended by `\\n`; at most %s in all |\n",
		TagHistory, HistoryAlt, HistoryUnavailable, HistoryGone, HistoryCut, size(MaxHistoryAnswer))
	w("| %d size | engine→frame | view streams, and control streams whose reply said follow: exactly %d bytes, cols u16, rows u16 (each 2..1000) |\n", TagSize, SizeLen)
	w("| %d colours | frame→engine | streams whose reply said colours: exactly %d bytes, RGB u8 triples of the page's default foreground, background and cursor, then its palette's colours 0 to 15 |\n\n", TagColours, ColoursLen)
	w("Tag %d: open snapshots the active pane's history and screen, page reads it from the newest line\n", TagHistory)
	w("back (from counts the lines already read), close drops it. Text is SGR and characters only, each\n")
	w("answer starting from the default attributes; answers come in request order, one DAT each, none for\n")
	w("close. Vectors: `protocol/vectors/wire/terminal-history.json`, `terminal-size.json`.\n")

	w("\n### File and folder streams\n\n")
	w("A picture pasted into a terminal, or files dropped on it, go to the machine one file a stream. Only\n")
	w("for the owner's own permit to type in that terminal: a guest's, one that may type included, is reset\n")
	w("`not_found` before the engine looks further, as for a terminal that does not exist. No `mode`.\n\n")
	w("SYN `{\"type\":\"file\",\"resource\":<trm_ id>,\"into\":\"paste\"|\"here\",\"folder\",\"name\",\"size\"}`, no\n")
	w("other member; `folder` with `here` only, and required there by an engine whose terminal SYN reply\n")
	w("says `\"folder_checked\":true`; the page sends it to such an engine only, and to one without the\n")
	w("marker today's SYN, which that engine takes. `paste` puts the file in\n")
	w("`~/.lem/pasted`, named for when it came with the name's extension, deleted after seven days;\n")
	w("`here` in the folder of the terminal's program in front, under its name without control or format\n")
	w("characters, `/` or a leading dash or space. `folder` is the absolute path the page showed for the\n")
	w("drop, as the folder stream gave it: the engine looks the terminal's folder up again and, when it\n")
	w("is another, resets `folder_changed` and writes nothing, so a file never lands anywhere the user was\n")
	w("not shown. The folder is opened through no link at all, on the way or itself (the terminal's\n")
	w("folder comes from the kernel with every link resolved), and must be a folder the user owns, or\n")
	w("`permission_denied`. size is at most 1 GiB\n")
	w("(`too_large`). The engine answers an empty SYN and takes exactly size bytes of DATs and a FIN;\n")
	w("its FIN is `{\"path\":<absolute path>}`. The file is written under a temporary name and given its\n")
	w("own only when whole: a new file always, the first of name, name-2, name-3... that nothing has, a\n")
	w("link included, and never with an execute bit. A reset either way, a short or long file, or the\n")
	w("connection ending leaves nothing. A folder whose name has a control or format character is\n")
	w("`unsupported`, since the page types the path; no permission to write there is\n")
	w("`permission_denied`.\n\n")
	w("SYN `{\"type\":\"folder\",\"resource\":<trm_ id>}` asks where a dropped file would go: an empty SYN\n")
	w("and a FIN `{\"folder\",\"home\"}`, both absolute, or a reset.\n\n")
	w("SYN `{\"type\":\"read\",\"resource\":<trm_ id>,\"path\"[,\"whole\":true]}`, no other member, reads one\n")
	w("file through the terminal, for the same permit only and only where the terminal's SYN reply said\n")
	w("`\"read\":true`: a path in its output, shown or downloaded. path is absolute, under `~/`, or relative\n")
	w("to the folder of the terminal's program in front; one that has a control or format character, or\n")
	w("U+FFFD, is `invalid_argument`. Only a regular file is read: a link as the last step, a folder, a\n")
	w("device, a FIFO or a socket is `unsupported`, and none of them is opened; links in the folders on\n")
	w("the way are followed. No permission to read is `permission_denied`, no such file `not_found`. The\n")
	w("engine answers a SYN `{\"path\",\"home\",\"size\",\"bytes\"}`, path the open file's own absolute path\n")
	w("(every link on the way resolved, which the viewer shows) and size its\n")
	w("size when opened, then, when bytes is true, that many bytes of DATs, and a FIN: a file that grows\n")
	w("meanwhile is read to that size. bytes is true for `\"whole\":true`, a download, and otherwise only up\n")
	w("to %d MiB: past it the viewer offers the download alone. The engine sends a DAT only while the\n", MaxViewSize>>20)
	w("connection holds under %s not yet sent, so the terminal's output waits behind no more of a file.\n\n", size(ReadBuffered))
	w("SYN `{\"type\":\"list\",\"resource\":<trm_ id>[,\"path\"]}`, no other member, lists one folder through\n")
	w("the terminal, for the same permit only and only where the terminal's SYN reply said `\"list\":true`:\n")
	w("the Files panel. No path is the folder of the terminal's program in front, `\"~\"` the user's home,\n")
	w("and any other path is absolute; one that has a control or format character, or U+FFFD, is\n")
	w("`invalid_argument`. No link is followed anywhere on the way (home itself is opened as the system\n")
	w("names it): a link is `unsupported`, as is anything but a folder; no permission is\n")
	w("`permission_denied`, no such folder `not_found`. The engine answers an empty SYN, then a JSON\n")
	w("document as DATs, and a FIN: `{\"path\",\"home\",\"entries\":[{\"name\",\"kind\",\"size\",\"mtime\"}],\"more\",\"unnamed\"}`,\n")
	w("path the folder's own absolute path, kind `dir`, `file`, `link` or `other`, size a file's bytes (0\n")
	w("for the rest), mtime seconds since 1970. Each name is looked at itself: a link is said to be one,\n")
	w("never where it points. A name that is not UTF-8 or has a control or format character is left out\n")
	w("and counted in unnamed. At most %d names and %s in all: past either, more is true. The engine sends\n", MaxListEntries, size(MaxListBytes))
	w("a DAT only while the connection holds under %s not yet sent, as for a read.\n", size(ReadBuffered))

	w("\nSYN `{\"type\":\"agent\",\"resource\":<trm_ id>,\"v\":1[,\"from\":{\"epoch\",\"seq\"}]}`, no other member, reads the\n")
	w("coding agent that runs in the terminal, for a permit to type in it, the owner's or a guest's, and\n")
	w("only where the terminal's SYN reply said `\"agent\":true`, which it says whether or not one runs. A\n")
	w("guest's opens only while they are attached to type and ends with the last such attachment; a fifth\n")
	w("of one guest's is `unavailable`. The engine answers `{\"v\":1}`; its DATs are then one run of bytes,\n")
	w("JSON objects of at most %s each on a line of its own, and a DAT may end anywhere in one.\n\n", size(MaxAgentLine))
	w("| `kind` | Members | |\n|---|---|---|\n")
	w("| start | epoch (16 hexadecimal digits), resumed, cut, can, session | first, and again whenever the session changes: unless resumed, all that came before is void. session is `{agent,version,id,cwd}`, or null while no agent runs; can names the actions it takes; cut says older items are missing |\n")
	w("| ready | | all there was has been sent |\n")
	w("| message | seq, id, at, role, text, done, source?, agent?, cut? | a whole message: role `user`, `assistant`, `thinking`, or `summary`, the agent's own of what it no longer holds; not done, deltas follow; source, of a user's, `terminal`, `lem` or `other`; agent, the id of the tool whose subagent it is of, or of that subagent where the tool is not known |\n")
	w("| delta | seq, id, text | more of message id |\n")
	w("| tool | seq, id, at, name, input?, state, agent?, cut? | a tool's call: state `writing`, `running`, `done`, `failed`, `refused` or `stopped` |\n")
	w("| result | seq, id, state, text, patch?, cut? | of tool id, with its new state; patch is a list of `{oldStart,oldLines,newStart,newLines,lines}` |\n")
	w("| question | seq, id, at, tool, state, questions, answers?, by? | what the agent asks the person about its call of tool id: questions is a list of `{question,header,multi,options}`, each option `{label,description}`; state `open`, `answered` or `gone`; answers, once answered, the labels or words given to each question, by its words; by `terminal` or `lem` |\n")
	w("| approval | seq, id, at, tool, name, input?, reason, state, choices, plan?, by?, cut? | whether the agent may make its call of tool id, as name and input: state `open`, `allowed`, `denied` or `gone`; choices of `allow` and `deny`; plan, Markdown, when it is a plan. One that cannot be shown whole, its input past %s (a plan's included) or nested deeper than %d, is cut, without the input, and offers `deny` alone; its plan is kept up to %s. An open one sent again under its id asks the same, or the link ends |\n", size(MaxAgentInput), MaxAgentDepth, size(MaxAgentText))
	w("| state | seq, status, waiting_for?, model?, mode?, context?, queue? | the last one counts: status `idle`, `busy` or `waiting`, then for `permission`, `input` or `dialog`; mode is the permission mode by the agent's name for it; context is `{used,max}`, the tokens of the last request and of the window, used possibly above max; queue is what waits for the turn's end, `{id,text}` by the action that brought it, its text's beginning alone |\n")
	w("| commands | seq, commands | the last one counts: the slash commands the session has, each `{name,description}`, at most %d |\n", MaxAgentCommands)
	w("| choices | seq, models, modes | the last one counts: the models and permission modes the session takes, each `{name,label}`, at most %d of each |\n", MaxAgentChoices)
	w("| outcome | re, ok, code? | of the page's action re, once |\n\n")
	w("A message, tool, question or approval takes the place of the one with its id; a question or approval\n")
	w("that is no longer open stays so. seq grows within an epoch; `from` is the\n")
	w("epoch and a seq up to which the page has everything, and is answered by what changed since. What\n")
	w("comes before ready is in the order of the conversation and not of seq, so it counts only once ready\n")
	w("has come: a page cut off before that opens without from. A message's text is cut\n")
	w("at %s, a result's at %s and a tool's input left out past %s (cut is then true); a name or label is\n", size(MaxAgentText), size(MaxAgentResult), size(MaxAgentInput))
	w("at most %d bytes and a command's description %s, and a list is refused whole past a line; of a session\n", MaxAgentName, size(MaxAgentAbout))
	w("the engine keeps %s and %d items, in memory only. A page with more than %s waiting for it is reset\n", size(MaxAgentSession), MaxAgentItems, size(MaxAgentBehind))
	w("`unavailable`. Everything in an event is the agent's own text, to be drawn as text. An engine whose\n")
	w("owner's account has no agent view resets `not_found`, an open stream too.\n\n")
	w("The page's DATs are one run of bytes the same way, each line an action of at most %s with\n", size(MaxAgentAction))
	w("exactly these members. id is the page's own, 1 to 64 of `A-Z a-z 0-9 _ - . :`, with at least 64 random\n")
	w("bits: it is new each time and no other page's. epoch is that of the session it showed as the user\n")
	w("acted.\n\n")
	w("| `do` | Members | |\n|---|---|---|\n")
	w("| send | id, epoch, text, files? | a message: it starts a turn, or goes into the one that runs |\n")
	w("| queue | id, epoch, text, files? | a message that waits for the end of the turn that runs, and has no outcome until then |\n")
	w("| interrupt | id, epoch | stops the turn that runs |\n")
	w("| decide | id, epoch, approval, allow, comment? | answers an open approval, with words for the agent when it is not allowed |\n")
	w("| decide | id, epoch, question, answers | answers an open question: answers has each of its questions, by its words, with one label or the person's own words, or for a question with multi as many as it has |\n")
	w("| set | id, epoch, model or mode | changes the session's model to one of those its last choices named; mode is a member of the form, and no mode is offered (below) |\n")
	w("| command | id, epoch, name, args? | runs one of the slash commands its last commands named, without the slash; args, at most %s, is handed to the agent's own command runner as data: Lem types nothing and runs no shell, and a command does with its args what it does when typed |\n", size(MaxAgentArgs))
	w("| push | id, endpoint, p256dh, auth, key | gives the machine a browser of the owner's to tell, by a push notification, that an agent waits or has finished: the browser's own push subscription |\n")
	w("| unpush | id, endpoint | the machine forgets that browser |\n\n")
	w("push and unpush are the machine's and no session's: they have no epoch, and never reach an agent. They are\n")
	w("the owner's alone, on any terminal of the machine: anyone else's is `unsupported`, as is either on a\n")
	w("machine that sends no push. endpoint is the push service's address for the browser: https, the host\n")
	w("`web.push.apple.com` and no other, no port, user, query or fragment, at most 512 bytes; p256dh is the\n")
	w("browser's public key (an uncompressed P-256 point, base64url, 87 characters), auth its secret (16\n")
	w("bytes, 22 characters), and key the private key the page made for this subscription and subscribed\n")
	w("with (a P-256 scalar, 32 bytes, 43 characters; RFC 8292): else `invalid`. They go from the page to the\n")
	w("machine inside the connection and the control plane never has them, nor any part in what follows.\n")
	w("The machine keeps at most 8, on its own disk, readable by its user alone; it forgets one on unpush,\n")
	w("when the push service says it is gone, and after 90 days in which nothing was delivered to it. It\n")
	w("sends the notification itself: fixed words (\"A session needs you\", \"A session finished\") sealed to\n")
	w("the browser (RFC 8291), under a token it signs with key.\n\n")

	w("files, only where can names `attach`, are 1 to %d absolute paths of at most %s each, files the page\n", MaxAgentFiles, size(MaxAgentPath))
	w("put on the machine first over the file stream; with files, text may be empty. Only the owner's\n")
	w("permit may name any, and each must be a regular file in the paste folder under a name Lem gave it,\n")
	w("or under the folder the terminal works in, reached through no link: else the outcome is\n")
	w("`invalid`, `unsupported` for anyone but the owner or a terminal that is gone, `failed` when the\n")
	w("terminal service does not say in time where the terminal works or that folder's name cannot be\n")
	w("typed, and nothing is sent. The check keeps guests from handing the agent files and keeps the\n")
	w("paths to what Lem wrote or the terminal's folder holds; it keeps nothing from the owner, whose\n")
	w("agent may read their files anyway. can names `attach` to the owner's page alone. The agent is\n")
	w("given the paths after the message's text, each one word as a shell reads it, as a terminal types a\n")
	w("file dropped on it; a path that would begin the message is quoted, as a message that begins with `/`\n")
	w("would be a command.\n\n")
	w("set and command are the terminal owner's alone too, and name what the session offered byte for byte:\n")
	w("anything else is `unsupported`. No permission mode is offered: choices' modes is always empty, and a\n")
	w("command that lets the agent do more without asking (`plan`, `sandbox`) is left out of commands and is\n")
	w("`unsupported`, with or without its slash, in any case, whatever its arguments.\n\n")
	w("decide is the terminal owner's alone: anyone else's is `unsupported`, and their start's can never names it. The\n")
	w("agent's own dialog in the terminal stays open beside it, and the first answer counts: an answer after\n")
	w("the other, or for a card that is not open, is `gone`.\n\n")
	w("Who may is asked anew for each. An action is done once or not at all, never again by itself, and has\n")
	w("one outcome: ok once the agent has taken it, or the code of why it was not done: `invalid`,\n")
	w("`unsupported` (not in can, or a message that begins with `/`), `gone` (that epoch is over, or no turn\n")
	w("runs), `busy` (%d wait already, or the agent takes none), `stopped` (the user stopped the agent in the\n", MaxAgentWaits)
	w("terminal, and it takes no message from elsewhere until one typed there starts a turn) or `failed`.\n")
	w("`unknown`, or a start that is not resumed or the stream's end before the outcome, leaves open whether it\n")
	w("was. Control\n")
	w("characters but tab and newline are left out of a text. A line that is no action, or an id given\n")
	w("before, resets `invalid_argument`.\n")

	w("\n")
	w("### Agent setup stream\n")
	w("\n")
	w("Adds Lem's plugin to the user's Claude Code on this machine, or removes it: its files in Lem's own\n")
	w("folder, and two entries in Claude's `settings.json`. For the owner's own permit to type in the\n")
	w("terminal only, and only where its SYN reply said `\"agent_setup\":true`; anyone else, and everyone\n")
	w("while the account has no agent view, is reset `not_found`. No `mode`.\n")
	w("\n")
	w("SYN `{\"type\":\"agent-setup\",\"resource\":<trm_ id>,\"do\"[,\"digest\"]}`, no other member, one ask a stream:\n")
	w("\n")
	w("| `do` | `digest` | |\n")
	w("|---|---|---|\n")
	w("| `state` | none | what there is now |\n")
	w("| `plan-install`, `plan-remove` | none | the same, and exactly what would change; writes nothing |\n")
	w("| `install`, `remove` | the plan's | does what that plan said |\n")
	w("\n")
	w("The engine answers an empty SYN, a JSON document as DATs, and a FIN:\n")
	w("`{\"state\"[,\"why\"][,\"claude\"][,\"plan\"][,\"error\"]}`. The document is untrusted text to the page.\n")
	w("\n")
	w("- `state`, as it is after the ask: `no_claude`, `not_installed`, `installed`, `outdated` (the files\n")
	w("  are another engine's) or `broken`, with `why`: `settings` (they cannot be read, or name only half of\n")
	w("  it), `off` (switched off in Claude), `files` (not as Lem wrote them) or `record` (Lem does not know\n")
	w("  that it was agreed to). `claude` is Claude Code's version, when it can be told.\n")
	w("- `plan`: `{\"action\",\"settings\"[,\"target\"][,\"creates\"][,\"deletes\"],\"changes\",\"folder\",\"files\",\"digest\"}`.\n")
	w("  `settings` is the file and `target` where it leads when it is a link; `creates` and `deletes` say the\n")
	w("  file itself comes or goes. Each of `changes` is `{\"path\":[key,key][,\"old\"][,\"new\"]}`, an absent\n")
	w("  member an entry that is not there. `folder` is the plugin's, with `files`, each\n")
	w("  `{\"name\",\"size\",\"sha256\"}`, written whole or removed. Nothing else of the settings is told.\n")
	w("- `error`, when the ask was refused: `changed` (this is not what was last shown on this connection, or\n")
	w("  no longer what would change: ask for the plan and show it again), `busy`, `no_claude`, `old_claude`, `not_installed`, `settings_invalid` (not plain\n")
	w("  JSON, comments among it), `settings_unsafe` (not a regular file of this user's alone, or not\n")
	w("  writable), `conflict` (an entry of another `lem` is there), or `failed`.\n")
	w("\n")
	w("The digest covers the settings file's whole text and mode, the new text, and the plugin's files:\n")
	w("when any of it is different at the `install` or `remove`, nothing is written. It is good for one\n")
	w("`install` or `remove`, whatever comes of it, on the connection that asked for the plan, and until\n")
	w("the engine is asked for another plan.\n")
	w("\n")
	w("The plugin connects to Lem on `session.start` in an interactive Claude Code terminal session.\n")
	w("If Claude Code was running during installation, exit it and run `claude --continue` in the same\n")
	w("terminal. Reloading plugins alone does not start a session.\n")
	w("\n")
	w("An engine that starts after an update replaces the plugin's files with its own where they and the\n")
	w("record of the yes are still there and the plugin is on in Claude; it writes nothing otherwise.\n")
	w("\n")
	w("`lem install` on a machine with Claude Code adds the plugin by the same plan, without this stream,\n")
	w("once the machine is enrolled and Lem runs: running the installer is the yes, and it prints what it\n")
	w("changed. It does not where the user took the plugin out (here or with `lem plugin remove`), where it\n")
	w("was agreed to before, where Claude Code's version cannot be told, or with `--no-plugin`; `lem\n")
	w("update` never adds it.\n")
	w("\n")
	w("Two things the engine does not see, and `installed` is said all the same: settings an organization\n")
	w("manages for Claude Code, which can block the marketplace or the plugin; and a `CLAUDE_CONFIG_DIR` set\n")
	w("only in the user's shell, where Claude reads other settings than the ones the engine changes.\n")
	w("\n### Terminal stream: a snapshot stream\n\n")
	w("An engine that keeps each terminal's screen and scrollback itself says `\"snapshot\":true` in its SYN\n")
	w("reply, beside `\"copy\"` and a view's `\"cols\",\"rows\"`, and never `\"scroll\"` or `\"history\"`: the\n")
	w("frame goes by `snapshot` alone and ignores those two with it. What a stream is, its first SYN reply\n")
	w("says: a later one changes nothing. On such a stream the frame sends tag\n")
	w("0 (what the user types, pastes, and the mouse and focus reports a program asked for) and tag 4,\n")
	w("never tag 5 or %d, and a view sends nothing. It sends no answer to anything the output asks (device\n", TagHistory)
	w("attributes, status and cursor reports, mode and setting requests, version, colour and clipboard\n")
	w("queries): the engine answers those from its own terminal state, once, however many frames are\n")
	w("attached. That goes with the bytes: output of a snapshot stream is never answered, into whatever\n")
	w("stream is open when the frame's terminal reaches it, and tmux's output is answered only into the\n")
	w("stream it came on. Tags 0 to 4, %d and %d are as above.\n\n", TagSize, TagColours)
	w("Tag %d is sent when the stream opens and again when the page's colours change; one of any other\n", TagColours)
	w("length is dropped, a view's is dropped, and the engine passes on the latest no more often than four\n")
	w("times a second. The engine answers OSC 10, 11, 12 and 4 (colours 16 to 255 the standard cube and\n")
	w("greys) from the colours of the window in use, the attachment that typed last, or before any\n")
	w("typed the last to send them; a colour the program set itself wins; with none given, no colour\n")
	w("query is answered. It answers device attributes (`ESC[?62;22c`, `ESC[>1;0;0c`), status\n")
	w("(`ESC[0n`), the cursor (`ESC[r;cR`; `CSI ? 6 n` with the page, `ESC[?r;c;1R`), modes (DECRQM, their\n")
	w("real state) and settings (DECRQSS), and nothing else: not the terminal's name and version, the\n")
	w("kitty keyboard flags, capabilities, the unit id, the answerback, the colour scheme, the window,\n")
	w("the title, or the clipboard, ever. `CSI > u`, `CSI = u` and `CSI < u` change nothing: the frame\n")
	w("encodes keys the older way alone.\n\n")
	w("The engine also sends:\n\n")
	w("| Tag | Direction | Payload |\n|---|---|---|\n")
	w("| %d snapshot | engine→frame | op u8: %d begin and %d end, nothing more; %d chunk, then 1 or more bytes of the snapshot's text; at most %s in all |\n",
		TagSnapshot, SnapshotBegin, SnapshotEnd, SnapshotChunk, size(MaxSnapshotChunk))
	w("| %d notice | engine→frame | count u8 (1..%d), then count items: kind u8, length u8, then length bytes |\n\n",
		TagNotice, MaxNoticeItems)
	w("Tag %d. A snapshot is begin, chunks, end, with no other DAT of the stream between them (the frame\n", TagSnapshot)
	w("drops a tag 1 that comes there, and a chunk or an end with no begin). The chunks together are VT\n")
	w("text that draws the terminal on an empty one of the stream's size: the title (OSC 2) and the\n")
	w("program's last OSC 7501 root record when there are any, the primary screen with its scrollback,\n")
	w("then the alternate screen when it is showing, the modes and the cursor. It holds no OSC 52 and no\n")
	w("query. Chunks may be cut between any two bytes of the text, and every DAT of a snapshot, its begin\n")
	w("and end too, counts against the stream's window until the frame's terminal has parsed it. A snapshot\n")
	w("ends where no sequence is open: the frame ends one that is, at a snapshot's end and at the end of\n")
	w("every stream, so nothing of a snapshot carries into what follows it. The first DATs after the SYN reply are a snapshot; tag 1 after its end carries\n")
	w("the program's output from the byte the snapshot was cut at. The engine may send another snapshot at\n")
	w("any time (a frame that fell behind): at each begin the frame empties its terminal, scrollback,\n")
	w("program state and the colours a program set (OSC 4, 10, 11, 12) included, and draws nothing until\n")
	w("the end, or until the stream ends. On a view the engine sends tag %d before a begin whose size\n", TagSize)
	w("differs from the last it gave; on a control stream that follows, before its first begin too. Output\n")
	w("after a tag %d is drawn at its size.\n\n", TagSize)
	w("Tag %d. One notice is one line of a fixed height, shown for 5 seconds outside the terminal's grid\n", TagNotice)
	w("and under the frame's own bars, in the frame's own words, which are never cut: where the line is too\n")
	w("long a name is cut inside its box, and where that is not enough the frame says the notice without\n")
	w("names (\"3 joined, 2 left\"). An item of an\n")
	w("unknown kind or a wrong length makes the whole DAT no notice. A notice is told, nothing more: it\n")
	w("grants and withholds nothing, and kind %d changes no rule of program copy, which the engine and the\n", NoticeCopyPaused)
	w("dashboard enforce by their own messages. The next notice shows no sooner than 5 seconds after the\n")
	w("last one went; of those that arrive before then the frame keeps the latest and drops the others, so\n")
	w("an engine puts what belongs together in one notice.\n\n")
	w("| Kind | Item's bytes | Shown as |\n|---|---|---|\n")
	w("| %d | a name | name joined (can type) |\n", NoticeJoinedTyping)
	w("| %d | a name | name joined (viewing) |\n", NoticeJoinedViewing)
	w("| %d | a name | name now viewing |\n", NoticeNowViewing)
	w("| %d | a name | name left |\n", NoticeLeft)
	w("| %d | a name | name left (could type) |\n", NoticeLeftTyped)
	w("| %d | none | program copy paused |\n", NoticeCopyPaused)
	w("| %d | count u16, 1 or more | count more left |\n", NoticeMoreLeft)
	w("| %d | count u16, 1 or more | count more viewing |\n", NoticeMoreViewing)
	w("| %d | none | output held until a program finishes a long sequence |\n", NoticeHeld)
	w("| %d | none | this terminal was lost |\n", NoticeLost)
	w("| %d | none | this window's size is not the terminal's |\n\n", NoticeSizeOff)
	w("Kinds %d to %d are about the terminal, not about who is there. %d follows a snapshot sent alone: the\n", NoticeHeld, NoticeSizeOff, NoticeHeld)
	w("screen as it stood before a string the program has not ended, with no output until it has, and then\n")
	w("another snapshot. %d is the last DAT of a stream whose terminal is gone (its holder ended, or its screen\n", NoticeLost)
	w("failed). %d says the terminal is not the size this frame asked for: the size was refused, or another\n", NoticeSizeOff)
	w("attachment that can type set its own; the engine asks for this frame's size again when it next sends\n")
	w("input or a resize, and then sends a snapshot. A stream that follows, which shows the terminal's size,\n")
	w("is sent it only for a size of its own the engine refused. A frame older than these kinds takes a notice that holds\n")
	w("one for no notice, as it does any unknown kind.\n\n")
	w("A name is 1 to %d bytes of UTF-8 with no C0 control or DEL. The frame shows it as text, never as\n", MaxNoticeName)
	w("markup, in a box of its own with no quotes: the box is what says where a name starts and ends. Of a\n")
	w("name the frame keeps letters (Unicode Lu, Ll, Lt, Lo, and the modifier letters that are ordinary\n")
	w("parts of names, such as the Japanese iteration and length marks and the Arabic tatweel; not the\n")
	w("spacing modifiers), decimal digits, at most 2 combining marks (Mn, Mc) after a letter or digit, the\n")
	w("space, and `- . _ @ +`. That keeps out markup, separators and the plainest lookalikes of quotes; it\n")
	w("does not claim that no kept letter draws like a quote, a bar or a parenthesis, which letters of\n")
	w("several scripts do. A name is cut to 40 characters, and shown as someone when no letter or digit is\n")
	w("left. Vectors: `protocol/vectors/wire/terminal-snapshot.json`, `terminal-notice.json`.\n")

	w("\n### Terminal stream: frames\n\n")
	w("A frame may ask for the screen as frames of its rows, ready to draw, in place of snapshots and\n")
	w("output: `\"frames\":{\"v\":[1],\"from\":{\"epoch\":E,\"seq\":N}}` in the SYN, the versions it reads and the\n")
	w("frame it holds (E its screen's epoch, 16 hexadecimal digits; `from` may be left out), which the\n")
	w("first frame may build on. An engine whose terminal service makes one of those versions says\n")
	w("`\"frames\":{\"v\":1}` in its reply, and the stream is then one of frames; otherwise it is as above.\n")
	w("Off unless both ask. The first frame comes whether or not anything changed.\n\n")
	w("| Tag | Direction | Payload |\n|---|---|---|\n")
	w("| %d frames | engine→frame | last u8 (1 on a frame's last piece), then a piece of a frame of the row stream (`protocol/vectors/rows-v1.json`); at most %s with its head |\n",
		TagFrames, size(MaxSnapshotChunk))
	w("| %d frames ack | frame→engine | exactly %d bytes: seq u64, the frame drawn; draw u16, how often the frame draws, in milliseconds; flags u8 (%d: the frame's rows are not the screen's, send a whole frame) |\n",
		TagFramesAck, FramesAckLen, FramesAckWhole)
	w("| %d copy | engine→frame | flags u8 (1 on the last piece; %d with no text, alone: the copy was too long to take and nothing was copied), then a piece of a program's copy (OSC 52): its text, UTF-8, at most %s in all (`protocol/vectors/wire/terminal-frames-copy.json`) |\n", TagFramesCopy, FramesCopyTooLong, size(100*1024))
	w("| %d bell | engine→frame | nothing |\n\n", TagFramesBell)
	w("A program's copy, or word that it was too long, goes only to the owner's frame that typed a moment ago, under the same rule,\n")
	w("limits and rate as on a stream of output: never to a view or a guest's, never at an attach or with\n")
	w("a whole frame, and no query is ever answered. It comes before the frame that shows the output it\n")
	w("came in. The frame asks before it puts the text on the clipboard as it does today. The bell goes\n")
	w("to every stream of frames, at most one in 200 ms, dropped rather than kept waiting, never at an\n")
	w("attach.\n\n")
	w("A frame builds on the frame before it, in order; several may be on their way, and other DATs of\n")
	w("the stream may come between the pieces of one. The engine sends one at once after the frame's\n")
	w("typing, one a draw otherwise, and holds back while what is unacked passes what the link took in\n")
	w("its last round trip. A view's stream passes no ack: the engine acks a view's frames as its\n")
	w("connection sends them. An ack of a frame not on its way is counted, and many end the stream; a\n")
	w("whole frame asked for is sent no more often than every two seconds.\n")
	w("\nOn a stream of frames tag %d carries history and find (`protocol/vectors/rows-history-v1.json`):\n", TagHistory)
	w("frame→engine an ask whole in one DAT, at most %d bytes with its tag; engine→frame an answer in\n", FramesAskMax)
	w("pieces, each last u8 then bytes, as a frame's. Views send asks too: tag %d is the one a view's\n", TagHistory)
	w("stream passes. A page is at most 256 rows and an answer of a find at most 512 hits.\n")
	w("\n## App discovery's answer\n\n")
	w("`app.discover` is an operation like every other: its list of the machine's listening ports, their\n")
	w("owners and process names comes back in the sealed reply's `discovery`, one `app_discovery` (Types),\n")
	w("validated after the reply opens. A title is text a local program chose: shown as text, never as\n")
	w("markup or a link. The engine keeps no answer.\n")
	w("\n## Sharing apps (control v%d)\n\n", VersionAppSharing)
	w("A user shares one app with another Lem user, role `app.user` (\"Can use\", action `app.open`), through\n")
	w("the same grants, invitations, confirm, revocation and expiry as terminals. The app sees a guest's\n")
	w("request exactly as the owner's: from loopback, with no header naming the guest.\n\n")
	w("**The version gate.** Engines at v%d and v%d accept an app grant without the controls below, so:\n\n", VersionSharing, VersionDiscovery)
	w("- The CP sends an app `share.grant` (grant or `repin`) and mints an app guest permit only on a\n")
	w("  session at v%d or later (`wire.EncodeOperationAt` refuses one below). Below it, confirming an app\n", VersionAppSharing)
	w("  share is 409 `engine_outdated` (503 `unavailable` while the machine is offline) and the share stays\n")
	w("  `accepted`; a guest's `connection.create.request` for the app is the uniform `not_found`. When such a\n")
	w("  session authenticates, the CP revokes every active app share's grant of that machine before the\n")
	w("  session is routable, and reconciliation ends them `lost_on_machine`. Reconciliation with a session\n")
	w("  below v%d revokes every app grant the engine reports, whatever the CP holds.\n", VersionAppSharing)
	w("- An engine at v%d or later refuses, on a session below it, an app `share.grant` (`scope`) and an app\n", VersionAppSharing)
	w("  guest permit (`principal`), and ends the app guest leases admitted before the session changed.\n")
	w("- The deployment's own gate is `me.response` `app_sharing` (frames cross-site with the dashboard).\n")
	w("  It decides the routes, never the version. Off, app shares stay listed but give no access.\n\n")
	w("**`share.grant` on an app.** `not_after` at most 90 days after the operation; `display` is not\n")
	w("sent. With the grant the engine pins, for guests only, the program serving the app's port (a hash of\n")
	w("its executable path, working directory and arguments, never sent anywhere). Nothing listening, or a\n")
	w("program it cannot tell, refuses the grant `unavailable` and records nothing. A renewal keeps its pin.\n\n")
	w("**`repin`** (`args.repin: true`, app grants only) is the owner's Continue sharing. It must name a share\n")
	w("the engine holds with the same `grant_id`, grantee, resource, role and `not_after`, else\n")
	w("`invalid_argument` and nothing changes, so a repin never adds, renews or shortens a share. It pins the\n")
	w("program serving the port now and clears `held`. Only the owner's operation repins; `false` is not a\n")
	w("value.\n\n")
	w("**`held`** (`%s`) is set while a guest's dial found the port served by another program than the\n", HeldListenerChanged)
	w("pinned one, or could not tell: guests fail closed. It clears when the pinned program serves again or\n")
	w("on a `repin`. A held grant stays active for the owner.\n\n")
	w("**App streams**, on an engine at v%d:\n\n", VersionAppSharing)
	w("- A guest's request while held: HTTP gets `502` with the plain-text body `%s`; a WebSocket SYN is\n", AppChangedText)
	w("  reset `{code: \"unavailable\", message: %q}`.\n", AppChangedText)
	w("- `CONNECT`, `TRACE` and `TRACK` are reset `invalid_argument` for everyone.\n")
	w("- Every request header named `Lem-*`, `X-Lem-*`, `Forwarded`, `X-Forwarded-*` or `X-Real-IP` (any\n")
	w("  case) is removed, whoever sent it.\n")
	w("- Upstream connections are pooled per app and per principal: a guest's request never rides one\n")
	w("  opened for anyone else.\n")
	w("- Guests' limits, inside the stream limits above: all guests of an app at most 96 of its 128 streams,\n")
	w("  so the owner keeps the rest; one guest at most 64 on one app; guests on one engine at most 256 of its\n")
	w("  512, and no new guest app stream while guests hold 32 MiB. Past one, the SYN is reset `busy`.\n")

	w("\n## Own tabs\n\n")
	w("A resource opens in its own browser tab under Lem's bar: a shell on a third label kind,\n")
	w("`t<core>.<suffix>[:port]`, framing the resource's unchanged `a` or `r` origin. Only the CP knows `t`\n")
	w("hosts (Host `^[art][a-z2-7]{20}\\.<suffix>$`); frames and the engine never see one. Own tabs are on only\n")
	w("where the deployment enables them and its frames are cross-site with its dashboard (`me.response`\n")
	w("`own_tab`); elsewhere every route below is the uniform `not_found` and a `t` document the refusal page.\n\n")
	w("**Dashboard routes** (cookie, `Origin`, `Lem-User`): `POST /v1/tabs` mints a code, `POST /v1/tabs/copy`\n")
	w("lowers open tabs' program copy, `GET /v1/tabs/resolve/{label}` names a `t` label's resource.\n\n")
	w("**The `t` host** reads and sets no cookie. A top-level `GET` or `HEAD` navigation (`Sec-Fetch-Dest:\n")
	w("document`, `Sec-Fetch-Mode: navigate`, no `Service-Worker`) on any path gets the shell; its files and\n")
	w("API are under `/__lem/tab/`; nothing else is served. Every API route requires `Sec-Fetch-Site:\n")
	w("same-origin` exactly (only the socket's upgrade may omit it), and `POST` and the upgrade an `Origin`\n")
	w("equal to the request's own `t` origin; there is no CORS.\n\n")
	w("| Route | Body | Answer | Requires |\n|---|---|---|---|\n")
	w("| `POST /__lem/tab/nonce` | `tab.nonce.request` | `tab.nonce.response` | the caps |\n")
	w("| `POST /__lem/tab/session` | `tab.session.request` | `tab.token.response` | code, `o`, signature `session` |\n")
	w("| `POST /__lem/tab/token` | `tab.token.request` | `tab.token.response` | signature `token` |\n")
	w("| `GET /__lem/tab/me` | | `tab.me.response` | read token |\n")
	w("| `GET /__lem/tab/presence` | | `presence.response`, this resource only; `shares` in the owner's own tab only | read token |\n")
	w("| `POST /__lem/tab/connections` | `tab.connection.create.request` | `connection.create.response` | signature `connect` |\n")
	w("| `GET /__lem/tab/signaling` | the signaling channel | | signature `socket` (`tab.auth`) |\n")
	w("| `POST /__lem/tab/shares/{share_id}/revoke` | `tab.revoke.request` | 204 | the owner's tab session, signature `revoke` |\n\n")
	w("**Signatures.** Each open makes a non-exportable ECDSA P-256 key; `jkt` is its RFC 7638 thumbprint\n")
	w("(SHA-256, base64url). A signature is the 64-byte IEEE P1363 form (`r ‖ s`); DER and other lengths are\n")
	w("refused. The signed string is UTF-8, fields joined by LF with no trailing LF: `lem-tab/1 <purpose>`,\n")
	w("the `t` origin (from the request's Host), then:\n\n")
	w("| Purpose | Fields |\n|---|---|\n")
	w("| `session` | `base64url(SHA-256(the code's 32 bytes))` |\n")
	w("| `token` | the nonce |\n")
	w("| `connect` | the nonce, `fp_b`, `transport`, and `replaces` when the body has it |\n")
	w("| `socket` | the nonce of the socket's `tab.challenge` |\n")
	w("| `revoke` | the nonce, `share_id` |\n\n")
	w("Every signed field is checked against its format before it is signed or verified, so no field can\n")
	w("hold LF.\n\n")
	w("A nonce is spent by any request that presents it, whether the signature verifies or not, and is good\n")
	w("60 s at its own host only. A `jwk` is taken only as `EC` `P-256`, on the curve, with no `d`. A code's\n")
	w("binding is `base64url(SHA-256(o ‖ jkt))`, `o` the open's 32 secret bytes, `jkt` the thumbprint's 32.\n\n")
	w("**Answers.** An unknown key is 404 `unknown_key` on the token route and the uniform `not_found` on\n")
	w("the others, as is a signature that does not verify; a spent, expired, forged or other host's nonce is\n")
	w("409 `conflict`; a missing or expired read token is 401 `unauthenticated`; past a cap, 429\n")
	w("`rate_limited`, `scope` `%s` when the cap is the wider network's. A key a later open replaced gets\n", ScopeNetwork)
	w("`tab.token.response` `%s` on the token route and no power anywhere. The caps:\n\n", TabRekeyed)
	w("- 120 requests a minute per client address (IPv6 /64) and 600 per wider network (IPv4 /24, IPv6\n")
	w("  /48), over the nonce and signed routes, counting only requests past the fetch checks; an address at\n")
	w("  its cap is refused before its network is charged. Each table holds 100,000 keys; with the network\n")
	w("  table full, the networks it does not hold share 6,000 a minute.\n")
	w("- 600 live nonces per wider network.\n")
	w("- 240 reads a minute per tab session, 60 per read token.\n")
	w("- 20 codes per user at once; 4 live read tokens per tab session (another ends the oldest); 64 tab\n")
	w("  sessions per sign-in (a 65th ends the least recently used, `%s`).\n\n", TabReplaced)
	w("Every 429 of the tab API, and the socket's 503, carries `Retry-After`.\n\n")
	w("**The tab's signaling socket.** The CP sends `tab.challenge`; the shell answers `tab.auth` within 5 s.\n")
	w("The socket then carries the signaling connection messages and heartbeat for its own tab session's\n")
	w("connections under its key, and `tab.copy`; never `operation.result`. It closes %d when a later open\n", SignalingReconnect)
	w("re-keyed the tab session or the CP restarts, %d when the tab session ended, %d for no or a bad\n", SignalingSessionEnded, SignalingProtocol)
	w("`tab.auth`, past 8 sockets of one tab session or 64 of one sign-in's, or a contract violation.\n")
	w("Before the upgrade: 404 `not_found` without own tabs, 403 `forbidden_origin` for another `Origin` or\n")
	w("`Sec-Fetch-Site`, 429 past the caps or while 4 sockets of the address (16 of its network) await\n")
	w("`tab.auth`, and 503 `unavailable` while 4,096 in all do.\n\n")
	w("**Endings.** A tab session ends with its sign-in (`%s`, or `%s`), its share (`%s`), its machine\n", TabSignedOut, TabExpired, TabShareEnded)
	w("(`%s`) or a 65th tab session (`%s`); a sign-out turns the sign-in's `%s` and `%s` rows into `%s`.\n", TabGone, TabReplaced, TabReplaced, TabGone, TabSignedOut)
	w("Ending one revokes its read tokens and connections and closes its sockets at once. Ended rows are kept\n")
	w("30 days, so a tab loaded later learns why.\n")

	w("\n## Frames\n\n")
	w("Every `message` event is taken only from the expected window and origin, with no ports transferred,\n")
	w("and then checked against the schema (`acceptFrameEvent` in `lem-wire.js`).\n")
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

type CloseCode struct {
	Code               int
	Meaning, Dashboard string
}

// The schema's control disconnect enum must hold exactly these (TestCloseCodesMatchSchema).
var ControlCloses = []CloseCode{
	{Code: CloseReauth, Meaning: "Reconnect and authenticate again: the session's age limit, a changed anchor set, the CP restarting, or a socket that fell behind"},
	{Code: CloseAuthFailed, Meaning: "Any authentication failure, unknown machine included"},
	{Code: CloseProtocol, Meaning: "Protocol: oversize, malformed, unknown type or member, other `v`"},
	{Code: CloseVersion, Meaning: "No common version. The engine retries on its normal backoff, which a 4003 session never resets"},
	{Code: CloseSuperseded, Meaning: "Superseded by a newer session of the same machine"},
	{Code: CloseRevoked, Meaning: "Machine revoked: the engine stops retrying"},
}

var SignalingCloses = []CloseCode{
	{SignalingReconnect, "The CP is restarting, or this socket fell behind",
		"Reconnects with backoff. Its connections are no longer extended and end within their lease (" + fmt.Sprintf("%d s", int(protocol.LeaseDuration.Seconds())) + "); the dashboard reconnects each once signaling and its machine are back, or takes an established one back by an ICE restart"},
	{SignalingSessionEnded, "The session ended: sign-out, expiry, revocation or a disabled user",
		"Does not reconnect; ends its connections at once; signs in again"},
	{SignalingProtocol, "Protocol: oversize, malformed, unknown type or member, other `v`, or over 1,200 messages a minute; or an upgrade naming no `user`",
		"Does not reconnect: it is a bug. Ends its connections at once"},
	{SignalingUserMismatch, "The upgrade's `user` is not the session's user (another tab signed in as someone else)",
		"Does not reconnect; ends the page's sign-in, saying so"},
}

var versionNames = map[int]string{
	VersionSharing:     "sharing between Lem users",
	VersionDiscovery:   "app discovery",
	VersionAppSharing:  "sharing apps",
	VersionRestart:     "the ICE restart",
	VersionUpdate:      "updating the engine from the dashboard",
	VersionAgentView:   "the agent view",
	VersionDeviceProof: "the device proof: a connection opens only with a signature from one of the owner's browsers",
	VersionOperate:     "the operation proof: an operation runs only on a signature from one of the owner's browsers, sealed both ways",
	VersionRoster:      "the account's roster delivered to machines, and their signed acknowledgements",
}

// Everything the schema marks "since", by version, so the table cannot omit or invent one.
func sinceItems(s *Schema) map[int][]string {
	out := map[int][]string{}
	add := func(v int, what string) { out[v] = append(out[v], what) }
	var walk func(path string, sp *Spec)
	walk = func(path string, sp *Spec) {
		if sp == nil || sp.Ref != "" {
			return
		}
		if sp.Since > 0 {
			add(sp.Since, "`"+path+"`")
		}
		for _, f := range sp.Fields {
			walk(path+"."+f.Name, f.Spec)
		}
		walk(path+"[]", sp.Items)
		for _, o := range sp.OneOf {
			if o.Since > 0 {
				add(o.Since, "`"+path+"` as "+describeInline(o))
				continue
			}
			walk(path, o)
		}
	}
	for _, t := range s.Types {
		walk(t.Name, t.Spec)
	}
	for _, c := range s.Channels {
		for _, m := range c.Messages {
			if m.Since > 0 {
				add(m.Since, c.Name+" `"+m.Name+"`")
			}
			for _, f := range m.Fields {
				walk(m.Name+"."+f.Name, f.Spec)
			}
			for _, v := range m.Variants {
				for _, f := range v.Fields {
					walk(m.Name+"."+f.Name, f.Spec)
				}
			}
		}
	}
	return out
}

// Read off ForbiddenText itself, so the list is the rule.
func forbiddenRanges() string {
	var parts []string
	plane := func(r rune) bool { return r&0xfffe == 0xfffe }
	for r := rune(0); r <= 0x10ffff; r++ {
		if !ForbiddenText(r) || plane(r) {
			continue
		}
		lo := r
		for r+1 <= 0x10ffff && ForbiddenText(r+1) && !plane(r+1) {
			r++
		}
		if lo == r {
			parts = append(parts, fmt.Sprintf("U+%04X", lo))
		} else {
			parts = append(parts, fmt.Sprintf("U+%04X–U+%04X", lo, r))
		}
	}
	for p := rune(0); p <= 0x10; p++ {
		if !ForbiddenText(p<<16|0xfffe) || !ForbiddenText(p<<16|0xffff) {
			panic("wire: ForbiddenText no longer refuses every plane's last two code points")
		}
	}
	return strings.Join(parts, ", ") + " and the last two code points of every plane"
}
