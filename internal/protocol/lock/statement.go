// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/ecdsa"
	"crypto/elliptic"
)

// Pass admits one browser's key for a while. A passkey signs it.
type Pass struct {
	LockID    [32]byte
	AccountID string
	// Uncompressed P-256.
	BrowserKey []byte
	// Unix seconds.
	IssuedAt uint64
	NotAfter uint64
	// The state's epoch when it was signed: a machine at any other refuses it.
	Epoch [32]byte
}

func parseBrowserKey(b []byte) (*ecdsa.PublicKey, error) {
	k, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), b)
	if err != nil {
		return nil, ErrBrowser
	}
	return k, nil
}

func (p Pass) check() error {
	if p.LockID == [32]byte{} {
		return ErrLockID
	}
	if !isID(p.AccountID) {
		return ErrAccountID
	}
	if _, err := parseBrowserKey(p.BrowserKey); err != nil {
		return err
	}
	if p.IssuedAt > maxSafe || p.NotAfter > maxSafe {
		return ErrNumber
	}
	if p.Epoch == [32]byte{} {
		return ErrEpoch
	}
	return nil
}

func (p Pass) Encode() ([]byte, error) {
	if err := p.check(); err != nil {
		return nil, err
	}
	var w writer
	w.tag(DomainPass)
	w.fixed(p.LockID)
	w.bytes([]byte(p.AccountID))
	w.bytes(p.BrowserKey)
	w.u64(p.IssuedAt)
	w.u64(p.NotAfter)
	w.fixed(p.Epoch)
	return w.b, nil
}

func DecodePass(b []byte) (Pass, error) {
	if len(b) > maxStatement {
		return Pass{}, ErrSize
	}
	r := reader{b: b}
	r.tag(DomainPass)
	p := Pass{
		LockID:     r.fixed(),
		AccountID:  string(r.bytes()),
		BrowserKey: r.bytes(),
		IssuedAt:   r.u64(),
		NotAfter:   r.u64(),
		Epoch:      r.fixed(),
	}
	if err := r.done(); err != nil {
		return Pass{}, err
	}
	if err := p.check(); err != nil {
		return Pass{}, err
	}
	return p, nil
}

// Trust is everything a machine holds about Lock at one moment. A Change and a State are each a whole
// one, so neither is read in the light of another.
type Trust struct {
	// The hash of a key made for this alone each time Lock is turned on. Another Lock of the same account, with the same
	// passkeys even, shares nothing with this one.
	LockID    [32]byte
	AccountID string
	// One more with each Change.
	Seq uint32
	// Random, and another one ends every pass made for the one before. A counter would not do: a
	// Change that was dropped, with a pass for the next number, would be good again once another
	// Change reached that number. The first state's is the lock ID.
	Epoch [32]byte
	// The head of the state before this one; zeros for the first.
	Prev     [32]byte
	Locked   bool
	RPID     string
	Origins  []string
	Passkeys []Passkey
	// NamesKeyID of the key that seals the passkeys' names. Zeros in the first version of a
	// statement, which holds no names.
	NamesKeyID [32]byte
}

type tags struct{ v1, v2 string }

var (
	changeTags = tags{DomainChange, DomainChangeV2}
	firstTags  = tags{DomainFirst, DomainFirstV2}
	stateTags  = tags{DomainState, DomainStateV2}
)

func (t Trust) named() bool { return t.NamesKeyID != [32]byte{} }

func (t Trust) check() error {
	if t.LockID == [32]byte{} {
		return ErrLockID
	}
	if !isID(t.AccountID) {
		return ErrAccountID
	}
	if t.Seq == 0 || t.Seq > 1+MaxChanges+ReservedChanges {
		return ErrNumber
	}
	if t.Epoch == [32]byte{} || (t.Seq == 1 && t.Epoch != t.LockID) {
		return ErrEpoch
	}
	if (t.Seq == 1) != (t.Prev == [32]byte{}) {
		return ErrPrevious
	}
	if err := checkSet(t.RPID, t.Origins, t.Passkeys); err != nil {
		return err
	}
	for _, p := range t.Passkeys {
		if !t.named() && (p.Transports != 0 || len(p.SealedName) != 0) {
			return ErrNamesKey
		}
	}
	return nil
}

