// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/binary"
	"io"
)

// The account key and what is sealed under it. A browser makes it; the control plane keeps it only
// wrapped, once per machine under a key made from that machine's secret, so any one machine that
// answers opens everything. No engine handles it: this is the browser's side
// (web/dashboard/src/machine/names.ts), here for the tests and the vectors.

const (
	accountWrapInfo = "lem-account-wrap-v1"
	accountIDInfo   = "lem-account-id-v1"
	accountDocInfo  = "lem-account-doc-v1"
	accountWrapAD   = "lem-sealed-wrap-v1"
	accountDocAD    = "lem-sealed-doc-v1"

	AccountKeyLen = 32
	accountIDLen  = 16

	// What a wrap is made for. A set says it of each wrap, and the wrap is bound to it.
	wrapMachine = 1

	// The machines of an account that have a wrap, and the longest set: exactly as many, with ids
	// as they are minted. The control plane takes both numbers from here.
	MaxWraps    = 200
	MaxWrapsLen = 19822

	// The machines in `names`: as many as fit with the longest names.
	maxMachines = 750

	// key id ‖ version ‖ nonce ‖ the padded document and its tag.
	docOverhead = accountIDLen + 4 + opNonceLen + opTagLen
	minDocLen   = 4 << 10
	MaxDocLen   = 128 << 10
)

// Bytes read in order: the first that is missing or wrong ends it, and only the end is asked.
type wireReader struct {
	b   []byte
	bad bool
}

func (r *wireReader) take(n int) []byte {
	if r.bad || n > len(r.b) {
		r.bad = true
		return make([]byte, n)
	}
	out := r.b[:n:n]
	r.b = r.b[n:]
	return out
}

func (r *wireReader) u8() byte    { return r.take(1)[0] }
func (r *wireReader) u16() int    { return int(binary.BigEndian.Uint16(r.take(2))) }
func (r *wireReader) u32() uint32 { return binary.BigEndian.Uint32(r.take(4)) }

func (r *wireReader) str16() string {
	s := string(r.take(r.u16()))
	r.need(validStr16(s))
	return s
}

func (r *wireReader) need(ok bool) { r.bad = r.bad || !ok }

func (r *wireReader) done() bool { return !r.bad && len(r.b) == 0 }

// A, and which of the keys the account has had: a new one takes the next generation, so an older
// one is known as such.
type AccountKey struct {
	Account    Account
	Generation uint32
	A          [AccountKeyLen]byte
}

func (k AccountKey) derive(info string, doc DocKind, n int) ([]byte, error) {
	in, err := k.Account.encode(appendDomain(nil, info))
	if err != nil {
		return nil, err
	}
	if k.Generation == 0 {
		return nil, fieldErr("generation", "must be at least 1")
	}
	in = appendU32(in, k.Generation)
	if doc != "" {
		if in, err = appendStr16(in, "doc", string(doc)); err != nil {
			return nil, err
		}
	}
	return hkdf.Key(sha256.New, k.A[:], nil, string(in), n)
}

// Names the key without telling anything of it: what is sealed says which key it is under, and a
// key unwrapped is checked to be that one.
func (k AccountKey) ID() ([accountIDLen]byte, error) {
	b, err := k.derive(accountIDInfo, "", accountIDLen)
	if err != nil {
		return [accountIDLen]byte{}, err
	}
	return [accountIDLen]byte(b), nil
}

// A machine whose secret is held.
type HeldMachine struct {
	MachineRef
	KM MachineSecret
}

func (a Account) wrapAEAD(m HeldMachine) (cipher.AEAD, error) {
	in, err := a.binding(m.MachineRef).encode(appendDomain(nil, accountWrapInfo))
	if err != nil {
		return nil, err
	}
	key, err := hkdf.Key(sha256.New, m.KM[:], nil, string(in), 32)
	if err != nil {
		return nil, err
	}
	return gcm(key)
}

func (a Account) wrapData(generation uint32, id [accountIDLen]byte, m MachineRef) ([]byte, error) {
	ad, err := a.encode(appendDomain(nil, accountWrapAD))
	if err != nil {
		return nil, err
	}
	ad = append(append(appendU32(ad, generation), id[:]...), wrapMachine)
	return m.encode(ad)
}

const wrapSealedLen = opNonceLen + AccountKeyLen + opTagLen

type wrap struct {
	MachineRef
	sealed []byte
}

type wrapSet struct {
	generation uint32
	id         [accountIDLen]byte
	wraps      []wrap
}

