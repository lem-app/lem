// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha256"
	"math/big"
	"time"

	"github.com/lem-app/lem/internal/protocol"
)

// A browser proves with the key its pass names. What it signs is built here from what the machine
// itself holds, never taken as bytes or a hash of bytes, so nothing is signed for that this
// package does not name.

// Machine is where a proof is made for. The caller fills it, and everything else a proof names, with
// its own values, not the ones it was sent.
type Machine struct {
	CPOrigin   string
	MachineID  string
	KeyVersion uint32
}

// ConnectionProof is what a browser signs for one connection. The two certificates make it worthless
// elsewhere: only their holders can complete the handshake.
type ConnectionProof struct {
	Machine Machine
	// The state the browser believes current, as it said.
	Head               [32]byte
	ConnectionID       string
	PermitHash         [32]byte
	Resource           string
	Action             string
	HostFingerprint    [32]byte
	BrowserFingerprint [32]byte
}

// OperationProof is what a browser signs for one operation. Key and NotAfter are the opened
// document's own: the machine runs one key once, and nothing past its end.
type OperationProof struct {
	Machine     Machine
	Head        [32]byte
	RequestHash [32]byte
	Key         string
	// Milliseconds since the epoch.
	NotAfter uint64
}

// SecretProof is what a browser signs to ask for the machine's operation secret. The request hash
// is over the one-time key the answer is sealed to, so the request sent again gives nobody else
// the secret.
type SecretProof struct {
	Machine     Machine
	Head        [32]byte
	RequestHash [32]byte
}

const (
	// How long a browser may give an operation, and how far its clock and the machine's may differ.
	maxOperationLife = 10 * time.Minute
	proofTolerance   = 30 * time.Second
)

// The part all proofs share. The account and the pass are the ones just verified.
func proofMessage(domain string, m Machine, account string, head, pass [32]byte) (writer, error) {
	w, err := machineMessage(domain, m, account)
	if err != nil {
		return w, err
	}
	w.fixed(head)
	w.fixed(pass)
	return w, nil
}

func machineMessage(domain string, m Machine, account string) (writer, error) {
	var w writer
	if protocol.ValidateOrigin(m.CPOrigin) != nil || !isID(m.MachineID) || m.KeyVersion == 0 {
		return w, ErrBinding
	}
	w.tag(domain)
	w.bytes([]byte(m.CPOrigin))
	w.bytes([]byte(account))
	w.bytes([]byte(m.MachineID))
	w.u32(m.KeyVersion)
	return w, nil
}

// VerifyConnectionProof checks the pass anew against the state and the time, and the browser's
// signature over the connection.
func VerifyConnectionProof(s State, pass Signed, p ConnectionProof, sig []byte, now time.Time) error {
	return s.verifyProof(DomainConnection, pass, p.Machine, p.Head, sig, now, func(w *writer) error {
		if !isID(p.ConnectionID) || !isID(p.Resource) || !isID(p.Action) {
			return ErrBinding
		}
		w.bytes([]byte(p.ConnectionID))
		w.fixed(p.PermitHash)
		w.bytes([]byte(p.Resource))
		w.bytes([]byte(p.Action))
		w.fixed(p.HostFingerprint)
		w.fixed(p.BrowserFingerprint)
		return nil
	})
}

// VerifyOperationProof checks the pass anew against the state and the time, the operation's end, and
// the browser's signature over it. It keeps no memory: the caller must run each Key once.
func VerifyOperationProof(s State, pass Signed, p OperationProof, sig []byte, now time.Time) error {
	return s.verifyProof(DomainOperation, pass, p.Machine, p.Head, sig, now, func(w *writer) error {
		if !isID(p.Key) || p.NotAfter > maxSafe {
			return ErrBinding
		}
		end := time.UnixMilli(int64(p.NotAfter))
		if now.After(end.Add(proofTolerance)) || end.After(now.Add(maxOperationLife+proofTolerance)) {
			return ErrProofTime
		}
		w.fixed(p.RequestHash)
		w.bytes([]byte(p.Key))
		w.u64(p.NotAfter)
		return nil
	})
}

// VerifySecretProof checks the pass anew against the state and the time, and the browser's signature
// over a request for the operation secret. It is not an operation's proof: whoever holds the
// secret can seal operations, so asking for one must never pass for asking for the other.
func VerifySecretProof(s State, pass Signed, p SecretProof, sig []byte, now time.Time) error {
	return s.verifyProof(DomainSecret, pass, p.Machine, p.Head, sig, now, func(w *writer) error {
		w.fixed(p.RequestHash)
		return nil
	})
}

func (s State) verifyProof(domain string, signed Signed, m Machine, head [32]byte, sig []byte, now time.Time, rest func(*writer) error) error {
	// The whole pass each time, not one checked before: it ends, and its passkey may be gone.
	pass, err := s.VerifyPass(signed, now)
	if err != nil {
		return err
	}
	current, err := s.Head()
	if err != nil {
		return err
	}
	if head != current {
		return ErrHead
	}
	w, err := proofMessage(domain, m, pass.AccountID, head, Challenge(signed.Statement))
	if err != nil {
		return err
	}
	if err := rest(&w); err != nil {
		return err
	}
	return verifyBrowser(pass.BrowserKey, w.b, sig)
}

const proofLen = 64

var halfOrder = new(big.Int).Rsh(elliptic.P256().Params().N, 1)

// The signature is r ‖ s, as WebCrypto makes it, with s in the lower half: the browser normalizes
// it, so one message under one signing has one signature.
func verifyBrowser(key, msg, sig []byte) error {
	k, err := parseBrowserKey(key)
	if err != nil {
		return err
	}
	if len(sig) != proofLen {
		return ErrProof
	}
	r, s := new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])
	if s.Cmp(halfOrder) > 0 {
		return ErrHighS
	}
	sum := sha256.Sum256(msg)
	if !ecdsa.Verify(k, sum[:], r, s) {
		return ErrProof
	}
	return nil
}
