// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/json"
	"errors"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The link ceremony that adds a machine: a signed-in browser shows a line with a token and the
// person pastes it in the machine's terminal, or the machine shows a link and the person opens it
// in a signed-in browser. The token's secret never passes through a server, and both messages are
// authenticated with it, so a relay that carries them can neither read nor replace the machine's
// key, its name or the enrollment the browser names.

const (
	LinkTokenPrefix = "lem1_"
	LinkKindMachine = "machine"

	linkMACInfo = "lem-link-v1 mac"
	linkEncInfo = "lem-link-v1 enc"
	// The secret a machine made and shows as a link (flow B): keys of their own, so a secret made
	// for one way in opens nothing in the other.
	linkShownMACInfo = "lem-link-v1 shown mac"
	linkShownEncInfo = "lem-link-v1 shown enc"
	// The path a shown link opens; the secret is in its fragment, which no request carries.
	LinkAddPath   = "/add"
	linkResponder = "lem-link-v1 responder"
	linkInitiator = "lem-link-v1 initiator"

	linkNonceLen = 12
	// The name a browser gives itself and the name a machine gives itself.
	MaxLinkName = 64
)

var ErrLink = errors.New("protocol: link refused")

type LinkSecret struct {
	RID [16]byte
	mac []byte
	enc []byte
}

func NewLinkSecret(rid, secret [16]byte) (LinkSecret, error) {
	return newLinkSecret(rid, secret, linkMACInfo, linkEncInfo)
}

// The secret of a link this machine shows: made here, carried by the person to a browser.
func NewShownLinkSecret(rid, secret [16]byte) (LinkSecret, error) {
	return newLinkSecret(rid, secret, linkShownMACInfo, linkShownEncInfo)
}

// The link a machine shows: the control plane's /add page, with rid and the secret in the
// fragment only.
func ShownLink(origin string, rid, secret [16]byte) string {
	return origin + LinkAddPath + "#k=" + EncodeBase64URL(append(rid[:], secret[:]...))
}

func newLinkSecret(rid, secret [16]byte, macInfo, encInfo string) (LinkSecret, error) {
	mac, err := hkdf.Key(sha256.New, secret[:], rid[:], macInfo, 32)
	if err != nil {
		return LinkSecret{}, err
	}
	enc, err := hkdf.Key(sha256.New, secret[:], rid[:], encInfo, 32)
	if err != nil {
		return LinkSecret{}, err
	}
	return LinkSecret{RID: rid, mac: mac, enc: enc}, nil
}

func LinkToken(rid, secret [16]byte) string {
	return LinkTokenPrefix + EncodeBase64URL(append(rid[:], secret[:]...))
}

func ParseLinkToken(token string) (LinkSecret, error) {
	body, ok := strings.CutPrefix(token, LinkTokenPrefix)
	if !ok {
		return LinkSecret{}, ErrLink
	}
	b, err := decodeBase64URLN(body, 32)
	if err != nil {
		return LinkSecret{}, ErrLink
	}
	return NewLinkSecret([16]byte(b[:16]), [16]byte(b[16:]))
}

