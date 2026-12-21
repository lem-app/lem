// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/asn1"
	"encoding/base32"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"math/big"
)

// Built from the standard library alone: internal/protocol and the dashboard must each reproduce
// every message, and verify or refuse every signature and MAC, as the case says.

type deviceFile struct {
	Comment string        `json:"$comment"`
	Device  deviceKeyCase `json:"device"`
	Other   deviceKeyCase `json:"other_device"`
	Roster  rosterCase    `json:"roster"`
	Proofs  []proofCase   `json:"proofs"`
	Deleg   delegCase     `json:"delegation"`
	Link    linkCase      `json:"link"`
	Op      *opCase       `json:"operation"`
	Secret  *secretCase   `json:"secret"`
}

type deviceKeyCase struct {
	D           string `json:"d_hex"`
	Pub         string `json:"pub_hex"`
	DK          string `json:"dk_hex"`
	Fingerprint string `json:"fingerprint"`
	// The browser's box key, the one the account key is sealed to.
	BoxD   string `json:"box_d_hex,omitempty"`
	BoxPub string `json:"box_pub_hex,omitempty"`
	priv   *ecdsa.PrivateKey
	pub    []byte
	dk     [32]byte
}

type rosterCase struct {
	Root    string         `json:"root_hex"`
	Entry   string         `json:"entry_json"`
	Message string         `json:"message_hex"`
	Sig     string         `json:"sig_hex"`
	Hash    string         `json:"hash_hex"`
	Refused []rosterRefuse `json:"refused"`
	// The second entry: the first browser adds other_device.
	Add          rosterAdd     `json:"add"`
	ChainRefused []chainRefuse `json:"chain_refused"`
	// The roster an offer carries (rc) against the head its hp covers (rs, rh): judged only when it
	// ends there, and otherwise refused as a changed message, however validly signed.
	OfferHead []offerHeadCase `json:"offer_head"`
}

type offerHeadCase struct {
	ID        string   `json:"id"`
	Note      string   `json:"note"`
	Entries   []string `json:"entries_json"`
	RosterSeq uint32   `json:"roster_seq"`
	Head      string   `json:"roster_head_hex"`
	OK        bool     `json:"ok"`
}

type rosterAdd struct {
	Entry   string `json:"entry_json"`
	Message string `json:"message_hex"`
	Sig     string `json:"sig_hex"`
	Hash    string `json:"hash_hex"`
}

// A whole chain, first entry first, that no holder takes.
type chainRefuse struct {
	ID      string   `json:"id"`
	Note    string   `json:"note"`
	Entries []string `json:"entries_json"`
}

type rosterRefuse struct {
	ID    string `json:"id"`
	Note  string `json:"note"`
	Entry string `json:"entry_json"`
}

// A resource's own tab: its key, what the browser signs for it, and the tab's proof of the
// "terminal" connection above.
type delegCase struct {
	Note       string `json:"note"`
	TabD       string `json:"tab_d_hex"`
	TabPub     string `json:"tab_pub_hex"`
	JWKX       string `json:"jwk_x"`
	JWKY       string `json:"jwk_y"`
	JKT        string `json:"jkt_hex"`
	O          string `json:"o_hex"`
	Binding    string `json:"binding_hex"`
	CPOrigin   string `json:"cp_origin"`
	TabOrigin  string `json:"t_origin"`
	MachineID  string `json:"machine_id"`
	Resource   string `json:"res"`
	NotAfterMs uint64 `json:"not_after_ms"`
	DK         string `json:"dk_hex"`
	RosterSeq  uint32 `json:"roster_seq"`
	RosterHead string `json:"roster_head_hex"`
	Message    string `json:"message_hex"`
	Sig        string `json:"sig_hex"`
	DG         string `json:"dg"`
	ProofSig   string `json:"proof_sig_hex"`
}

