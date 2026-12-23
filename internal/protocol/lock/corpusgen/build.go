// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"encoding/base64"
	"encoding/binary"
	"fmt"
	"math/big"
	"strings"
)

type corpus struct {
	Comment    string            `json:"$comment"`
	Version    int               `json:"version"`
	Statements []statementCase   `json:"statements"`
	Packaging  packaging         `json:"packaging"`
	States     map[string]string `json:"states"`
	Cases      []signedCase      `json:"cases"`
	Runs       []runCase         `json:"runs"`
	Files      []fileCase        `json:"files"`
	Vouches    []vouchCase       `json:"vouches"`
	Proofs     []proofCase       `json:"proofs"`
}

type passkey struct {
	ID      string `json:"credential_id"`
	Alg     int32  `json:"algorithm"`
	Key     string `json:"public_key"`
	AddedAt uint64 `json:"added_at"`
	// Labels: 16 bytes, and whether it can be synced.
	AAGUID   string `json:"aaguid"`
	Syncable bool   `json:"syncable"`
	// The second version's.
	Transports byte   `json:"transports,omitempty"`
	SealedName string `json:"sealed_name,omitempty"`
}

type passFields struct {
	LockID     string `json:"lock_id"`
	AccountID  string `json:"account_id"`
	BrowserKey string `json:"browser_key"`
	IssuedAt   uint64 `json:"issued_at"`
	NotAfter   uint64 `json:"not_after"`
	Epoch      string `json:"epoch"`
}

// Everything a Change and a State say: they differ in their tags alone.
type trust struct {
	LockID    string    `json:"lock_id"`
	AccountID string    `json:"account_id"`
	Seq       uint32    `json:"seq"`
	Epoch     string    `json:"epoch"`
	Prev      string    `json:"prev"`
	Locked    bool      `json:"locked"`
	RPID      string    `json:"rp_id"`
	Origins   []string  `json:"origins"`
	Passkeys  []passkey `json:"passkeys"`
	// With one, all zeros even, it is the second version.
	NamesKey string `json:"names_key_id,omitempty"`
}

type statementCase struct {
	ID   string `json:"id"`
	Kind string `json:"kind"`
	// The refusal by the encoder and by the decoder of the encoding; empty when neither refuses.
	Want string `json:"want"`
	// The browser cannot tell: it does no arithmetic on keys.
	EngineOnly bool   `json:"engine_only,omitempty"`
	Fields     any    `json:"fields"`
	Encoding   string `json:"encoding"`
	Challenge  string `json:"challenge"`
	// A state's alone.
	Head string `json:"head,omitempty"`
}

type packaging struct {
	Statement         string `json:"statement"`
	CredentialID      string `json:"credential_id"`
	AuthenticatorData string `json:"authenticator_data"`
	ClientDataJSON    string `json:"client_data_json"`
	Signature         string `json:"signature"`
	Signed            string `json:"signed"`
}

type signedCase struct {
	ID string `json:"id"`
	// "pass": verify at now; "change": apply.
	Do     string `json:"do"`
	State  string `json:"state"`
	Now    int64  `json:"now,omitempty"`
	Signed string `json:"signed"`
	Want   string `json:"want"`
	// The state's encoding after an accepted change.
	After string `json:"after,omitempty"`
}

type runCase struct {
	ID      string   `json:"id"`
	State   string   `json:"state"`
	Changes []string `json:"changes"`
	Head    string   `json:"head"`
	Want    string   `json:"want"`
	After   string   `json:"after,omitempty"`
}

type fileCase struct {
	ID string `json:"id"`
	// "state": decode a state; "start": make one from the lock ID and head expected, the signed first
	// state, and the changes since.
	Do      string   `json:"do"`
	Input   string   `json:"input"`
	LockID  string   `json:"lock_id,omitempty"`
	Genesis string   `json:"genesis,omitempty"`
	Changes []string `json:"changes,omitempty"`
	Head    string   `json:"head,omitempty"`
	Want    string   `json:"want"`
	After   string   `json:"after,omitempty"`
}

type machine struct {
	CPOrigin   string `json:"cp_origin"`
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
}

// The fields of a kind that does not have them are left out.
type proofFields struct {
	machine
	AccountID          string `json:"account_id"`
	Head               string `json:"head"`
	ConnectionID       string `json:"connection_id,omitempty"`
	PermitHash         string `json:"permit_hash,omitempty"`
	Resource           string `json:"resource,omitempty"`
	Action             string `json:"action,omitempty"`
	HostFingerprint    string `json:"host_fingerprint,omitempty"`
	BrowserFingerprint string `json:"browser_fingerprint,omitempty"`
	RequestHash        string `json:"request_hash,omitempty"`
	Key                string `json:"key,omitempty"`
	NotAfter           uint64 `json:"not_after,omitempty"`
}

type proofCase struct {
	ID string `json:"id"`
	// "connection", "operation" or "secret".
	Do    string `json:"do"`
	State string `json:"state"`
	Now   int64  `json:"now"`
	// The pass's encoding, and the same signed by a passkey.
	Statement string      `json:"statement"`
	Pass      string      `json:"pass"`
	Fields    proofFields `json:"fields"`
	Message   string      `json:"message"`
	Sig       string      `json:"sig"`
	Want      string      `json:"want"`
}

const (
	now     = 1795800010
	day     = 86400
	account = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AB"
	rpID    = "lem.example"
	origin  = "https://app.lem.example"
	maxSafe = 1<<53 - 1
)

func cat(parts ...[]byte) []byte { return bytes.Join(parts, nil) }
func tag(s string) []byte        { return append([]byte(s), 0) }
func u32(v uint32) []byte        { return binary.BigEndian.AppendUint32(nil, v) }
func u64(v uint64) []byte        { return binary.BigEndian.AppendUint64(nil, v) }
func lp(b []byte) []byte {
	return append(binary.BigEndian.AppendUint16(nil, uint16(len(b))), b...)
}

func unb64(s string) []byte { return must(base64.RawURLEncoding.DecodeString(s)) }

func (t trust) version() string {
	if t.NamesKey != "" {
		return "-v2"
	}
	return "-v1"
}

func (t trust) encode(kind string) []byte {
	return cat(tag(kind+t.version()), unb64(t.LockID), lp([]byte(t.AccountID)), u32(t.Seq), unb64(t.Epoch), unb64(t.Prev), flagByte(t.Locked), t.set())
}

func (t trust) set() []byte {
	b := cat(lp([]byte(t.RPID)), []byte{byte(len(t.Origins))})
	for _, o := range t.Origins {
		b = append(b, lp([]byte(o))...)
	}
	b = append(b, byte(len(t.Passkeys)))
	for _, p := range t.Passkeys {
		b = cat(b, lp(unb64(p.ID)), u32(uint32(p.Alg)), lp(unb64(p.Key)), u64(p.AddedAt), unb64(p.AAGUID), flagByte(p.Syncable))
		if t.NamesKey != "" {
			b = cat(b, []byte{p.Transports}, lp(unb64(p.SealedName)))
		}
	}
	return cat(b, unb64(t.NamesKey))
}

func flagByte(v bool) []byte {
	if v {
		return []byte{1}
	}
	return []byte{0}
}

// Two statements under one touch.
func changeWithPass(t trust, p passFields) []byte {
	return cat(tag("lem-lock-change-with-pass-v1"), lp(t.change()), lp(p.encode()))
}

// The first state, always at sequence 1 and locked, with the lock ID for its epoch, and the pass signed
// with it.
func (t trust) first(p passFields) []byte {
	return cat(tag("lem-lock-first"+t.version()), unb64(t.LockID), lp([]byte(t.AccountID)), t.set(), lp(p.encode()))
}

func (t trust) change() []byte { return t.encode("lem-lock-change") }
func (t trust) state() []byte  { return t.encode("lem-lock-state") }
func (t trust) head() string   { return b64(hash(cat(tag("lem-lock-head-v1"), t.state()))) }

// What follows this state when nothing but the number changes, bent as the case asks.
func (t trust) next(bend func(*trust)) trust {
	n := t
	n.Seq, n.Prev = t.Seq+1, t.head()
	n.Origins = append([]string(nil), t.Origins...)
	n.Passkeys = append([]passkey(nil), t.Passkeys...)
	if bend != nil {
		bend(&n)
	}
	return n
}

func (p passFields) encode() []byte {
	return cat(tag("lem-lock-pass-v1"), unb64(p.LockID), lp([]byte(p.AccountID)), lp(unb64(p.BrowserKey)), u64(p.IssuedAt), u64(p.NotAfter), unb64(p.Epoch))
}

// One assertion, from the parts a case may bend.
type attempt struct {
	by        authenticator
	statement []byte
	// The client data's members, in order; nil is what a browser sends.
	client []byte
	rpID   string
	flags  byte
	count  uint32
	extra  []byte
	sig    func([]byte) []byte
	id     []byte
	signer *authenticator
	// Bends the authenticator data once it is signed.
	after func([]byte)
}

const (
	up = 0x01
	uv = 0x04
	be = 0x08
	bs = 0x10
)

func clientData(typ string, challenge []byte, origin, rest string) []byte {
	return []byte(fmt.Sprintf(`{"type":%q,"challenge":%q,"origin":%q%s}`, typ, b64(challenge), origin, rest))
}

func newAttempt(by authenticator, statement []byte) attempt {
	return attempt{by: by, statement: statement, rpID: rpID, flags: up | uv,
		client: clientData("webauthn.get", hash(statement), origin, `,"crossOrigin":false`)}
}

func (a attempt) parts() [][]byte {
	auth := cat(hash([]byte(a.rpID)), []byte{a.flags}, u32(a.count), a.extra)
	signer := a.by
	if a.signer != nil {
		signer = *a.signer
	}
	sig := signer.sign(auth, a.client)
	if signer.alg == -7 {
		sig = parseDER(sig).half(false).der()
	}
	if a.sig != nil {
		sig = a.sig(sig)
	}
	id := a.by.id
	if a.id != nil {
		id = a.id
	}
	if a.after != nil {
		a.after(auth)
	}
	return [][]byte{a.statement, id, auth, a.client, sig}
}

func (a attempt) signed() []byte {
	var b []byte
	for _, p := range a.parts() {
		b = append(b, lp(p)...)
	}
	return b
}