func (k LinkSecret) aead() (cipher.AEAD, error) {
	block, err := aes.NewCipher(k.enc)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

// One key seals both directions, so the direction is in the associated data: a message cannot
// be played back to its sender as the other's.
func (k LinkSecret) seal(role string, nonce, plaintext []byte) ([]byte, error) {
	a, err := k.aead()
	if err != nil {
		return nil, err
	}
	return a.Seal(append([]byte(nil), nonce...), nonce, plaintext, append([]byte(role), k.RID[:]...)), nil
}

func (k LinkSecret) open(role string, sealed []byte) ([]byte, error) {
	a, err := k.aead()
	if err != nil {
		return nil, err
	}
	if len(sealed) < linkNonceLen+a.Overhead() {
		return nil, ErrLink
	}
	pt, err := a.Open(nil, sealed[:linkNonceLen], sealed[linkNonceLen:], append([]byte(role), k.RID[:]...))
	if err != nil {
		return nil, ErrLink
	}
	return pt, nil
}

func (k LinkSecret) sum(parts ...[]byte) []byte {
	h := hmac.New(sha256.New, k.mac)
	for _, p := range parts {
		h.Write(p)
	}
	return h.Sum(nil)
}

// What a machine says of itself: its key, its id and its key version. A machine not enrolled yet
// has neither: an empty id and key version 0, and the reply then names the ones it is to take.
type MachineKeys struct {
	Pub        [32]byte
	MachineID  string
	KeyVersion uint32
}

func (m MachineKeys) Enrolling() bool { return m.MachineID == "" && m.KeyVersion == 0 }

func (m MachineKeys) Encode() ([]byte, error) {
	b := append([]byte(nil), m.Pub[:]...)
	if m.Enrolling() {
		return appendU32(append(b, 0, 0), 0), nil
	}
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b, err := appendStr16(b, "machine_id", m.MachineID)
	if err != nil {
		return nil, err
	}
	return appendU32(b, m.KeyVersion), nil
}

func ParseMachineKeys(b []byte) (MachineKeys, error) {
	if len(b) < 32+2+4 {
		return MachineKeys{}, ErrLink
	}
	n := int(b[32])<<8 | int(b[33])
	if len(b) != 32+2+n+4 {
		return MachineKeys{}, ErrLink
	}
	m := MachineKeys{Pub: [32]byte(b[:32]), MachineID: string(b[34 : 34+n])}
	rest := b[34+n:]
	m.KeyVersion = uint32(rest[0])<<24 | uint32(rest[1])<<16 | uint32(rest[2])<<8 | uint32(rest[3])
	if ValidatePublicKey(m.Pub[:]) != nil || (!m.Enrolling() && (!validStr16(m.MachineID) || m.KeyVersion == 0)) {
		return MachineKeys{}, ErrLink
	}
	return m, nil
}

// The first message, from the thing being linked.
type LinkHello struct {
	Kind   string
	Keys   []byte
	MAC    []byte
	Sealed []byte
}

func (k LinkSecret) responderMAC(kind string, keys, sealed []byte) ([]byte, error) {
	kb, err := appendStr16(nil, "kind", kind)
	if err != nil {
		return nil, err
	}
	h := sha256.Sum256(sealed)
	return k.sum([]byte(linkResponder), k.RID[:], kb, keys, h[:]), nil
}

type machineSealed struct {
	Hostname string `json:"hostname"`
}

func validLinkName(s string) bool {
	if len(s) < 1 || len(s) > MaxLinkName || !utf8.ValidString(s) {
		return false
	}
	// Format characters (bidi overrides and isolates, zero-width) would make the name read as
	// another where it is shown: in a browser asking to add the machine, or in a terminal saying
	// which browser added it.
	for _, r := range s {
		if r < 0x20 || (r >= 0x7f && r <= 0x9f) || unicode.Is(unicode.Cf, r) {
			return false
		}
	}
	return true
}

func (k LinkSecret) MachineHello(m MachineKeys, hostname string) (LinkHello, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkHello{}, err
	}
	return k.machineHello(m, hostname, nonce)
}

func (k LinkSecret) machineHello(m MachineKeys, hostname string, nonce []byte) (LinkHello, error) {
	if !validLinkName(hostname) {
		return LinkHello{}, fieldErr("hostname", "must be 1-64 bytes of text")
	}
	keys, err := m.Encode()
	if err != nil {
		return LinkHello{}, err
	}
	pt, err := json.Marshal(machineSealed{Hostname: hostname})
	if err != nil {
		return LinkHello{}, err
	}
	sealed, err := k.seal(linkResponder, nonce, pt)
	if err != nil {
		return LinkHello{}, err
	}
	mac, err := k.responderMAC(LinkKindMachine, keys, sealed)
	if err != nil {
		return LinkHello{}, err
	}
	return LinkHello{Kind: LinkKindMachine, Keys: keys, MAC: mac, Sealed: sealed}, nil
}

// The browser's side of the first message; here for the tests, which play the browser.
func (k LinkSecret) OpenMachineHello(h LinkHello) (MachineKeys, string, error) {
	want, err := k.responderMAC(h.Kind, h.Keys, h.Sealed)
	if err != nil || h.Kind != LinkKindMachine || subtle.ConstantTimeCompare(want, h.MAC) != 1 {
		return MachineKeys{}, "", ErrLink
	}
	m, err := ParseMachineKeys(h.Keys)
	if err != nil {
		return MachineKeys{}, "", err
	}
	pt, err := k.open(linkResponder, h.Sealed)
	if err != nil {
		return MachineKeys{}, "", err
	}
	doc, err := strictObject(pt)
	if err != nil {
		return MachineKeys{}, "", ErrLink
	}
	cs := newClaimSet(doc)
	name := cs.str("hostname")
	if cs.done() != nil || !validLinkName(name) {
		return MachineKeys{}, "", ErrLink
	}
	return m, name, nil
}

// The second message, from the browser that showed the token.
type LinkReply struct {
	MAC    []byte
	Sealed []byte
}

// What the reply says once it has been authenticated: the browser's own name for itself, and
// the enrollment the machine is to confirm.
type LinkInitiator struct {
	Name  string
	Enrol LinkEnrol
}

