// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"strings"
)

// Sealed names, the account key wrapped for each machine, and the two documents, from the standard
// library alone: internal/protocol and the dashboard must each reproduce every value byte for
// byte, and open or refuse every case as it says.

type namesFile struct {
	Comment  string          `json:"$comment"`
	CPOrigin string          `json:"cp_origin"`
	Account  string          `json:"account"`
	Machines []namesMachine  `json:"machines"`
	Names    []sealedName    `json:"names"`
	NamesNo  []sealedNameNo  `json:"names_refused"`
	Key      namesKey        `json:"account_key"`
	Wraps    namesWraps      `json:"wraps"`
	WrapsNo  []namesWrapsNo  `json:"wraps_refused"`
	Docs     []namesDoc      `json:"documents"`
	DocsNo   []namesDocNo    `json:"documents_refused"`
	Race     namesRace       `json:"two_first_browsers"`
	Rotated  namesOneAccount `json:"rotated"`
}

type namesMachine struct {
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	KM         string `json:"km_hex"`
	NameInfo   string `json:"name_key_info_hex"`
	NameKey    string `json:"name_key_hex"`

	km, nameKey []byte
}

type sealedName struct {
	ID       string `json:"id"`
	Machine  int    `json:"machine"`
	Kind     string `json:"kind"`
	Resource string `json:"resource"`
	Name     string `json:"name"`
	Nonce    string `json:"nonce_hex"`
	Sealed   string `json:"sealed_b64"`
}

type sealedNameNo struct {
	ID   string `json:"id"`
	Note string `json:"note"`
	// The reader's own idea of whose name it is; sealed under names' machine 0 key.
	Account    string `json:"account"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	Kind       string `json:"kind"`
	Resource   string `json:"resource"`
	Sealed     string `json:"sealed_b64"`
}

type namesKey struct {
	A          string `json:"a_hex"`
	Generation uint32 `json:"generation"`
	ID         string `json:"id_hex"`
}

type namesWraps struct {
	Nonces []string `json:"nonces_hex"`
	Wraps  string   `json:"wraps_b64"`
}

type namesWrapsNo struct {
	ID   string `json:"id"`
	Note string `json:"note"`
	// The account and machine that try to open them, the machine with its own secret.
	Account    string `json:"account"`
	Machine    int    `json:"machine"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	Wraps      string `json:"wraps_b64"`
}

type namesEntry struct {
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	NameKey    string `json:"name_key_hex"`
	Pub        string `json:"pub_hex"`
	Name       string `json:"name"`
}

type namesDoc struct {
	ID      string `json:"id"`
	Doc     string `json:"doc"`
	Version uint32 `json:"version"`
	// names: its machines; workspace: its JSON.
	Machines  []namesEntry `json:"machines,omitempty"`
	Workspace string       `json:"workspace,omitempty"`
	Plain     string       `json:"plaintext_hex"`
	Nonce     string       `json:"nonce_hex"`
	Blob      string       `json:"blob_b64"`
}

type namesDocNo struct {
	ID      string `json:"id"`
	Note    string `json:"note"`
	Account string `json:"account"`
	Doc     string `json:"doc"`
	// What the reader has seen: 0 and nothing before the first.
	SeenVersion uint32 `json:"seen_version"`
	SeenSum     string `json:"seen_sum_hex"`
	Blob        string `json:"blob_b64"`
}

// What the control plane holds of one account key: its wraps and its `names` at one version.
type namesOneAccount struct {
	Note       string `json:"note"`
	A          string `json:"a_hex"`
	Generation uint32 `json:"generation"`
	Wraps      string `json:"wraps_b64"`
	Names      string `json:"names_b64"`
}

type namesRace struct {
	Note   string          `json:"note"`
	Winner namesOneAccount `json:"winner"`
	Loser  namesOneAccount `json:"loser"`
}

type namesAccount struct {
	account    string
	generation uint32
	a          []byte
}

