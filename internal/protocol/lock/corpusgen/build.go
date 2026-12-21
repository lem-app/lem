// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"crypto"
	"crypto/ecdsa"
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
	Files      []fileCase        `json:"files"`
	Proofs     []proofCase       `json:"proofs"`
}

type passkey struct {
	ID      string `json:"credential_id"`
	Alg     int32  `json:"algorithm"`
	Key     string `json:"public_key"`
	AddedAt uint64 `json:"added_at"`
}

type passFields struct {
	AccountID  string `json:"account_id"`
	BrowserKey string `json:"browser_key"`
	IssuedAt   uint64 `json:"issued_at"`
	NotAfter   uint64 `json:"not_after"`
	Epoch      uint32 `json:"epoch"`
}

type trust struct {
	RPID     string    `json:"rp_id"`
	Origins  []string  `json:"origins"`
	Passkeys []passkey `json:"passkeys"`
}

type changeFields struct {
	AccountID string `json:"account_id"`
	Seq       uint32 `json:"seq"`
	Epoch     uint32 `json:"epoch"`
	Locked    bool   `json:"locked"`
	trust
}

type firstFields struct {
	AccountID string `json:"account_id"`
	trust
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

type fileCase struct {
	ID string `json:"id"`
	// "state": decode a state; "start": make one from a First's encoding.
	Do    string `json:"do"`
	Input string `json:"input"`
	Want  string `json:"want"`
	After string `json:"after,omitempty"`
}

type proofCase struct {
	ID string `json:"id"`
	// "connection": input is the transcript; "operation" and "secret": the request's hash.
	Do      string `json:"do"`
	State   string `json:"state"`
	Now     int64  `json:"now"`
	Pass    string `json:"pass"`
	Input   string `json:"input"`
	Message string `json:"message"`
	Sig     string `json:"sig"`
	Want    string `json:"want"`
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

func (t trust) encode() []byte {
	b := cat(lp([]byte(t.RPID)), []byte{byte(len(t.Origins))})
	for _, o := range t.Origins {
		b = append(b, lp([]byte(o))...)
	}
	b = append(b, byte(len(t.Passkeys)))
	for _, p := range t.Passkeys {
		b = cat(b, lp(unb64(p.ID)), u32(uint32(p.Alg)), lp(unb64(p.Key)), u64(p.AddedAt))
	}
	return b
}

func (p passFields) encode() []byte {
	return cat(tag("lem-lock-pass-v1"), lp([]byte(p.AccountID)), lp(unb64(p.BrowserKey)), u64(p.IssuedAt), u64(p.NotAfter), u32(p.Epoch))
}

func (c changeFields) body() []byte {
	locked := byte(0)
	if c.Locked {
		locked = 1
	}
	return cat(lp([]byte(c.AccountID)), u32(c.Seq), u32(c.Epoch), []byte{locked}, c.trust.encode())
}

func (c changeFields) encode() []byte { return cat(tag("lem-lock-change-v1"), c.body()) }
func (c changeFields) state() []byte  { return cat(tag("lem-lock-state-v1"), c.body()) }

func (f firstFields) encode() []byte {
	return cat(tag("lem-lock-first-v1"), lp([]byte(f.AccountID)), f.trust.encode())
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
	return [][]byte{a.statement, id, auth, a.client, sig}
}

func (a attempt) signed() []byte {
	var b []byte
	for _, p := range a.parts() {
		b = append(b, lp(p)...)
	}
	return b
}

func build() corpus {
	phone, laptop, windows := es256("phone"), es256("laptop"), authenticator{id: stream("windows id", 32), alg: -257, key: rsaKey("windows", 2048)}
	browser, otherBrowser := p256Key("browser"), p256Key("other browser")

	origins := []string{origin, "https://lem.example:8443"}
	base := changeFields{AccountID: account, Seq: 4, Epoch: 3, Locked: true,
		trust: trust{RPID: rpID, Origins: origins, Passkeys: []passkey{phone.entry(), windows.entry()}}}
	last := base
	last.Seq = 1<<32 - 1
	c := corpus{
		Comment: "Lock corpus, generated by internal/protocol/lock/corpusgen from fixed test keys and consumed by internal/protocol/lock (Go) and web/dashboard/src/lock (browser). " +
			"Byte strings are unpadded base64url. want is the refusal's code, empty when accepted. Each refused case differs from an accepted one only in what its id names. Regenerate deliberately, never to make a red test green.",
		Version: 1,
		States:  map[string]string{"base": b64(base.state()), "last-sequence": b64(last.state())},
	}

	pass := passFields{AccountID: account, BrowserKey: b64(point(browser)), IssuedAt: now - day, NotAfter: now + 29*day, Epoch: 3}
	next := base
	next.Seq = 5
	first := firstFields{AccountID: account, trust: trust{RPID: rpID, Origins: origins, Passkeys: []passkey{phone.entry(), windows.entry()}}}

	statements(&c, pass, next, first)
	passCases(&c, pass, next, phone, laptop, windows)
	changeCases(&c, pass, next, first, phone, laptop, windows)
	fileCases(&c, base, first)
	proofCases(&c, pass, phone, browser, otherBrowser)
	return c
}

func statements(c *corpus, pass passFields, next changeFields, first firstFields) {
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
	ch := func(id, want string, engineOnly bool, bend func(*changeFields)) {
		f := next
		f.Origins = append([]string(nil), f.Origins...)
		f.Passkeys = append([]passkey(nil), f.Passkeys...)
		if bend != nil {
			bend(&f)
		}
		add(id, "change", want, engineOnly, f, f.encode())
	}

	p("pass", "", false, nil)
	p("pass-longest-account", "", false, func(f *passFields) { f.AccountID = strings.Repeat("a", 255) })
	p("pass-largest-time", "", false, func(f *passFields) { f.NotAfter = maxSafe })
	p("pass-account-empty", "account-id", false, func(f *passFields) { f.AccountID = "" })
	p("pass-account-too-long", "account-id", false, func(f *passFields) { f.AccountID = strings.Repeat("a", 256) })
	p("pass-account-space", "account-id", false, func(f *passFields) { f.AccountID = "u 1" })
	p("pass-account-delete", "account-id", false, func(f *passFields) { f.AccountID = "u\x7f" })
	key := unb64(pass.BrowserKey)
	p("pass-key-short", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(key[:64]) })
	p("pass-key-other-form", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(cat([]byte{5}, key[1:])) })
	p("pass-key-compressed", "browser-key", false, func(f *passFields) { f.BrowserKey = b64(cat([]byte{2 + key[64]&1}, key[1:33])) })
	p("pass-key-off-curve", "browser-key", true, func(f *passFields) { f.BrowserKey = b64(cat(key[:64], []byte{key[64] ^ 1})) })
	p("pass-epoch-zero", "number", false, func(f *passFields) { f.Epoch = 0 })
	p("pass-issued-too-large", "number", false, func(f *passFields) { f.IssuedAt = maxSafe + 1 })
	p("pass-not-after-too-large", "number", false, func(f *passFields) { f.NotAfter = maxSafe + 1 })

	ch("change", "", false, nil)
	ch("change-unlock", "", false, func(f *changeFields) { f.Locked = false })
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
	ch("change-largest-set", "", false, func(f *changeFields) { f.Passkeys, f.Origins = many(8), origins(8) })
	ch("change-credential-shortest", "", false, func(f *changeFields) { f.Passkeys[0].ID = b64(stream("id", 16)) })
	ch("change-credential-longest", "", false, func(f *changeFields) { f.Passkeys[0].ID = b64(stream("id", 1023)) })
	ch("change-rsa-4096", "", false, func(f *changeFields) { f.Passkeys[1].Key = b64(rsaPublic("4096", 4096)) })
	ch("change-account-empty", "account-id", false, func(f *changeFields) { f.AccountID = "" })
	ch("change-sequence-zero", "number", false, func(f *changeFields) { f.Seq = 0 })
	ch("change-epoch-zero", "number", false, func(f *changeFields) { f.Epoch = 0 })
	ch("change-added-too-large", "number", false, func(f *changeFields) { f.Passkeys[0].AddedAt = maxSafe + 1 })
	ch("change-rp-id-empty", "rp-id", false, func(f *changeFields) { f.RPID = "" })
	ch("change-rp-id-upper-case", "rp-id", false, func(f *changeFields) { f.RPID = "Lem.example" })
	// Four labels of 61 with their dots are 248 characters.
	long := strings.Repeat(strings.Repeat("a", 61)+".", 4) + "aaaaa"
	ch("change-rp-id-longest", "origins", false, func(f *changeFields) { f.RPID = long })
	ch("change-rp-id-too-long", "rp-id", false, func(f *changeFields) { f.RPID = long + "a" })
	ch("change-no-origin", "origins", false, func(f *changeFields) { f.Origins = []string{} })
	ch("change-nine-origins", "origins", false, func(f *changeFields) { f.Origins = origins(9) })
	ch("change-origin-twice", "origins", false, func(f *changeFields) { f.Origins[1] = f.Origins[0] })
	ch("change-origin-http", "origins", false, func(f *changeFields) { f.Origins[1] = "http://lem.example" })
	ch("change-origin-default-port", "origins", false, func(f *changeFields) { f.Origins[1] = "https://lem.example:443" })
	ch("change-origin-upper-case", "origins", false, func(f *changeFields) { f.Origins[1] = "https://App.lem.example" })
	ch("change-origin-other-site", "origins", false, func(f *changeFields) { f.Origins[1] = "https://other.example" })
	ch("change-origin-suffix-without-dot", "origins", false, func(f *changeFields) { f.Origins[1] = "https://evillem.example" })
	ch("change-no-passkey", "passkeys", false, func(f *changeFields) { f.Passkeys = []passkey{} })
	ch("change-nine-passkeys", "passkeys", false, func(f *changeFields) { f.Passkeys = many(9) })
	ch("change-credential-twice", "passkeys", false, func(f *changeFields) { f.Passkeys[1].ID = f.Passkeys[0].ID })
	ch("change-key-twice", "passkeys", false, func(f *changeFields) {
		f.Passkeys[1] = f.Passkeys[0]
		f.Passkeys[1].ID = b64(stream("another id", 32))
	})
	ch("change-credential-too-short", "passkeys", false, func(f *changeFields) { f.Passkeys[0].ID = b64(stream("id", 15)) })
	ch("change-credential-too-long", "passkeys", false, func(f *changeFields) { f.Passkeys[0].ID = b64(stream("id", 1024)) })
	ch("change-algorithm-eddsa", "algorithm", false, func(f *changeFields) { f.Passkeys[0].Alg = -8 })
	ch("change-algorithm-of-other-key", "public-key", false, func(f *changeFields) { f.Passkeys[0].Alg = -257 })
	ch("change-rsa-as-es256", "public-key", false, func(f *changeFields) { f.Passkeys[1].Alg = -7 })
	ch("change-rsa-1024", "public-key", false, func(f *changeFields) { f.Passkeys[1].Key = b64(rsaPublic("1024", 1024)) })
	ch("change-rsa-2040", "public-key", false, func(f *changeFields) { f.Passkeys[1].Key = b64(rsaPublic("2040", 2040)) })
	ch("change-rsa-4104", "public-key", false, func(f *changeFields) { f.Passkeys[1].Key = b64(rsaPublic("4104", 4104)) })
	ch("change-rsa-too-long", "public-key", false, func(f *changeFields) { f.Passkeys[1].Key = b64(rsaPublic("8192", 8192)) })
	ch("change-p384", "public-key", false, func(f *changeFields) {
		k := must(ecdsa.ParseRawPrivateKey(elliptic.P384(), stream("p384", 48)))
		f.Passkeys[0].Key = b64(spki(k.Public()))
	})
	phoneKey := unb64(next.Passkeys[0].Key)
	ch("change-key-trailing-byte", "public-key", false, func(f *changeFields) { f.Passkeys[0].Key = b64(cat(phoneKey, []byte{0})) })
	ch("change-key-off-curve", "public-key", true, func(f *changeFields) {
		f.Passkeys[0].Key = b64(cat(phoneKey[:90], []byte{phoneKey[90] ^ 1}))
	})
	// The same P-256 key as a bit string four bits shorter, its zeros left out at the front: a parser
	// that aligns the bits reads the same key.
	ch("change-key-shifted", "public-key", false, func(f *changeFields) {
		point := new(big.Int).SetBytes(phoneKey[26:])
		f.Passkeys[0].Key = b64(cat(phoneKey[:25], []byte{4}, point.Lsh(point, 4).FillBytes(make([]byte, 65))))
	})
	// And with its length written the long way.
	ch("change-key-long-length", "public-key", false, func(f *changeFields) {
		f.Passkeys[0].Key = b64(cat([]byte{0x30, 0x81, 0x59}, phoneKey[2:]))
	})

	add("first", "first", "", false, first, first.encode())
	bad := first
	bad.AccountID = ""
	add("first-account-empty", "first", "account-id", false, bad, bad.encode())
	bad = first
	bad.Passkeys = []passkey{first.Passkeys[0], {ID: first.Passkeys[1].ID, Alg: -257, Key: b64(rsaPublic("1024", 1024)), AddedAt: now}}
	add("first-rsa-1024", "first", "public-key", false, bad, bad.encode())
}

