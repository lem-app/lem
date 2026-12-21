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
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

// The link ceremony: a browser that holds a roster shows a token, and the person carries it to
// the thing being linked: a machine's terminal, or another browser. The token's secret never passes through a
// server, and both messages are authenticated with it, so a server that relays them can neither
// read nor replace a key, a name or the roster.

const (
	LinkTokenPrefix = "lem1_"
	LinkKindMachine = "machine"
	LinkKindBrowser = "browser"

	// The machines one reply may pin for a browser being added.
	MaxLinkMachines = 128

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

// What the reply says once it has been authenticated: the browser's own name for itself, which
// browser it is, and the roster it is on.
type LinkInitiator struct {
	Name   string
	Device DeviceID
	Head   RosterHead
	Roster []RosterEntry
	// Suffix is the origin suffix the adding browser was set up for: in a reply to a browser only.
	Suffix string
	// Enrol is what a machine not enrolled yet is to become: in a reply to such a machine only.
	Enrol *LinkEnrol
}

// The enrollment a browser names for a machine it adds: the id and key version the control plane
// fixed for it, and the account it joins. The machine confirms exactly these, and refuses a
// confirmation that names anything else.
type LinkEnrol struct {
	MachineID  string
	KeyVersion uint32
	Owner      string
	Tenant     string
}

func (e LinkEnrol) valid() bool {
	return validStr16(e.MachineID) && e.KeyVersion >= 1 && validStr16(e.Owner) && validStr16(e.Tenant)
}

func (e LinkEnrol) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Owner      string `json:"owner"`
		Tenant     string `json:"tenant"`
	}{e.MachineID, e.KeyVersion, e.Owner, e.Tenant})
}

// A DNS name of two labels or more, lower case: what a browser's frames and tabs sit under.
var originSuffixRE = regexp.MustCompile(`^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$`)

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
	return k.reply(keys, name, dk, roster, nil, "", nil, nonce)
}

// The browser's reply to a machine not enrolled yet: the enrollment it is to confirm, too.
func (k LinkSecret) EnrolReply(keys []byte, name string, dk DeviceID, roster []RosterEntry, e LinkEnrol) (LinkReply, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkReply{}, err
	}
	return k.reply(keys, name, dk, roster, nil, "", &e, nonce)
}

// A machine as one browser hands it to another: the key it pinned and the name the machine
// gave itself, so the new browser trusts the same machines and no server names one.
type LinkMachine struct {
	Keys     MachineKeys
	Hostname string
}

func (m LinkMachine) MarshalJSON() ([]byte, error) {
	return json.Marshal(struct {
		MachineID  string `json:"machine_id"`
		Pub        string `json:"pub"`
		KeyVersion uint32 `json:"key_version"`
		Hostname   string `json:"hostname"`
	}{m.Keys.MachineID, EncodeBase64URL(m.Keys.Pub[:]), m.Keys.KeyVersion, m.Hostname})
}