func hk(secret, info []byte, n int) []byte {
	k, err := hkdf.Key(sha256.New, secret, nil, string(info), n)
	if err != nil {
		panic(err)
	}
	return k
}

func u16(n int) []byte { return binary.BigEndian.AppendUint16(nil, uint16(n)) }

func gcmSeal(key, nonce, plain, ad []byte) []byte {
	a, err := gcmOf(key)
	if err != nil {
		panic(err)
	}
	return a.Seal(cat(nonce), nonce, plain, ad)
}

func namesNonce(label string) []byte { return seedOf("lem test vectors: names nonce " + label)[:12] }

func zeros(b []byte, n int) []byte { return append(cat(b), make([]byte, n-len(b))...) }

func (k namesAccount) scope() []byte { return cat(str16(cpOrigin), str16(k.account)) }

func (k namesAccount) id() []byte {
	return hk(k.a, cat(dTag("lem-account-id-v1"), k.scope(), u32(k.generation)), 16)
}

func (m namesMachine) ref() []byte {
	return cat(str16(m.MachineID), u32(m.KeyVersion), u32(m.Epoch))
}

func (k namesAccount) wrapID(m namesMachine, id, nonce []byte) []byte {
	wk := hk(m.km, cat(dTag("lem-account-wrap-v1"), str16(cpOrigin), m.ref()), 32)
	ad := cat(dTag("lem-sealed-wrap-v1"), k.scope(), u32(k.generation), id, []byte{1}, m.ref())
	return cat([]byte{1}, m.ref(), gcmSeal(wk, nonce, k.a, ad))
}

func (k namesAccount) head(count int) []byte { return cat(u32(k.generation), k.id(), u16(count)) }

func (k namesAccount) wraps(label string, ms ...namesMachine) []byte {
	b := k.head(len(ms))
	for _, m := range ms {
		b = append(b, k.wrapID(m, k.id(), namesNonce(label+m.MachineID))...)
	}
	return b
}

// The padded bytes are the caller's, so a case can hold what no writer makes.
func (k namesAccount) blobOf(doc string, version uint32, nonce, padded []byte) []byte {
	dk := hk(k.a, cat(dTag("lem-account-doc-v1"), k.scope(), u32(k.generation), str16(doc)), 32)
	ad := cat(dTag("lem-sealed-doc-v1"), k.scope(), str16(doc), k.id(), u32(version))
	return cat(k.id(), u32(version), gcmSeal(dk, nonce, padded, ad))
}

func (k namesAccount) blob(doc string, version uint32, nonce, plain []byte) []byte {
	size := 4096
	for size < len(plain)+4+48 {
		size *= 2
	}
	return k.blobOf(doc, version, nonce, zeros(cat(u32(uint32(len(plain))), plain), size-48))
}

func (e namesEntry) bytes() []byte {
	return cat(str16(e.MachineID), u32(e.KeyVersion), u32(e.Epoch), mustHex(e.NameKey), mustHex(e.Pub), u16(len(e.Name)), []byte(e.Name))
}

func namesPlain(es ...namesEntry) []byte {
	b := u16(len(es))
	for _, e := range es {
		b = append(b, e.bytes()...)
	}
	return b
}