func passCases(c *corpus, pass passFields, next changeFields, phone, laptop, windows authenticator) {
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
	client("client-data-not-json", "client-data", []byte("webauthn.get"))
	client("client-data-too-long", "size", clientData("webauthn.get", good, origin, `,"x":"`+strings.Repeat("a", 4097-base)+`"`))

	try("authenticator-data-trailing-byte", "authenticator-data", phone, func(a *attempt) { a.extra = []byte{0} })
	try("authenticator-data-credential", "authenticator-data", phone, func(a *attempt) { a.flags |= 0x40 })
	try("authenticator-data-extensions-flag", "authenticator-data", phone, func(a *attempt) { a.flags |= 0x80 })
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
	fields("epoch-stale", "epoch", func(f *passFields) { f.Epoch = 2 })
	fields("epoch-ahead", "epoch", func(f *passFields) { f.Epoch = 4 })
	fields("other-account", "other-account", func(f *passFields) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
	fields("browser-key-off-curve", "browser-key", func(f *passFields) {
		k := unb64(f.BrowserKey)
		k[64] ^= 1
		f.BrowserKey = b64(k)
	})
	statement := func(id, want string, s []byte) { add(id, want, newAttempt(phone, s).signed()) }
	statement("statement-is-a-change", "kind", next.encode())
	statement("statement-trailing-byte", "encoding", cat(enc, []byte{0}))
	statement("statement-truncated", "encoding", enc[:len(enc)-1])
	statement("statement-tag-truncated", "kind", enc[:10])
	statement("statement-too-long", "size", cat(enc, make([]byte, 16<<10+1-len(enc))))

	whole := newAttempt(phone, enc).signed()
	add("signed-trailing-byte", "encoding", cat(whole, []byte{0}))
	add("signed-truncated", "encoding", whole[:len(whole)-1])
	add("signed-empty", "encoding", nil)
}

func changeCases(c *corpus, pass passFields, next changeFields, first firstFields, phone, laptop, windows authenticator) {
	run := func(id, want, state string, by authenticator, statement []byte, after []byte) {
		sc := signedCase{ID: "change-" + id, Do: "change", State: state, Signed: b64(newAttempt(by, statement).signed()), Want: want}
		if want == "" {
			sc.After = b64(after)
		}
		c.Cases = append(c.Cases, sc)
	}
	change := func(id, want string, by authenticator, bend func(*changeFields)) {
		f := next
		f.Passkeys = append([]passkey(nil), f.Passkeys...)
		if bend != nil {
			bend(&f)
		}
		run(id, want, "base", by, f.encode(), f.state())
	}
	change("nothing-but-the-number", "", phone, nil)
	change("signed-with-rs256", "", windows, nil)
	change("add-passkey", "", phone, func(f *changeFields) { f.Passkeys = append(f.Passkeys, laptop.entry()) })
	change("remove-the-signer-and-every-pass", "", windows, func(f *changeFields) { f.Passkeys, f.Epoch = f.Passkeys[:1], 4 })
	change("unlock", "", phone, func(f *changeFields) { f.Locked = false })
	change("move", "", phone, func(f *changeFields) { f.RPID, f.Origins = "other.example", []string{"https://other.example"} })
	change("sequence-gap", "sequence", phone, func(f *changeFields) { f.Seq = 6 })
	change("sequence-repeated", "sequence", phone, func(f *changeFields) { f.Seq = 4 })
	change("epoch-lower", "epoch", phone, func(f *changeFields) { f.Epoch = 2 })
	change("other-account", "other-account", phone, func(f *changeFields) { f.AccountID = "u_01JDX5Q0Z8K3M4N5P6R7S8T9AC" })
	change("signed-by-the-passkey-it-adds", "not-signed", laptop, func(f *changeFields) { f.Passkeys = append(f.Passkeys, laptop.entry()) })
	change("no-passkey", "passkeys", phone, func(f *changeFields) { f.Passkeys = nil })

	// The laptop's passkey is one the set held once and no longer does.
	change("signed-by-a-removed-passkey", "not-signed", laptop, nil)

	wrapped := next
	wrapped.Seq = 1
	run("after-the-last-sequence", "sequence", "last-sequence", phone, wrapped.encode(), nil)

	run("first-over-a-state", "kind", "base", phone, first.encode(), nil)
	run("statement-is-a-pass", "kind", "base", phone, pass.encode(), nil)
	run("statement-is-a-state", "kind", "base", phone, next.state(), nil)
	e := next.encode()
	run("statement-trailing-byte", "encoding", "base", phone, cat(e, []byte{0}), nil)
	bent := bytes.Clone(e)
	bent[len(tag("lem-lock-change-v1"))+2+len(account)+8] = 2
	run("locked-neither-0-nor-1", "encoding", "base", phone, bent, nil)

	a := newAttempt(phone, next.encode())
	a.flags &^= uv
	c.Cases = append(c.Cases, signedCase{ID: "change-user-verified-clear", Do: "change", State: "base", Signed: b64(a.signed()), Want: "user-verified"})
}

func fileCases(c *corpus, base changeFields, first firstFields) {
	add := func(id, do, want string, input, after []byte) {
		f := fileCase{ID: id, Do: do, Input: b64(input), Want: want}
		if want == "" {
			f.After = b64(after)
		}
		c.Files = append(c.Files, f)
	}
	started := changeFields{AccountID: account, Seq: 1, Epoch: 1, Locked: true, trust: first.trust}
	add("start", "start", "", first.encode(), started.state())
	add("start-from-a-change", "start", "kind", base.encode(), nil)
	add("start-trailing-byte", "start", "encoding", cat(first.encode(), []byte{0}), nil)
	add("start-too-long", "start", "size", cat(first.encode(), make([]byte, 16<<10+1-len(first.encode()))), nil)
	s := base.state()
	add("state", "state", "", s, s)
	open := base
	open.Locked = false
	add("state-unlocked", "state", "", open.state(), open.state())
	add("state-empty-file", "state", "kind", nil, nil)
	add("state-is-a-change", "state", "kind", base.encode(), nil)
	add("state-truncated", "state", "encoding", s[:len(s)-1], nil)
	add("state-trailing-byte", "state", "encoding", cat(s, []byte{0}), nil)
	add("state-too-long", "state", "size", cat(s, make([]byte, 16<<10+1-len(s))), nil)
}

func proofCases(c *corpus, pass passFields, phone authenticator, browser, otherBrowser *ecdsa.PrivateKey) {
	enc := pass.encode()
	signed := newAttempt(phone, enc).signed()
	transcript := []byte("a connection's transcript, as both ends hold it")
	request := hash([]byte("a sealed operation request"))
	message := func(domain string, statement, what []byte) []byte { return cat(tag(domain), hash(statement), what) }
	connection := message("lem-lock-connection-v1", enc, hash(transcript))
	operation := message("lem-lock-operation-v1", enc, request)
	sign := func(k *ecdsa.PrivateKey, msg []byte) ecdsaSig {
		return parseDER(must(k.Sign(nil, hash(msg), crypto.SHA256))).half(false)
	}
	add := func(id, do, want string, input, msg, sig []byte) {
		c.Proofs = append(c.Proofs, proofCase{ID: id, Do: do, State: "base", Now: now, Pass: b64(signed), Input: b64(input), Message: b64(msg), Sig: b64(sig), Want: want})
	}
	good := sign(browser, connection)
	add("connection", "connection", "", transcript, connection, good.raw())
	add("connection-high-s", "connection", "high-s", transcript, connection, good.half(true).raw())
	add("connection-other-key", "connection", "proof", transcript, connection, sign(otherBrowser, connection).raw())
	add("connection-other-transcript", "connection", "proof", []byte("another transcript"), message("lem-lock-connection-v1", enc, hash([]byte("another transcript"))), good.raw())
	longer := pass
	longer.NotAfter--
	add("connection-proof-under-another-pass", "connection", "proof", transcript, connection, sign(browser, message("lem-lock-connection-v1", longer.encode(), hash(transcript))).raw())
	add("connection-signature-short", "connection", "proof", transcript, connection, good.raw()[:63])
	add("connection-signature-trailing-byte", "connection", "proof", transcript, connection, append(good.raw(), 0))
	add("connection-signature-zero", "connection", "proof", transcript, connection, make([]byte, 64))
	op := sign(browser, operation)
	add("operation", "operation", "", request, operation, op.raw())
	add("operation-high-s", "operation", "high-s", request, operation, op.half(true).raw())
	add("operation-other-request", "operation", "proof", hash([]byte("x")), message("lem-lock-operation-v1", enc, hash([]byte("x"))), op.raw())
	secret := message("lem-lock-secret-v1", enc, request)
	sec := sign(browser, secret)
	add("secret", "secret", "", request, secret, sec.raw())
	add("secret-high-s", "secret", "high-s", request, secret, sec.half(true).raw())
	add("secret-other-key", "secret", "proof", request, secret, sign(otherBrowser, secret).raw())
	add("secret-other-request", "secret", "proof", hash([]byte("x")), message("lem-lock-secret-v1", enc, hash([]byte("x"))), sec.raw())
	add("secret-proof-under-another-pass", "secret", "proof", request, secret, sign(browser, message("lem-lock-secret-v1", longer.encode(), request)).raw())

	// Every kind shown as every other, over the same pass and the same 32 bytes: the tag alone
	// tells them apart.
	kinds := []struct {
		do          string
		input, what []byte
	}{
		{"connection", transcript, hash(transcript)},
		{"operation", request, request},
		{"secret", request, request},
	}
	for _, as := range kinds {
		for _, made := range kinds {
			if as.do == made.do {
				continue
			}
			add(as.do+"-proof-made-as-"+made.do, as.do, "proof", as.input,
				message("lem-lock-"+as.do+"-v1", enc, as.what),
				sign(browser, message("lem-lock-"+made.do+"-v1", enc, as.what)).raw())
		}
	}
}