// machines nil is a reply to a machine, which takes none; a reply to a browser always has the
// member, empty or not, so neither can be read as the other.
func (k LinkSecret) reply(keys []byte, name string, dk DeviceID, roster []RosterEntry, machines []LinkMachine, suffix string, enrol *LinkEnrol, nonce []byte) (LinkReply, error) {
	head, err := VerifyRoster(roster)
	if err != nil {
		return LinkReply{}, err
	}
	doc := struct {
		Name     string        `json:"name"`
		DK       string        `json:"dk"`
		Roster   []RosterEntry `json:"roster"`
		Floors   []struct{}    `json:"floors"`
		Machines []LinkMachine `json:"machines,omitempty"`
	}{name, EncodeBase64URL(dk[:]), roster, []struct{}{}, nil}
	var pt []byte
	switch {
	case enrol != nil:
		pt, err = json.Marshal(struct {
			Name   string        `json:"name"`
			DK     string        `json:"dk"`
			Roster []RosterEntry `json:"roster"`
			Floors []struct{}    `json:"floors"`
			Enrol  LinkEnrol     `json:"enrol"`
		}{doc.Name, doc.DK, doc.Roster, doc.Floors, *enrol})
	case machines == nil:
		pt, err = json.Marshal(doc)
	default:
		pt, err = json.Marshal(struct {
			Name     string        `json:"name"`
			DK       string        `json:"dk"`
			Roster   []RosterEntry `json:"roster"`
			Floors   []struct{}    `json:"floors"`
			Machines []LinkMachine `json:"machines"`
			Suffix   string        `json:"suffix"`
		}{doc.Name, doc.DK, doc.Roster, doc.Floors, machines, suffix})
	}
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
// verify. Every value returned comes from the authenticated message, none from the relay. A
// machine that said it is not enrolled gets the enrollment to confirm, and only such a machine.
func (k LinkSecret) OpenReply(keys []byte, r LinkReply) (LinkInitiator, error) {
	in, _, err := k.openReply(keys, r, false)
	return in, err
}

func (k LinkSecret) openReply(keys []byte, r LinkReply, browser bool) (LinkInitiator, []LinkMachine, error) {
	fail := func() (LinkInitiator, []LinkMachine, error) { return LinkInitiator{}, nil, ErrLink }
	pt, err := k.open(linkInitiator, r.Sealed)
	if err != nil {
		return fail()
	}
	// A reply carries roster entries, whose boxes and checkpoint members are objects in an array
	// in an entry in the roster: one level deeper than a token goes.
	doc, err := strictObjectDepth(pt, maxJSONDepth+1)
	if err != nil {
		return fail()
	}
	cs := newClaimSet(doc)
	name := cs.str("name")
	dkb, derr := decodeBase64URLN(cs.str("dk"), 32)
	rawRoster, _ := cs.raw("roster")
	rawFloors, _ := cs.raw("floors")
	var rawMachines json.RawMessage
	var suffix string
	var enrol *LinkEnrol
	if browser {
		rawMachines, _ = cs.raw("machines")
		suffix = cs.str("suffix")
	} else if mk, err := ParseMachineKeys(keys); err == nil && mk.Enrolling() {
		ec := cs.object("enrol")
		enrol = &LinkEnrol{MachineID: ec.str("machine_id"), KeyVersion: uint32(ec.uint("key_version", 1, 0xffffffff)),
			Owner: ec.str("owner"), Tenant: ec.str("tenant")}
		if ec.done() != nil || !enrol.valid() {
			return fail()
		}
	}
	if cs.done() != nil || derr != nil || !validLinkName(name) || (browser && !originSuffixRE.MatchString(suffix)) {
		return fail()
	}
	// Nothing here keeps stored versions, so it has no use for floors and takes none.
	var floors []json.RawMessage
	if json.Unmarshal(rawFloors, &floors) != nil || floors == nil || len(floors) != 0 {
		return fail()
	}
	var raws []json.RawMessage
	if json.Unmarshal(rawRoster, &raws) != nil {
		return fail()
	}
	entries, err := ParseRoster(raws)
	if err != nil {
		return fail()
	}
	head, err := VerifyRoster(entries)
	if err != nil {
		return fail()
	}
	dk := DeviceID(dkb)
	if subtle.ConstantTimeCompare(k.initiatorMAC(keys, head, dk, r.Sealed), r.MAC) != 1 {
		return fail()
	}
	if _, ok := head.Member(dk); !ok {
		return fail()
	}
	var machines []LinkMachine
	if browser {
		var rms []json.RawMessage
		if json.Unmarshal(rawMachines, &rms) != nil || rms == nil || len(rms) > MaxLinkMachines {
			return fail()
		}
		for _, rm := range rms {
			mo, err := strictObject(rm)
			if err != nil {
				return fail()
			}
			mc := newClaimSet(mo)
			m := LinkMachine{Keys: MachineKeys{MachineID: mc.str("machine_id"), KeyVersion: uint32(mc.uint("key_version", 1, 0xffffffff))}, Hostname: mc.str("hostname")}
			pub, perr := decodeBase64URLN(mc.str("pub"), 32)
			if mc.done() != nil || perr != nil || !validLinkName(m.Hostname) || !validStr16(m.Keys.MachineID) || ValidatePublicKey(pub) != nil {
				return fail()
			}
			m.Keys.Pub = [32]byte(pub)
			machines = append(machines, m)
		}
	}
	return LinkInitiator{Name: name, Device: dk, Head: head, Roster: entries, Suffix: suffix, Enrol: enrol}, machines, nil
}

// A browser being added by one already on the roster. Its first message is its own keys and its
// name for itself.
func (k LinkSecret) BrowserHello(d RosterDevice, name string) (LinkHello, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkHello{}, err
	}
	return k.browserHello(d, name, nonce)
}