// The enrollment a browser names for a machine it adds: the id and key version the control plane
// fixed for it, and the account it joins. The machine confirms exactly these, and refuses a
// confirmation that names anything else.
type LinkEnrol struct {
	MachineID  string
	KeyVersion uint32
	Owner      string
	Tenant     string
	// Set when Lock is on: what the machine is to hold everybody to from its first moment. A
	// browser names a lock only if it verified the chain itself. An engine from before Lock refuses
	// the whole reply, for it would admit on the permit alone.
	Lock *LinkLock
}

// LinkLock is a lock's ID and its head at the time.
type LinkLock struct{ ID, Head [32]byte }

func (e LinkEnrol) valid() bool {
	return validStr16(e.MachineID) && e.KeyVersion >= 1 && validStr16(e.Owner) && validStr16(e.Tenant)
}

func (e LinkEnrol) MarshalJSON() ([]byte, error) {
	var lock any
	if e.Lock != nil {
		lock = struct {
			LockID string `json:"lock_id"`
			Head   string `json:"head"`
		}{EncodeBase64URL(e.Lock.ID[:]), EncodeBase64URL(e.Lock.Head[:])}
	}
	return json.Marshal(struct {
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Owner      string `json:"owner"`
		Tenant     string `json:"tenant"`
		Lock       any    `json:"lock,omitempty"`
	}{e.MachineID, e.KeyVersion, e.Owner, e.Tenant, lock})
}

func (k LinkSecret) initiatorMAC(keys, sealed []byte) []byte {
	h := sha256.Sum256(sealed)
	return k.sum([]byte(linkInitiator), k.RID[:], keys, h[:])
}

// The browser's reply to a machine being enrolled; here for the tests and the vectors.
func (k LinkSecret) EnrolReply(keys []byte, name string, e LinkEnrol) (LinkReply, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkReply{}, err
	}
	return k.enrolReply(keys, name, e, nonce)
}

func (k LinkSecret) enrolReply(keys []byte, name string, e LinkEnrol, nonce []byte) (LinkReply, error) {
	if !validLinkName(name) {
		return LinkReply{}, fieldErr("name", "must be 1-64 bytes of text")
	}
	if !e.valid() {
		return LinkReply{}, fieldErr("enrol", "not an enrollment")
	}
	pt, err := json.Marshal(struct {
		Name  string    `json:"name"`
		Enrol LinkEnrol `json:"enrol"`
	}{name, e})
	if err != nil {
		return LinkReply{}, err
	}
	sealed, err := k.seal(linkInitiator, nonce, pt)
	if err != nil {
		return LinkReply{}, err
	}
	return LinkReply{MAC: k.initiatorMAC(keys, sealed), Sealed: sealed}, nil
}

// keys is the first message's, as this machine sent it: a reply made for other keys does not
// verify. Every value returned comes from the authenticated message, none from the relay. Only a
// machine that said it is not enrolled takes a reply.
func (k LinkSecret) OpenReply(keys []byte, r LinkReply) (LinkInitiator, error) {
	fail := func() (LinkInitiator, error) { return LinkInitiator{}, ErrLink }
	if mk, err := ParseMachineKeys(keys); err != nil || !mk.Enrolling() {
		return fail()
	}
	if subtle.ConstantTimeCompare(k.initiatorMAC(keys, r.Sealed), r.MAC) != 1 {
		return fail()
	}
	pt, err := k.open(linkInitiator, r.Sealed)
	if err != nil {
		return fail()
	}
	doc, err := strictObject(pt)
	if err != nil {
		return fail()
	}
	cs := newClaimSet(doc)
	name := cs.str("name")
	ec := cs.object("enrol")
	e := LinkEnrol{MachineID: ec.str("machine_id"), KeyVersion: uint32(ec.uint("key_version", 1, 0xffffffff)),
		Owner: ec.str("owner"), Tenant: ec.str("tenant")}
	if _, ok := ec.m["lock"]; ok {
		lc := ec.object("lock")
		id, err1 := DecodeBase64URL(lc.str("lock_id"))
		head, err2 := DecodeBase64URL(lc.str("head"))
		if lc.done() != nil || err1 != nil || err2 != nil || len(id) != 32 || len(head) != 32 {
			return fail()
		}
		e.Lock = &LinkLock{ID: [32]byte(id), Head: [32]byte(head)}
	}
	if ec.done() != nil || cs.done() != nil || !e.valid() || !validLinkName(name) {
		return fail()
	}
	return LinkInitiator{Name: name, Enrol: e}, nil
}
