// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/ecdsa"
	"crypto/elliptic"
)

// Pass admits one browser's key for a while. A passkey signs it.
type Pass struct {
	AccountID string
	// Uncompressed P-256.
	BrowserKey []byte
	// Unix seconds.
	IssuedAt uint64
	NotAfter uint64
	// The set's epoch when it was signed: a machine at any other refuses it.
	Epoch uint32
}

const browserKeyLen = 65

func parseBrowserKey(b []byte) (*ecdsa.PublicKey, error) {
	if len(b) != browserKeyLen {
		return nil, ErrBrowser
	}
	k, err := ecdsa.ParseUncompressedPublicKey(elliptic.P256(), b)
	if err != nil {
		return nil, ErrBrowser
	}
	return k, nil
}

func (p Pass) check() error {
	if err := checkAccountID(p.AccountID); err != nil {
		return err
	}
	if _, err := parseBrowserKey(p.BrowserKey); err != nil {
		return err
	}
	if p.IssuedAt > maxSafe || p.NotAfter > maxSafe || p.Epoch == 0 {
		return ErrNumber
	}
	return nil
}

func (p Pass) Encode() ([]byte, error) {
	if err := p.check(); err != nil {
		return nil, err
	}
	var w writer
	w.tag(DomainPass)
	w.bytes([]byte(p.AccountID))
	w.bytes(p.BrowserKey)
	w.u64(p.IssuedAt)
	w.u64(p.NotAfter)
	w.u32(p.Epoch)
	return w.b, nil
}

func DecodePass(b []byte) (Pass, error) {
	if len(b) > maxStatement {
		return Pass{}, ErrSize
	}
	r := reader{b: b}
	r.tag(DomainPass)
	p := Pass{
		AccountID:  string(r.bytes()),
		BrowserKey: r.bytes(),
		IssuedAt:   r.u64(),
		NotAfter:   r.u64(),
		Epoch:      r.u32(),
	}
	if err := r.done(); err != nil {
		return Pass{}, err
	}
	if err := p.check(); err != nil {
		return Pass{}, err
	}
	return p, nil
}

// Change replaces everything a machine holds about Lock, turning it off included. A passkey in the
// set it replaces signs it.
type Change struct {
	AccountID string
	// One more than the state it changes.
	Seq uint32
	// Higher than the current one, it cancels every pass.
	Epoch    uint32
	Locked   bool
	RPID     string
	Origins  []string
	Passkeys []Passkey
}

func (c Change) check() error {
	if err := checkAccountID(c.AccountID); err != nil {
		return err
	}
	if c.Seq == 0 || c.Epoch == 0 {
		return ErrNumber
	}
	if err := checkRPID(c.RPID); err != nil {
		return err
	}
	if err := checkOrigins(c.Origins, c.RPID); err != nil {
		return err
	}
	return checkPasskeys(c.Passkeys)
}

func (c Change) encode(domain string) ([]byte, error) {
	if err := c.check(); err != nil {
		return nil, err
	}
	var w writer
	w.tag(domain)
	w.bytes([]byte(c.AccountID))
	w.u32(c.Seq)
	w.u32(c.Epoch)
	if c.Locked {
		w.u8(1)
	} else {
		w.u8(0)
	}
	w.trust(c.RPID, c.Origins, c.Passkeys)
	return w.b, nil
}

func (w *writer) trust(rpID string, origins []string, set []Passkey) {
	w.bytes([]byte(rpID))
	w.u8(len(origins))
	for _, o := range origins {
		w.bytes([]byte(o))
	}
	w.u8(len(set))
	for _, p := range set {
		w.bytes(p.CredentialID)
		w.u32(uint32(p.Algorithm))
		w.bytes(p.PublicKey)
		w.u64(p.AddedAt)
	}
}

func decodeChange(domain string, b []byte) (Change, error) {
	if len(b) > maxStatement {
		return Change{}, ErrSize
	}
	r := reader{b: b}
	r.tag(domain)
	c := Change{AccountID: string(r.bytes()), Seq: r.u32(), Epoch: r.u32()}
	switch r.u8() {
	case 0:
	case 1:
		c.Locked = true
	default:
		r.fail(ErrEncoding)
	}
	c.RPID, c.Origins, c.Passkeys = r.trust()
	if err := r.done(); err != nil {
		return Change{}, err
	}
	if err := c.check(); err != nil {
		return Change{}, err
	}
	return c, nil
}

func (r *reader) trust() (rpID string, origins []string, set []Passkey) {
	rpID = string(r.bytes())
	for i, n := 0, r.u8(); i < n && r.err == nil; i++ {
		origins = append(origins, string(r.bytes()))
	}
	for i, n := 0, r.u8(); i < n && r.err == nil; i++ {
		set = append(set, Passkey{
			CredentialID: r.bytes(),
			Algorithm:    Algorithm(int32(r.u32())),
			PublicKey:    r.bytes(),
			AddedAt:      r.u64(),
		})
	}
	return rpID, origins, set
}

func (c Change) Encode() ([]byte, error) { return c.encode(DomainChange) }

func DecodeChange(b []byte) (Change, error) { return decodeChange(DomainChange, b) }

// First is the set Lock starts from. Nothing signs it: there is no passkey yet to sign with, so a
// machine takes it once, from its owner, and only Start does.
type First struct {
	AccountID string
	RPID      string
	Origins   []string
	Passkeys  []Passkey
}

func (f First) change() Change {
	return Change{AccountID: f.AccountID, Seq: 1, Epoch: 1, Locked: true, RPID: f.RPID, Origins: f.Origins, Passkeys: f.Passkeys}
}

func (f First) Encode() ([]byte, error) {
	if err := f.change().check(); err != nil {
		return nil, err
	}
	var w writer
	w.tag(DomainFirst)
	w.bytes([]byte(f.AccountID))
	w.trust(f.RPID, f.Origins, f.Passkeys)
	return w.b, nil
}

func DecodeFirst(b []byte) (First, error) {
	if len(b) > maxStatement {
		return First{}, ErrSize
	}
	r := reader{b: b}
	r.tag(DomainFirst)
	f := First{AccountID: string(r.bytes())}
	f.RPID, f.Origins, f.Passkeys = r.trust()
	if err := r.done(); err != nil {
		return First{}, err
	}
	if err := f.change().check(); err != nil {
		return First{}, err
	}
	return f, nil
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
	if len(b) > maxSigned {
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