var (
	genesisKey  = p256Key("genesis")
	lockID      = b64(hash(cat(tag("lem-lock-id-v1"), point(genesisKey))))
	otherLockID = b64(stream("other lock id", 32))
	noAAGUID    = b64(make([]byte, 16))
	none        = b64(make([]byte, 32))
)

// An epoch some browser chose.
func epoch(label string) string { return b64(stream("epoch "+label, 32)) }

// The same but for the last bit.
func almost(epoch string) string {
	b := unb64(epoch)
	b[31] ^= 1
	return b64(b)
}

func rawSign(k *ecdsa.PrivateKey, msg []byte) ecdsaSig {
	return parseDER(must(k.Sign(nil, hash(msg), crypto.SHA256))).half(false)
}

// What a lock's own key signs, once.
func genesis(k *ecdsa.PrivateKey, first []byte) []byte {
	return cat(point(k), rawSign(k, cat(tag("lem-lock-genesis-v1"), hash(first))).raw())
}

func build() corpus {
	c := firstVersion()
	secondVersion(&c)
	return c
}

func firstVersion() corpus {
	phone, laptop, windows := es256("phone"), es256("laptop"), authenticator{id: stream("windows id", 32), alg: -257, key: rsaKey("windows", 2048)}
	browser, otherBrowser := p256Key("browser"), p256Key("other browser")

	base := trust{LockID: lockID, AccountID: account, Seq: 4, Epoch: epoch("base"), Prev: b64(stream("head at 3", 32)), Locked: true, RPID: rpID,
		Origins: []string{origin, "https://lem.example:8443"}, Passkeys: []passkey{phone.entry(), windows.entry()}}
	unlocked := base
	unlocked.Locked = false
	c := corpus{
		Comment: "Lock corpus, generated by internal/protocol/lock/corpusgen from fixed test keys and consumed by internal/protocol/lock (Go) and web/dashboard/src/lock (browser). " +
			"Byte strings are unpadded base64url. want is the refusal's code, empty when accepted. Each refused case differs from an accepted one only in what its id names. Regenerate deliberately, never to make a red test green.",
		Version: 1,
		States:  map[string]string{"base": b64(base.state()), "unlocked": b64(unlocked.state())},
	}

	pass := passFields{LockID: lockID, AccountID: account, BrowserKey: b64(point(browser)), IssuedAt: now - day, NotAfter: now + 29*day, Epoch: base.Epoch}

	statements(&c, pass, base)
	passCases(&c, pass, base.next(nil), phone, laptop, windows)
	changeCases(&c, pass, base, phone, laptop, windows)
	history(&c, pass, base, phone, laptop, windows)
	fileCases(&c, base)
	proofCases(&c, pass, base, phone, browser, otherBrowser)
	vouchCases(&c, pass, base, phone, browser, otherBrowser)
	return c
}

func statements(c *corpus, pass passFields, base trust) {
	add := func(id, kind, want string, engineOnly bool, fields any, enc []byte) {
		c.Statements = append(c.Statements, statementCase{ID: id, Kind: kind, Want: want, EngineOnly: engineOnly, Fields: fields, Encoding: b64(enc), Challenge: b64(hash(enc))})
	}
	p := func(id, want string, engineOnly bool, bend func(*passFields)) {
		f := pass
		if bend != nil {
			bend(&f)
		}
		add(id, "pass", want, engineOnly, f, f.encode())
	}
	ch := func(id, want string, engineOnly bool, bend func(*trust)) {
		f := base.next(bend)
		add(id, "change", want, engineOnly, f, f.change())
	}

	p("pass", "", false, nil)
	p("pass-longest-account", "", false, func(f *passFields) { f.AccountID = strings.Repeat("a", 255) })
	p("pass-largest-time", "", false, func(f *passFields) { f.NotAfter = maxSafe })
	p("pass-lock-id-zero", "lock-id", false, func(f *passFields) { f.LockID = none })
	p("pass-account-empty", "account-id", false, func(f *passFields) { f.AccountID = "" })
	p("pass-account-too-long", "account-id", false, func(f *passFields) { f.AccountID = strings.Repeat("a", 256) })
	p("pass-account-space", "account-id", false, func(f *passFields) { f.AccountID = "u 1" })
	p("pass-account-delete", "account-id", false, func(f *passFields) { f.AccountID = "u\x7f" })
	key := unb64(pass.BrowserKey)
	p("pass-key-short", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(key[:64]) })
	p("pass-key-other-form", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(cat([]byte{5}, key[1:])) })
	p("pass-key-compressed", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(cat([]byte{2 + key[64]&1}, key[1:33])) })
	p("pass-key-off-curve", "browser-key", true, func(f *passFields) { f.BrowserKey = b64(cat(key[:64], []byte{key[64] ^ 1})) })
	p("pass-epoch-zero", "epoch", false, func(f *passFields) { f.Epoch = none })
	p("pass-epoch-zero-but-for-the-last-bit", "", false, func(f *passFields) { f.Epoch = almost(none) })
	p("pass-issued-too-large", "number", false, func(f *passFields) { f.IssuedAt = maxSafe + 1 })
	p("pass-not-after-too-large", "number", false, func(f *passFields) { f.NotAfter = maxSafe + 1 })

	ch("change", "", false, nil)
	ch("change-unlock", "", false, func(f *trust) { f.Locked = false })
	many := func(n int) (out []passkey) {
		for i := range n {
			out = append(out, es256(fmt.Sprint("many ", i)).entry())
		}
		return out
	}
	origins := func(n int) (out []string) {
		for i := range n {
			out = append(out, fmt.Sprintf("https://o%d.lem.example", i))
		}
		return out
	}
	ch("change-largest-set", "", false, func(f *trust) { f.Passkeys, f.Origins = many(8), origins(8) })
	ch("change-credential-shortest", "", false, func(f *trust) { f.Passkeys[0].ID = b64(stream("id", 16)) })
	ch("change-credential-longest", "", false, func(f *trust) { f.Passkeys[0].ID = b64(stream("id", 1023)) })
	ch("change-rsa-4096", "", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublic("4096", 4096)) })
	ch("change-lock-id-zero", "lock-id", false, func(f *trust) { f.LockID = none })
	ch("change-previous-zero", "previous", false, func(f *trust) { f.Prev = none })
	ch("change-account-empty", "account-id", false, func(f *trust) { f.AccountID = "" })
	ch("change-sequence-zero", "number", false, func(f *trust) { f.Seq = 0 })
	ch("change-sequence-last", "", false, func(f *trust) { f.Seq = lastSeq })
	ch("change-sequence-past-the-last", "number", false, func(f *trust) { f.Seq = lastSeq + 1 })
	ch("change-epoch-zero", "epoch", false, func(f *trust) { f.Epoch = none })
	ch("change-aaguid-unknown", "", false, func(f *trust) { f.Passkeys[0].AAGUID = noAAGUID })
	ch("change-added-too-large", "number", false, func(f *trust) { f.Passkeys[0].AddedAt = maxSafe + 1 })
	ch("change-rp-id-empty", "rp-id", false, func(f *trust) { f.RPID = "" })
	ch("change-rp-id-upper-case", "rp-id", false, func(f *trust) { f.RPID = "Lem.example" })
	// Four labels of 61 with the three dots between them are 247 characters, and an origin on that
	// host is 255.
	longest := strings.Repeat(strings.Repeat("a", 61)+".", 3) + strings.Repeat("a", 61)
	ch("change-rp-id-longest", "", false, func(f *trust) { f.RPID, f.Origins = longest, []string{"https://" + longest} })
	ch("change-rp-id-too-long", "rp-id", false, func(f *trust) { f.RPID = longest + "a" })
	ch("change-no-origin", "origins", false, func(f *trust) { f.Origins = []string{} })
	ch("change-nine-origins", "origins", false, func(f *trust) { f.Origins = origins(9) })
	ch("change-origin-twice", "origins", false, func(f *trust) { f.Origins[1] = f.Origins[0] })
	ch("change-origin-http", "origins", false, func(f *trust) { f.Origins[1] = "http://lem.example" })
	ch("change-origin-default-port", "origins", false, func(f *trust) { f.Origins[1] = "https://lem.example:443" })
	ch("change-origin-upper-case", "origins", false, func(f *trust) { f.Origins[1] = "https://App.lem.example" })
	ch("change-origin-other-site", "origins", false, func(f *trust) { f.Origins[1] = "https://other.example" })
	ch("change-origin-suffix-without-dot", "origins", false, func(f *trust) { f.Origins[1] = "https://evillem.example" })
	ch("change-no-passkey", "passkeys", false, func(f *trust) { f.Passkeys = []passkey{} })
	ch("change-nine-passkeys", "passkeys", false, func(f *trust) { f.Passkeys = many(9) })
	ch("change-credential-twice", "passkeys", false, func(f *trust) { f.Passkeys[1].ID = f.Passkeys[0].ID })
	ch("change-key-twice", "passkeys", false, func(f *trust) {
		f.Passkeys[1] = f.Passkeys[0]
		f.Passkeys[1].ID = b64(stream("another id", 32))
	})
	ch("change-credential-too-short", "passkeys", false, func(f *trust) { f.Passkeys[0].ID = b64(stream("id", 15)) })
	ch("change-credential-too-long", "passkeys", false, func(f *trust) { f.Passkeys[0].ID = b64(stream("id", 1024)) })
	ch("change-algorithm-eddsa", "algorithm", false, func(f *trust) { f.Passkeys[0].Alg = -8 })
	ch("change-algorithm-of-other-key", "public-key", false, func(f *trust) { f.Passkeys[0].Alg = -257 })
	ch("change-rsa-as-es256", "public-key", false, func(f *trust) { f.Passkeys[1].Alg = -7 })
	ch("change-rsa-1024", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublic("1024", 1024)) })
	ch("change-rsa-2040", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublic("2040", 2040)) })
	ch("change-rsa-4104", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublic("4104", 4104)) })
	ch("change-rsa-too-long", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublic("8192", 8192)) })
	ch("change-rsa-trailing-byte", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(cat(rsaPublic("2048", 2048), []byte{0})) })
	ch("change-rsa-modulus-even", "public-key", false, func(f *trust) {
		n := rsaModulus("2048", 2048)
		f.Passkeys[1].Key = b64(rsaPublicWith(n.SetBit(n, 0, 0), 65537))
	})
	ch("change-rsa-exponent-3", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublicWith(rsaModulus("2048", 2048), 3)) })
	ch("change-rsa-exponent-other", "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(rsaPublicWith(rsaModulus("2048", 2048), 65539)) })
	// The same key written another way, and lengths that do not add up.
	long := func(tag byte, b ...[]byte) []byte {
		c := cat(b...)
		return cat([]byte{tag, 0x82, byte(len(c) >> 8), byte(len(c))}, c)
	}
	rsaWritten := func(id string, unused byte, modulus []byte) {
		key := long(0x30, long(0x02, modulus), []byte{0x02, 0x03, 0x01, 0x00, 0x01})
		algorithm := rsaPublic("2048", 2048)[4:19]
		ch("change-rsa-"+id, "public-key", false, func(f *trust) { f.Passkeys[1].Key = b64(long(0x30, algorithm, long(0x03, []byte{unused}, key))) })
	}
	modulus := rsaModulus("2048", 2048).Bytes()
	rsaWritten("modulus-padded", 0, cat([]byte{0, 0}, modulus))
	rsaWritten("modulus-negative", 0, modulus)
	rsaWritten("unused-bits", 1, cat([]byte{0}, modulus))
	for _, l := range []struct {
		at int
		id string
	}{{3, "whole"}, {22, "bit-string"}, {27, "key"}, {31, "modulus"}} {
		ch("change-rsa-length-of-"+l.id, "public-key", false, func(f *trust) {
			k := rsaPublic("2048", 2048)
			k[l.at]++
			f.Passkeys[1].Key = b64(k)
		})
	}
	ch("change-p384", "public-key", false, func(f *trust) {
		k := must(ecdsa.ParseRawPrivateKey(elliptic.P384(), stream("p384", 48)))
		f.Passkeys[0].Key = b64(spki(k.Public()))
	})
	phoneKey := unb64(base.Passkeys[0].Key)
	ch("change-key-trailing-byte", "public-key", false, func(f *trust) { f.Passkeys[0].Key = b64(cat(phoneKey, []byte{0})) })
	ch("change-key-off-curve", "public-key", true, func(f *trust) {
		f.Passkeys[0].Key = b64(cat(phoneKey[:90], []byte{phoneKey[90] ^ 1}))
	})
	// The same P-256 key as a bit string four bits shorter, its zeros left out at the front: a parser
	// that aligns the bits reads the same key.
	ch("change-key-shifted", "public-key", false, func(f *trust) {
		point := new(big.Int).SetBytes(phoneKey[26:])
		f.Passkeys[0].Key = b64(cat(phoneKey[:25], []byte{4}, point.Lsh(point, 4).FillBytes(make([]byte, 65))))
	})
	// And with its length written the long way.
	ch("change-key-long-length", "public-key", false, func(f *trust) {
		f.Passkeys[0].Key = b64(cat([]byte{0x30, 0x81, 0x59}, phoneKey[2:]))
	})

	type both struct {
		trust
		Pass passFields `json:"pass"`
	}
	ofFirst := pass
	ofFirst.Epoch = lockID
	first := func(id, want string, bend func(*both)) {
		f := both{base, ofFirst}
		f.Seq, f.Epoch, f.Prev = 1, lockID, none
		f.Passkeys = append([]passkey(nil), f.Passkeys...)
		if bend != nil {
			bend(&f)
		}
		add(id, "first", want, false, f, f.trust.first(f.Pass))
	}
	first("first", "", nil)
	first("first-lock-id-zero", "lock-id", func(f *both) { f.LockID = none })
	first("first-account-empty", "account-id", func(f *both) { f.AccountID = "" })
	first("first-no-origin", "origins", func(f *both) { f.Origins = []string{} })
	first("first-rsa-1024", "public-key", func(f *both) { f.Passkeys[1].Key = b64(rsaPublic("1024", 1024)) })
	first("first-pass-epoch-zero", "epoch", func(f *both) { f.Pass.Epoch = none })

	withPass := func(id, want string, bend func(*both)) {
		f := both{base.next(nil), pass}
		if bend != nil {
			bend(&f)
		}
		add(id, "change-with-pass", want, false, f, changeWithPass(f.trust, f.Pass))
	}
	withPass("change-with-pass", "", nil)
	withPass("change-with-pass-epoch-zero", "epoch", func(f *both) { f.Pass.Epoch = none })
	withPass("change-with-pass-no-origin", "origins", func(f *both) { f.Origins = []string{} })

	add("state", "state", "", false, base, base.state())
	c.Statements[len(c.Statements)-1].Head = base.head()
}

