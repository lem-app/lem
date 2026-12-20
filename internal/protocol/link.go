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
	"unicode/utf8"
)

// The link ceremony: a browser that holds a roster shows a token, and the person carries it to
// the thing being linked, here a machine's terminal. The token's secret never passes through a
// server, and both messages are authenticated with it, so a server that relays them can neither
// read nor replace a key, a name or the roster.

const (
	LinkTokenPrefix = "lem1_"
	LinkKindMachine = "machine"

	linkMACInfo   = "lem-link-v1 mac"
	linkEncInfo   = "lem-link-v1 enc"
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
	mac, err := hkdf.Key(sha256.New, secret[:], rid[:], linkMACInfo, 32)
	if err != nil {
		return LinkSecret{}, err
	}
	enc, err := hkdf.Key(sha256.New, secret[:], rid[:], linkEncInfo, 32)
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

// What a machine says of itself: its key, its id and its key version.
type MachineKeys struct {
	Pub        [32]byte
	MachineID  string
	KeyVersion uint32
}

func (m MachineKeys) Encode() ([]byte, error) {
	if m.KeyVersion == 0 {
		return nil, fieldErr("key_version", "must be at least 1")
	}
	b, err := appendStr16(append([]byte(nil), m.Pub[:]...), "machine_id", m.MachineID)
	if err != nil {
		return nil, err
	}
	return appendU32(b, m.KeyVersion), nil
}

func ParseMachineKeys(b []byte) (MachineKeys, error) {
	if len(b) < 32+2+1+4 {
		return MachineKeys{}, ErrLink
	}
	n := int(b[32])<<8 | int(b[33])
	if len(b) != 32+2+n+4 {
		return MachineKeys{}, ErrLink
	}
	m := MachineKeys{Pub: [32]byte(b[:32]), MachineID: string(b[34 : 34+n])}
	rest := b[34+n:]
	m.KeyVersion = uint32(rest[0])<<24 | uint32(rest[1])<<16 | uint32(rest[2])<<8 | uint32(rest[3])
	if !validStr16(m.MachineID) || m.KeyVersion == 0 || ValidatePublicKey(m.Pub[:]) != nil {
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
	for _, r := range s {
		if r < 0x20 || r == 0x7f {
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

// What the reply says once it has been authenticated: the browser's own name for itself, which
// browser it is, and the roster it is on.
type LinkInitiator struct {
	Name   string
	Device DeviceID
	Head   RosterHead
}

func (k LinkSecret) initiatorMAC(keys []byte, head RosterHead, dk DeviceID, sealed []byte) []byte {
	h := sha256.Sum256(sealed)
	return k.sum([]byte(linkInitiator), k.RID[:], keys, head.Root[:], appendU32(nil, head.Seq), head.Hash[:], dk[:], h[:])
}

// The browser's side; here for the tests and the vectors.
func (k LinkSecret) Reply(keys []byte, name string, dk DeviceID, roster []RosterEntry) (LinkReply, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkReply{}, err
	}
	return k.reply(keys, name, dk, roster, nonce)
}

func (k LinkSecret) reply(keys []byte, name string, dk DeviceID, roster []RosterEntry, nonce []byte) (LinkReply, error) {
	head, err := VerifyRoster(roster)
	if err != nil {
		return LinkReply{}, err
	}
	pt, err := json.Marshal(struct {
		Name   string        `json:"name"`
		DK     string        `json:"dk"`
		Roster []RosterEntry `json:"roster"`
		Floors []struct{}    `json:"floors"`
	}{name, EncodeBase64URL(dk[:]), roster, []struct{}{}})
	if err != nil {
		return LinkReply{}, err
	}
	sealed, err := k.seal(linkInitiator, nonce, pt)
	if err != nil {
		return LinkReply{}, err
	}
	return LinkReply{MAC: k.initiatorMAC(keys, head, dk, sealed), Sealed: sealed}, nil
}

// keys is the first message's, as this machine sent it: a reply made for other keys does not
// verify. Every value returned comes from the authenticated message, none from the relay.
func (k LinkSecret) OpenReply(keys []byte, r LinkReply) (LinkInitiator, error) {
	pt, err := k.open(linkInitiator, r.Sealed)
	if err != nil {
		return LinkInitiator{}, err
	}
	doc, err := strictObject(pt)
	if err != nil {
		return LinkInitiator{}, ErrLink
	}
	cs := newClaimSet(doc)
	name := cs.str("name")
	dkb, derr := decodeBase64URLN(cs.str("dk"), 32)
	rawRoster, _ := cs.raw("roster")
	rawFloors, _ := cs.raw("floors")
	if cs.done() != nil || derr != nil || !validLinkName(name) {
		return LinkInitiator{}, ErrLink
	}
	// A machine keeps no stored versions, so it has no use for floors and takes none.
	var floors []json.RawMessage
	if json.Unmarshal(rawFloors, &floors) != nil || floors == nil || len(floors) != 0 {
		return LinkInitiator{}, ErrLink
	}
	var raws []json.RawMessage
	if json.Unmarshal(rawRoster, &raws) != nil || len(raws) == 0 || len(raws) > 2*MaxRosterMembers {
		return LinkInitiator{}, ErrLink
	}
	entries := make([]RosterEntry, len(raws))
	for i, raw := range raws {
		if entries[i], err = ParseRosterEntry(raw); err != nil {
			return LinkInitiator{}, ErrLink
		}
	}
	head, err := VerifyRoster(entries)
	if err != nil {
		return LinkInitiator{}, ErrLink
	}
	dk := DeviceID(dkb)
	if subtle.ConstantTimeCompare(k.initiatorMAC(keys, head, dk, r.Sealed), r.MAC) != 1 {
		return LinkInitiator{}, ErrLink
	}
	if _, ok := head.Member(dk); !ok {
		return LinkInitiator{}, ErrLink
	}
	return LinkInitiator{Name: name, Device: dk, Head: head}, nil
}