func checkSet(rpID string, origins []string, set []Passkey) error {
	if err := checkRPID(rpID); err != nil {
		return err
	}
	if err := checkOrigins(origins, rpID); err != nil {
		return err
	}
	return checkPasskeys(set)
}

func (w *writer) version(t Trust, v tags) {
	if t.named() {
		w.tag(v.v2)
	} else {
		w.tag(v.v1)
	}
}

func (w *writer) set(t Trust) {
	w.bytes([]byte(t.RPID))
	w.u8(len(t.Origins))
	for _, o := range t.Origins {
		w.bytes([]byte(o))
	}
	w.u8(len(t.Passkeys))
	for _, p := range t.Passkeys {
		w.bytes(p.CredentialID)
		w.u32(uint32(p.Algorithm))
		w.bytes(p.PublicKey)
		w.u64(p.AddedAt)
		w.b = append(w.b, p.AAGUID[:]...)
		w.flag(p.Syncable)
		if t.named() {
			w.u8(int(p.Transports))
			w.bytes(p.SealedName)
		}
	}
	if t.named() {
		w.fixed(t.NamesKeyID)
	}
}

func (r *reader) set(named bool, t *Trust) {
	t.RPID = string(r.bytes())
	for i, n := 0, r.u8(); i < n && r.err == nil; i++ {
		t.Origins = append(t.Origins, string(r.bytes()))
	}
	for i, n := 0, r.u8(); i < n && r.err == nil; i++ {
		p := Passkey{CredentialID: r.bytes(), Algorithm: Algorithm(int32(r.u32())), PublicKey: r.bytes(), AddedAt: r.u64()}
		copy(p.AAGUID[:], r.take(len(p.AAGUID)))
		p.Syncable = r.flag()
		if named {
			p.Transports, p.SealedName = uint8(r.u8()), r.bytes()
		}
		t.Passkeys = append(t.Passkeys, p)
	}
	if !named {
		return
	}
	if t.NamesKeyID = r.fixed(); !t.named() {
		r.fail(ErrNamesKey)
	}
}

func (t Trust) encode(v tags) ([]byte, error) {
	if err := t.check(); err != nil {
		return nil, err
	}
	var w writer
	w.version(t, v)
	w.fixed(t.LockID)
	w.bytes([]byte(t.AccountID))
	w.u32(t.Seq)
	w.fixed(t.Epoch)
	w.fixed(t.Prev)
	w.flag(t.Locked)
	w.set(t)
	return w.b, nil
}

func decodeTrust(v tags, b []byte) (Trust, error) {
	if len(b) > maxStatement {
		return Trust{}, ErrSize
	}
	r := reader{b: b}
	named := r.version(v)
	t := Trust{LockID: r.fixed(), AccountID: string(r.bytes()), Seq: r.u32(), Epoch: r.fixed(), Prev: r.fixed(),
		Locked: r.flag()}
	r.set(named, &t)
	if err := r.done(); err != nil {
		return Trust{}, err
	}
	if err := t.check(); err != nil {
		return Trust{}, err
	}
	return t, nil
}

// Change names the whole state that follows the one whose head is its Prev, turning Lock off
// included. A passkey in the set it replaces signs it.
type Change struct{ Trust }

func (c Change) Encode() ([]byte, error) { return c.encode(changeTags) }

func DecodeChange(b []byte) (Change, error) {
	t, err := decodeTrust(changeTags, b)
	return Change{t}, err
}

// First is what turning Lock on signs, with a passkey of the set it makes: the state every machine
// starts from, and the pass of the browser that asked. The state is sequence 1 and locked, with
// the lock ID for its epoch, so it says none of them.
type First struct {
	LockID    [32]byte
	AccountID string
	RPID      string
	Origins   []string
	Passkeys  []Passkey
	// As in Trust.
	NamesKeyID [32]byte
	Pass       Pass
}

func (f First) trust() Trust {
	return Trust{LockID: f.LockID, AccountID: f.AccountID, Seq: 1, Epoch: f.LockID, Locked: true, RPID: f.RPID, Origins: f.Origins, Passkeys: f.Passkeys,
		NamesKeyID: f.NamesKeyID}
}

