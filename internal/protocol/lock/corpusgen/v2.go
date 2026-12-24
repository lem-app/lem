// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"strings"
)

const (
	usb      = 1
	hybrid   = 16
	internal = 32
)

var (
	namesKey      = stream("names key", 32)
	otherNamesKey = stream("another names key", 32)
)

func namesKeyID(lockID string, key []byte) string {
	return b64(hash(cat(tag("lem-lock-names-key-id-v1"), unb64(lockID), key)))
}

func (p passkey) sealed(lockID string, key, nonce []byte, name string) string {
	padded := make([]byte, 64)
	copy(padded, name)
	return p.sealedBytes(lockID, key, nonce, padded)
}

func (p passkey) sealedBytes(lockID string, key, nonce, padded []byte) string {
	data := cat(tag("lem-lock-passkey-label-v1"), unb64(lockID), lp(unb64(p.ID)), u32(uint32(p.Alg)), lp(unb64(p.Key)))
	g := must(cipher.NewGCM(must(aes.NewCipher(key))))
	return b64(g.Seal(nonce, nonce, padded, data))
}

func (p passkey) called(name string, transports byte) passkey {
	p.SealedName, p.Transports = p.sealed(lockID, namesKey, stream("nonce of "+name, 12), name), transports
	return p
}