// u32 generation ‖ key id ‖ u16 count ‖ the wraps, by machine id, one each.
func parseWraps(b []byte) (wrapSet, error) {
	if len(b) > MaxWrapsLen {
		return wrapSet{}, ErrNames
	}
	r := wireReader{b: b}
	s := wrapSet{generation: r.u32(), id: [accountIDLen]byte(r.take(accountIDLen))}
	n := r.u16()
	r.need(s.generation >= 1 && n <= MaxWraps)
	for last := ""; n > 0 && !r.bad; n-- {
		r.need(r.u8() == wrapMachine)
		w := wrap{MachineRef: MachineRef{MachineID: r.str16(), KeyVersion: r.u32(), Epoch: r.u32()}, sealed: r.take(wrapSealedLen)}
		r.need(w.KeyVersion >= 1 && w.Epoch >= 1 && w.MachineID > last)
		last = w.MachineID
		s.wraps = append(s.wraps, w)
	}
	if !r.done() {
		return wrapSet{}, ErrNames
	}
	return s, nil
}

// The key wrapped for each machine, which come in the order of their ids.
func (k AccountKey) Wrap(r io.Reader, machines []HeldMachine) ([]byte, error) {
	id, err := k.ID()
	if err != nil {
		return nil, err
	}
	out := binary.BigEndian.AppendUint16(append(appendU32(nil, k.Generation), id[:]...), uint16(len(machines)))
	for _, m := range machines {
		ad, err := k.Account.wrapData(k.Generation, id, m.MachineRef)
		if err != nil {
			return nil, err
		}
		a, err := k.Account.wrapAEAD(m)
		if err != nil {
			return nil, err
		}
		sealed, err := sealNonce(r, a, k.A[:], ad)
		if err != nil {
			return nil, err
		}
		if out, err = m.encode(append(out, wrapMachine)); err != nil {
			return nil, err
		}
		out = append(out, sealed...)
	}
	if _, err := parseWraps(out); err != nil {
		return nil, fieldErr("machines", "not in the order of their ids, or too many")
	}
	return out, nil
}

func (a Account) Unlock(m HeldMachine, wraps []byte) (AccountKey, error) {
	s, err := parseWraps(wraps)
	if err != nil {
		return AccountKey{}, ErrNames
	}
	for _, w := range s.wraps {
		if w.MachineRef != m.MachineRef {
			continue
		}
		ad, err := a.wrapData(s.generation, s.id, m.MachineRef)
		if err != nil {
			return AccountKey{}, ErrNames
		}
		g, err := a.wrapAEAD(m)
		if err != nil {
			return AccountKey{}, ErrNames
		}
		p, err := g.Open(nil, w.sealed[:opNonceLen], w.sealed[opNonceLen:], ad)
		if err != nil {
			return AccountKey{}, ErrNames
		}
		k := AccountKey{Account: a, Generation: s.generation, A: [AccountKeyLen]byte(p)}
		if id, err := k.ID(); err != nil || id != s.id {
			return AccountKey{}, ErrNames
		}
		return k, nil
	}
	return AccountKey{}, ErrNames
}

// The two documents: `names` (EncodeNames) and `workspace`, the JSON of the wire's
// workspace_state, which its reader checks.
type DocKind string

const (
	DocNames     DocKind = "names"
	DocWorkspace DocKind = "workspace"
)

// The newest version of a document a browser has seen under a key, and its bytes' hash.
type Seen struct {
	Version uint32
	Sum     [32]byte
}

func (k AccountKey) doc(kind DocKind, version uint32) (id [accountIDLen]byte, a cipher.AEAD, ad []byte, err error) {
	if kind != DocNames && kind != DocWorkspace {
		return id, nil, nil, fieldErr("doc", "not names or workspace")
	}
	if version == 0 {
		return id, nil, nil, fieldErr("version", "must be at least 1")
	}
	if id, err = k.ID(); err != nil {
		return id, nil, nil, err
	}
	key, err := k.derive(accountDocInfo, kind, 32)
	if err != nil {
		return id, nil, nil, err
	}
	if a, err = gcm(key); err != nil {
		return id, nil, nil, err
	}
	if ad, err = k.Account.encode(appendDomain(nil, accountDocAD)); err != nil {
		return id, nil, nil, err
	}
	if ad, err = appendStr16(ad, "doc", string(kind)); err != nil {
		return id, nil, nil, err
	}
	return id, a, appendU32(append(ad, id[:]...), version), nil
}

// The size a document of n bytes is sealed to: a power of two, so six sizes are all there are.
func docLen(n int) (int, bool) {
	for size := minDocLen; size <= MaxDocLen; size *= 2 {
		if n <= size-docOverhead-4 {
			return size, true
		}
	}
	return 0, false
}