func (f First) Encode() ([]byte, error) {
	t := f.trust()
	if err := t.check(); err != nil {
		return nil, err
	}
	pass, err := f.Pass.Encode()
	if err != nil {
		return nil, err
	}
	var w writer
	w.version(t, firstTags)
	w.fixed(f.LockID)
	w.bytes([]byte(f.AccountID))
	w.set(t)
	w.bytes(pass)
	return w.b, nil
}

func DecodeFirst(b []byte) (First, error) {
	if len(b) > maxStatement {
		return First{}, ErrSize
	}
	r := reader{b: b}
	named := r.version(firstTags)
	f := First{LockID: r.fixed(), AccountID: string(r.bytes())}
	var t Trust
	r.set(named, &t)
	f.RPID, f.Origins, f.Passkeys, f.NamesKeyID = t.RPID, t.Origins, t.Passkeys, t.NamesKeyID
	pass := r.bytes()
	if err := r.done(); err != nil {
		return First{}, err
	}
	if err := f.trust().check(); err != nil {
		return First{}, err
	}
	var err error
	if f.Pass, err = DecodePass(pass); err != nil {
		return First{}, err
	}
	return f, nil
}

// ChangeWithPass is a Change and a pass for the state it makes, so that one touch does both for the
// browser that asks. It is two statements of fixed kinds, not a list.
type ChangeWithPass struct {
	Change Change
	Pass   Pass
}

func (c ChangeWithPass) Encode() ([]byte, error) {
	change, err := c.Change.Encode()
	if err != nil {
		return nil, err
	}
	pass, err := c.Pass.Encode()
	if err != nil {
		return nil, err
	}
	var w writer
	w.tag(DomainChangeWithPass)
	w.bytes(change)
	w.bytes(pass)
	return w.b, nil
}

func DecodeChangeWithPass(b []byte) (ChangeWithPass, error) {
	if len(b) > maxStatement {
		return ChangeWithPass{}, ErrSize
	}
	r := reader{b: b}
	r.tag(DomainChangeWithPass)
	change, pass := r.bytes(), r.bytes()
	if err := r.done(); err != nil {
		return ChangeWithPass{}, err
	}
	c, err := DecodeChange(change)
	if err != nil {
		return ChangeWithPass{}, err
	}
	p, err := DecodePass(pass)
	if err != nil {
		return ChangeWithPass{}, err
	}
	return ChangeWithPass{c, p}, nil
}

func hasTag(b []byte, domain string) bool {
	r := reader{b: b}
	r.tag(domain)
	return r.err == nil
}

// The pass a statement is or carries.
func passIn(b []byte) (Pass, error) {
	switch {
	case hasTag(b, DomainChangeWithPass):
		c, err := DecodeChangeWithPass(b)
		return c.Pass, err
	case hasTag(b, DomainFirst), hasTag(b, DomainFirstV2):
		f, err := DecodeFirst(b)
		return f.Pass, err
	}
	return DecodePass(b)
}

// Signed is a statement and the assertion over its challenge.
type Signed struct {
	Statement []byte
	Assertion Assertion
}

func (s Signed) check() error {
	if len(s.Statement) > maxStatement {
		return ErrSize
	}
	return s.Assertion.check()
}

func (s Signed) Encode() ([]byte, error) {
	if err := s.check(); err != nil {
		return nil, err
	}
	var w writer
	w.bytes(s.Statement)
	w.bytes(s.Assertion.CredentialID)
	w.bytes(s.Assertion.AuthenticatorData)
	w.bytes(s.Assertion.ClientDataJSON)
	w.bytes(s.Assertion.Signature)
	return w.b, nil
}

func DecodeSigned(b []byte) (Signed, error) {
	if len(b) > MaxSigned {
		return Signed{}, ErrSize
	}
	r := reader{b: b}
	s := Signed{
		Statement: r.bytes(),
		Assertion: Assertion{
			CredentialID:      r.bytes(),
			AuthenticatorData: r.bytes(),
			ClientDataJSON:    r.bytes(),
			Signature:         r.bytes(),
		},
	}
	if err := r.done(); err != nil {
		return Signed{}, err
	}
	if err := s.check(); err != nil {
		return Signed{}, err
	}
	return s, nil
}