func namesVectors() (*namesFile, error) {
	machine := func(id string, kv, epoch uint32, seed string) namesMachine {
		m := namesMachine{MachineID: id, KeyVersion: kv, Epoch: epoch, km: seedOf("lem test vectors: names " + seed)}
		info := cat(dTag("lem-names-v1"), str16(cpOrigin), m.ref())
		m.nameKey = hk(m.km, info, 32)
		m.KM, m.NameInfo, m.NameKey = hx(m.km), hx(info), hx(m.nameKey)
		return m
	}
	m0, m1 := machine(machineID, 1, 3, "machine 0"), machine(otherMach, 2, 1, "machine 1")
	k := namesAccount{account: userID, generation: 1, a: seedOf("lem test vectors: account key")}
	f := &namesFile{
		Comment: "str16 is u16 length ‖ ASCII; a domain is its text ‖ 0x00; scope = str16 cp_origin ‖ str16 account; ref = str16 machine_id ‖ u32 key_version ‖ u32 epoch. Every key is HKDF-SHA-256 with no salt; every sealed value is nonce ‖ AES-256-GCM. " +
			"name key = HKDF(km, \"lem-names-v1\" ‖ str16 cp_origin ‖ ref); a name = its UTF-8 and zeros to 64 bytes, associated data \"lem-sealed-name-v1\" ‖ scope ‖ ref ‖ str16 kind ‖ str16 resource. " +
			"account key id = HKDF(A, \"lem-account-id-v1\" ‖ scope ‖ u32 generation, 16). wraps = u32 generation ‖ id ‖ u16 count ‖ per machine, by id: 0x01 ‖ ref ‖ A sealed under HKDF(km, \"lem-account-wrap-v1\" ‖ str16 cp_origin ‖ ref), associated data \"lem-sealed-wrap-v1\" ‖ scope ‖ u32 generation ‖ id ‖ 0x01 ‖ ref. " +
			"document = id ‖ u32 version ‖ (u32 length ‖ plaintext ‖ zeros) sealed under HKDF(A, \"lem-account-doc-v1\" ‖ scope ‖ u32 generation ‖ str16 doc), associated data \"lem-sealed-doc-v1\" ‖ scope ‖ str16 doc ‖ id ‖ u32 version; its whole length is the least of 4096, 8192 … 131072 that holds it. " +
			"names plaintext = u16 count ‖ per machine, by id: ref ‖ name key[32] ‖ public key[32] ‖ u16 length ‖ name; epoch 0 and a zero name key until the key is known.",
		CPOrigin: cpOrigin, Account: userID, Machines: []namesMachine{m0, m1},
	}

	nameAD := func(account string, m namesMachine, kind, res string) []byte {
		return cat(dTag("lem-sealed-name-v1"), str16(cpOrigin), str16(account), m.ref(), str16(kind), str16(res))
	}
	for _, c := range []struct {
		id        string
		machine   int
		kind, res string
		name      string
	}{
		{"terminal", 0, "terminal", termID, "payroll"},
		{"app", 0, "app", appID, "Büro 日本 🚀"},
		{"host", 0, "host", machineID, "build-box"},
		{"one-byte", 1, "terminal", termID, "a"},
		{"longest", 1, "app", appID, strings.Repeat("é", 32)},
	} {
		m := f.Machines[c.machine]
		nonce := namesNonce(c.id)
		f.Names = append(f.Names, sealedName{ID: c.id, Machine: c.machine, Kind: c.kind, Resource: c.res, Name: c.name, Nonce: hx(nonce),
			Sealed: b64(gcmSeal(m.nameKey, nonce, zeros([]byte(c.name), 64), nameAD(userID, m, c.kind, c.res)))})
	}
	good := f.Names[0].Sealed
	noName := func(id, note, sealed string, change func(*sealedNameNo)) {
		c := sealedNameNo{ID: id, Note: note, Account: userID, MachineID: m0.MachineID, KeyVersion: m0.KeyVersion, Epoch: m0.Epoch,
			Kind: "terminal", Resource: termID, Sealed: sealed}
		if change != nil {
			change(&c)
		}
		f.NamesNo = append(f.NamesNo, c)
	}
	badText := func(id, note string, plain []byte) {
		noName(id, note, b64(gcmSeal(m0.nameKey, namesNonce(id), plain, nameAD(userID, m0, "terminal", termID))), nil)
	}
	raw := gcmSeal(m0.nameKey, namesNonce("terminal"), zeros([]byte("payroll"), 64), nameAD(userID, m0, "terminal", termID))
	flipped := cat(raw)
	flipped[40] ^= 1
	noName("other-account", "a name of another account", good, func(c *sealedNameNo) { c.Account = otherUser })
	noName("other-machine", "a name of another machine", good, func(c *sealedNameNo) { c.MachineID = otherMach })
	noName("other-key-version", "a name under an earlier machine key", good, func(c *sealedNameNo) { c.KeyVersion++ })
	noName("other-epoch", "a name under an earlier secret", good, func(c *sealedNameNo) { c.Epoch++ })
	noName("other-kind", "a terminal's name shown as an app's", good, func(c *sealedNameNo) { c.Kind = "app" })
	noName("other-resource", "one terminal's name shown as another's", good, func(c *sealedNameNo) { c.Resource = missingTrm })
	noName("unknown-kind", "no such kind", good, func(c *sealedNameNo) { c.Kind = "machine" })
	noName("bit", "a changed byte", b64(flipped), nil)
	noName("truncated", "a byte short", b64(raw[:len(raw)-1]), nil)
	noName("extended", "a byte more", b64(cat(raw, []byte{0})), nil)
	noName("newline", "not strict base64url", good[:20]+"\n"+good[20:], nil)
	badText("short-padding", "a name padded to 32 bytes", zeros([]byte("payroll"), 32))
	badText("empty", "no name at all", make([]byte, 64))
	badText("bidi", "a right-to-left override", zeros([]byte("gpj.\u202eexe"), 64))
	badText("zero-width", "a zero-width space", zeros([]byte("pay\u200broll"), 64))
	badText("byte-order-mark", "a mark some decoders drop in silence", zeros([]byte("\ufeffpayroll"), 64))
	badText("control", "an escape character", zeros([]byte("pay\x1b[2Jroll"), 64))
	badText("nul-inside", "bytes after the name's end", zeros([]byte("pay\x00roll"), 64))
	badText("not-utf8", "not UTF-8", zeros([]byte("pay\xff"), 64))

	f.Key = namesKey{A: hx(k.a), Generation: k.generation, ID: hx(k.id())}
	wraps := k.wraps("wrap ", m0, m1)
	f.Wraps = namesWraps{Nonces: []string{hx(namesNonce("wrap " + m0.MachineID)), hx(namesNonce("wrap " + m1.MachineID))}, Wraps: b64(wraps)}
	noWrap := func(id, note string, b []byte, change func(*namesWrapsNo)) {
		c := namesWrapsNo{ID: id, Note: note, Account: userID, KeyVersion: m0.KeyVersion, Epoch: m0.Epoch, Wraps: b64(b)}
		if change != nil {
			change(&c)
		}
		f.WrapsNo = append(f.WrapsNo, c)
	}
	w0, w1 := k.wrapID(m0, k.id(), namesNonce("wrap "+m0.MachineID)), k.wrapID(m1, k.id(), namesNonce("wrap "+m1.MachineID))
	otherKind := cat(w0)
	otherKind[0] = 2
	moved := cat([]byte{1}, m0.ref(), w1[1+len(m1.ref()):])
	higher := cat(wraps)
	higher[3]++
	otherID := cat(wraps)
	otherID[10] ^= 1
	noWrap("other-account", "another account's wraps", wraps, func(c *namesWrapsNo) { c.Account = otherUser })
	noWrap("other-epoch", "the machine has a new secret since", wraps, func(c *namesWrapsNo) { c.Epoch++ })
	noWrap("no-wrap-for-it", "none is for this machine", k.wraps("wrap ", m1), nil)
	noWrap("none", "a set with no wrap", k.wraps("wrap "), nil)
	noWrap("moved", "the other machine's wrap under this one's name", cat(k.head(2), moved, w1), nil)
	noWrap("generation", "an old key said to be a newer one", higher, nil)
	noWrap("key-id", "another key's id", otherID, nil)
	noWrap("wrong-id-sealed", "a wrap bound to an id its key does not have",
		cat(u32(1), otherID[4:20], u16(1), k.wrapID(m0, otherID[4:20], namesNonce("wrong id"))), nil)
	noWrap("unknown-kind", "a wrap that is not a machine's", cat(k.head(1), otherKind), nil)
	noWrap("reordered", "not in the order of the ids", cat(k.head(2), w1, w0), nil)
	noWrap("twice", "one machine twice", cat(k.head(2), w0, w0), nil)
	noWrap("count-over", "a count past the end", cat(k.head(3), w0, w1), nil)
	noWrap("count-under", "a wrap the count leaves out", cat(k.head(1), w0, w1), nil)
	noWrap("truncated", "a byte short", wraps[:len(wraps)-1], nil)
	noWrap("extended", "a byte more", cat(wraps, []byte{0}), nil)
	noWrap("empty", "no bytes", nil, nil)

	entry := func(m namesMachine, key testKey, name string) namesEntry {
		return namesEntry{MachineID: m.MachineID, KeyVersion: m.KeyVersion, Epoch: m.Epoch, NameKey: m.NameKey, Pub: key.Pub, Name: name}
	}
	e0, e1 := entry(m0, deviceKey, "build-box"), entry(m1, otherKey, "Büro 日本")
	unmet := e1
	unmet.Epoch, unmet.NameKey = 0, hx(make([]byte, 32))
	unmet.Pub = hx(make([]byte, 32))
	const workspace = `{"v":2,"workspaces":[{"id":"ws_00001","name":"Müller & Co"}],"panes":[],"cells":[{"workspace":0,"weight":10000}]}`
	doc := func(id, kind string, version uint32, plain []byte, es []namesEntry, ws string) []byte {
		nonce := namesNonce("doc " + id)
		b := k.blob(kind, version, nonce, plain)
		f.Docs = append(f.Docs, namesDoc{ID: id, Doc: kind, Version: version, Machines: es, Workspace: ws, Plain: hx(plain), Nonce: hx(nonce), Blob: b64(b)})
		return b
	}
	first := doc("names-first", "names", 1, namesPlain(e0, unmet), []namesEntry{e0, unmet}, "")
	second := doc("names-second", "names", 2, namesPlain(e0, e1), []namesEntry{e0, e1}, "")
	layout := doc("workspace", "workspace", 7, []byte(workspace), nil, workspace)

	noDoc := func(id, note string, b []byte, change func(*namesDocNo)) {
		c := namesDocNo{ID: id, Note: note, Account: userID, Doc: "names", SeenSum: hx(make([]byte, 32)), Blob: b64(b)}
		if change != nil {
			change(&c)
		}
		f.DocsNo = append(f.DocsNo, c)
	}
	seen := func(version uint32, b []byte) func(*namesDocNo) {
		return func(c *namesDocNo) { c.SeenVersion, c.SeenSum = version, hx(sha(string(b))) }
	}
	version := cat(second)
	version[19] = 9
	keyID := cat(second)
	keyID[0] ^= 1
	bit := cat(second)
	bit[2000] ^= 1
	noDoc("other-account", "another account's document", second, func(c *namesDocNo) { c.Account = otherUser })
	noDoc("other-doc", "the layout given as the names", layout, nil)
	noDoc("version", "an old document said to be newer", version, seen(2, second))
	noDoc("key-id", "another key's id", keyID, nil)
	noDoc("bit", "a changed byte", bit, nil)
	noDoc("replayed", "an older document than the newest seen", first, seen(2, second))
	noDoc("same-version", "two documents of one version", k.blob("names", 2, namesNonce("fork"), namesPlain(e0)), seen(2, second))
	noDoc("truncated", "a byte short", second[:len(second)-1], nil)
	noDoc("extended", "zeros to the next size", zeros(second, 8192), nil)
	noDoc("empty", "no bytes", nil, nil)
	rot := cat(second[:20], second[36:], second[20:36])
	noDoc("reordered", "its blocks in another order", rot, nil)

	sealedBad := func(id, note string, plain []byte) {
		noDoc(id, note, k.blob("names", 3, namesNonce("bad "+id), plain), nil)
	}
	padded := func(plain []byte, size int) []byte {
		return zeros(cat(u32(uint32(len(plain))), plain), size-48)
	}
	dirty := padded(namesPlain(e0), 4096)
	dirty[len(dirty)-1] = 1
	noDoc("padding", "bytes after the document's end", k.blobOf("names", 3, namesNonce("dirty"), dirty), nil)
	noDoc("too-large-a-step", "padded to more than the least size", k.blobOf("names", 3, namesNonce("step"), padded(namesPlain(e0), 8192)), nil)
	over := padded(namesPlain(e0), 4096)
	copy(over, u32(4096))
	noDoc("length-over", "a length past the end", k.blobOf("names", 3, namesNonce("over"), over), nil)
	noDoc("version-0", "versions start at 1", k.blob("names", 0, namesNonce("zero"), namesPlain(e0)), nil)
	with := func(change func(*namesEntry)) []byte {
		e := e0
		change(&e)
		return namesPlain(e)
	}
	sealedBad("machines-reordered", "not in the order of the ids", namesPlain(e1, e0))
	sealedBad("machine-twice", "one machine twice", namesPlain(e0, e0))
	sealedBad("machines-over", "a count past the end", cat(u16(2), e0.bytes()))
	sealedBad("machines-under", "a machine the count leaves out", cat(u16(1), e0.bytes(), e1.bytes()))
	sealedBad("name-bidi", "a right-to-left override", with(func(e *namesEntry) { e.Name = "gpj.\u202eexe" }))
	sealedBad("name-byte-order-mark", "a mark some decoders drop in silence", with(func(e *namesEntry) { e.Name = "\ufeffbuild" }))
	sealedBad("name-control", "a new line", with(func(e *namesEntry) { e.Name = "build\nbox" }))
	sealedBad("name-not-utf8", "not UTF-8", with(func(e *namesEntry) { e.Name = "build\xffbox" }))
	sealedBad("name-empty", "no name", with(func(e *namesEntry) { e.Name = "" }))
	sealedBad("name-long", "65 bytes", with(func(e *namesEntry) { e.Name = strings.Repeat("a", 65) }))
	sealedBad("key-version-0", "key versions start at 1", with(func(e *namesEntry) { e.KeyVersion = 0 }))
	sealedBad("key-without-epoch", "a name key of no secret", with(func(e *namesEntry) { e.Epoch = 0 }))
	sealedBad("epoch-without-key", "a secret with no name key", with(func(e *namesEntry) { e.NameKey = hx(make([]byte, 32)) }))
	sealedBad("machine-key", "a public key of small order", with(func(e *namesEntry) { e.Pub = "01" + hx(make([]byte, 31)) }))
	sealedBad("machine-id", "a machine id with a space", with(func(e *namesEntry) { e.MachineID = "m 1" }))

	one := func(note, a string, generation uint32, ms []namesMachine, version uint32, es ...namesEntry) namesOneAccount {
		x := namesAccount{account: userID, generation: generation, a: seedOf("lem test vectors: " + a)}
		return namesOneAccount{Note: note, A: hx(x.a), Generation: generation, Wraps: b64(x.wraps(a, ms...)), Names: b64(x.blob("names", version, namesNonce(a), namesPlain(es...)))}
	}
	f.Race = namesRace{
		Note: "Two browsers that each found no account key made one. The control plane keeps the first set it is given. The loser opens the winner's with a machine it can reach, " +
			"and nothing of its own opens under that key.",
		Winner: one("reached machines 0 and 1", "account key of the winner", 1, []namesMachine{m0, m1}, 1, e0, e1),
		Loser:  one("reached machine 1 only", "account key of the loser", 1, []namesMachine{m1}, 1, e1),
	}
	f.Rotated = one("the account's next key: a browser holding generation 1 takes it, and one holding this takes no older one", "account key 2", 2, []namesMachine{m0, m1}, 3, e0, e1)
	return f, nil
}