type proofCase struct {
	ID         string `json:"id"`
	Note       string `json:"note,omitempty"`
	CPOrigin   string `json:"cp_origin"`
	CID        string `json:"cid"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Permit     string `json:"permit"`
	Resource   string `json:"res"`
	Action     string `json:"act"`
	FPH        string `json:"fp_h_hex"`
	FPB        string `json:"fp_b_hex"`
	DK         string `json:"dk_hex"`
	RosterSeq  uint32 `json:"roster_seq"`
	RosterHead string `json:"roster_head_hex"`
	Message    string `json:"message_hex"`
	Pub        string `json:"pub_hex"`
	Sig        string `json:"sig_hex"`
	OK         bool   `json:"ok"`
}

type linkCase struct {
	RID      string       `json:"rid_hex"`
	Secret   string       `json:"secret_hex"`
	Token    string       `json:"token"`
	KMac     string       `json:"k_mac_hex"`
	KEnc     string       `json:"k_enc_hex"`
	Machine  linkMachine  `json:"machine"`
	Browser  linkBrowser  `json:"browser"`
	Refused  []linkRefuse `json:"refused"`
	Comment  string       `json:"note"`
	Hostname string       `json:"hostname"`
	// The same token used between two browsers: other_device is added by device.
	Added linkAdded `json:"added_browser"`
	// A machine not enrolled yet, with a secret it made and showed as a link.
	Enrolling linkEnrolling `json:"enrolling_machine"`
}

type linkEnrolling struct {
	Note       string       `json:"note"`
	Link       string       `json:"link"`
	KMac       string       `json:"k_mac_hex"`
	KEnc       string       `json:"k_enc_hex"`
	Keys       string       `json:"keys_hex"`
	HelloNonce string       `json:"hello_nonce_hex"`
	HelloPlain string       `json:"hello_plaintext"`
	HelloSeal  string       `json:"hello_sealed_hex"`
	HelloMAC   string       `json:"hello_mac_hex"`
	ReplyNonce string       `json:"reply_nonce_hex"`
	ReplyPlain string       `json:"reply_plaintext"`
	ReplySeal  string       `json:"reply_sealed_hex"`
	ReplyMAC   string       `json:"reply_mac_hex"`
	Refused    []linkRefuse `json:"refused"`
}

type linkAdded struct {
	Name       string       `json:"name"`
	Keys       string       `json:"keys_hex"`
	HelloNonce string       `json:"hello_nonce_hex"`
	HelloPlain string       `json:"hello_plaintext"`
	HelloSeal  string       `json:"hello_sealed_hex"`
	HelloMAC   string       `json:"hello_mac_hex"`
	ReplyNonce string       `json:"reply_nonce_hex"`
	ReplyPlain string       `json:"reply_plaintext"`
	ReplySeal  string       `json:"reply_sealed_hex"`
	ReplyMAC   string       `json:"reply_mac_hex"`
	Refused    []linkRefuse `json:"refused"`
}

type linkMachine struct {
	Pub        string `json:"pub_hex"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Keys       string `json:"keys_hex"`
	Nonce      string `json:"nonce_hex"`
	Plaintext  string `json:"plaintext"`
	Sealed     string `json:"sealed_hex"`
	MAC        string `json:"mac_hex"`
}

type linkBrowser struct {
	Name      string `json:"name"`
	Nonce     string `json:"nonce_hex"`
	Plaintext string `json:"plaintext"`
	Sealed    string `json:"sealed_hex"`
	MAC       string `json:"mac_hex"`
}

type linkRefuse struct {
	ID     string `json:"id"`
	Note   string `json:"note"`
	Side   string `json:"side"`
	Keys   string `json:"keys_hex"`
	Sealed string `json:"sealed_hex"`
	MAC    string `json:"mac_hex"`
}

func p256Signer(label string) (deviceKeyCase, error) {
	d := seedOf(label)
	priv, err := ecdsa.ParseRawPrivateKey(elliptic.P256(), d)
	if err != nil {
		return deviceKeyCase{}, err
	}
	pub, err := priv.PublicKey.Bytes()
	if err != nil {
		return deviceKeyCase{}, err
	}
	dk := sha256.Sum256(pub)
	fp := base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(dk[:8])
	return deviceKeyCase{D: hx(d), Pub: hx(pub), DK: hx(dk[:]), Fingerprint: fp[0:4] + "-" + fp[4:8] + "-" + fp[8:12],
		priv: priv, pub: pub, dk: dk}, nil
}

// RFC 6979: the same bytes on every run.
func p1363(k *ecdsa.PrivateKey, msg []byte) ([]byte, error) {
	h := sha256.Sum256(msg)
	der, err := k.Sign(nil, h[:], crypto.SHA256)
	if err != nil {
		return nil, err
	}
	var rs struct{ R, S *big.Int }
	if _, err := asn1.Unmarshal(der, &rs); err != nil {
		return nil, err
	}
	out := make([]byte, 64)
	rs.R.FillBytes(out[:32])
	rs.S.FillBytes(out[32:])
	// The low s, as every signer of the protocol gives.
	if n := elliptic.P256().Params().N; rs.S.Cmp(new(big.Int).Rsh(n, 1)) > 0 {
		new(big.Int).Sub(n, rs.S).FillBytes(out[32:])
	}
	return out, nil
}

// The other valid signature over the same message, (r, n−s): what a verifier must refuse.
func highS(sig []byte) []byte {
	out := append([]byte(nil), sig...)
	s := new(big.Int).SetBytes(sig[32:])
	new(big.Int).Sub(elliptic.P256().Params().N, s).FillBytes(out[32:])
	return out
}

func u16(v int) []byte { return binary.BigEndian.AppendUint16(nil, uint16(v)) }

func fpBytes(f [32]byte) []byte { return append([]byte{1}, f[:]...) }