func (k LinkSecret) browserHello(d RosterDevice, name string, nonce []byte) (LinkHello, error) {
	if !validLinkName(name) || !validRosterDevice(d) {
		return LinkHello{}, fieldErr("hello", "a key and a name of 1-64 bytes of text")
	}
	keys := append(append([]byte(nil), d.Sig[:]...), d.Box[:]...)
	pt, err := json.Marshal(struct {
		Name string `json:"name"`
	}{name})
	if err != nil {
		return LinkHello{}, err
	}
	sealed, err := k.seal(linkResponder, nonce, pt)
	if err != nil {
		return LinkHello{}, err
	}
	mac, err := k.responderMAC(LinkKindBrowser, keys, sealed)
	if err != nil {
		return LinkHello{}, err
	}
	return LinkHello{Kind: LinkKindBrowser, Keys: keys, MAC: mac, Sealed: sealed}, nil
}

// The side of the browser that showed the token: whose key to add, and what it calls itself.
func (k LinkSecret) OpenBrowserHello(h LinkHello) (RosterDevice, string, error) {
	want, err := k.responderMAC(h.Kind, h.Keys, h.Sealed)
	if err != nil || h.Kind != LinkKindBrowser || subtle.ConstantTimeCompare(want, h.MAC) != 1 || len(h.Keys) != 2*P256PublicKeyLen {
		return RosterDevice{}, "", ErrLink
	}
	d := RosterDevice{Sig: [P256PublicKeyLen]byte(h.Keys[:P256PublicKeyLen]), Box: [P256PublicKeyLen]byte(h.Keys[P256PublicKeyLen:])}
	if !validRosterDevice(d) {
		return RosterDevice{}, "", ErrLink
	}
	pt, err := k.open(linkResponder, h.Sealed)
	if err != nil {
		return RosterDevice{}, "", err
	}
	doc, err := strictObject(pt)
	if err != nil {
		return RosterDevice{}, "", ErrLink
	}
	cs := newClaimSet(doc)
	name := cs.str("name")
	if cs.done() != nil || !validLinkName(name) {
		return RosterDevice{}, "", ErrLink
	}
	return d, name, nil
}

// The reply to a browser: the roster with it added, the machines to trust and the origin suffix
// the adding browser was set up for.
func (k LinkSecret) BrowserReply(keys []byte, name string, dk DeviceID, roster []RosterEntry, machines []LinkMachine, suffix string) (LinkReply, error) {
	nonce := make([]byte, linkNonceLen)
	if _, err := rand.Read(nonce); err != nil {
		return LinkReply{}, err
	}
	if machines == nil {
		machines = []LinkMachine{}
	}
	return k.reply(keys, name, dk, roster, machines, suffix, nil, nonce)
}

// The added browser's side. The roster must have this browser on it: keys is its own first
// message, so a reply made for another browser's hello does not verify either.
func (k LinkSecret) OpenBrowserReply(keys []byte, r LinkReply) (LinkInitiator, []LinkMachine, error) {
	in, machines, err := k.openReply(keys, r, true)
	if err != nil || len(keys) != 2*P256PublicKeyLen {
		return LinkInitiator{}, nil, ErrLink
	}
	if _, ok := in.Head.Member(sha256.Sum256(keys[:P256PublicKeyLen])); !ok {
		return LinkInitiator{}, nil, ErrLink
	}
	return in, machines, nil
}
