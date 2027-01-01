// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package wire

import (
	"fmt"
	"slices"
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
	w("  channel to a new endpoint; a retired endpoint answers the upgrade 410 Gone while a supported\n")
	w("  release still dials it, and the engine retries on its normal backoff, never reset.\n")
	w("- `hello.proto` lists every version the engine speaks; `hello_ack.proto` is the one the CP chose.\n")
	w("  From then on both ends send only that version's messages and members, with `v` equal to it.\n")
	w("  No common version: the CP closes %d instead of `hello_ack`, and an engine given a version it did\n", CloseVersion)
	w("  not list closes %d too.\n", CloseVersion)
	w("- A change is a new version, never a tolerated unknown member or a new `hello.capabilities` value.\n")
	w("  What is marked \"from vN\" is refused, like an unknown member, in a message of an earlier version.\n")
	w("- Versions are cumulative, and the CP offers 1 to %d and %d to %d: %d and %d are retired, offered by\n", VersionAgentView, VersionSealed, MaxVersion, VersionAgentView+1, VersionSealed-1)
	w("  nobody. Below %d the CP sends no sealed operation and no `secret.request`: only `machine.update`,\n", VersionSealed)
	w("  in the clear, so an engine that cannot read a sealed one can still be updated from the dashboard;\n")
	w("  any other operation asked of it is 409 `engine_outdated`.\n")
	w("- An operation document carries no `v`: it is checked at the version of the session that carries\n")
	w("  it (`wire.ValidateOperationAt`), and without one (`wire.Validate`) at the newest.\n\n")
	w("| Version | For | Marked \"from vN\" |\n|---|---|---|\n")
	items := sinceItems(s)
	for v := Version + 1; v <= MaxVersion; v++ {
		if v > VersionAgentView && v < VersionSealed {
			w("| %d | retired | |\n", v)
			continue
		}
		name, ok := versionNames[v]
		marked := items[v]
		if p, ok := versionPermits[v]; ok {
			marked = append(marked, p)
		}
		if !ok || len(marked) == 0 {
			panic(fmt.Sprintf("wire: version %d has no name or nothing marked from it", v))
		}
		w("| %d | %s | %s |\n", v, name, strings.Join(marked, ", "))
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
	w("  have missed one sends the same sealed bytes again under the same key: the engine answers it with\n")
	w("  the reply it gave, keyed on the request hash, or from its operation log, keyed on the document.\n")
	w("- The CP checks that `hello.machine_id` is the machine that authenticated. It holds no key to a sealed\n")
	w("  operation: it mints the permit over the sealed bytes and relays them unchanged.\n")
	w("\n## Admission\n\n")
	w("A machine admits whoever the control plane's permit names: the owner, or a guest under a share the\n")
	w("machine holds, on the browser certificate the permit binds (`cnf`). The browser checks the host's\n")
	w("offer against the machine key `connection.create.response` names (`host_key`).\n\n")
	w("- **M_host** = `%s` ‖ 0x00 ‖ str16 cp_origin ‖ str16 cid ‖ str16 machine_id ‖ u32 mkv ‖\n", protocol.DomainConnectHost)
	w("  SHA-256(permit)[32] ‖ 0x01 ‖ fp_H[32]. `connection.offer` carries `hp`, Ed25519 by the machine key.\n")

	w("\n## Sealed operations (control v%d)\n\n", VersionSealed)
	w("What the control plane relays and stores of an operation says that one happened, on which machine\n")
	w("and when, and nothing of which. This is no wall against a control plane that cheats: it signs the\n")
	w("permit that names the key K_m is sealed to, so it could name its own and obtain K_m.\n\n")
	w("Its permit names act `%s` on the machine and binds the sealed bytes by\n", protocol.ActMachineOperate)
	w("their hash. For an operation that ends every terminal of the machine, `terminals.restart`, the act is\n")
	w("`%s`, which the CP mints only after a recent sign-in, as for removing the machine: the\n", protocol.ActMachineOperateRecent)
	w("engine runs that operation under no other act, and no other operation under that one.\n\n")
	w("- **K_m**, the machine's secret: 32 random bytes the engine makes and keeps. A browser asks for it\n")
	w("  with a P-256 key made for the one request (`secret.request`); the permit binds that key, and the\n")
	w("  machine seals K_m to it and signs the answer (`%s`). The browser keeps it for the page.\n", protocol.DomainSecretReply)
	w("- **Keys**: HKDF-SHA-256(K_m, no salt, info, 32 bytes), info = `lem-op-args-v1` (requests) or\n")
	w("  `lem-op-reply-v1` (replies) ‖ 0x00 ‖ str16 cp_origin ‖ str16 machine_id ‖ u32 mkv ‖ u32 epoch.\n")
	w("- **Request** = nonce[12] ‖ AES-256-GCM(u32 length ‖ document ‖ zeros), %d bytes padded, no\n", protocol.OpArgsPadded)
	w("  associated data: every request is %d bytes, whatever it asks. The document's `not_after` is\n", protocol.OpRequestLen)
	w("  read on the machine's own clock: a request held past it does not run.\n")
	w("- **The host's check**, before it opens anything: the permit, used once, bound to the request's\n")
	w("  hash; a request it already answered gets the same answer, and one still running the clear\n")
	w("  refusal, so the browser asks again and gets how it ended. Only then does it open the request and\n")
	w("  run the document's kind on its target, for the owner only.\n")
	w("- **Reply** = nonce[12] ‖ AES-256-GCM(u32 length ‖ `op_reply` ‖ zeros), %d bytes padded, the\n", protocol.OpReplyPadded)
	w("  request hash its associated data; `sig` = Ed25519(E, `%s` ‖ 0x00 ‖ str16 cp_origin ‖\n", protocol.DomainSealedReply)
	w("  str16 machine_id ‖ u32 mkv ‖ u32 epoch ‖ RequestHash(request)[32] ‖ SHA-256(sealed)[32]). Every\n")
	w("  request gets exactly one reply, refusals included, each %d bytes. The browser opens none the\n", protocol.OpReplyLen)
	w("  machine key did not sign for a request it sent.\n")
	w("- The CP's own `share.grant` comes in the clear under act `share.grant`, and is answered in the clear.\n")
	w("- Vectors: `protocol/sealed-v1-vectors.json`, `operation` and `secret`.\n")

	w("\n")
	w("## Sealed names\n")
	w("\n")
	w("The names of machines, terminals, apps and workspaces, and the layout, sealed by the user's machines and\n")
	w("browsers. `/v1/sealed` stores the documents and the wraps, and from v%d the CP takes the names in an engine's\n", VersionNames)
	w("inventory sealed. No browser sends any yet, and the names of machines and workspaces and the layout are still\n")
	w("stored in the clear.\n")
	w("\n")
	w("**In an inventory item** `name` is the sealed name, of kind terminal or app and the ref's id, and `label` is a\n")
	w("constant, `%s` or `%s`. It is there only because a dashboard loaded before there were sealed names\n", ConstantLabel("terminal"), ConstantLabel("app"))
	w("refuses an item without a label, and a member has a first version here but no last. An engine that seals names\n")
	w("sends the constant at every version: a control plane that chose a lower one gets no name, not a readable one.\n")
	w("The CP stores the constant whatever came as the label, at every version: an engine from before v%d has its\n", VersionNames)
	w("terminals and apps listed without their names. That dashboard would also refuse a member it\n")
	w("does not know, so `name` is in `resource.list.response` only for a page that asks with `?names=1`.\n")
	w("Where the names of all the items do not fit in one message, the engine, and the CP in its answer, leave them\n")
	w("off first the terminals that ended, the longest ago first, and then the items longest unchanged.\n")
	w("\n")
	w("**What the control plane still sees**: which machines, terminals and apps there are, their ids, kinds and\n")
	w("states; how many wraps there are and for which machines; that a document changed, when, how often and\n")
	w("from which session; its size as one of six steps; when a name is sealed anew.\n")
	w("\n")
	w("**What this does not stop**: a control plane that cheats. The claim is that names are stored encrypted and not\n")
	w("read, not that they could not be. It could:\n")
	w("\n")
	w("- serve a page that hands over the keys: it serves the page that does the opening;\n")
	w("- name a key of its own in the permit K_m is sealed to, obtain K_m and open everything here. A machine with Lock on stops\n")
	w("  this one: it seals K_m only to a key that a browser with its owner's pass signed for;\n")
	w("- enrol a machine of its own in the account: browsers give every machine they meet a wrap, so that one gets the real A;\n")
	w("- serve a set of a later generation whose A it knows, wrapped for a machine whose K_m it knows. That a K_m opened a set\n")
	w("  proves only that its maker knew one, and what a browser then writes is under that A;\n")
	w("- keep two histories of a document and pass a browser from one to the other at a higher version: a write is lost and nothing\n")
	w("  shows it. Only an older version, and other bytes under the same one, are refused;\n")
	w("- keep a new A from being stored, so that the one before stays in use.\n")
	w("\n")
	w("**Whoever has one machine of the account** has its K_m, so with the control plane's help A: they can read every name\n")
	w("and write both documents. Removing the machine takes its wrap away and not the A it could have had: only a new A does\n")
	w("that.\n")
	w("\n")
	w("`scope` = str16 cp_origin ‖ str16 account (the user id); `ref` = str16 machine_id ‖ u32 mkv ‖ u32 epoch. A domain\n")
	w("is its text ‖ 0x00. Every key is HKDF-SHA-256 with no salt, 32 bytes, for one purpose; every sealed value is\n")
	w("nonce[12] ‖ AES-256-GCM, the nonce random. Random nonces allow a key 2^32 seals (NIST SP 800-38D, 8.3). Nothing\n")
	w("counts them: a machine seals a name when it is given or changed and keeps the result, and a document is sealed\n")
	w("when it changes, and again when its write is refused, so both stay far below. Whatever does not open is\n")
	w("refused with one error that does not say why.\n")
	w("\n")
	w("- **N_m**, a machine's name key = HKDF(K_m, `lem-names-v1` ‖ str16 cp_origin ‖ ref).\n")
	w("- **A name** = 64 bytes, the UTF-8 of a `label` and zeros, sealed under N_m, the associated data\n")
	w("  `lem-sealed-name-v1` ‖ scope ‖ ref ‖ str16 kind ‖ str16 id: kind `terminal` or `app` with the resource's id, or\n")
	w("  `host` with the machine's. Always %d bytes. The control plane can show an earlier name of the same resource.\n", protocol.SealedNameLen)
	w("- **A**, the account key: 32 random bytes a browser makes. id = HKDF(A, `lem-account-id-v1` ‖ scope ‖ u32 generation,\n")
	w("  16 bytes). The control plane has A only wrapped, once per machine, and any one machine's K_m opens it. No\n")
	w("  engine handles it.\n")
	w("- **The wraps** = u32 generation ‖ id[16] ‖ u16 count ‖ the wraps by machine id, one each, %d at most and %d bytes:\n", protocol.MaxWraps, protocol.MaxWrapsLen)
	w("  u8 kind (1, a machine; no other is taken) ‖ ref ‖ A sealed under HKDF(K_m, `lem-account-wrap-v1` ‖ str16 cp_origin ‖\n")
	w("  ref), the associated data `lem-sealed-wrap-v1` ‖ scope ‖ u32 generation ‖ id ‖ u8 kind ‖ ref. They are stored with\n")
	w("  `names`.\n")
	w("- **A document**, `names` or `workspace` = id[16] ‖ u32 version ‖ (u32 length ‖ plaintext ‖ zeros) sealed under HKDF(A,\n")
	w("  `lem-account-doc-v1` ‖ scope ‖ u32 generation ‖ str16 document), the associated data `lem-sealed-doc-v1` ‖ scope ‖ str16\n")
	w("  document ‖ id ‖ u32 version. Its whole length is the least of 4096, 8192, 16384, 32768, 65536 and %d bytes that holds it.\n", protocol.MaxDocLen)
	w("- **`names`** = u16 count ‖ the machines by id, 750 at most: ref ‖ N_m[32] ‖ E[32] ‖ u16 length ‖ name, epoch 0 and N_m zero\n")
	w("  until a browser has had the machine's secret. **`workspace`** = the JSON of `workspace_state`.\n")
	w("- **Versions**: a writer takes one above the newest it has seen, and the control plane stores a write only over the revision\n")
	w("  it was made against. A browser writes only over the document it last read or wrote, never over one it has not read or\n")
	w("  could not open, and refuses a version below the newest it has seen, and other bytes under that\n")
	w("  version. One that has seen nothing takes what it is given, however old.\n")
	w("- **Two first browsers**: each may make an A; the control plane keeps the first set stored and refuses the other. A browser\n")
	w("  takes A only from the stored set, through a machine, whether or not it made it, so both end with the same.\n")
	w("- **A new A** takes the next generation. A browser takes a set of a higher generation once a machine's K_m has opened\n")
	w("  it (which proves no more than is said above), and never one of a lower, or another A of the same. Under a replaced A\n")
	w("  it writes nothing and makes no wrap.\n")
	w("- **What a browser keeps**, in IndexedDB until sign-out in this browser or another account's sign-in, and when the\n")
	w("  session ended elsewhere, until the dashboard next loads: the two document keys, and A sealed under a key of the\n")
	w("  browser's own, which nothing can export and which is used for nothing else, the associated data\n")
	w("  `lem-browser-wrap-v1` ‖ scope ‖ u32 generation ‖ id. With it the browser makes the wrap of a machine it meets later\n")
	w("  while every other is off. It is never sent. **Its cost**: script running in the dashboard's page can use it to\n")
	w("  obtain A with every machine off. If it is missing, a machine gives A again.\n")
	w("- Vectors: `protocol/names-v1-vectors.json`.\n")
	w("\n## Lock (control v%d)\n\n", VersionLock)
	w("A machine with Lock on admits a browser by a pass and a proof, `lock_shown`, and the CP's word\n")
	w("admits nobody. What is in it, and what the machine checks, is docs/protocol/lock.md. The CP\n")
	w("relays it, keeps none of it and learns no more from it than that it is there; a `lock_code` tells\n")
	w("it, as it tells the browser, why a machine refused. What the CP does keep of a lock comes from the\n")
	w("owner's machines alone, from v%d: docs/protocol/lock.md, \"The control plane's copy\".\n\n", VersionLockCopy)
	w("- **Limits of the copy**: 4 MiB of one lock, and 30 `lock.changes` a minute from a machine, 60 from an\n")
	w("  account's machines together, checked one after another. What is past them, or has waited 3 s for\n")
	w("  the others, is dropped, and the session stays.\n")
	w("- A machine with Lock off reads no `lock` and behaves as if it were not there.\n")
	w("- An older browser sends no `lock` and is told no code: it gets the plain refusal at once.\n")

	w("\n## Adding a machine\n\n")
	w("A machine is installed and enrolled in one ceremony. Either side makes `rid[16]` and `s[16]` and\n")
	w("shows them; the person carries them to the other. `rid` names the meeting point at the CP\n")
	w("(`link.*`), `s` never reaches it.\n\n")
	w("- **From the dashboard**: the browser opens `rid` with `link.open.request` and shows the install\n")
	w("  line with the token `%s<base64url(rid ‖ s)>` appended; `install.sh` hands it to `lem install` in\n", protocol.LinkTokenPrefix)
	w("  the environment. k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 mac` | `lem-link-v1 enc`).\n")
	w("- **From the bare install line**: the installer makes `rid` and `s` and writes the link\n")
	w("  `https://<cp>%s#k=<base64url(rid ‖ s)>` and a QR code of it to the controlling terminal only.\n", protocol.LinkAddPath)
	w("  k_mac, k_enc = HKDF-SHA-256(s, salt rid, info `lem-link-v1 shown mac` | `lem-link-v1 shown enc`):\n")
	w("  a secret made for one way in opens nothing in the other. The page moves the fragment out of the\n")
	w("  address before anything else, so no request, log or `Referer` carries it.\n")
	w("- Sealing is AES-256-GCM under k_enc: nonce[12] ‖ ciphertext and tag, the associated data the\n")
	w("  sender's label ‖ rid.\n")
	w("- **Machine → browser** (`enrollment.start.request`, relayed as `link.hello.response`): keys =\n")
	w("  E[32] ‖ str16 \"\" ‖ u32 0, a machine not enrolled yet; sealed = `{hostname}`; mac =\n")
	w("  HMAC-SHA-256(k_mac, `lem-link-v1 responder` ‖ rid ‖ str16 \"machine\" ‖ keys ‖ SHA-256(sealed)).\n")
	w("  The CP learns E, the platform and nothing of the name.\n")
	w("- The browser checks mac and shows the hostname as a name the person can change, and a short code.\n")
	w("  The machine's terminal shows the same code while it waits: base32(SHA-256(E)), its first 8 characters\n")
	w("  in two groups, so a person sees a machine that is not theirs. Nothing more happens\n")
	w("  until they press Add. `link.claim.request` then has the CP file the enrollment under its\n")
	w("  account and fix the machine id. **Browser → machine** (`link.reply.request`, read with\n")
	w("  `enrollment.reply.request`): sealed = `{name, enrol}`, enrol = `{machine_id, key_version, owner,\n")
	w("  tenant}`; mac = HMAC-SHA-256(k_mac, `lem-link-v1 initiator` ‖ rid ‖ keys ‖ SHA-256(sealed)).\n")
	w("- The machine checks mac, signs `M_confirm` for the owner and tenant enrol names, and takes the\n")
	w("  confirmation only if its machine id, key version and owner are enrol's. Its terminal shows the\n")
	w("  browser's name from the reply and the account as the CP reports it; it asks nothing.\n")
	w("- One answer per `rid` at each end: the CP keeps one first message and one reply for it, ten\n")
	w("  minutes, and a second start with it is `conflict`. A machine already enrolled is never\n")
	w("  enrolled again this way.\n")
	w("- Vectors: `protocol/sealed-v1-vectors.json`, `link`.\n")

	w("\n## ICE restart\n\n")
	w("An established connection's ICE path is replaced without a new connection: DTLS, SCTP and the data\n")
	w("channel stay, nothing in flight is lost and no permit is spent. The host stays the only offerer.\n\n")
	w("- The dashboard sends `connection.restart {cid}` on the signaling socket it has now. A socket that\n")
	w("  closes leaves its connections with the CP, not extended, until their lease lapses or a restart\n")
	w("  takes them back; revocation still finds them.\n")
	w("- The CP takes one back only for the same user, sign-in, tab session and key, from the connection's\n")
	w("  own socket or one whose socket closed; established, within its lease, no restart in flight (10 s)\n")
	w("  but one whose path the host has said is lost again, which the new one takes the place of,\n")
	w("  and none in the last 5 s, on an engine session at v%d. It re-checks what a lease extension\n", VersionRestart)
	w("  checks and revokes on the host a connection that fails. Anything else gets the uniform\n")
	w("  `connection.error {code: rejected}`, as an unknown `cid` does.\n")
	w("- Accepted, the CP mints fresh ICE servers charged as a new connection's (relay only with no relay to\n")
	w("  give is refused), extends the lease, answers `connection.restarting` and sends the host\n")
	w("  `connection.restart`. A connection has 6 in 5 minutes; one that completes is given back.\n")
	w("- The host paces restarts a second shorter (9 s, 4 s), so it never refuses one the CP accepted; any\n")
	w("  refusal ends the connection. It keeps its certificate and transport policy, and sends a new\n")
	w("  `connection.offer` with the same fp_H and a fresh `hp`. The dashboard checks both; the host takes\n")
	w("  one `connection.answer` whose fp_B is `cnf`, and ends the connection on any other.\n")
	w("- The offer, the answer and up to 100 candidates each way are counted again from each restart.\n")
	w("- The host then sends stream-0 `session.ping`; on its `session.pong` it checks again that the\n")
	w("  peer's certificate is `cnf` and, for relay only, that the selected pair is relayed, and only then\n")
	w("  sends `connection.established`. ICE alone never does.\n")
	w("- `connection.disconnected` is at most once per connection in 5 s, and ends nothing. During a\n")
	w("  restart it is sent only once the answer is in. A loss that comes sooner is told once those 5 s\n")
	w("  are over, if the path is still lost.\n")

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
	w("ends the candidates. Receivers accept at most 100 per `cid`. The CP passes on a browser's only as\n")
	w("RFC 8839 writes one and of at most 512 bytes; what it cannot pass on in time it drops, and the\n")
	w("engine's session stays.\n")

	w("\n## Data-plane frames (not seen by the control plane)\n\n")
	w("These travel inside the DTLS data channel between the host and the resource frame.\n\n")
	w("| Name | Direction | When | Fields |\n|---|---|---|---|\n")
	w("| `session.hello` | host→frame | the first stream-0 frame of a connection (an SWSP control frame, SYN\\|FIN), sent only after the host's post-DTLS certificate check passes | `type` `\"session.hello\"`; `cid` `id16` |\n")
	w("| `session.ping` | host→frame | in an ICE restart, once the host took the restart's answer: an SWSP control frame, SYN\\|FIN | `type` `\"session.ping\"`; `n` 16 random bytes, base64url |\n")
	w("| `session.ping` | host→frame | on a direct path, at most once in 2 s. The host looks for its acknowledgment by the data channel; the frame does not answer | `type` `\"session.ping\"`, no `n` |\n")
	w("| `session.pong` | frame→host | the answer to a `session.ping` with an `n`; the host takes one whose `n` is the restart's | `type` `\"session.pong\"`; `n` as received |\n\n")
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
	w("only: below); `\"open\":true` it may take what the terminal's programs want opened (the owner's\n")
	w("control stream only: below); empty, none of them.\n")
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
	w("SYN `{\"type\":\"file\",\"resource\":<trm_ id>,\"into\":\"paste\"|\"here\"[,\"session\"],\"folder\",\"name\",\"size\"}`, no\n")
	w("other member; `folder` with `here` only, and required there by an engine whose terminal SYN reply\n")
	w("says `\"folder_checked\":true`; the page sends it to such an engine only, and to one without the\n")
	w("marker today's SYN, which that engine takes. `paste` puts the file in\n")
	w("`~/.lem/pasted`, named for when it came with the name's extension, deleted after seven days;\n")
	w("`here` in the terminal's folder, that of its program in front or, where that is a multiplexer Lem\n")
	w("follows (herdr) and says it, of its pane in focus, under its name without control or format\n")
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
	w("connection ending leaves nothing. `session`, with `here` only, is the key of a session in this terminal\n")
	w("(the agent stream's, below): for one in a pane the folder is then the one its agent works in,\n")
	w("whatever has the focus, which the engine reads from the agent's process and holds `folder` to as it\n")
	w("does the terminal's. A key that the agent stream would refuse resets `not_found`, and one that is\n")
	w("no key `invalid_argument`, as `session` itself does at an engine of before it: the page then asks\n")
	w("without it. An agent's folder that is gone or cannot be read is `unsupported`: no other takes its\n")
	w("place. A folder whose name has a control or format character is `unsupported` too, since the page\n")
	w("types the path; no permission to write there is `permission_denied`.\n\n")
	w("SYN `{\"type\":\"folder\",\"resource\":<trm_ id>[,\"session\"]}` asks where a dropped file would go: an empty SYN\n")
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
	w("the Files panel. No path is the terminal's folder, as for a drop, `\"~\"` the user's home,\n")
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

	w("\nSYN `{\"type\":\"agent\",\"resource\":<trm_ id>,\"v\":1[,\"session\"][,\"from\":{\"epoch\",\"seq\"}]}`, no other member, reads the\n")
	w("coding agent that runs in the terminal, for a permit to type in it, the owner's or a guest's, and\n")
	w("only where the terminal's SYN reply said `\"agent\":true`, which it says whether or not one runs. A\n")
	w("guest's opens only while they are attached to type and ends with the last such attachment; a fifth\n")
	w("of one guest's is `unavailable`. The engine answers `{\"v\":1}`; its DATs are then one run of bytes,\n")
	w("JSON objects of at most %s each on a line of its own, and a DAT may end anywhere in one.\n\n", size(MaxAgentLine))
	w("| `kind` | Members | |\n|---|---|---|\n")
	w("| start | epoch (16 hexadecimal digits), resumed, cut, can, session | first, and again whenever the session changes: unless resumed, all that came before is void. session is `{agent,version,id,cwd,key?}`, or null while no agent runs, key for the terminal's owner alone (below); can names the actions it takes; cut says older items are missing |\n")
	w("| ready | | all there was has been sent |\n")
	w("| message | seq, id, at, role, text, done, source?, agent?, cut? | a whole message: role `user`, `assistant`, `thinking`, or `summary`, the agent's own of what it no longer holds; not done, deltas follow; source, of a user's, `terminal`, `lem` or `other`; agent, the id of the tool whose subagent it is of, or of that subagent where the tool is not known |\n")
	w("| delta | seq, id, text | more of message id |\n")
	w("| tool | seq, id, at, name, input?, state, agent?, cut? | a tool's call: state `writing`, `running`, `done`, `failed`, `refused` or `stopped` |\n")
	w("| result | seq, id, state, text, patch?, cut? | of tool id, with its new state; patch is a list of `{oldStart,oldLines,newStart,newLines,lines}` |\n")
	w("| question | seq, id, at, tool, state, questions, answers?, by? | what the agent asks the person about its call of tool id: questions is a list of `{question,header,multi,only?,options}`, each option `{label,description}`; only, that nothing but its options answers it: a page offers no words of one's own, and no two labels are the same, none is blank and none has a control character but tab and newline; state `open`, `answered` or `gone`; answers, once answered, the labels or words given to each question, by its words; by `terminal` or `lem` |\n")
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
	w("key is the session's in the list of sessions (below, `session`). Without `session` a reading is of what\n")
	w("the terminal shows: with a multiplexer Lem follows (herdr) in front, the session of its focused pane,\n")
	w("and a new start comes as the focus moves. `session` names one by its key, for the terminal's owner\n")
	w("alone: that one is read whatever pane has the focus, through /clear and /resume and a link that broke,\n")
	w("and once it has ended the start has a null session. It must be this terminal's own, or one that a list\n")
	w("of every pane has under this terminal. Any other key, a guest's use of one included, resets\n")
	w("`not_found`, and one that is no key `invalid_argument`, as `session` itself does at an engine of before\n")
	w("it. An epoch is the session's, so `from` counts in either reading of it.\n\n")
	w("The page's DATs are one run of bytes the same way, each line an action of at most %s with\n", size(MaxAgentAction))
	w("exactly these members. id is the page's own, 1 to 64 of `A-Z a-z 0-9 _ - . :`, with at least 64 random\n")
	w("bits: it is new each time and no other page's. epoch is that of the session it showed as the user\n")
	w("acted.\n\n")
	w("| `do` | Members | |\n|---|---|---|\n")
	w("| send | id, epoch, text, files? | a message: it starts a turn, or goes into the one that runs |\n")
	w("| queue | id, epoch, text, files? | a message that waits for the end of the turn that runs, and has no outcome until then |\n")
	w("| interrupt | id, epoch | stops the turn that runs |\n")
	w("| decide | id, epoch, approval, allow, comment? | answers an open approval, with words for the agent when it is not allowed |\n")
	w("| decide | id, epoch, question, answers | answers an open question: answers has each of its questions, by its words, with one label or the person's own words, or for a question with multi as many as it has; for one with only, nothing but its labels, byte for byte and each once, else `invalid` |\n")
	w("| set | id, epoch, model or mode | changes the session's model or mode to one of those its last choices named |\n")
	w("| command | id, epoch, name, args? | runs one of the slash commands its last commands named, without the slash; args, at most %s, is handed to the agent's own command runner as data: Lem types nothing and runs no shell, and a command does with its args what it does when typed |\n", size(MaxAgentArgs))
	w("| push | id, endpoint, p256dh, auth, key | gives the machine a browser of the owner's to tell, by a push notification, that an agent waits or has finished, or that the machine's lock changed: the browser's own push subscription |\n")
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
	w("sends the notification itself: fixed words (\"A session needs you\", \"A session finished\", and those\n")
	w("for its lock, docs/protocol/lock.md) sealed to the browser (RFC 8291), under a token it signs with key.\n\n")

	w("files, only where can names `attach`, are 1 to %d absolute paths of at most %s each, files the page\n", MaxAgentFiles, size(MaxAgentPath))
	w("put on the machine first over the file stream; with files, text may be empty. Only the owner's\n")
	w("permit may name any, and each must be a regular file in the paste folder under a name Lem gave it,\n")
	w("or under the folder the terminal works in or the one that the agent of the session read works in,\n")
	w("reached through no link: else the outcome is\n")
	w("`invalid`, `unsupported` for anyone but the owner or a terminal that is gone, `failed` when the\n")
	w("terminal service does not say in time where the terminal works or that folder's name cannot be\n")
	w("typed, and nothing is sent. The check keeps guests from handing the agent files and keeps the\n")
	w("paths to what Lem wrote or those folders hold; it keeps nothing from the owner, whose\n")
	w("agent may read their files anyway. can names `attach` to the owner's page alone. The agent is\n")
	w("given the paths after the message's text, each one word as a shell reads it, as a terminal types a\n")
	w("file dropped on it; a path that would begin the message is quoted, as a message that begins with `/`\n")
	w("would be a command.\n\n")
	w("set and command are the terminal owner's alone too, and name what the session offered byte for byte:\n")
	w("anything else is `unsupported`. The only modes offered are `Build` and `Plan`, OpenCode's agents `build`\n")
	w("and `plan`, with whatever rules the person's settings or the repository's give them: choices' modes is\n")
	w("empty for any other coding agent, and never names another of OpenCode's agents. A\n")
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
	w("### Sessions stream\n")
	w("\n")
	w("Lists the machine's live agent sessions, those of all its terminals, for the owner's own permit to\n")
	w("type in any one of them, or from v%d for the owner's permit with act `%s` on the machine.\n", VersionSessionsList, protocol.ActSessionsList)
	w("The connection needs no terminal attached. Anyone else, a guest who may type included, and everyone\n")
	w("while the account has no agent view, is reset `not_found`. No `mode`.\n")
	w("\n")
	w("A permit with act `%s` opens this stream and no other, one at a time: any other type, or a\n", protocol.ActSessionsList)
	w("terminal's ID here, is reset `not_found`, and one beside an open stream `busy`. The engine takes at\n")
	w("most 16 such connections, of the 64 it has open or pending.\n")
	w("\n")
	w("SYN `{\"type\":\"sessions\",\"resource\":<trm_ id, or the machine's>,\"v\":1[,\"panes\"]}`, whichever the permit\n")
	w("names, no other member. `panes` is `focused`, as it is without it, or `every`: in a terminal\n")
	w("multiplexer Lem follows (herdr), the session of its focused pane alone or that of each pane. Any other\n")
	w("value resets `invalid_argument`, as `panes` itself does at an engine of before it, before any answer:\n")
	w("the page asks once more without it. The engine answers `{\"v\":1}`; its\n")
	w("DATs are then one run of bytes, JSON objects of at most %s each on a line of its own, and a DAT may\n", size(MaxSessionsLine))
	w("end anywhere in one. Each is the whole list and takes the place of the one before: the first comes at\n")
	w("once, another when it changed, at most two a second. The page sends nothing: a DAT resets\n")
	w("`invalid_argument`. A FIN means the terminal asked through has ended, not that there are no sessions;\n")
	w("asked through the machine, the list outlives every terminal.\n")
	w("\n")
	w("`{\"sessions\":[{[\"session\",]\"terminal\",[\"terminals\",]\"title\",\"folder\",\"state\",\"since\"}],\"more\"[,\"agents\"]}`\n")
	w("\n")
	w("- `terminal` is the trm_ id of the terminal that shows the session, once in a list without `every`.\n")
	w("- `session` and `terminals` are there with `every` alone, which has each session once. `session` is its\n")
	w("  key: 16 hexadecimal digits the engine made at random for the agent's process, the same until that\n")
	w("  ends, whatever conversation it has, and new after the engine starts again. `terminals` are the 1 to %d\n", MaxSessionTerminals)
	w("  terminals that show it, the one made first first, which is `terminal`: for a pane, those whose\n")
	w("  multiplexer has it, in focus or not. One that no terminal shows is not listed.\n")
	w("- `title` is what the agent calls the session, at most %d bytes; until it has one, or where that\n", MaxSessionTitle)
	w("  cannot be told, the folder's own name.\n")
	w("- `folder` is the folder the session began in, at most %d bytes: a longer one is its end, after `…`.\n", MaxSessionFolder)
	w("  It is to be shown, not opened: a control or format character in it is left out.\n")
	w("- `state` is `idle`, `working` or `blocked`, which waits for a person; `since` is when that began, by\n")
	w("  the machine's clock, or when the engine first heard of the session if that is later.\n")
	w("- At most %d rows: `blocked` first, then `working`, then `idle`, the newest of each first. `more` says\n", MaxSessions)
	w("  that there are others.\n")
	w("- `agents` are the coding agents on the machine that have Lem's plugin, by the names their sessions\n")
	w("  have: `claude-code`, `opencode`. Without it there is none, or the engine cannot say.\n")
	w("\n")
	w("An engine without this stream resets it `not_found` before any answer, so `{\"v\":1}` and an empty list\n")
	w("is a machine with no sessions, and a reset in place of `{\"v\":1}` one that cannot say. Title and folder\n")
	w("are untrusted text, and may tell what a conversation is about: they are in this stream alone, in no\n")
	w("log or file of the engine's and nothing the control plane is sent, and neither is which agents there\n")
	w("are. Nothing the agent asked or said is in it. A title is the one the agent's plugin last sent, kept\n")
	w("in memory only. Where Claude Code's sent none the engine reads it, only while a page reads this\n")
	w("stream, from a file that Claude Code has for each process of its own; it runs nothing for them.\n")
	w("\n")
	w("### Agent setup stream\n")
	w("\n")
	w("Adds Lem's plugin to one of the user's coding agents on this machine, or removes it: its files in\n")
	w("Lem's own folder, and what makes the agent load them. For Claude Code that is two entries in its\n")
	w("`settings.json`, for another agent one link among its plugins. For the owner's own permit to type in\n")
	w("the terminal only, and only where its SYN reply said `\"agent_setup\":true`; anyone else, and everyone\n")
	w("while the account has no agent view, is reset `not_found`. No `mode`.\n")
	w("\n")
	w("SYN `{\"type\":\"agent-setup\",\"resource\":<trm_ id>[,\"agent\"],\"do\"[,\"digest\"]}`, no other member, one ask\n")
	w("a stream. `agent` is `claude-code`, as it is without it, or `opencode`; another resets\n")
	w("`invalid_argument`, as `agent` itself does at an engine of before it:\n")
	w("\n")
	w("| `do` | `digest` | |\n")
	w("|---|---|---|\n")
	w("| `state` | none | what there is now |\n")
	w("| `plan-install`, `plan-remove` | none | the same, and exactly what would change; writes nothing |\n")
	w("| `install`, `remove` | the plan's | does what that plan said |\n")
	w("\n")
	w("The engine answers an empty SYN, a JSON document as DATs, and a FIN:\n")
	w("`{\"state\"[,\"why\"][,\"version\"][,\"claude\"][,\"agents\"][,\"plan\"][,\"error\"]}`. The document is untrusted text\n")
	w("to the page.\n")
	w("\n")
	w("- `state`, as it is after the ask: `no_claude`, `not_installed`, `installed`, `outdated` (the files\n")
	w("  are another engine's) or `broken`, with `why`: `settings` (they cannot be read, or name only half of\n")
	w("  it), `off` (switched off in Claude), `files` (not as Lem wrote them) or `record` (Lem does not know\n")
	w("  that it was agreed to). `version` is the agent's, when it can be told, and `claude` the same for\n")
	w("  Claude Code.\n")
	w("- Another agent's `state` is `no_agent` in place of `no_claude`, and its `why` is `folder` (its folder\n")
	w("  for plugins cannot be used), `old` (it is too old for the plugin, which does nothing), `files` or\n")
	w("  `record`; with `not_installed` it is the `error` that a `plan-install` would have.\n")
	w("- `agents`, with the answer to `state` for Claude Code: each agent found on the machine, as\n")
	w("  `{\"agent\",\"state\"[,\"why\"][,\"version\"]}`.\n")
	w("- `plan`: `{\"action\",\"settings\"[,\"target\"][,\"creates\"][,\"deletes\"],\"changes\",\"folder\",\"files\",\"digest\"}`.\n")
	w("  `settings` is the file and `target` where it leads when it is a link; `creates` and `deletes` say the\n")
	w("  file itself comes or goes. Each of `changes` is `{\"path\":[key,key][,\"old\"][,\"new\"]}`, an absent\n")
	w("  member an entry that is not there. `folder` is the plugin's, with `files`, each\n")
	w("  `{\"name\",\"size\",\"sha256\"}`, written whole or removed. Nothing else of the settings is told.\n")
	w("  Another agent's is `{\"action\"[,\"link\"],\"folder\",\"files\",\"digest\"}`: `link` is made, and leads to\n")
	w("  `folder`, or is removed; without it a removal leaves what stands there, as it is not Lem's.\n")
	w("- `error`, when the ask was refused: `changed` (this is not what was last shown on this connection, or\n")
	w("  no longer what would change: ask for the plan and show it again), `busy`, `no_claude`, `old_claude`, `not_installed`, `settings_invalid` (not plain\n")
	w("  JSON, comments among it), `settings_unsafe` (not a regular file of this user's alone, or not\n")
	w("  writable), `conflict` (an entry of another `lem`, or something else in the link's place, is there), or\n")
	w("  `failed`. Another agent has `no_agent` and `old_agent`, and `unsafe`: its program is where other\n")
	w("  users can write, or its folder for plugins is a link or not this user's.\n")
	w("\n")
	w("The digest covers the settings file's whole text and mode, the new text, and the plugin's files, or\n")
	w("the link, what stands in its place and the folders on the way to it, and the plugin's files:\n")
	w("when any of it is different at the `install` or `remove`, nothing is written. It is good for one\n")
	w("`install` or `remove`, whatever comes of it, on the connection that asked for the plan, and until\n")
	w("the engine is asked for another plan.\n")
	w("\n")
	w("The plugin connects to Lem on `session.start` in an interactive Claude Code terminal session.\n")
	w("If Claude Code was running during installation, exit it and run `claude --continue` in the same\n")
	w("terminal. Reloading plugins alone does not start a session. An OpenCode that is running takes up a\n")
	w("link that is made, changed or removed at once.\n")
	w("\n")
	w("`lem install` and `lem update` add the plugin to each agent on the machine that has none, by the same\n")
	w("plan, without this stream: running them is the yes, and they print what they changed. They do so\n")
	w("before the engine starts, and an install once the machine is enrolled.\n")
	w("\n")
	w("An engine that starts replaces the plugin's files with its own where they and the record of the yes\n")
	w("are still there and the plugin is on in Claude, or its link is there. It adds the plugin as well to an\n")
	w("agent that has none, such as one that came since or that only the new version knows, and says so in\n")
	w("its log. It does both beside its work, which waits for neither.\n")
	w("\n")
	w("None of them adds it where the user took the plugin out (here or with `lem plugin remove`), where it\n")
	w("was agreed to before, where Claude Code's version cannot be told, or once Lem was installed with\n")
	w("`--no-plugin`. `lem plugin add` adds it to one agent at the machine all the same.\n")
	w("\n")
	w("Two things the engine does not see, and `installed` is said all the same: settings an organization\n")
	w("manages for Claude Code, which can block the marketplace or the plugin; and a `CLAUDE_CONFIG_DIR` or\n")
	w("`OPENCODE_CONFIG_DIR` set only in the user's shell, where the agent reads another folder than the one\n")
	w("the engine changes.\n")
	w("\n")
	w("### Service stream\n")
	w("\n")
	w("One TCP connection to a service of this machine, for another machine of the owner's under its access\n")
	w("(control v17). SYN exactly `{\"type\":\"tcp\",\"resource\":<svc_ id>}`: with any other member, for another\n")
	w("service, or from anyone's browser, the owner's included, it is reset `not_found`. A service is named\n")
	w("and never addressed. The engine dials the loopback address and port the owner recorded, where the OS\n")
	w("user recorded with them listens at that moment. It answers `{}`, or resets the stream in fixed words:\n")
	w("`unavailable` where nothing listens, `foreign_listener` where another user does.\n")
	w("\n")
	w("- DATs each way are the bytes as they are, and where one ends says nothing. `MORE` is refused.\n")
	w("- A FIN ends one of the two ways: the engine shuts its side of the socket for writing at the asking\n")
	w("  machine's, and sends its own once the service has.\n")
	w("- A reset, or the end of the connection, before the asking machine's FIN cuts the socket off (RST), so\n")
	w("  that the service never takes a part for the whole. A socket that breaks is a reset, never a FIN.\n")
	w("- What waits for a service that does not read is bounded in bytes, however small the pieces: by the\n")
	w("  stream's window, and for a service by 8 MiB from one machine and by 16 MiB from all the machines\n")
	w("  connected to it together. Past either the stream is reset `busy`.\n")
	w("- The owner's machines together hold at most 128 streams on one machine, and 32 MiB of what waits,\n")
	w("  which neither the owner's browsers nor a guest's share. Past the 32 MiB a stream is reset `busy`\n")
	w("  once more than 64 KiB wait on it, so that all 128 come to 40 MiB at most.\n")
	w("- One machine holds at most 64 of those streams and 16 MiB of what waits, over all services, so that it\n")
	w("  does not keep the others out. Past either a stream is reset `busy`.\n")
	w("\n")
	w("### Open stream\n")
	w("\n")
	w("What the programs in a terminal want opened: a program runs Lem's helper with a web address, as it\n")
	w("would the system's opener, and the owner is asked in their browser. For the owner's own permit to\n")
	w("type in the terminal only, and only where its SYN reply said `\"open\":true`; anyone else, a guest who\n")
	w("may type included, is reset `not_found`. No `mode`. A connection has one: a second ends the first.\n")
	w("\n")
	w("SYN `{\"type\":\"open\",\"resource\":<trm_ id>,\"v\":1}`, no other member. The engine answers `{\"v\":1}`; the\n")
	w("DATs each way are then one run of bytes, JSON objects each on a line of its own, and a DAT may end\n")
	w("anywhere in one.\n")
	w("\n")
	w("| Direction | Line | |\n")
	w("|---|---|---|\n")
	w("| engine→frame | `{\"id\",\"url\"}` | an ask: `id` is 32 hexadecimal digits, `url` the address as the program gave it; with `url` empty, ask `id` is withdrawn, and its question goes |\n")
	w("| engine→frame | `{\"id\",\"returned\"}` | what became of the page's `return`: `true`, the program took it |\n")
	w("| frame→engine | `{\"id\",\"state\"}` | `shown`, the question is there; `refused`, it will not be; `closed`, it is gone, whatever came of it |\n")
	w("| frame→engine | `{\"id\",\"return\"}` | the address the sign-in of ask `id` ended on |\n")
	w("\n")
	w("- A line of the frame's is at most %d bytes, its end included. One that is neither of these resets\n", MaxOpenLine)
	w("  `invalid_argument`, and one about an ask that is over is ignored.\n")
	w("- The address is http or https with no user name or password and no control character, and with a host\n")
	w("  as a browser writes it itself but for capitals: a name in ASCII with no dot at its end, an IPv4\n")
	w("  address in four decimal parts or an IPv6 address in its short form. So of the machine's own the page\n")
	w("  is left `localhost`, names under it, `127.0.0.0/8`, `0.0.0.0` and `[::1]` to tell from others. At most\n")
	w("  %s; frame and dashboard check it again. Vectors: `protocol/vectors/wire/open-ask.json`. One that\n", size(MaxOpenAddress))
	w("  carries a loopback address to return to in its query or fragment is not asked about, but for a\n")
	w("  sign-in as below.\n")
	w("- A sign-in that returns to the machine: an https address with one `redirect_uri` that is http, at\n")
	w("  `localhost`, `127.0.0.1` or `[::1]` with a port, and has no query. It is asked about only while that\n")
	w("  port is the helper's own process's or one's above it in the terminal, by the kernel's word. The\n")
	w("  person's browser ends on an address that is nothing on their device; they paste it into the\n")
	w("  question, and the page sends it as `return`. It is taken when it is the `redirect_uri`, as a browser\n")
	w("  writes it, so without port 80, with nothing but a query added. The engine then makes one GET of it,\n")
	w("  on the machine, to the same process at the same port, follows nothing, and says only whether the\n")
	w("  answer's status was below 400. Once an ask, and within the ask's ten minutes. Such an ask outlives\n")
	w("  its stream: on a new one of that terminal the page may still send its `return`, or `closed`, until\n")
	w("  those are over or another ask takes its place.\n")
	w("- The terminal is the one the helper, or else the nearest process above it, runs in, by the kernel's\n")
	w("  word and the terminal service's. Nothing a program prints makes an ask.\n")
	w("- One page is asked: the one, of the owner's attached to type, that was typed in last. When that page\n")
	w("  has no such stream, none is. Nor is one while a guest who may type is attached, and shortly after.\n")
	w("- The helper ends with 0 once the page says `shown`, and with 127, by which a program knows that there\n")
	w("  is no opener, when there is no page to ask, on `refused`, and after %d seconds without an answer. An\n", OpenWaitSecs)
	w("  ask that no helper waits for any more and that has no answer is withdrawn. A page that knows nothing\n")
	w("  of that refuses it like any address that is none, which is ignored.\n")
	w("- A terminal has one ask open at a time, until `closed`, the stream's end or ten minutes: the same\n")
	w("  address again in that page counts as shown, and any other ask is refused. A terminal's asks are at\n")
	w("  most three at once and then one every 20 seconds, the machine's ten in ten minutes.\n")
	w("- Either address may hold a secret: it is in this stream alone, in no log or file of the engine's and\n")
	w("  nothing the control plane is sent.\n")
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
	w("**The `t` host** reads and sets no cookie; the shell keeps `run` in one of its own. A top-level `GET` or `HEAD` navigation (`Sec-Fetch-Dest:\n")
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
	w("**The run.** The key is in the browser's storage and outlasts the browser closing, which the session\n")
	w("cookie of a short session does not. So the shell draws `run`, 16 random bytes, once in a run of the\n")
	w("browser, keeps it in a cookie of its own without an end, and sends it with the exchange, every signed\n")
	w("request and `tab.auth`. The CP keeps the exchange's, hashed, and while the session is a short one\n")
	w("answers any other, or none, as a tab session that is `signed_out`. In a long session it does not look.\n\n")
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
	{Code: CloseProtocol, Meaning: "Protocol: oversize, malformed, unknown type or member, other `v`, or over 1,200 messages a minute besides those that the `connection.request`s and `connection.restart`s sent to the engine call for, of at most 1,024 bytes each"},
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
	VersionSharing:      "sharing between Lem users",
	VersionDiscovery:    "app discovery",
	VersionAppSharing:   "sharing apps",
	VersionRestart:      "the ICE restart",
	VersionUpdate:       "updating the engine from the dashboard",
	VersionAgentView:    "the agent view",
	VersionSealed:       "sealed operations: the control plane relays operations it holds no key to, answered under the machine's signature",
	VersionLock:         "Lock: what a browser shows a machine that asks for a pass, why it was refused, and the machine's lock",
	VersionNames:        "sealed names: a terminal's and an app's name, as the machine sealed it",
	VersionLockNames:    "the names of a lock's passkeys: a browser asks for the key that opens them, as the machine sealed it",
	VersionTerminals:    "restarting terminals left running from an older release, and what they lack",
	VersionSessionsList: "a permit for the machine's list of agent sessions and nothing else",
	VersionLockCopy:     "the control plane's copy of a lock's signed Changes",
	VersionMachines:     "one machine reaching a service of another",
}

// What a version brings that no message shows: a permit the engine admits from then on.
var versionPermits = map[int]string{
	VersionSessionsList: "a connection permit with act `" + string(protocol.ActSessionsList) + "`",
	VersionMachines:     "a connection permit with act `" + string(protocol.ActServiceConnect) + "`",
}

// Everything the schema marks "since", by version, so the table cannot omit or invent one.
func sinceItems(s *Schema) map[int][]string {
	out := map[int][]string{}
	add := func(v int, what string) {
		if !slices.Contains(out[v], what) {
			out[v] = append(out[v], what)
		}
	}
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