// The version is one above the newest the writer has seen. It is no count of the seals under one
// key: a write refused is sealed again at the same version. Random nonces allow 2^32 (NIST SP
// 800-38D, 8.3), far above what people's changes make.
func (k AccountKey) SealDoc(r io.Reader, kind DocKind, version uint32, plain []byte) ([]byte, error) {
	size, ok := docLen(len(plain))
	if !ok {
		return nil, fieldErr("document", "too long")
	}
	id, a, ad, err := k.doc(kind, version)
	if err != nil {
		return nil, err
	}
	p, err := pad(plain, size-docOverhead)
	if err != nil {
		return nil, err
	}
	sealed, err := sealNonce(r, a, p, ad)
	if err != nil {
		return nil, err
	}
	return append(appendU32(id[:], version), sealed...), nil
}

// Refuses a version below the newest seen, and other bytes under that version. It does not find
// every fork: a control plane that keeps two histories can pass a browser from one to the other at a
// higher version.
func (k AccountKey) OpenDoc(kind DocKind, seen Seen, b []byte) ([]byte, Seen, error) {
	fail := func() ([]byte, Seen, error) { return nil, Seen{}, ErrNames }
	if len(b) < minDocLen || len(b) > MaxDocLen {
		return fail()
	}
	r := wireReader{b: b}
	theirs, version := [accountIDLen]byte(r.take(accountIDLen)), r.u32()
	now := Seen{Version: version, Sum: sha256.Sum256(b)}
	if version < seen.Version || (version == seen.Version && now.Sum != seen.Sum) {
		return fail()
	}
	id, a, ad, err := k.doc(kind, version)
	if err != nil || id != theirs {
		return fail()
	}
	nonce := r.take(opNonceLen)
	p, err := a.Open(nil, nonce, r.b, ad)
	if err != nil {
		return fail()
	}
	plain, err := unpad(p)
	if err != nil {
		return fail()
	}
	if size, ok := docLen(len(plain)); !ok || size != len(b) {
		return fail()
	}
	return plain, now, nil
}

// One machine in `names`: what it is called, the key it signs with, and N_m, which opens the names
// it sealed while it is offline. Pub is all zero until a browser has met the machine.
type MachineNames struct {
	MachineID  string
	KeyVersion uint32
	// 0, with no NameKey, until a browser has had the machine's secret.
	Epoch   uint32
	NameKey NameKey
	Pub     [32]byte
	Name    string
}

// u16 count ‖ the machines by id, each: str16 machine_id ‖ u32 key_version ‖ u32 epoch ‖ N_m[32] ‖
// E[32] ‖ u16 length ‖ name.
func EncodeNames(ms []MachineNames) ([]byte, error) {
	b := binary.BigEndian.AppendUint16(nil, uint16(len(ms)))
	for _, m := range ms {
		if !ValidLabel(m.Name) {
			return nil, fieldErr("name", "must be a label")
		}
		var err error
		if b, err = appendStr16(b, "machine_id", m.MachineID); err != nil {
			return nil, err
		}
		b = appendU32(appendU32(b, m.KeyVersion), m.Epoch)
		b = append(append(b, m.NameKey[:]...), m.Pub[:]...)
		b = append(binary.BigEndian.AppendUint16(b, uint16(len(m.Name))), m.Name...)
	}
	// What this writes, every reader takes.
	if _, err := ParseNames(b); err != nil {
		return nil, fieldErr("names", "a machine is not valid, or out of the order of the ids, or too many")
	}
	return b, nil
}

func ParseNames(b []byte) ([]MachineNames, error) {
	r := wireReader{b: b}
	n := r.u16()
	r.need(n <= maxMachines)
	var out []MachineNames
	for last := ""; n > 0 && !r.bad; n-- {
		m := MachineNames{MachineID: r.str16(), KeyVersion: r.u32(), Epoch: r.u32(),
			NameKey: NameKey(r.take(NameKeyLen)), Pub: [32]byte(r.take(32))}
		m.Name = string(r.take(r.u16()))
		r.need(m.MachineID > last && m.KeyVersion >= 1 && (m.Epoch == 0) == (m.NameKey == NameKey{}))
		r.need(!r.bad && (m.Pub == [32]byte{} || strictPoint(m.Pub[:])) && ValidLabel(m.Name))
		last = m.MachineID
		out = append(out, m)
	}
	if !r.done() {
		return nil, ErrNames
	}
	return out, nil
}