func passCases(c *corpus, pass passFields, next trust, phone, laptop, windows authenticator) {
	enc := pass.encode()
	add := func(id, want string, signed []byte) {
		c.Cases = append(c.Cases, signedCase{ID: "pass-" + id, Do: "pass", State: "base", Now: now, Signed: b64(signed), Want: want})
	}
	try := func(id, want string, by authenticator, bend func(*attempt)) {
		a := newAttempt(by, enc)
		if bend != nil {
			bend(&a)
		}
		add(id, want, a.signed())
	}
	fields := func(id, want string, bend func(*passFields)) {
		f := pass
		bend(&f)
		add(id, want, newAttempt(phone, f.encode()).signed())
	}
	client := func(id, want string, data []byte) {
		try(id, want, phone, func(a *attempt) { a.client = data })
	}
	good := hash(enc)

	try("es256", "", phone, nil)
	p := newAttempt(phone, enc).parts()
	c.Packaging = packaging{Statement: b64(p[0]), CredentialID: b64(p[1]), AuthenticatorData: b64(p[2]), ClientDataJSON: b64(p[3]), Signature: b64(p[4]), Signed: b64(newAttempt(phone, enc).signed())}
	try("rs256", "", windows, nil)
	try("passkey-signature-high-s", "", phone, func(a *attempt) { a.sig = func(b []byte) []byte { return parseDER(b).half(true).der() } })
	// One signature has one encoding. Each of these is the true one written another way.
	der := func(id string, bend func(ecdsaSig) []byte) {
		try("passkey-signature-"+id, "not-signed", phone, func(a *attempt) { a.sig = func(b []byte) []byte { return bend(parseDER(b).half(false)) } })
	}
	integer := func(b []byte) []byte { return cat([]byte{2, byte(len(b))}, b) }
	sequence := func(b ...[]byte) []byte { c := cat(b...); return cat([]byte{0x30, byte(len(c))}, c) }
	plain := func(s ecdsaSig) (r, l []byte) {
		b := s.der()
		return b[2 : 4+b[3]], b[4+b[3]:]
	}
	der("other-tag", func(s ecdsaSig) []byte { b := s.der(); b[0] = 0x31; return b })
	der("length-off-by-one", func(s ecdsaSig) []byte { b := s.der(); b[1]++; return b })
	der("integer-other-tag", func(s ecdsaSig) []byte { b := s.der(); b[2] = 0x03; return b })
	der("integer-padded", func(s ecdsaSig) []byte {
		r, _ := plain(s)
		return sequence(r, integer(cat([]byte{0}, s.S.FillBytes(make([]byte, 32)))))
	})
	der("integer-negative", func(s ecdsaSig) []byte { r, _ := plain(s); return sequence(r, integer(s.half(true).S.Bytes())) })
	der("integer-too-long", func(s ecdsaSig) []byte {
		_, l := plain(s)
		return sequence(integer(cat([]byte{1}, make([]byte, 32))), l)
	})
	der("integer-more", func(s ecdsaSig) []byte { r, l := plain(s); return sequence(r, l, integer([]byte{1})) })
	der("integer-missing", func(s ecdsaSig) []byte { r, _ := plain(s); return sequence(r) })
	try("synced-passkey", "", phone, func(a *attempt) { a.flags |= be | bs })
	try("counter", "", phone, func(a *attempt) { a.count = 41 })
	client("cross-origin-absent", "", clientData("webauthn.get", good, origin, ""))
	client("second-origin", "", clientData("webauthn.get", good, "https://lem.example:8443", `,"crossOrigin":false`))
	client("unknown-member", "", clientData("webauthn.get", good, origin, `,"crossOrigin":false,"other_keys_can_be_added_here":"do not compare clientDataJSON against a template"`))
	base := len(clientData("webauthn.get", good, origin, `,"x":""`))
	client("client-data-largest", "", clientData("webauthn.get", good, origin, `,"x":"`+strings.Repeat("a", 4096-base)+`"`))

	client("type-create", "type", clientData("webauthn.create", good, origin, ""))
	client("type-absent", "type", []byte(fmt.Sprintf(`{"challenge":%q,"origin":%q}`, b64(good), origin)))
	client("type-other-case", "type", []byte(fmt.Sprintf(`{"Type":"webauthn.get","challenge":%q,"origin":%q}`, b64(good), origin)))
	otherPass := pass
	otherPass.NotAfter--
	client("challenge-of-another-pass", "challenge", clientData("webauthn.get", hash(otherPass.encode()), origin, ""))
	client("challenge-under-change-tag", "challenge", clientData("webauthn.get", hash(cat(tag("lem-lock-change-v1"), enc[len(tag("lem-lock-pass-v1")):])), origin, ""))
	client("challenge-padded", "challenge", []byte(fmt.Sprintf(`{"type":"webauthn.get","challenge":"%s=","origin":%q}`, b64(good), origin)))
	client("challenge-not-text", "challenge", []byte(fmt.Sprintf(`{"type":"webauthn.get","challenge":1,"origin":%q}`, origin)))
	client("challenge-absent", "challenge", []byte(fmt.Sprintf(`{"type":"webauthn.get","origin":%q}`, origin)))
	client("origin-other-site", "origin", clientData("webauthn.get", good, "https://other.example", ""))
	client("origin-below-rp-id-not-in-set", "origin", clientData("webauthn.get", good, "https://r1.lem.example", ""))
	client("origin-other-port", "origin", clientData("webauthn.get", good, origin+":444", ""))
	client("origin-absent", "origin", []byte(fmt.Sprintf(`{"type":"webauthn.get","challenge":%q}`, b64(good))))
	client("cross-origin-true", "cross-origin", clientData("webauthn.get", good, origin, `,"crossOrigin":true`))
	client("cross-origin-text", "cross-origin", clientData("webauthn.get", good, origin, `,"crossOrigin":"false"`))
	client("cross-origin-null", "cross-origin", clientData("webauthn.get", good, origin, `,"crossOrigin":null`))
	client("top-origin", "cross-origin", clientData("webauthn.get", good, origin, `,"crossOrigin":false,"topOrigin":"https://other.example"`))
	client("duplicate-member", "client-data", clientData("webauthn.get", good, origin, `,"origin":"https://app.lem.example"`))
	client("duplicate-member-other-case", "client-data", clientData("webauthn.get", good, origin, `,"Origin":"https://app.lem.example"`))
	client("client-data-trailing", "client-data", cat(clientData("webauthn.get", good, origin, ""), []byte("{}")))
	client("client-data-byte-order-mark", "client-data", cat([]byte("\xef\xbb\xbf"), clientData("webauthn.get", good, origin, "")))
	client("client-data-not-utf8", "client-data", clientData("webauthn.get", good, origin, ",\"x\":\"\xff\""))
	client("client-data-a-list", "client-data", []byte("[]"))
	client("client-data-null", "client-data", []byte("null"))
	client("client-data-a-number", "client-data", []byte("1"))
	client("member-nested-deepest", "", clientData("webauthn.get", good, origin, `,"x":[[[1]]]`))
	client("member-nested-too-deep", "client-data", clientData("webauthn.get", good, origin, `,"x":[[[[1]]]]`))
	client("duplicate-member-nested", "client-data", clientData("webauthn.get", good, origin, `,"x":{"a":1,"A":2}`))
	client("client-data-not-json", "client-data", []byte("webauthn.get"))
	client("client-data-too-long", "size", clientData("webauthn.get", good, origin, `,"x":"`+strings.Repeat("a", 4097-base)+`"`))

	try("authenticator-data-trailing-byte", "authenticator-data", phone, func(a *attempt) { a.extra = []byte{0} })
	try("authenticator-data-credential", "authenticator-data", phone, func(a *attempt) { a.flags |= 0x40 })
	extensionCases(try, phone)
	try("authenticator-data-too-long", "size", phone, func(a *attempt) { a.extra = make([]byte, 1025-37) })
	try("rp-id-other", "rp-id-hash", phone, func(a *attempt) { a.rpID = "app.lem.example" })
	try("user-present-clear", "user-present", phone, func(a *attempt) { a.flags &^= up })
	try("user-verified-clear", "user-verified", phone, func(a *attempt) { a.flags &^= uv })
	try("backed-up-not-eligible", "backup-state", phone, func(a *attempt) { a.flags |= bs })

	short := newAttempt(phone, enc).parts()
	short[2] = short[2][:36]
	var b []byte
	for _, p := range short {
		b = append(b, lp(p)...)
	}
	add("authenticator-data-short", "authenticator-data", b)

	try("credential-unknown", "not-signed", laptop, nil)
	try("credential-of-other-passkey", "not-signed", phone, func(a *attempt) { a.id = windows.id })
	try("credential-too-long", "size", phone, func(a *attempt) { a.id = stream("id", 1024) })
	try("signed-by-other-key", "not-signed", phone, func(a *attempt) { a.signer = &laptop })
	try("rs256-signature-bent", "not-signed", windows, func(a *attempt) {
		a.sig = func(b []byte) []byte { b[len(b)-1] ^= 1; return b }
	})
	try("signature-trailing-byte", "not-signed", phone, func(a *attempt) { a.sig = func(b []byte) []byte { return append(b, 0) } })
	try("signature-raw", "not-signed", phone, func(a *attempt) { a.sig = func(b []byte) []byte { return parseDER(b).raw() } })
	try("signature-empty", "not-signed", phone, func(a *attempt) { a.sig = func([]byte) []byte { return nil } })
	try("signature-too-long", "size", phone, func(a *attempt) { a.sig = func(b []byte) []byte { return append(b, make([]byte, 513-len(b))...) } })

	fields("lifetime-longest", "", func(f *passFields) { f.IssuedAt, f.NotAfter = now, now+30*day })
	fields("lifetime-one-second-over", "lifetime", func(f *passFields) { f.IssuedAt, f.NotAfter = now, now+30*day+1 })
	fields("lifetime-none", "lifetime", func(f *passFields) { f.IssuedAt, f.NotAfter = now+60, now+60 })
	fields("lifetime-backwards", "lifetime", func(f *passFields) { f.IssuedAt, f.NotAfter = now+60, now+30 })
	fields("issued-two-minutes-ahead", "", func(f *passFields) { f.IssuedAt, f.NotAfter = now+120, now+day })
	fields("issued-over-two-minutes-ahead", "issued-ahead", func(f *passFields) { f.IssuedAt, f.NotAfter = now+121, now+day })
	fields("last-second", "", func(f *passFields) { f.NotAfter = now + 1 })
	fields("expired-this-second", "expired", func(f *passFields) { f.NotAfter = now })
	fields("of-another-epoch", "epoch", func(f *passFields) { f.Epoch = epoch("another") })
	fields("of-almost-the-epoch", "epoch", func(f *passFields) { f.Epoch = almost(f.Epoch) })
	fields("of-the-first-epoch", "epoch", func(f *passFields) { f.Epoch = lockID })
	fields("other-account", "other-account", func(f *passFields) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
	fields("other-lock", "other-lock", func(f *passFields) { f.LockID = otherLockID })
	fields("browser-key-off-curve", "browser-key", func(f *passFields) {
		k := unb64(f.BrowserKey)
		k[64] ^= 1
		f.BrowserKey = b64(k)
	})
	statement := func(id, want string, s []byte) { add(id, want, newAttempt(phone, s).signed()) }
	statement("statement-is-a-change", "kind", next.change())
	statement("statement-trailing-byte", "encoding", cat(enc, []byte{0}))
	statement("statement-truncated", "encoding", enc[:len(enc)-1])
	statement("statement-tag-truncated", "kind", enc[:10])
	statement("statement-too-long", "size", cat(enc, make([]byte, 16<<10+1-len(enc))))

	c.Cases = append(c.Cases, signedCase{ID: "pass-with-lock-off", Do: "pass", State: "unlocked", Now: now, Signed: b64(newAttempt(phone, enc).signed()), Want: "not-locked"})

	whole := newAttempt(phone, enc).signed()
	add("signed-trailing-byte", "encoding", cat(whole, []byte{0}))
	add("signed-truncated", "encoding", whole[:len(whole)-1])
	add("signed-empty", "encoding", nil)
}

// What an authenticator may add at the end. Its content is nobody's business but the signature's.
func extensionCases(try func(id, want string, by authenticator, bend func(*attempt)), phone authenticator) {
	const ed = 0x80
	data := func(id, want string, b []byte) {
		try("extensions-"+id, want, phone, func(a *attempt) { a.flags, a.extra = a.flags|ed, b })
	}
	hmacSecret := cat([]byte{0xa1, 0x6b}, []byte("hmac-secret"), []byte{0x58, 32}, stream("hmac secret", 32))

	data("hmac-secret", "", hmacSecret)
	data("shortest", "", []byte{0xa0})
	data("longest", "", make([]byte, 1024-37))
	data("over-the-limit", "size", make([]byte, 1024-37+1))
	data("flag-without-data", "authenticator-data", nil)
	try("extensions-without-the-flag", "authenticator-data", phone, func(a *attempt) { a.extra = hmacSecret })
	try("extensions-beside-a-credential", "authenticator-data", phone, func(a *attempt) { a.flags, a.extra = a.flags|ed|0x40, hmacSecret })
	// Only the signature tells.
	try("extensions-altered-after-signing", "not-signed", phone, func(a *attempt) {
		a.flags, a.extra = a.flags|ed, hmacSecret
		a.after = func(auth []byte) { auth[len(auth)-1] ^= 1 }
	})
}

// The first state, 1,024 changes, and 256 that only take away.
const (
	fullSeq = 1 + 1024
	lastSeq = fullSeq + 256
)

func changeCases(c *corpus, pass passFields, base trust, phone, laptop, windows authenticator) {
	run := func(id, want, state string, by authenticator, statement []byte, after []byte) {
		sc := signedCase{ID: "change-" + id, Do: "change", State: state, Signed: b64(newAttempt(by, statement).signed()), Want: want}
		if want == "" {
			sc.After = b64(after)
		}
		c.Cases = append(c.Cases, sc)
	}
	unlocked := base
	unlocked.Locked = false
	change := func(id, want string, by authenticator, bend func(*trust)) {
		f := base.next(bend)
		run(id, want, "base", by, f.change(), f.state())
	}
	change("nothing-but-the-number", "", phone, nil)
	change("signed-with-rs256", "", windows, nil)
	change("add-passkey", "", phone, func(f *trust) { f.Passkeys = append(f.Passkeys, laptop.entry()) })
	change("remove-the-signer-and-every-pass", "", windows, func(f *trust) { f.Passkeys, f.Epoch = f.Passkeys[:1], epoch("next") })
	change("unlock", "", phone, func(f *trust) { f.Locked = false })
	change("origins", "", phone, func(f *trust) { f.Origins = []string{"https://new.lem.example"} })
	change("rp-id", "rp-id-changed", phone, func(f *trust) { f.RPID, f.Origins = "app.lem.example", []string{origin} })
	change("sequence-gap", "sequence", phone, func(f *trust) { f.Seq = 6 })
	change("sequence-repeated", "sequence", phone, func(f *trust) { f.Seq = 4 })
	// A passkey leaves only with the epoch. So does its key, or its name for the same key.
	change("remove-passkey-in-the-same-epoch", "epoch", phone, func(f *trust) { f.Passkeys = f.Passkeys[:1] })
	otherKey := func(f *trust) { f.Passkeys[1].Alg, f.Passkeys[1].Key = -7, laptop.entry().Key }
	change("other-key-under-the-same-credential-in-the-same-epoch", "epoch", phone, otherKey)
	change("other-key-under-the-same-credential", "", phone, func(f *trust) { otherKey(f); f.Epoch = epoch("next") })
	change("other-key-of-the-same-kind-under-the-same-credential-in-the-same-epoch", "epoch", windows, func(f *trust) { f.Passkeys[0].Key = laptop.entry().Key })
	change("remove-passkey-and-almost-the-same-epoch", "", phone, func(f *trust) { f.Passkeys, f.Epoch = f.Passkeys[:1], almost(f.Epoch) })
	change("other-credential-for-the-same-key-in-the-same-epoch", "epoch", phone, func(f *trust) { f.Passkeys[1].ID = b64(stream("another id", 32)) })
	change("remove-passkey-and-add-another-in-the-same-epoch", "epoch", phone, func(f *trust) { f.Passkeys[1] = laptop.entry() })
	change("remove-passkey-and-lock-off-in-the-same-epoch", "epoch", phone, func(f *trust) { f.Passkeys, f.Locked = f.Passkeys[:1], false })
	change("labels-and-order-in-the-same-epoch", "", phone, func(f *trust) {
		f.Passkeys[0], f.Passkeys[1] = f.Passkeys[1], f.Passkeys[0]
		f.Passkeys[0].AddedAt++
		f.Passkeys[0].AAGUID, f.Passkeys[0].Syncable = noAAGUID, !f.Passkeys[0].Syncable
	})
	change("another-epoch", "", phone, func(f *trust) { f.Epoch = epoch("next") })
	change("no-epoch", "epoch", phone, func(f *trust) { f.Epoch = none })
	change("other-account", "other-account", phone, func(f *trust) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
	change("other-lock", "other-lock", phone, func(f *trust) { f.LockID = otherLockID })
	change("signed-by-the-passkey-it-adds", "not-signed", laptop, func(f *trust) { f.Passkeys = append(f.Passkeys, laptop.entry()) })
	change("no-passkey", "passkeys", phone, func(f *trust) { f.Passkeys = nil })

	// The owner was shown a state with a passkey slipped into it, and signed what follows that.
	shown := base
	shown.Passkeys = append([]passkey{laptop.entry()}, base.Passkeys...)
	change("after-a-state-with-a-passkey-slipped-in", "head", phone, func(f *trust) { f.Prev, f.Passkeys = shown.head(), shown.Passkeys })
	change("after-the-state-before", "head", phone, func(f *trust) { f.Prev = base.Prev })

	run("after-lock-off", "not-locked", "unlocked", phone, unlocked.next(nil).change(), nil)
	run("on-again-after-lock-off", "not-locked", "unlocked", phone, unlocked.next(func(f *trust) { f.Locked = true }).change(), nil)

	// At the end of the chain only what takes away has room.
	at := func(name string, seq uint32) func(id, want string, bend func(*trust)) {
		s := base
		s.Seq = seq
		s.Passkeys = append([]passkey{laptop.entry()}, base.Passkeys...)
		c.States[name] = b64(s.state())
		return func(id, want string, bend func(*trust)) {
			f := s.next(bend)
			run(name+"-"+id, want, name, phone, f.change(), f.state())
		}
	}
	at("nearly-full", fullSeq-1)("anything", "", nil)
	full := at("full", fullSeq)
	full("nothing", "chain-full", nil)
	full("remove-passkey", "", func(f *trust) { f.Epoch, f.Passkeys = epoch("next"), f.Passkeys[1:] })
	full("remove-passkey-in-the-same-epoch", "epoch", func(f *trust) { f.Passkeys = f.Passkeys[1:] })
	full("almost-the-same-epoch", "", func(f *trust) { f.Epoch = almost(f.Epoch) })
	full("raise-epoch", "", func(f *trust) { f.Epoch = epoch("next") })
	full("lock-off", "", func(f *trust) { f.Locked = false })
	full("raise-epoch-and-replace-passkey", "chain-full", func(f *trust) { f.Epoch, f.Passkeys = epoch("next"), append(f.Passkeys[1:], es256("another").entry()) })
	full("raise-epoch-and-add-origin", "chain-full", func(f *trust) { f.Epoch, f.Origins = epoch("next"), append(f.Origins, "https://new.lem.example") })
	full("raise-epoch-and-drop-origin", "chain-full", func(f *trust) { f.Epoch, f.Origins = epoch("next"), f.Origins[:1] })
	alter := func(id string, bend func(*passkey)) {
		full("remove-passkey-and-alter-"+id, "chain-full", func(f *trust) { f.Epoch, f.Passkeys = epoch("next"), f.Passkeys[1:]; bend(&f.Passkeys[1]) })
	}
	alter("credential", func(p *passkey) { p.ID = b64(stream("another id", 32)) })
	alter("key", func(p *passkey) { p.Key = b64(rsaPublic("2048", 2048)) })
	alter("algorithm-and-key", func(p *passkey) { p.Alg, p.Key = -7, es256("another").entry().Key })
	alter("added", func(p *passkey) { p.AddedAt++ })
	alter("aaguid", func(p *passkey) { p.AAGUID = noAAGUID })
	alter("syncable", func(p *passkey) { p.Syncable = !p.Syncable })
	at("last-but-one", lastSeq-2)("raise-epoch", "", func(f *trust) { f.Epoch = epoch("next") })
	final := at("last", lastSeq-1)
	final("raise-epoch", "chain-full", func(f *trust) { f.Epoch = epoch("next") })
	final("lock-off", "", func(f *trust) { f.Locked = false })

	next := base.next(nil)
	run("first-over-a-state", "kind", "base", phone, base.first(pass), nil)
	run("statement-is-a-pass", "kind", "base", phone, pass.encode(), nil)
	run("statement-is-a-state", "kind", "base", phone, next.state(), nil)
	e := next.change()
	run("statement-trailing-byte", "encoding", "base", phone, cat(e, []byte{0}), nil)
	bent := bytes.Clone(e)
	bent[len(tag("lem-lock-change-v1"))+32+2+len(account)+4+32+32] = 2
	run("locked-neither-0-nor-1", "encoding", "base", phone, bent, nil)

	a := newAttempt(phone, e)
	a.flags &^= uv
	c.Cases = append(c.Cases, signedCase{ID: "change-user-verified-clear", Do: "change", State: "base", Signed: b64(a.signed()), Want: "user-verified"})
}

// Machines that differ in what they have seen.
func history(c *corpus, pass passFields, base trust, phone, stolen, windows authenticator) {
	change := func(by authenticator, t trust) string { return b64(newAttempt(by, t.change()).signed()) }
	try := func(id, do, want, state, signed string, after *trust) {
		sc := signedCase{ID: "history-" + id, Do: do, State: state, Signed: signed, Want: want}
		if do == "pass" {
			sc.Now = now
		}
		if after != nil {
			sc.After = b64(after.state())
		}
		c.Cases = append(c.Cases, sc)
	}

	// A passkey added, then removed and every pass cancelled. A machine that joins afterwards
	// starts from the third state and must take nothing older.
	one := base
	one.Seq, one.Epoch, one.Prev = 1, lockID, none
	two := one.next(func(t *trust) { t.Passkeys = append(t.Passkeys, stolen.entry()) })
	three := two.next(func(t *trust) { t.Passkeys, t.Epoch = t.Passkeys[:2], epoch("two") })
	off := one.next(func(t *trust) { t.Locked = false })
	c.States["one"], c.States["two"], c.States["three"] = b64(one.state()), b64(two.state()), b64(three.state())
	old := pass
	old.Epoch = one.Epoch
	signed := func(by authenticator, p passFields) string { return b64(newAttempt(by, p.encode()).signed()) }
	try("cancelled-pass", "pass", "epoch", "three", signed(phone, old), nil)
	old.Epoch = three.Epoch
	try("pass-by-the-removed-passkey", "pass", "not-signed", "three", signed(stolen, old), nil)
	try("pass-of-now", "pass", "", "three", signed(phone, old), nil)
	try("replayed-addition", "change", "head", "three", change(phone, two), nil)
	try("replayed-lock-off", "change", "head", "three", change(phone, off), nil)

	// Two Changes signed for one state: each machine took one, and neither follows the other's.
	left := base.next(func(t *trust) { t.Origins = t.Origins[:1] })
	right := base.next(func(t *trust) { t.Epoch = epoch("next") })
	c.States["left"], c.States["right"] = b64(left.state()), b64(right.state())
	leftNext := left.next(nil)
	try("next-on-its-own-branch", "change", "", "left", change(phone, leftNext), &leftNext)
	try("next-on-the-other-branch", "change", "head", "right", change(phone, leftNext), nil)

	// One touch for a Change and this browser's pass under it.
	both := func(id, want string, by authenticator, next trust, bend func(*passFields)) {
		p := pass
		p.Epoch = next.Epoch
		if bend != nil {
			bend(&p)
		}
		sc := signedCase{ID: "change-with-pass-" + id, Do: "change", State: "two", Signed: b64(newAttempt(by, changeWithPass(next, p)).signed()), Want: want}
		if want == "" {
			sc.After = b64(next.state())
		}
		c.Cases = append(c.Cases, sc)
	}
	both("removes-a-passkey", "", phone, three, nil)
	// A machine that catches up later needs the Change still.
	both("that-is-over", "", phone, three, func(p *passFields) { p.IssuedAt, p.NotAfter = now-60*day, now-31*day })
	// Nor does a machine whose clock is far behind refuse it.
	both("not-yet-begun", "", phone, three, func(p *passFields) { p.IssuedAt, p.NotAfter = now+365*day, now+390*day })
	both("by-the-removed-passkey", "not-signed", stolen, three, nil)
	both("of-the-old-epoch", "epoch", phone, three, func(p *passFields) { p.Epoch = one.Epoch })
	both("of-another-lock", "other-lock", phone, three, func(p *passFields) { p.LockID = otherLockID })
	both("of-another-account", "other-account", phone, three, func(p *passFields) { p.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
	both("too-long", "lifetime", phone, three, func(p *passFields) { p.NotAfter = p.IssuedAt + 30*day + 1 })
	both("turns-lock-off", "not-locked", phone, two.next(func(t *trust) { t.Locked = false }), nil)
	both("drops-the-origin-used", "origin", phone, two.next(func(t *trust) { t.Origins = t.Origins[1:] }), nil)
	both("after-another-state", "head", phone, one.next(nil).next(nil), nil)
	raw := func(id, want string, statement []byte) {
		c.Cases = append(c.Cases, signedCase{ID: "change-with-pass-" + id, Do: "change", State: "two", Signed: b64(newAttempt(phone, statement).signed()), Want: want})
	}
	whole := changeWithPass(three, old)
	twice := tag("lem-lock-change-with-pass-v1")
	raw("trailing-byte", "encoding", cat(whole, []byte{0}))
	raw("two-changes", "kind", cat(twice, lp(three.change()), lp(three.change())))
	raw("two-passes", "kind", cat(twice, lp(old.encode()), lp(old.encode())))
	raw("first-instead", "kind", cat(twice, lp(three.first(old)), lp(old.encode())))
	raw("tagged-first", "kind", three.first(old))
	// Afterwards it admits its browser like any pass.
	withPass := b64(newAttempt(phone, whole).signed())
	try("pass-signed-with-the-change", "pass", "", "three", withPass, nil)
	try("pass-signed-with-the-change-before-it", "pass", "epoch", "two", withPass, nil)
	c.Cases = append(c.Cases, signedCase{ID: "history-pass-signed-with-the-change-over", Do: "pass", State: "three", Now: now + 29*day, Signed: withPass, Want: "expired"})

	run := func(id, want string, from string, end trust, changes ...string) {
		r := runCase{ID: "run-" + id, State: from, Changes: append([]string{}, changes...), Head: end.head(), Want: want}
		if want == "" {
			r.After = b64(end.state())
		}
		c.Runs = append(c.Runs, r)
	}
	four := three.next(func(t *trust) { t.Passkeys, t.Epoch = t.Passkeys[1:], epoch("four") })
	second, third, fourth := change(phone, two), change(stolen, three), change(windows, four)
	// Two browsers sign the others out, each from the same state and in the same way. The control
	// plane drops the laptop's Change, and the owner's is taken. Nothing the laptop holds may count.
	laptops := two.next(func(t *trust) { t.Epoch = epoch("the laptop's") })
	owners := two.next(func(t *trust) { t.Epoch = epoch("the owner's") })
	c.States["raised"], c.States["raised-by-the-laptop"] = b64(owners.state()), b64(laptops.state())
	under := func(t trust) passFields {
		p := pass
		p.LockID, p.Epoch = t.LockID, t.Epoch
		return p
	}
	with := func(t trust) string { return b64(newAttempt(phone, changeWithPass(t, under(t))).signed()) }
	for _, on := range []struct{ state, want, id string }{{"raised", "epoch", "dropped"}, {"raised-by-the-laptop", "", "taken"}} {
		try("pass-signed-with-a-raise-"+on.id, "pass", on.want, on.state, with(laptops), nil)
		try("pass-after-a-raise-"+on.id, "pass", on.want, on.state, signed(phone, under(laptops)), nil)
	}
	// A Change that signs nobody out promises nothing about passes: its own is like any other.
	added := two.next(func(t *trust) { t.Origins = append(t.Origins, "https://new.lem.example") })
	try("pass-signed-with-a-dropped-change-in-the-same-epoch", "pass", "", "two", with(added), nil)
	try("that-pass-after-the-next-raise", "pass", "epoch", "raised", with(added), nil)
	// Lock off, then on again with the same passkeys.
	again := one
	again.LockID, again.Epoch = otherLockID, otherLockID
	c.States["on-again"] = b64(again.state())
	try("pass-of-the-first-epoch-after-lock-off-and-on", "pass", "other-lock", "on-again", signed(phone, under(one)), nil)
	try("pass-of-a-later-epoch-after-lock-off-and-on", "pass", "other-lock", "on-again", signed(phone, under(owners)), nil)
	try("pass-after-lock-off-and-on", "pass", "", "on-again", signed(phone, under(again)), nil)

	run("missed-three", "", "one", four, second, third, fourth)
	run("missed-one-with-a-pass", "", "two", four, withPass, fourth)
	// Off for more than thirty days: the pass in the first of two is over, and both are taken.
	stale := old
	stale.IssuedAt, stale.NotAfter = now-60*day, now-31*day
	run("missed-one-with-a-pass-that-is-over", "", "two", four, b64(newAttempt(phone, changeWithPass(three, stale)).signed()), fourth)
	run("missed-none", "", "three", three)
	run("ends-elsewhere", "head", "one", four, second, third)
	run("goes-past-the-end", "head", "one", three, second, third, fourth)
	run("hole", "head", "one", four, second, fourth)
	run("out-of-order", "not-signed", "one", four, third, second, fourth)
	run("signed-by-one-removed-on-the-way", "not-signed", "one", four, second, third, change(stolen, four))

	// A machine takes the whole chain, however it got here: Lock turned on now, or added later.
	p := pass
	p.Epoch = one.Epoch
	start := func(id, want string, by authenticator, first []byte, lock, head string, end *trust, changes ...string) {
		f := fileCase{ID: "start-" + id, Do: "start", Input: b64(newAttempt(by, first).signed()), LockID: lock, Genesis: b64(genesis(genesisKey, first)), Changes: changes, Head: head, Want: want}
		if want == "" {
			f.After = b64(end.state())
		}
		c.Files = append(c.Files, f)
	}
	good := one.first(p)
	start("now", "", phone, good, lockID, one.head(), &one)
	start("later", "", phone, good, lockID, four.head(), &four, second, third, fourth)
	over := p
	over.IssuedAt, over.NotAfter = now-400*day, now-371*day
	start("with-a-pass-that-is-over", "", phone, one.first(over), lockID, three.head(), &three, second, third)
	start("of-another-lock", "other-lock", phone, good, otherLockID, one.head(), nil)
	// Whoever sees the lock ID can put the owner's real passkey beside their own and sign that.
	forged := one
	forged.Passkeys = append([]passkey{stolen.entry()}, one.Passkeys...)
	made := genesis(genesisKey, good)
	born := func(id string, by authenticator, first, g []byte, end trust) {
		c.Files = append(c.Files, fileCase{ID: "start-" + id, Do: "start", Input: b64(newAttempt(by, first).signed()), LockID: lockID, Genesis: b64(g), Head: end.head(), Want: "genesis"})
	}
	born("forged-with-the-true-lock-id", stolen, forged.first(p), genesis(p256Key("host"), forged.first(p)), forged)
	born("forged-with-the-genesis-of-the-true-one", stolen, forged.first(p), made, forged)
	born("without-a-genesis", phone, good, nil, one)
	born("with-a-genesis-too-short", phone, good, made[:len(made)-1], one)
	born("with-a-genesis-trailing-byte", phone, good, cat(made, []byte{0}), one)
	born("with-a-genesis-signature-as-the-first-itself", phone, good, cat(point(genesisKey), rawSign(genesisKey, good).raw()), one)
	// The true key in the form that also tells its y is odd or even.
	hybrid := point(genesisKey)
	hybrid[0] = 6 | hybrid[64]&1
	other, otherPass := one, p
	other.LockID = b64(hash(cat(tag("lem-lock-id-v1"), hybrid)))
	other.Epoch, otherPass.LockID, otherPass.Epoch = other.LockID, other.LockID, other.LockID
	born("with-a-genesis-key-of-another-form", phone, other.first(otherPass), cat(hybrid, genesis(genesisKey, other.first(otherPass))[65:]), other)
	c.Files[len(c.Files)-1].LockID = other.LockID
	start("up-to-lock-off", "", phone, good, lockID, off.head(), &off, change(phone, off))
	start("without-the-last-change", "head", phone, good, lockID, four.head(), nil, second, third)
	start("with-a-hole", "head", phone, good, lockID, four.head(), nil, second, fourth)
	start("from-another-first-state", "head", phone, one.next(func(t *trust) { t.Passkeys = append(t.Passkeys, stolen.entry()) }).first(p), lockID, three.head(), nil, second, third)
	start("signed-by-a-passkey-not-in-it", "not-signed", stolen, good, lockID, one.head(), nil)
	start("from-a-pass", "kind", phone, p.encode(), lockID, one.head(), nil)
	start("from-a-change", "kind", phone, two.change(), lockID, two.head(), nil)
	start("from-a-change-with-a-pass", "kind", phone, changeWithPass(two, p), lockID, two.head(), nil)
	start("trailing-byte", "encoding", phone, cat(good, []byte{0}), lockID, one.head(), nil)
	start("too-long", "size", phone, cat(good, make([]byte, 16<<10+1-len(good))), lockID, one.head(), nil)
	bend := func(b func(*passFields)) []byte {
		f := p
		b(&f)
		return one.first(f)
	}
	start("with-a-pass-of-another-lock", "other-lock", phone, bend(func(f *passFields) { f.LockID = otherLockID }), lockID, one.head(), nil)
	start("with-a-pass-of-another-account", "other-account", phone, bend(func(f *passFields) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" }), lockID, one.head(), nil)
	start("with-a-pass-of-another-epoch", "epoch", phone, bend(func(f *passFields) { f.Epoch = three.Epoch }), lockID, one.head(), nil)
	start("with-a-pass-too-long", "lifetime", phone, bend(func(f *passFields) { f.NotAfter = f.IssuedAt + 30*day + 1 }), lockID, one.head(), nil)
	unverified := newAttempt(phone, good)
	unverified.flags &^= uv
	c.Files = append(c.Files, fileCase{ID: "start-user-verified-clear", Do: "start", Input: b64(unverified.signed()), LockID: lockID, Genesis: b64(genesis(genesisKey, good)), Head: one.head(), Want: "user-verified"})
	try("pass-signed-with-the-first-state", "pass", "", "one", b64(newAttempt(phone, good).signed()), nil)
}

func fileCases(c *corpus, base trust) {
	add := func(id, do, want string, input, after []byte) {
		f := fileCase{ID: id, Do: do, Input: b64(input), Want: want}
		if want == "" {
			f.After = b64(after)
		}
		c.Files = append(c.Files, f)
	}
	s := base.state()
	add("state", "state", "", s, s)
	open := base
	open.Locked = false
	add("state-unlocked", "state", "", open.state(), open.state())
	other := base
	other.Seq, other.Prev = 1, none
	add("state-first-with-another-epoch", "state", "epoch", other.state(), nil)
	other.Epoch = almost(other.LockID)
	add("state-first-with-almost-its-epoch", "state", "epoch", other.state(), nil)
	add("state-empty-file", "state", "kind", nil, nil)
	add("state-is-a-change", "state", "kind", base.change(), nil)
	add("state-truncated", "state", "encoding", s[:len(s)-1], nil)
	add("state-trailing-byte", "state", "encoding", cat(s, []byte{0}), nil)
	add("state-too-long", "state", "size", cat(s, make([]byte, 16<<10+1-len(s))), nil)
}

func (f proofFields) message(do string, pass []byte) []byte {
	b := cat(tag("lem-lock-"+do+"-v1"), lp([]byte(f.CPOrigin)), lp([]byte(f.AccountID)), lp([]byte(f.MachineID)), u32(f.KeyVersion), unb64(f.Head), hash(pass))
	switch do {
	case "connection":
		return cat(b, lp([]byte(f.ConnectionID)), unb64(f.PermitHash), lp([]byte(f.Resource)), lp([]byte(f.Action)), unb64(f.HostFingerprint), unb64(f.BrowserFingerprint))
	case "operation":
		return cat(b, unb64(f.RequestHash), lp([]byte(f.Key)), u64(f.NotAfter))
	}
	return cat(b, unb64(f.RequestHash))
}

func proofCases(c *corpus, pass passFields, base trust, phone authenticator, browser, otherBrowser *ecdsa.PrivateKey) {
	enc := pass.encode()
	sign := func(k *ecdsa.PrivateKey, msg []byte) ecdsaSig {
		return parseDER(must(k.Sign(nil, hash(msg), crypto.SHA256))).half(false)
	}
	some := func(label string) string { return b64(stream(label, 32)) }

	shared := proofFields{machine: machine{CPOrigin: origin, MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC", KeyVersion: 2}, AccountID: account, Head: base.head()}
	connection := shared
	connection.ConnectionID, connection.PermitHash = b64(stream("connection", 16)), some("permit")
	connection.Resource, connection.Action = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VW", "terminal.attach"
	connection.HostFingerprint, connection.BrowserFingerprint = some("host certificate"), some("browser certificate")
	operation := shared
	operation.RequestHash, operation.Key, operation.NotAfter = some("request"), "op_01JDX5Q0Z8K3M4N5P6R7S8T9OP", (now+60)*1000
	secret := shared
	secret.RequestHash = some("one-time key")
	kinds := []struct {
		do     string
		fields proofFields
	}{{"connection", connection}, {"operation", operation}, {"secret", secret}}

	type bend func(*proofCase)
	for _, k := range kinds {
		good := sign(browser, k.fields.message(k.do, enc))
		add := func(id, want string, bends ...bend) {
			p := proofCase{ID: k.do + "-" + id, Do: k.do, State: "base", Now: now, Statement: b64(enc), Pass: b64(newAttempt(phone, enc).signed()),
				Fields: k.fields, Sig: b64(good.raw()), Want: want}
			for _, b := range bends {
				b(&p)
			}
			p.Message = b64(p.Fields.message(k.do, unb64(p.Statement)))
			c.Proofs = append(c.Proofs, p)
		}
		signedAs := func(sig []byte) bend { return func(p *proofCase) { p.Sig = b64(sig) } }
		add("valid", "")
		add("high-s", "high-s", signedAs(good.half(true).raw()))
		add("other-key", "proof", signedAs(sign(otherBrowser, k.fields.message(k.do, enc)).raw()))
		add("signature-short", "proof", signedAs(good.raw()[:63]))
		add("signature-trailing-byte", "proof", signedAs(append(good.raw(), 0)))
		add("signature-zero", "proof", signedAs(make([]byte, 64)))
		longer := pass
		longer.NotAfter--
		add("made-under-another-pass", "proof", signedAs(sign(browser, k.fields.message(k.do, longer.encode())).raw()))

		// The browser signed for something else in one respect.
		other := func(id string, change func(*proofFields)) {
			f := k.fields
			change(&f)
			add("made-for-another-"+id, "proof", signedAs(sign(browser, f.message(k.do, enc)).raw()))
		}
		other("origin", func(f *proofFields) { f.CPOrigin = "https://lem.example:8443" })
		other("account", func(f *proofFields) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
		other("machine", func(f *proofFields) { f.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD" })
		other("machine-key", func(f *proofFields) { f.KeyVersion = 1 })
		other("head", func(f *proofFields) { f.Head = some("another head") })
		switch k.do {
		case "connection":
			other("connection", func(f *proofFields) { f.ConnectionID = b64(stream("other connection", 16)) })
			other("permit", func(f *proofFields) { f.PermitHash = some("other permit") })
			other("resource", func(f *proofFields) { f.Resource = "trm_01JDX5Q0Z8K3M4N5P6R7S8T9VY" })
			other("action", func(f *proofFields) { f.Action = "app.open" })
			other("host-certificate", func(f *proofFields) { f.HostFingerprint = some("other host certificate") })
			other("browser-certificate", func(f *proofFields) { f.BrowserFingerprint = some("other browser certificate") })
		case "operation":
			other("request", func(f *proofFields) { f.RequestHash = some("other request") })
			other("operation", func(f *proofFields) { f.Key = "op_01JDX5Q0Z8K3M4N5P6R7S8T9OQ" })
			other("end", func(f *proofFields) { f.NotAfter++ })
		case "secret":
			other("request", func(f *proofFields) { f.RequestHash = some("other one-time key") })
		}

		// Everything as this kind has it, signed as another. The tag alone differs where the
		// fields are the same length; elsewhere the whole message does.
		for _, as := range kinds {
			if as.do != k.do {
				swapped := cat(tag("lem-lock-"+as.do+"-v1"), k.fields.message(k.do, enc)[len(tag("lem-lock-"+k.do+"-v1")):])
				add("made-as-"+as.do, "proof", signedAs(sign(browser, swapped).raw()))
			}
		}

		// Signed as asked, for what the machine refuses.
		resign := func(p *proofCase) { p.Sig = b64(sign(browser, p.Fields.message(k.do, unb64(p.Statement))).raw()) }
		asked := func(id, want string, change func(*proofFields)) {
			add(id, want, func(p *proofCase) { change(&p.Fields) }, resign)
		}
		asked("sees-another-head", "head", func(f *proofFields) { f.Head = some("another head") })
		asked("origin-not-one", "binding", func(f *proofFields) { f.CPOrigin = "https://App.lem.example" })
		asked("machine-empty", "binding", func(f *proofFields) { f.MachineID = "" })
		asked("machine-key-zero", "binding", func(f *proofFields) { f.KeyVersion = 0 })
		switch k.do {
		case "connection":
			asked("connection-empty", "binding", func(f *proofFields) { f.ConnectionID = "" })
			asked("resource-empty", "binding", func(f *proofFields) { f.Resource = "" })
			asked("action-empty", "binding", func(f *proofFields) { f.Action = "" })
		case "operation":
			asked("key-empty", "binding", func(f *proofFields) { f.Key = "" })
			asked("end-too-large", "binding", func(f *proofFields) { f.NotAfter = maxSafe + 1 })
			asked("last-moment", "", func(f *proofFields) { f.NotAfter = (now - 30) * 1000 })
			asked("over", "proof-time", func(f *proofFields) { f.NotAfter = (now-30)*1000 - 1 })
			asked("longest", "", func(f *proofFields) { f.NotAfter = (now + 630) * 1000 })
			asked("too-long", "proof-time", func(f *proofFields) { f.NotAfter = (now+630)*1000 + 1 })
		}

		if k.do == "connection" {
			add("pass-signed-with-a-change", "", func(p *proofCase) {
				before := base
				before.Seq, before.Prev = 3, b64(stream("head at 2", 32))
				both := changeWithPass(before.next(nil), pass)
				p.Statement, p.Pass = b64(both), b64(newAttempt(phone, both).signed())
			}, resign)
		}

		// The pass was good once.
		at := func(state trust, name string) bend {
			c.States[name] = b64(state.state())
			return func(p *proofCase) { p.State, p.Fields.Head = name, state.head() }
		}
		add("pass-over", "expired", func(p *proofCase) { p.Now = now + 29*day })
		add("passes-cancelled", "epoch", at(base.next(func(t *trust) { t.Epoch = epoch("next") }), "base-passes-cancelled"), resign)
		add("passkey-removed", "not-signed", at(base.next(func(t *trust) { t.Passkeys = t.Passkeys[1:] }), "base-phone-removed"), resign)
		add("lock-off", "not-locked", at(base.next(func(t *trust) { t.Locked = false }), "base-unlocked"), resign)
	}
}

type vouchFields struct {
	machine
	MachineKey         string `json:"machine_key"`
	AccountID          string `json:"account_id"`
	Resource           string `json:"resource,omitempty"`
	Action             string `json:"action,omitempty"`
	TabKey             string `json:"tab_key,omitempty"`
	ConnectionID       string `json:"connection_id,omitempty"`
	PermitHash         string `json:"permit_hash,omitempty"`
	HostFingerprint    string `json:"host_fingerprint,omitempty"`
	BrowserFingerprint string `json:"browser_fingerprint,omitempty"`
}

type vouchCase struct {
	ID string `json:"id"`
	// "endorsement" or "tab".
	Do    string `json:"do"`
	State string `json:"state"`
	Now   int64  `json:"now"`
	// The signed pass it stands under.
	Pass   string      `json:"pass"`
	Fields vouchFields `json:"fields"`
	// What the pass's browser signs, and its signature with the pass, as sent.
	Vouch string `json:"vouch"`
	Blob  string `json:"blob"`
	// What the tab signs, and its signature.
	Message string `json:"message,omitempty"`
	Sig     string `json:"sig,omitempty"`
	Want    string `json:"want"`
}

func (f vouchFields) vouch(do string, pass []byte) []byte {
	name := map[string]string{"endorsement": "endorsement", "tab": "delegation"}[do]
	b := cat(tag("lem-lock-"+name+"-v1"), lp([]byte(f.CPOrigin)), lp([]byte(f.AccountID)), lp([]byte(f.MachineID)), u32(f.KeyVersion), unb64(f.MachineKey), hash(pass))
	if do == "tab" {
		b = cat(b, lp([]byte(f.Resource)), lp([]byte(f.Action)), lp(unb64(f.TabKey)))
	}
	return b
}

func (f vouchFields) message(vouch []byte) []byte {
	return cat(tag("lem-lock-tab-v1"), hash(vouch), lp([]byte(f.ConnectionID)), unb64(f.PermitHash), unb64(f.HostFingerprint), unb64(f.BrowserFingerprint))
}

func (f vouchFields) blob(do string, signedPass, sig []byte) []byte {
	if do == "endorsement" {
		return cat(tag("lem-lock-endorsed-v1"), lp(signedPass), lp(sig))
	}
	return cat(tag("lem-lock-delegated-v1"), lp(signedPass), lp(unb64(f.TabKey)), lp(sig))
}

func vouchCases(c *corpus, pass passFields, base trust, phone authenticator, browser, otherBrowser *ecdsa.PrivateKey) {
	some := func(label string) string { return b64(stream(label, 32)) }
	edKey := func(label string) string {
		return b64(ed25519.NewKeyFromSeed(stream(label, 32)).Public().(ed25519.PublicKey))
	}
	tabKey := p256Key("tab")
	endorsed := vouchFields{machine: machine{CPOrigin: origin, MachineID: "m_01JDX5Q0Z8K3M4N5P6R7S8T9MC", KeyVersion: 2}, MachineKey: edKey("machine"), AccountID: account}
	tab := endorsed
	tab.Resource, tab.Action, tab.TabKey = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VW", "app.open", b64(point(tabKey))
	tab.ConnectionID, tab.PermitHash = b64(stream("connection", 16)), some("permit")
	tab.HostFingerprint, tab.BrowserFingerprint = some("host certificate"), some("browser certificate")

	enc := pass.encode()
	signedPass := newAttempt(phone, enc).signed()
	for _, k := range []struct {
		do, not string
		fields  vouchFields
	}{{"endorsement", "not-endorsed", endorsed}, {"tab", "delegation", tab}} {
		// What was signed, and for what the check is asked.
		type made struct {
			vouched, tab, asked vouchFields
			by, tabBy           *ecdsa.PrivateKey
			statement, pass     []byte
			blob                func([]byte) []byte
			sig                 func(ecdsaSig) []byte
			vouchSig            func(ecdsaSig) []byte
			state               string
			now                 int64
		}
		add := func(id, want string, bend func(*made)) {
			m := made{vouched: k.fields, tab: k.fields, asked: k.fields, by: browser, tabBy: tabKey, statement: enc, pass: signedPass, state: "base", now: now,
				sig: ecdsaSig.raw, vouchSig: ecdsaSig.raw}
			if bend != nil {
				bend(&m)
			}
			vouched := m.vouched.vouch(k.do, m.statement)
			v := vouchCase{ID: k.do + "-" + id, Do: k.do, State: m.state, Now: m.now, Pass: b64(m.pass), Fields: m.asked, Want: want}
			v.Vouch = b64(m.asked.vouch(k.do, m.statement))
			blob := m.vouched.blob(k.do, m.pass, m.vouchSig(rawSign(m.by, vouched)))
			if m.blob != nil {
				blob = m.blob(blob)
			}
			v.Blob = b64(blob)
			if k.do == "tab" {
				v.Message = b64(m.asked.message(m.asked.vouch(k.do, m.statement)))
				v.Sig = b64(m.sig(rawSign(m.tabBy, m.tab.message(m.tab.vouch(k.do, m.statement)))))
			}
			c.Vouches = append(c.Vouches, v)
		}
		add("valid", "", nil)
		add("signed-by-another-browser", k.not, func(m *made) { m.by = otherBrowser })
		add("high-s", k.not, func(m *made) { m.vouchSig = func(s ecdsaSig) []byte { return s.half(true).raw() } })
		add("trailing-byte", "encoding", func(m *made) { m.blob = func(b []byte) []byte { return cat(b, []byte{0}) } })
		add("of-the-other-kind", "kind", func(m *made) {
			m.blob = func([]byte) []byte {
				if k.do == "tab" {
					return endorsed.blob("endorsement", signedPass, rawSign(browser, endorsed.vouch("endorsement", enc)).raw())
				}
				return tab.blob("tab", signedPass, rawSign(browser, tab.vouch("tab", enc)).raw())
			}
		})
		// The other kind's message under this kind's name.
		add("signed-as-the-other-kind", k.not, func(m *made) {
			m.blob = func([]byte) []byte {
				own, other := "endorsement", "delegation"
				if k.do == "tab" {
					own, other = other, own
				}
				body := k.fields.vouch(k.do, enc)[len(tag("lem-lock-"+own+"-v1")):]
				return k.fields.blob(k.do, signedPass, rawSign(browser, cat(tag("lem-lock-"+other+"-v1"), body)).raw())
			}
		})
		add("with-a-change-for-a-pass", map[string]string{"endorsement": "not-endorsed", "tab": "kind"}[k.do], func(m *made) {
			m.statement = base.next(nil).change()
			m.pass = newAttempt(phone, m.statement).signed()
		})

		// Made for one thing and used for another: by the machine, the control plane or the tab.
		other := func(id string, change func(*vouchFields)) {
			add("made-for-another-"+id, k.not, func(m *made) { change(&m.asked); m.tab = m.asked })
		}
		other("origin", func(f *vouchFields) { f.CPOrigin = "https://lem.example:8443" })
		other("machine", func(f *vouchFields) { f.MachineID = "m_01JDX5Q0Z8K3M4N5P6R7S8T9MD" })
		other("key-version", func(f *vouchFields) { f.KeyVersion = 3 })
		other("machine-key", func(f *vouchFields) { f.MachineKey = edKey("another machine") })
		add("made-for-another-account", k.not, func(m *made) { m.vouched.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
		// Signed and asked alike: the pass's browser is signed in to another account too.
		add("of-another-account", k.not, func(m *made) {
			m.asked.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC"
			m.vouched, m.tab = m.asked, m.asked
		})
		longer := pass
		longer.NotAfter--
		add("made-under-another-pass", k.not, func(m *made) {
			m.blob = func([]byte) []byte {
				return k.fields.blob(k.do, signedPass, rawSign(browser, k.fields.vouch(k.do, longer.encode())).raw())
			}
		})

		asked := func(id string, change func(*vouchFields)) {
			add(id, "binding", func(m *made) { change(&m.asked); m.vouched, m.tab = m.asked, m.asked })
		}
		asked("origin-not-one", func(f *vouchFields) { f.CPOrigin = "https://App.lem.example" })
		asked("machine-empty", func(f *vouchFields) { f.MachineID = "" })
		asked("key-version-zero", func(f *vouchFields) { f.KeyVersion = 0 })
		asked("machine-key-of-small-order", func(f *vouchFields) { f.MachineKey = b64(cat([]byte{1}, make([]byte, 31))) })

		// The pass was good once, or never.
		over := func(want string) string {
			if k.do == "endorsement" {
				return "not-endorsed"
			}
			return want
		}
		add("pass-last-second", "", func(m *made) { m.now = now + 29*day - 1 })
		add("pass-over", over("expired"), func(m *made) { m.now = now + 29*day })
		add("passes-cancelled", over("epoch"), func(m *made) { m.state = "base-passes-cancelled" })
		add("passkey-removed", over("not-signed"), func(m *made) { m.state = "base-phone-removed" })
		add("lock-off", over("not-locked"), func(m *made) { m.state = "base-unlocked" })

		// The browser that vouches has seen another state than the one that reads.
		under := func(id, want, state string, statement []byte) {
			add(id, want, func(m *made) {
				m.state, m.statement, m.pass = state, statement, newAttempt(phone, statement).signed()
			})
		}
		// Signed out others like the Change that was taken, from the same state.
		dropped := base.next(func(t *trust) { t.Epoch = epoch("dropped") })
		after := pass
		after.Epoch = dropped.Epoch
		under("pass-signed-with-a-raise-dropped", over("epoch"), "base-passes-cancelled", changeWithPass(dropped, after))
		under("pass-after-a-raise-dropped", over("epoch"), "base-passes-cancelled", after.encode())
		// A machine that was off has not seen the Change, and a tab cannot bring it.
		renewed := pass
		renewed.IssuedAt, renewed.NotAfter = now, now+30*day
		more := base.next(func(t *trust) { t.Passkeys = append(t.Passkeys, es256("laptop").entry()) })
		c.States["base-passkey-added"] = b64(more.state())
		under("pass-signed-with-an-added-passkey", "", "base", changeWithPass(more, renewed))
		under("pass-renewed-after-a-passkey-was-added", "", "base", renewed.encode())
		under("pass-renewed-where-the-passkey-was-added", "", "base-passkey-added", renewed.encode())

		if k.do != "tab" {
			continue
		}
		other("resource", func(f *vouchFields) { f.Resource = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VY" })
		other("action", func(f *vouchFields) { f.Action = "terminal.attach" })
		add("another-tab-key", "delegation", func(m *made) {
			m.tabBy = otherBrowser
			m.asked.TabKey = b64(point(otherBrowser))
			m.blob = func([]byte) []byte {
				return m.asked.blob("tab", signedPass, rawSign(browser, m.vouched.vouch("tab", enc)).raw())
			}
		})
		add("signed-by-another-tab", "proof", func(m *made) { m.tabBy = otherBrowser })
		add("signed-by-the-pass-browser", "proof", func(m *made) { m.tabBy = browser })
		add("tab-high-s", "high-s", func(m *made) { m.sig = func(s ecdsaSig) []byte { return s.half(true).raw() } })
		add("tab-signature-short", "proof", func(m *made) { m.sig = func(s ecdsaSig) []byte { return s.raw()[:63] } })
		add("tab-key-off-curve", "browser-key", func(m *made) {
			key := point(tabKey)
			key[64] ^= 1
			m.asked.TabKey = b64(key)
			m.vouched, m.tab = m.asked, m.asked
		})
		proves := func(id string, change func(*vouchFields)) {
			add("proves-another-"+id, "proof", func(m *made) { change(&m.tab) })
		}
		proves("connection", func(f *vouchFields) { f.ConnectionID = b64(stream("other connection", 16)) })
		proves("permit", func(f *vouchFields) { f.PermitHash = some("other permit") })
		proves("host-certificate", func(f *vouchFields) { f.HostFingerprint = some("other host certificate") })
		proves("browser-certificate", func(f *vouchFields) { f.BrowserFingerprint = some("other browser certificate") })
		proves("delegation", func(f *vouchFields) { f.Resource = "app_01JDX5Q0Z8K3M4N5P6R7S8T9VY" })
		asked("connection-empty", func(f *vouchFields) { f.ConnectionID = "" })
		asked("resource-empty", func(f *vouchFields) { f.Resource = "" })
		asked("action-empty", func(f *vouchFields) { f.Action = "" })
	}

	// A delegation is not a pass, and its tab cannot prove an operation or ask for the secret: under
	// the pass above it, both want the pass's own key.
	for i := range c.Proofs {
		p := c.Proofs[i]
		if p.ID == "operation-valid" || p.ID == "secret-valid" || p.ID == "connection-valid" {
			p.ID, p.Want = p.Do+"-by-a-tab", "proof"
			p.Sig = b64(rawSign(tabKey, unb64(p.Message)).raw())
			c.Proofs = append(c.Proofs, p)
		}
	}
}