// Appended to what the first version has, which stays byte for byte as it was: locks made then are
// read for good.
func secondVersion(c *corpus) {
	phone, laptop, windows := es256("phone"), es256("laptop"), authenticator{id: stream("windows id", 32), alg: -257, key: rsaKey("windows", 2048)}
	keyID := namesKeyID(lockID, namesKey)
	v1 := trust{LockID: lockID, AccountID: account, Seq: 1, Epoch: lockID, Prev: none, Locked: true, RPID: rpID,
		Origins: []string{origin, "https://lem.example:8443"}, Passkeys: []passkey{phone.entry(), windows.entry()}}
	named := v1
	named.NamesKey = keyID
	named.Passkeys = []passkey{phone.entry().called("Apple Passwords", hybrid|internal), windows.entry()}
	c.States["named"] = b64(named.state())
	pass := passFields{LockID: lockID, AccountID: account, BrowserKey: b64(point(p256Key("browser"))), IssuedAt: now - day, NotAfter: now + 29*day, Epoch: lockID}

	type both struct {
		trust
		Pass passFields `json:"pass"`
	}
	statement := func(id, kind, want string, fields any, enc []byte) {
		c.Statements = append(c.Statements, statementCase{ID: id, Kind: kind, Want: want, Fields: fields, Encoding: b64(enc), Challenge: b64(hash(enc))})
	}
	first := func(id, want string, bend func(*trust)) {
		f := both{named, pass}
		f.Passkeys = append([]passkey(nil), f.Passkeys...)
		if bend != nil {
			bend(&f.trust)
		}
		statement(id, "first", want, f, f.first(f.Pass))
	}
	change := func(id, want string, bend func(*trust)) {
		f := named.next(bend)
		statement(id, "change", want, f, f.change())
	}
	first("named-first", "", nil)
	first("named-first-names-key-zero", "names-key", func(f *trust) { f.NamesKey = none })
	change("named-change", "", nil)
	change("named-change-names-key-zero", "names-key", func(f *trust) { f.NamesKey = none })
	change("named-change-no-name-has-a-key-still", "", func(f *trust) { f.Passkeys[0].SealedName = "" })
	for _, n := range []struct {
		id   string
		size int
	}{{"one-byte", 1}, {"a-byte-short", 91}, {"a-byte-over", 93}} {
		change("named-change-name-"+n.id, "passkeys", func(f *trust) { f.Passkeys[0].SealedName = b64(stream("sealed", n.size)) })
	}
	change("named-change-every-transport", "", func(f *trust) { f.Passkeys[0].Transports = 63 })
	change("named-change-transport-seventh-bit", "passkeys", func(f *trust) { f.Passkeys[0].Transports = 64 })
	change("named-change-transport-eighth-bit", "passkeys", func(f *trust) { f.Passkeys[0].Transports = 128 })
	next := named.next(nil)
	statement("named-change-with-pass", "change-with-pass", "", both{next, pass}, changeWithPass(next, pass))
	statement("named-state", "state", "", named, named.state())
	c.Statements[len(c.Statements)-1].Head = named.head()

	signed := func(id, want, state string, a attempt, after trust) {
		sc := signedCase{ID: "named-" + id, Do: "change", State: state, Signed: b64(a.signed()), Want: want}
		if want == "" {
			sc.After = b64(after.state())
		}
		c.Cases = append(c.Cases, sc)
	}
	judge := func(state string, from trust) func(id, want string, by authenticator, bend func(*trust)) {
		return func(id, want string, by authenticator, bend func(*trust)) {
			f := from.next(bend)
			signed(id, want, state, newAttempt(by, f.change()), f)
		}
	}
	rename := func(f *trust) { f.Passkeys[0] = f.Passkeys[0].called("Work phone", f.Passkeys[0].Transports) }
	on := judge("named", named)
	on("rename", "", phone, rename)
	on("rename-another", "", phone, func(f *trust) { f.Passkeys[1] = f.Passkeys[1].called("Windows PC", 0) })
	on("rename-with-another-epoch", "", phone, func(f *trust) { rename(f); f.Epoch = epoch("next") })
	on("rename-by-a-stranger", "not-signed", laptop, rename)
	on("add-with-a-name", "", phone, func(f *trust) { f.Passkeys = append(f.Passkeys, laptop.entry().called("Mac · Brave", internal)) })
	on("remove", "", phone, func(f *trust) { f.Passkeys, f.Epoch = f.Passkeys[:1], epoch("next") })
	on("lock-off", "", phone, func(f *trust) { f.Locked = false })
	unverified := newAttempt(phone, named.next(rename).change())
	unverified.flags &^= uv
	signed("rename-user-verified-clear", "user-verified", "named", unverified, named)

	on("back-to-the-first-version", "kind", phone, func(f *trust) {
		f.NamesKey = ""
		f.Passkeys[0].SealedName, f.Passkeys[0].Transports = "", 0
	})
	// Names begun again under another key, once nobody has the first.
	anew := func(names ...func(passkey) passkey) func(*trust) {
		return func(f *trust) {
			f.NamesKey = namesKeyID(lockID, otherNamesKey)
			for i, name := range names {
				f.Passkeys[i] = name(f.Passkeys[i])
			}
		}
	}
	nameless := func(p passkey) passkey { p.SealedName = ""; return p }
	fresh := func(name string) func(passkey) passkey {
		return func(p passkey) passkey {
			p.SealedName = p.sealed(lockID, otherNamesKey, stream("nonce under another key of "+name, 12), name)
			return p
		}
	}
	kept := func(p passkey) passkey { return p }
	on("another-names-key-and-no-name", "", phone, anew(nameless))
	on("another-names-key-and-new-names", "", phone, anew(fresh("Apple Passwords"), fresh("Windows PC")))
	on("another-names-key-and-an-old-name", "names-key", phone, anew(kept))
	on("another-names-key-and-one-old-name-of-two", "names-key", phone, anew(kept, fresh("Windows PC")))
	on("almost-the-names-key", "names-key", phone, func(f *trust) { f.NamesKey = almost(f.NamesKey) })
	// No machine can tell that this one opens nowhere.
	on("another-names-key-and-a-name-under-the-first", "", phone, func(f *trust) { anew()(f); rename(f) })
	begun := named.next(anew(nameless))
	signed("another-names-key-in-a-state", "kind", "named", newAttempt(phone, begun.state()), begun)
	labels := func(prefix string, on func(id, want string, by authenticator, bend func(*trust)), second func(*trust)) {
		for _, l := range []struct {
			id   string
			bend func(*passkey)
		}{
			{"date", func(p *passkey) { p.AddedAt++ }},
			{"maker", func(p *passkey) { p.AAGUID = noAAGUID }},
			{"syncing", func(p *passkey) { p.Syncable = !p.Syncable }},
		} {
			on(prefix+"alter-"+l.id, "labels", phone, func(f *trust) { second(f); l.bend(&f.Passkeys[1]) })
		}
	}
	labels("", on, func(*trust) {})

	// A lock made before there were names.
	c.States["unnamed"] = b64(v1.state())
	old := judge("unnamed", v1)
	second := func(f *trust) { f.NamesKey = keyID }
	old("first-rename", "", phone, func(f *trust) { second(f); rename(f) })
	old("first-add", "", phone, func(f *trust) {
		second(f)
		f.Passkeys = append(f.Passkeys, laptop.entry().called("Mac · Brave", internal))
	})
	labels("first-", old, second)

	// A passkey that was removed, and one of another lock.
	added := named.next(func(f *trust) { f.Passkeys = append(f.Passkeys, laptop.entry()) })
	removed := added.next(func(f *trust) { f.Passkeys, f.Epoch = f.Passkeys[:2], epoch("removed") })
	c.States["named-and-one-removed"] = b64(removed.state())
	judge("named-and-one-removed", removed)("rename-by-one-removed", "not-signed", laptop, rename)

	full := named
	full.Seq, full.Epoch, full.Prev = fullSeq, epoch("full"), b64(stream("head before full", 32))
	c.States["named-full"] = b64(full.state())
	atEnd := judge("named-full", full)
	atEnd("full-rename", "chain-full", phone, rename)
	atEnd("full-rename-with-another-epoch", "chain-full", phone, func(f *trust) { rename(f); f.Epoch = epoch("next") })
	atEnd("full-other-transports-with-another-epoch", "chain-full", phone, func(f *trust) { f.Passkeys[0].Transports = usb; f.Epoch = epoch("next") })
	atEnd("full-another-names-key-with-another-epoch", "chain-full", phone, func(f *trust) { anew(nameless)(f); f.Epoch = epoch("next") })
	atEnd("full-remove", "", phone, func(f *trust) { f.Passkeys, f.Epoch = f.Passkeys[:1], epoch("next") })
	atEnd("full-lock-off", "", phone, func(f *trust) { f.Locked = false })
	oldFull := full
	oldFull.NamesKey, oldFull.Passkeys = "", v1.Passkeys
	c.States["unnamed-full"] = b64(oldFull.state())
	judge("unnamed-full", oldFull)("full-first-names-key-with-another-epoch", "chain-full", phone, func(f *trust) { second(f); f.Epoch = epoch("next") })

	// A chain that begins without names, gets them, and goes on.
	sign := func(by authenticator, t trust) string { return b64(newAttempt(by, t.change()).signed()) }
	two := v1.next(func(f *trust) { second(f); rename(f) })
	three := two.next(func(f *trust) { f.Passkeys = append(f.Passkeys, laptop.entry().called("Mac · Brave", internal)) })
	run := func(id, want string, end trust, changes ...string) {
		r := runCase{ID: "run-named-" + id, State: "unnamed", Changes: changes, Head: end.head(), Want: want}
		if want == "" {
			r.After = b64(end.state())
		}
		c.Runs = append(c.Runs, r)
	}
	run("from-the-first-version", "", three, sign(phone, two), sign(windows, three))
	back := two.next(func(f *trust) {
		f.NamesKey = ""
		f.Passkeys = append([]passkey(nil), v1.Passkeys...)
	})
	run("and-back", "kind", back, sign(phone, two), sign(phone, back))
	start := func(id string, first []byte, end trust, changes ...string) {
		c.Files = append(c.Files, fileCase{ID: "start-named-" + id, Do: "start", Input: b64(newAttempt(phone, first).signed()), LockID: lockID,
			Genesis: b64(genesis(genesisKey, first)), Changes: changes, Head: end.head(), After: b64(end.state())})
	}
	start("now", named.first(pass), named)
	start("later", v1.first(pass), three, sign(phone, two), sign(windows, three))
	c.Files = append(c.Files, fileCase{ID: "named-state", Do: "state", Input: b64(named.state()), After: b64(named.state())})
	// With no name in it either, it is not one of the first version written another way.
	bare := v1
	bare.NamesKey = none
	c.Files = append(c.Files, fileCase{ID: "named-state-names-key-zero", Do: "state", Input: b64(bare.state()), Want: "names-key"})
	c.Cases = append(c.Cases, signedCase{ID: "named-pass-signed-with-the-first-state", Do: "pass", State: "named", Now: now, Signed: b64(newAttempt(phone, named.first(pass)).signed())})
}