func deviceVectors() (*deviceFile, error) {
	dev, err := p256Signer("lem test vectors: device key")
	if err != nil {
		return nil, err
	}
	other, err := p256Signer("lem test vectors: other device key")
	if err != nil {
		return nil, err
	}
	f := &deviceFile{
		Comment: "The device proof, the roster and the link ceremony. Signatures are ECDSA P-256 over SHA-256 as r ‖ s, made deterministically (RFC 6979) so the file is stable; a verifier accepts any valid signature. Messages must be reproduced byte for byte.",
		Device:  dev, Other: other,
	}

	root := seedOf("lem test vectors: roster root")
	accountKey := seedOf("lem test vectors: device account key")
	member := func(k *deviceKeyCase, label string) (*rosterMember, error) {
		seed := seedOf("lem test vectors: device box key " + label)
		bk, err := ecdh.P256().NewPrivateKey(seed)
		if err != nil {
			return nil, err
		}
		k.BoxD, k.BoxPub = hx(seed), hx(bk.PublicKey().Bytes())
		return &rosterMember{sig: *k, box: bk}, nil
	}
	devM, err := member(&dev, "device")
	if err != nil {
		return nil, err
	}
	otherM, err := member(&other, "other")
	if err != nil {
		return nil, err
	}
	f.Device, f.Other = dev, other
	zero32 := make([]byte, 32)
	// The account key boxed to who, as the entry's maker seals it: the same bytes every run.
	boxedTo := func(e rEntry, who *rosterMember, label string) (rEntry, error) {
		sealed, err := sealBox("lem test vectors: device box "+label, who, root, e.epoch, accountKey)
		if err != nil {
			return e, err
		}
		e.boxes = [][2][]byte{{who.sig.dk[:], sealed}}
		return e, nil
	}
	gen, err := boxedTo(rEntry{seq: 0, prev: zero32, op: "add", devices: []*rosterMember{devM}, by: devM, signer: devM}, devM, "genesis")
	if err != nil {
		return nil, err
	}
	msg := gen.message(root)
	sig, err := p1363(dev.priv, msg)
	if err != nil {
		return nil, err
	}
	head := sha256.Sum256(msg)
	entry := gen.json(root, sig)
	otherSig, err := p1363(other.priv, msg)
	if err != nil {
		return nil, err
	}
	// The first entry as given, under a signature made over the true one.
	genAs := func(mut func(*rEntry), sg []byte) string {
		e := gen
		mut(&e)
		return e.json(root, sg)
	}
	f.Roster = rosterCase{Root: hx(root), Entry: entry, Message: hx(msg), Sig: hx(sig), Hash: hx(head[:]), Refused: []rosterRefuse{
		{ID: "signed-by-another", Note: "the first entry is signed by the browser it adds", Entry: genAs(func(*rEntry) {}, otherSig)},
		{ID: "by-another", Note: "by names the browser it adds", Entry: genAs(func(e *rEntry) { e.by = otherM }, sig)},
		{ID: "seq-1", Note: "the first entry is sequence 0", Entry: genAs(func(e *rEntry) { e.seq = 1 }, sig)},
		{ID: "remove", Note: "the first entry adds", Entry: genAs(func(e *rEntry) { e.op = "remove" }, sig)},
		{ID: "another-root", Note: "the root is signed", Entry: gen.json(seedOf("another root"), sig)},
		{ID: "another-key", Note: "the key is signed", Entry: genAs(func(e *rEntry) { e.devices, e.by = []*rosterMember{otherM}, otherM }, sig)},
		{ID: "no-box", Note: "the first browser boxes the account key to itself", Entry: genAs(func(e *rEntry) { e.boxes = nil }, sig)},
		{ID: "high-s-twin", Note: "the same entry under (r, n−s): it verifies as ECDSA, and only the low s is taken", Entry: genAs(func(*rEntry) {}, highS(sig))},
	}}

	third, err := p256Signer("lem test vectors: third device key")
	if err != nil {
		return nil, err
	}
	thirdM, err := member(&third, "third")
	if err != nil {
		return nil, err
	}
	// One more entry after the first, as given, signed by signer over exactly what it says: the
	// account key boxed to the browser it names.
	type addIn struct {
		root   []byte
		seq    int
		prev   []byte
		op     string
		dev    *rosterMember
		epoch  int
		by     *rosterMember
		signer *rosterMember
	}
	addEntry := func(x addIn) (string, []byte, []byte, error) {
		e, err := boxedTo(rEntry{seq: uint32(x.seq), prev: x.prev, op: x.op, devices: []*rosterMember{x.dev}, epoch: uint32(x.epoch),
			by: x.by, signer: x.signer}, x.dev, "add")
		if err != nil {
			return "", nil, nil, err
		}
		m := e.message(x.root)
		sg, err := p1363(x.signer.sig.priv, m)
		if err != nil {
			return "", nil, nil, err
		}
		return e.json(x.root, sg), m, sg, nil
	}
	goodAdd := addIn{root, 1, head[:], "add", otherM, 0, devM, devM}
	addJSON, addM, addSig, err := addEntry(goodAdd)
	if err != nil {
		return nil, err
	}
	head1 := sha256.Sum256(addM)
	f.Roster.Add = rosterAdd{Entry: addJSON, Message: hx(addM), Sig: hx(addSig), Hash: hx(head1[:])}
	for _, c := range []struct {
		id, note string
		mut      func(*addIn)
	}{
		{"added-by-a-stranger", "only a browser already on the roster adds one: this entry is signed, validly, by a key that is not", func(x *addIn) { x.by, x.signer = thirdM, thirdM }},
		{"added-by-itself", "the browser being added signs its own entry", func(x *addIn) { x.by, x.signer = otherM, otherM }},
		{"by-a-member-signed-by-another", "by names a member; the signature is the stranger's", func(x *addIn) { x.signer = thirdM }},
		{"another-prev", "an entry follows the hash of the one before it", func(x *addIn) { x.prev = make([]byte, 32) }},
		{"skips-a-sequence", "", func(x *addIn) { x.seq = 2 }},
		{"same-sequence-again", "", func(x *addIn) { x.seq = 0 }},
		{"another-root", "every entry carries the first one's root", func(x *addIn) { x.root = seedOf("another root") }},
		{"adds-a-member-again", "", func(x *addIn) { x.dev = devM }},
		{"another-epoch", "adding a browser does not change the epoch", func(x *addIn) { x.epoch = 1 }},
		{"remove", "a removal is by a member, of a member, with a new epoch: this one is none of those", func(x *addIn) { x.op = "remove" }},
	} {
		x := goodAdd
		c.mut(&x)
		bad, _, _, err := addEntry(x)
		if err != nil {
			return nil, err
		}
		f.Roster.ChainRefused = append(f.Roster.ChainRefused, chainRefuse{ID: c.id, Note: c.note, Entries: []string{entry, bad}})
	}
	f.Roster.ChainRefused = append(f.Roster.ChainRefused,
		chainRefuse{ID: "no-first-entry", Note: "a chain starts at its first entry", Entries: []string{addJSON}},
		chainRefuse{ID: "first-entry-twice", Note: "", Entries: []string{entry, entry}},
		chainRefuse{ID: "empty", Note: "", Entries: []string{}})
	two := []string{entry, addJSON}
	f.Roster.OfferHead = []offerHeadCase{
		{ID: "ends-at-the-signed-head", Entries: two, RosterSeq: 1, Head: hx(head1[:]), OK: true},
		{ID: "one-entry-at-the-signed-head", Entries: []string{entry}, RosterSeq: 0, Head: hx(head[:]), OK: true},
		{ID: "swapped-for-a-shorter-chain", Note: "a validly signed chain that stops before the signed head", Entries: []string{entry}, RosterSeq: 1, Head: hx(head1[:])},
		{ID: "swapped-for-a-longer-chain", Note: "a validly signed chain that goes past the signed head", Entries: two, RosterSeq: 0, Head: hx(head[:])},
		{ID: "the-signed-sequence-another-hash", Entries: two, RosterSeq: 1, Head: hx(head[:])},
		{ID: "the-signed-hash-another-sequence", Entries: two, RosterSeq: 0, Head: hx(head1[:])},
		{ID: "no-entries", Entries: []string{}, RosterSeq: 0, Head: hx(head[:])},
	}

	permit := baseConnToken()
	type in struct {
		origin, cid, machine string
		kv                   uint32
		permit               string
		res, act             string
		fpH, fpB             [32]byte
		dk                   [32]byte
		seq                  uint32
		head                 [32]byte
	}
	build := func(x in) []byte {
		h := sha256.Sum256([]byte(x.permit))
		return cat(dTag("lem-connect-device-v1"), str16(x.origin), str16(x.cid), str16(x.machine), u32(x.kv), h[:],
			str16(x.res), str16(x.act), fpBytes(x.fpH), fpBytes(x.fpB), x.dk[:], u32(x.seq), x.head[:])
	}
	good := in{cpOrigin, cid, machineID, 1, permit, termID, "terminal.attach", fpH, fpB, dev.dk, 0, head}
	goodMsg := build(good)
	goodSig, err := p1363(dev.priv, goodMsg)
	if err != nil {
		return nil, err
	}
	add := func(id, note string, x in, pub, sig []byte, ok bool) {
		f.Proofs = append(f.Proofs, proofCase{ID: id, Note: note, CPOrigin: x.origin, CID: x.cid, MachineID: x.machine, KeyVersion: x.kv,
			Permit: x.permit, Resource: x.res, Action: x.act, FPH: hx(x.fpH[:]), FPB: hx(x.fpB[:]), DK: hx(x.dk[:]),
			RosterSeq: x.seq, RosterHead: hx(x.head[:]), Message: hx(build(x)), Pub: hx(pub), Sig: hx(sig), OK: ok})
	}
	add("terminal", "", good, dev.pub, goodSig, true)
	add("high-s", "the same proof under (r, n−s): only the low s is taken", good, dev.pub, highS(goodSig), false)
	tab, err := p256Signer("lem test vectors: a tab's key")
	if err != nil {
		return nil, err
	}
	b64 := base64.RawURLEncoding.EncodeToString
	o := sha256.Sum256([]byte("lem test vectors: a tab's secret"))
	jkt := sha256.Sum256([]byte(`{"crv":"P-256","kty":"EC","x":"` + b64(tab.pub[1:33]) + `","y":"` + b64(tab.pub[33:65]) + `"}`))
	binding := sha256.Sum256(cat(o[:], jkt[:]))
	const tOrigin = "https://tabcdefghijklmnopqrst.lem.test"
	u64 := func(v uint64) []byte { return binary.BigEndian.AppendUint64(nil, v) }
	dgMsg := cat(dTag("lem-device-delegate-v1"), str16(cpOrigin), str16(tOrigin), binding[:], str16(machineID), str16(termID),
		u64(0), dev.dk[:], u32(0), head[:])
	dgSig, err := p1363(dev.priv, dgMsg)
	if err != nil {
		return nil, err
	}
	tabSig, err := p1363(tab.priv, goodMsg)
	if err != nil {
		return nil, err
	}
	f.Deleg = delegCase{
		Note: "dg is base64url of sig ‖ u64 not_after_ms ‖ tab_pub ‖ o ‖ str16 t_origin; binding is SHA-256(o ‖ jkt), jkt the RFC 7638 " +
			"thumbprint of the tab's key; proof_sig is the tab's signature over the message of the proof \"terminal\"",
		TabD: tab.D, TabPub: hx(tab.pub), JWKX: b64(tab.pub[1:33]), JWKY: b64(tab.pub[33:65]), JKT: hx(jkt[:]), O: hx(o[:]),
		Binding: hx(binding[:]), CPOrigin: cpOrigin, TabOrigin: tOrigin, MachineID: machineID, Resource: termID,
		DK: hx(dev.dk[:]), RosterHead: hx(head[:]), Message: hx(dgMsg), Sig: hx(dgSig),
		DG: b64(cat(dgSig, u64(0), tab.pub, o[:], str16(tOrigin))), ProofSig: hx(tabSig),
	}
	app := good
	app.res, app.act = appID, "app.open"
	appSig, err := p1363(dev.priv, build(app))
	if err != nil {
		return nil, err
	}
	add("app", "", app, dev.pub, appSig, true)
	// Each of these carries the good signature over a message with one value changed.
	for _, c := range []struct {
		id, note string
		mut      func(*in)
	}{
		{"another-connection", "a proof is for one cid", func(x *in) { x.cid = randomID("another cid") }},
		{"another-origin", "", func(x *in) { x.origin = "https://app.lem.invalid" }},
		{"another-machine", "", func(x *in) { x.machine = otherMach }},
		{"another-key-version", "", func(x *in) { x.kv = 2 }},
		{"another-permit", "the permit is hashed whole", func(x *in) { x.permit = permit + "A" }},
		{"another-resource", "", func(x *in) { x.res = missingTrm }},
		{"another-action", "", func(x *in) { x.res, x.act = appID, "app.open" }},
		{"another-host-certificate", "the host's certificate is new for every connection", func(x *in) { x.fpH = fpOther }},
		{"another-browser-certificate", "a permit minted for another certificate", func(x *in) { x.fpB = fpOther }},
		{"another-device", "", func(x *in) { x.dk = other.dk }},
		{"another-roster-sequence", "", func(x *in) { x.seq = 1 }},
		{"another-roster-head", "", func(x *in) { x.head = sha256.Sum256([]byte("another head")) }},
	} {
		x := good
		c.mut(&x)
		add(c.id, c.note, x, dev.pub, goodSig, false)
	}
	otherGood, err := p1363(other.priv, goodMsg)
	if err != nil {
		return nil, err
	}
	add("signed-by-another-key", "a valid signature by a key that is not the named device's", good, dev.pub, otherGood, false)
	flipped := append([]byte(nil), goodSig...)
	flipped[63] ^= 1
	add("signature-bit", "", good, dev.pub, flipped, false)

	rid, secret := seedOf("lem test vectors: link rid")[:16], seedOf("lem test vectors: link secret")[:16]
	kMac, err := hkdf.Key(sha256.New, secret, rid, "lem-link-v1 mac", 32)
	if err != nil {
		return nil, err
	}
	kEnc, err := hkdf.Key(sha256.New, secret, rid, "lem-link-v1 enc", 32)
	if err != nil {
		return nil, err
	}
	seal := func(label string, nonce, pt []byte) ([]byte, error) {
		block, err := aes.NewCipher(kEnc)
		if err != nil {
			return nil, err
		}
		a, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		return a.Seal(append([]byte(nil), nonce...), nonce, pt, cat([]byte(label), rid)), nil
	}
	mac := func(parts ...[]byte) []byte {
		h := hmac.New(sha256.New, kMac)
		h.Write(cat(parts...))
		return h.Sum(nil)
	}
	sum := func(b []byte) []byte { h := sha256.Sum256(b); return h[:] }

	const hostname = "build-box"
	keys := cat(deviceKey.pub(), str16(machineID), u32(1))
	nonceR := seedOf("lem test vectors: link nonce responder")[:12]
	ptR := []byte(`{"hostname":"` + hostname + `"}`)
	sealedR, err := seal("lem-link-v1 responder", nonceR, ptR)
	if err != nil {
		return nil, err
	}
	macR := mac([]byte("lem-link-v1 responder"), rid, str16("machine"), keys, sum(sealedR))

	const name = "Firefox on Linux"
	nonceI := seedOf("lem test vectors: link nonce initiator")[:12]
	ptI := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[]}`, name, b64(dev.dk[:]), entry))
	sealedI, err := seal("lem-link-v1 initiator", nonceI, ptI)
	if err != nil {
		return nil, err
	}
	macI := mac([]byte("lem-link-v1 initiator"), rid, keys, root, u32(0), head[:], dev.dk[:], sum(sealedI))

	f.Link = linkCase{
		Comment: "k_mac and k_enc are HKDF-SHA-256(secret, salt rid). A sealed value is nonce ‖ AES-256-GCM ciphertext and tag, the associated data the sender's label ‖ rid.",
		RID:     hx(rid), Secret: hx(secret), Token: "lem1_" + b64(cat(rid, secret)), KMac: hx(kMac), KEnc: hx(kEnc), Hostname: hostname,
		Machine: linkMachine{Pub: hx(deviceKey.pub()), MachineID: machineID, KeyVersion: 1, Keys: hx(keys), Nonce: hx(nonceR),
			Plaintext: string(ptR), Sealed: hx(sealedR), MAC: hx(macR)},
		Browser: linkBrowser{Name: name, Nonce: hx(nonceI), Plaintext: string(ptI), Sealed: hx(sealedI), MAC: hx(macI)},
	}
	// A relay that swaps in its own machine key, or its own browser, has no MAC for it.
	swapped := cat(otherKey.pub(), str16(machineID), u32(1))
	reflected, err := seal("lem-link-v1 responder", nonceI, ptI)
	if err != nil {
		return nil, err
	}
	ptOther := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[]}`, name, b64(other.dk[:]), entry))
	sealedOther, err := seal("lem-link-v1 initiator", nonceI, ptOther)
	if err != nil {
		return nil, err
	}
	f.Link.Refused = []linkRefuse{
		{ID: "machine-key-swapped", Side: "machine", Note: "the relay's own machine key under the machine's MAC", Keys: hx(swapped), Sealed: hx(sealedR), MAC: hx(macR)},
		{ID: "machine-name-swapped", Side: "machine", Note: "a sealed value the MAC does not cover", Keys: hx(keys), Sealed: hx(append(append([]byte(nil), sealedR[:len(sealedR)-1]...), sealedR[len(sealedR)-1]^1)), MAC: hx(macR)},
		{ID: "reply-for-other-keys", Side: "browser", Note: "a reply is bound to the hello it answers: the machine checks it against the keys it sent, here the relay's", Keys: hx(swapped), Sealed: hx(sealedI), MAC: hx(macI)},
		{ID: "reply-wrong-direction", Side: "browser", Note: "sealed as a machine's message", Keys: hx(keys), Sealed: hx(reflected),
			MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, keys, root, u32(0), head[:], dev.dk[:], sum(reflected)))},
		{ID: "reply-names-a-stranger", Side: "browser", Note: "dk is not on the roster it comes with", Keys: hx(keys), Sealed: hx(sealedOther),
			MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, keys, root, u32(0), head[:], other.dk[:], sum(sealedOther)))},
	}

	// Between two browsers: the new one says who it is, the one on the roster adds it and
	// answers with the longer roster, the machines it trusts and the origin suffix it pinned.
	const addedName = "Safari on iPhone"
	bkeys := cat(other.pub, otherM.box.PublicKey().Bytes())
	nonceBR := seedOf("lem test vectors: browser link nonce responder")[:12]
	ptBR := []byte(fmt.Sprintf(`{"name":%q}`, addedName))
	sealedBR, err := seal("lem-link-v1 responder", nonceBR, ptBR)
	if err != nil {
		return nil, err
	}
	macBR := mac([]byte("lem-link-v1 responder"), rid, str16("browser"), bkeys, sum(sealedBR))
	nonceBI := seedOf("lem test vectors: browser link nonce initiator")[:12]
	machinesJSON := fmt.Sprintf(`[{"machine_id":%q,"pub":%q,"key_version":1,"hostname":%q}]`, machineID, b64(deviceKey.pub()), hostname)
	const suffix = "lem.test"
	ptBI := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s,%s],"floors":[],"machines":%s,"suffix":%q}`, name, b64(dev.dk[:]), entry, addJSON, machinesJSON, suffix))
	sealedBI, err := seal("lem-link-v1 initiator", nonceBI, ptBI)
	if err != nil {
		return nil, err
	}
	macBI := mac([]byte("lem-link-v1 initiator"), rid, bkeys, root, u32(1), head1[:], dev.dk[:], sum(sealedBI))
	// The roster as it was, without the browser that asked.
	ptNotAdded := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[],"machines":[],"suffix":%q}`, name, b64(dev.dk[:]), entry, suffix))
	sealedNotAdded, err := seal("lem-link-v1 initiator", nonceBI, ptNotAdded)
	if err != nil {
		return nil, err
	}
	// A reply as a machine gets it: no machines member.
	ptNoMachines := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s,%s],"floors":[]}`, name, b64(dev.dk[:]), entry, addJSON))
	sealedNoMachines, err := seal("lem-link-v1 initiator", nonceBI, ptNoMachines)
	if err != nil {
		return nil, err
	}
	// The machines but no suffix: the new browser would have to take its page's word for it.
	ptNoSuffix := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s,%s],"floors":[],"machines":%s}`, name, b64(dev.dk[:]), entry, addJSON, machinesJSON))
	sealedNoSuffix, err := seal("lem-link-v1 initiator", nonceBI, ptNoSuffix)
	if err != nil {
		return nil, err
	}
	en, err := enrollingVectors(rid, secret, deviceKey.pub(), hostname, name, dev.dk[:], entry, root, head[:], kMac, kEnc)
	if err != nil {
		return nil, err
	}
	f.Link.Enrolling = en
	thirdKeys := cat(third.pub, thirdM.box.PublicKey().Bytes())
	f.Link.Added = linkAdded{
		Name: addedName, Keys: hx(bkeys), HelloNonce: hx(nonceBR), HelloPlain: string(ptBR), HelloSeal: hx(sealedBR), HelloMAC: hx(macBR),
		ReplyNonce: hx(nonceBI), ReplyPlain: string(ptBI), ReplySeal: hx(sealedBI), ReplyMAC: hx(macBI),
		Refused: []linkRefuse{
			{ID: "hello-key-swapped", Side: "hello", Note: "the relay's own browser key under the new browser's MAC", Keys: hx(thirdKeys), Sealed: hx(sealedBR), MAC: hx(macBR)},
			{ID: "hello-as-a-machine", Side: "hello", Note: "the kind is under the MAC: this one was made for kind machine", Keys: hx(bkeys), Sealed: hx(sealedBR),
				MAC: hx(mac([]byte("lem-link-v1 responder"), rid, str16("machine"), bkeys, sum(sealedBR)))},
			{ID: "reply-for-other-keys", Side: "reply", Note: "a reply answers one hello: checked against the keys the new browser sent, here another's", Keys: hx(thirdKeys), Sealed: hx(sealedBI), MAC: hx(macBI)},
			{ID: "reply-without-this-browser", Side: "reply", Note: "the MAC is right and the roster verifies, but the browser that asked is not on it", Keys: hx(bkeys), Sealed: hx(sealedNotAdded),
				MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, bkeys, root, u32(0), head[:], dev.dk[:], sum(sealedNotAdded)))},
			{ID: "reply-without-machines", Side: "reply", Note: "a reply to a browser always says which machines to trust, even if none", Keys: hx(bkeys), Sealed: hx(sealedNoMachines),
				MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, bkeys, root, u32(1), head1[:], dev.dk[:], sum(sealedNoMachines)))},
			{ID: "reply-without-suffix", Side: "reply", Note: "a reply to a browser always names the origin suffix the adding browser pinned", Keys: hx(bkeys), Sealed: hx(sealedNoSuffix),
				MAC: hx(mac([]byte("lem-link-v1 initiator"), rid, bkeys, root, u32(1), head1[:], dev.dk[:], sum(sealedNoSuffix)))},
		},
	}
	if f.Op, err = opVectors(dev, head); err != nil {
		return nil, err
	}
	if f.Secret, err = secretVectors(dev, head); err != nil {
		return nil, err
	}
	return f, nil
}

// The bare install line's ceremony: the machine made rid and the secret and shows them as a
// link, so its keys come from the "shown" labels; it is not enrolled, so it names no id and
// key version 0, and the reply names the enrollment it is to confirm.
func enrollingVectors(rid, secret, pub []byte, hostname, name string, dk []byte, entry string, root, head, tokenMac, tokenEnc []byte) (linkEnrolling, error) {
	kMac, err := hkdf.Key(sha256.New, secret, rid, "lem-link-v1 shown mac", 32)
	if err != nil {
		return linkEnrolling{}, err
	}
	kEnc, err := hkdf.Key(sha256.New, secret, rid, "lem-link-v1 shown enc", 32)
	if err != nil {
		return linkEnrolling{}, err
	}
	sealWith := func(key []byte, label string, nonce, pt []byte) ([]byte, error) {
		block, err := aes.NewCipher(key)
		if err != nil {
			return nil, err
		}
		a, err := cipher.NewGCM(block)
		if err != nil {
			return nil, err
		}
		return a.Seal(append([]byte(nil), nonce...), nonce, pt, cat([]byte(label), rid)), nil
	}
	macWith := func(key []byte, parts ...[]byte) []byte {
		h := hmac.New(sha256.New, key)
		h.Write(cat(parts...))
		return h.Sum(nil)
	}
	sum := func(b []byte) []byte { h := sha256.Sum256(b); return h[:] }

	keys := cat(pub, []byte{0, 0}, u32(0))
	nonceR := seedOf("lem test vectors: enrolling link nonce responder")[:12]
	ptR := []byte(`{"hostname":"` + hostname + `"}`)
	sealedR, err := sealWith(kEnc, "lem-link-v1 responder", nonceR, ptR)
	if err != nil {
		return linkEnrolling{}, err
	}
	macR := macWith(kMac, []byte("lem-link-v1 responder"), rid, str16("machine"), keys, sum(sealedR))

	const enrol = `{"machine_id":"m_01JTESTMACHINE0000000000000","key_version":1,"owner":"u_01JTESTOWNER00000000000000","tenant":"t_01JTESTTENANT0000000000000"}`
	nonceI := seedOf("lem test vectors: enrolling link nonce initiator")[:12]
	reply := func(pt []byte) ([]byte, []byte, error) {
		sealed, err := sealWith(kEnc, "lem-link-v1 initiator", nonceI, pt)
		if err != nil {
			return nil, nil, err
		}
		return sealed, macWith(kMac, []byte("lem-link-v1 initiator"), rid, keys, root, u32(0), head, dk, sum(sealed)), nil
	}
	ptI := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[],"enrol":%s}`, name, b64(dk), entry, enrol))
	sealedI, macI, err := reply(ptI)
	if err != nil {
		return linkEnrolling{}, err
	}
	ptNone := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[]}`, name, b64(dk), entry))
	sealedNone, macNone, err := reply(ptNone)
	if err != nil {
		return linkEnrolling{}, err
	}
	ptBad := []byte(fmt.Sprintf(`{"name":%q,"dk":%q,"roster":[%s],"floors":[],"enrol":{"machine_id":"m_x","key_version":0,"owner":"u_x","tenant":"t_x"}}`, name, b64(dk), entry))
	sealedBad, macBad, err := reply(ptBad)
	if err != nil {
		return linkEnrolling{}, err
	}
	// The same messages under the keys of a token the browser made: a secret made for one way in
	// opens nothing in the other.
	sealedTokenR, err := sealWith(tokenEnc, "lem-link-v1 responder", nonceR, ptR)
	if err != nil {
		return linkEnrolling{}, err
	}
	macTokenR := macWith(tokenMac, []byte("lem-link-v1 responder"), rid, str16("machine"), keys, sum(sealedTokenR))
	sealedTokenI, err := sealWith(tokenEnc, "lem-link-v1 initiator", nonceI, ptI)
	if err != nil {
		return linkEnrolling{}, err
	}
	macTokenI := macWith(tokenMac, []byte("lem-link-v1 initiator"), rid, keys, root, u32(0), head, dk, sum(sealedTokenI))
	return linkEnrolling{
		Note: "k_mac and k_enc are HKDF-SHA-256(secret, salt rid) with info \"lem-link-v1 shown mac\" and \"lem-link-v1 shown enc\". keys is E ‖ str16 \"\" ‖ u32 0: a machine not enrolled yet. The link carries base64url(rid ‖ secret) in its fragment.",
		Link: "https://app.lem.test/add#k=" + b64(cat(rid, secret)), KMac: hx(kMac), KEnc: hx(kEnc), Keys: hx(keys),
		HelloNonce: hx(nonceR), HelloPlain: string(ptR), HelloSeal: hx(sealedR), HelloMAC: hx(macR),
		ReplyNonce: hx(nonceI), ReplyPlain: string(ptI), ReplySeal: hx(sealedI), ReplyMAC: hx(macI),
		Refused: []linkRefuse{
			{ID: "hello-under-token-keys", Side: "hello", Note: "made with the keys of a token, not of a shown link", Keys: hx(keys), Sealed: hx(sealedTokenR), MAC: hx(macTokenR)},
			{ID: "reply-under-token-keys", Side: "reply", Note: "made with the keys of a token, not of a shown link", Keys: hx(keys), Sealed: hx(sealedTokenI), MAC: hx(macTokenI)},
			{ID: "reply-without-enrol", Side: "reply", Note: "a machine not enrolled yet is always told what to enrol as", Keys: hx(keys), Sealed: hx(sealedNone), MAC: hx(macNone)},
			{ID: "reply-enrol-key-version-0", Side: "reply", Note: "an enrollment names key version 1 or more", Keys: hx(keys), Sealed: hx(sealedBad), MAC: hx(macBad)},
		},
	}, nil
}