type namesKeyCase struct {
	LockID string `json:"lock_id"`
	Key    string `json:"key"`
	ID     string `json:"id"`
}

type sealedCase struct {
	ID         string `json:"id"`
	Credential string `json:"credential_id"`
	Alg        int32  `json:"algorithm"`
	Key        string `json:"public_key"`
	Sealed     string `json:"sealed_name"`
	// Empty where nothing may be shown.
	Name string `json:"name"`
}

type labelCase struct {
	ID   string `json:"id"`
	Name string `json:"name"`
	Good bool   `json:"good"`
}

func (n *names) secondVersion() {
	n.NamesKey = namesKeyCase{LockID: lockID, Key: b64(namesKey), ID: namesKeyID(lockID, namesKey)}
	phone, laptop := es256("phone").entry(), es256("laptop").entry()
	nonce := stream("nonce", 12)
	add := func(id, name string, beside passkey, sealed string) {
		n.Sealed = append(n.Sealed, sealedCase{ID: id, Credential: beside.ID, Alg: beside.Alg, Key: beside.Key, Sealed: sealed, Name: name})
	}
	of := func(name string) string { return phone.sealed(lockID, namesKey, nonce, name) }
	add("a-name", "Mac · Brave", phone, of("Mac · Brave"))
	add("longest", strings.Repeat("a", 64), phone, of(strings.Repeat("a", 64)))
	add("no-name", "", phone, "")
	add("beside-another-passkey", "", laptop, of("Mac · Brave"))
	otherKey := phone
	otherKey.Key = laptop.Key
	add("beside-another-key", "", otherKey, of("Mac · Brave"))
	add("of-another-lock", "", phone, phone.sealed(otherLockID, namesKey, nonce, "Mac · Brave"))
	add("under-another-names-key", "", phone, phone.sealed(lockID, otherNamesKey, nonce, "Mac · Brave"))
	add("empty", "", phone, of(""))
	add("text-after-the-end", "", phone, of("Mac\x00Brave"))
	add("not-utf8", "", phone, of("Mac\xff"))
	add("direction", "", phone, of("Mac\u202eevarB"))
	add("shows-nothing", "", phone, of("\u3164"))

	label := func(id, name string, good bool) { n.Labels = append(n.Labels, labelCase{id, name, good}) }
	label("plain", "Apple Passwords 2", true)
	label("dot", "Mac · Brave", true)
	label("emoji", "Phone \u2764\ufe0f", true)
	label("decomposed", "Cafe\u0301", true)
	label("64-bytes", strings.Repeat("a", 64), true)
	label("65-bytes", strings.Repeat("a", 65), false)
	label("64-letters-of-two-bytes", strings.Repeat("é", 64), false)
	label("empty", "", false)
	label("hash", "Mac #2", false)
	label("nul", "Mac\x00", false)
	label("newline", "Mac\nBrave", false)
	label("delete", "Mac\x7f", false)
	label("direction", "Mac\u202eevarB", false)
	label("zero-width", "Mac\u200b", false)
	label("space-first", " Mac", false)
	label("space-last", "Mac ", false)
	label("space-twice", "Mac  Brave", false)
	label("space-no-break-last", "Mac\u00a0", false)
	label("space-ideographic-after-space", "Mac \u3000Brave", false)
	for _, s := range []struct{ id, name string }{
		{"space", " "}, {"hangul-filler", "\u3164"}, {"braille-blank", "\u2800"}, {"grapheme-joiner", "\u034f"},
		{"symmetric-swapping", "\u206a"}, {"variation-selector", "\ufe0f"}, {"variation-selector-17", "\U000e0100"},
		{"half-width-filler", "\uffa0"}, {"several", "\u3164\u2800"},
	} {
		label("only-"+s.id, s.name, false)
	}
}

// The names key as a machine puts it in a report.
type namesWrap struct {
	Secret  string `json:"operation_secret"`
	Epoch   uint32 `json:"epoch"`
	LockID  string `json:"lock_id"`
	Wrapped string `json:"wrapped"`
	Key     string `json:"names_key"`
}

func wrapNames(at machine) namesWrap {
	w := namesWrap{Secret: b64(stream("operation secret", 32)), Epoch: 3, LockID: lockID, Key: b64(namesKey)}
	info := cat(tag("lem-lock-names-wrap-v1"), lp([]byte(at.CPOrigin)), lp([]byte(at.MachineID)), u32(at.KeyVersion), u32(w.Epoch))
	key := must(hkdf.Key(sha256.New, unb64(w.Secret), nil, string(info), 32))
	nonce := stream("wrap nonce", 12)
	w.Wrapped = b64(must(cipher.NewGCM(must(aes.NewCipher(key)))).Seal(nonce, nonce, namesKey, unb64(lockID)))
	return w
}
