// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"crypto/rsa"
	"crypto/x509"
	"errors"
	"fmt"
	"github.com/lem-app/lem/internal/protocol"
	"math/big"
	"strings"
	"testing"
	"time"
)

func decodeText(s string) ([]byte, error) { return protocol.DecodeBase64URL(s) }

func goodPass(t testing.TB) (State, Signed, time.Time) {
	t.Helper()
	c := readCorpus(t)
	for _, v := range c.Cases {
		if v.ID == "pass-es256" {
			signed, err := DecodeSigned(v.Signed)
			if err != nil {
				t.Fatal(err)
			}
			return c.state(t, v.State), signed, time.Unix(v.Now, 0)
		}
	}
	t.Fatal("the corpus has no pass-es256")
	return State{}, Signed{}, time.Time{}
}

func TestVouchLimits(t *testing.T) {
	state, _, now := goodPass(t)
	if _, err := VerifyEndorsement(state, make([]byte, MaxEndorsement+1), MachineIdentity{}, now); !errors.Is(err, ErrSize) {
		t.Errorf("endorsement: %v", err)
	}
	if _, err := VerifyTabProof(state, make([]byte, MaxDelegation+1), TabProof{}, nil, now); !errors.Is(err, ErrSize) {
		t.Errorf("delegation: %v", err)
	}
	if _, err := VerifyEndorsement(state, make([]byte, MaxEndorsement), MachineIdentity{}, now); !errors.Is(err, ErrKind) {
		t.Errorf("longest endorsement: %v", err)
	}
	if _, err := VerifyTabProof(state, make([]byte, MaxDelegation), TabProof{}, nil, now); !errors.Is(err, ErrKind) {
		t.Errorf("longest delegation: %v", err)
	}
}

// A State nobody made admits nothing and takes no change, whatever is shown to it.
func TestZeroStateRefuses(t *testing.T) {
	_, signed, now := goodPass(t)
	if _, err := (State{}).VerifyPass(signed, now); !errors.Is(err, ErrNoState) {
		t.Errorf("VerifyPass: %v", err)
	}
	if _, err := (State{}).Apply(signed); !errors.Is(err, ErrNoState) {
		t.Errorf("Apply: %v", err)
	}
	if _, err := (State{}).ApplyRun(nil, [32]byte{}); !errors.Is(err, ErrNoState) {
		t.Errorf("ApplyRun: %v", err)
	}
	if _, err := (State{}).Encode(); !errors.Is(err, ErrNoState) {
		t.Errorf("Encode: %v", err)
	}
	if err := VerifySecretProof(State{}, signed, SecretProof{}, nil, now); !errors.Is(err, ErrNoState) {
		t.Errorf("VerifySecretProof: %v", err)
	}
}

func TestInputLimits(t *testing.T) {
	state, signed, now := goodPass(t)
	if _, err := DecodeSigned(make([]byte, MaxSigned+1)); !errors.Is(err, ErrSize) {
		t.Errorf("a signed statement over the limit: %v", err)
	}
	// Built in memory rather than read, the same limits hold.
	long := signed
	long.Statement = make([]byte, maxStatement+1)
	if _, err := long.Encode(); !errors.Is(err, ErrSize) {
		t.Errorf("encoding a statement over the limit: %v", err)
	}
	if _, err := state.VerifyPass(long, now); !errors.Is(err, ErrSize) {
		t.Errorf("verifying a statement over the limit: %v", err)
	}
	long = signed
	long.Assertion.ClientDataJSON = make([]byte, maxClientData+1)
	if err := VerifyAssertion(state.Trust().Passkeys, Expected{}, long.Assertion); !errors.Is(err, ErrSize) {
		t.Errorf("verifying client data over the limit: %v", err)
	}
	for name, decode := range map[string]func([]byte) error{
		"pass":               func(b []byte) error { _, err := DecodePass(b); return err },
		"change":             func(b []byte) error { _, err := DecodeChange(b); return err },
		"first":              func(b []byte) error { _, err := DecodeFirst(b); return err },
		"change with a pass": func(b []byte) error { _, err := DecodeChangeWithPass(b); return err },
	} {
		if err := decode(make([]byte, maxStatement+1)); !errors.Is(err, ErrSize) {
			t.Errorf("decoding a %s over the limit: %v", name, err)
		}
	}
}

// The largest set there may be still leaves room for the pass signed with it.
func TestLargestStatementFits(t *testing.T) {
	state, signed, _ := goodPass(t)
	p, err := DecodePass(signed.Statement)
	if err != nil {
		t.Fatal(err)
	}
	trust := state.Trust()
	trust.AccountID, p.AccountID = strings.Repeat("a", 255), strings.Repeat("a", 255)
	trust.RPID = strings.Repeat(strings.Repeat("a", 61)+".", 3) + strings.Repeat("a", 55)
	trust.Origins, trust.Passkeys = nil, nil
	for i := range MaxOrigins {
		trust.Origins = append(trust.Origins, fmt.Sprintf("https://%s:%d", trust.RPID, 10000+i))
	}
	key, err := x509.MarshalPKIXPublicKey(&rsa.PublicKey{N: new(big.Int).Sub(new(big.Int).Lsh(big.NewInt(1), maxRSABits), big.NewInt(1)), E: 65537})
	if err != nil {
		t.Fatal(err)
	}
	for i := range MaxPasskeys {
		k := bytes.Clone(key)
		k[100] ^= byte(i)
		trust.Passkeys = append(trust.Passkeys, Passkey{CredentialID: bytes.Repeat([]byte{byte(i)}, maxCredentialID), Algorithm: RS256, PublicKey: k})
	}
	b, err := ChangeWithPass{Change{trust}, p}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	if _, err := DecodeChangeWithPass(b); err != nil {
		t.Errorf("%d bytes: %v", len(b), err)
	}
}

// What a state hands out, and the buffers it was made from, are not ways into it.
func TestStateIsNotShared(t *testing.T) {
	c := readCorpus(t)
	input := bytes.Clone(c.States["base"])
	state, err := DecodeState(input)
	if err != nil {
		t.Fatal(err)
	}
	clear(input)
	out := state.Trust()
	out.Passkeys[0].PublicKey[30] ^= 1
	out.Passkeys[0].CredentialID[0] ^= 1
	out.Passkeys[1].AddedAt++
	out.Origins[0] = "https://other.example"
	if b, err := state.Encode(); err != nil || !bytes.Equal(b, c.States["base"]) {
		t.Fatalf("the state changed from outside: %v", err)
	}
}

// Whatever decodes has one encoding: the bytes it came from.
func FuzzDecode(f *testing.F) {
	c := readCorpus(f)
	for _, s := range c.Statements {
		f.Add([]byte(s.Encoding))
	}
	for _, s := range c.States {
		f.Add([]byte(s))
	}
	f.Add([]byte(c.Packaging.Signed))
	f.Fuzz(func(t *testing.T, b []byte) {
		same := func(v interface{ Encode() ([]byte, error) }, err error) {
			if err != nil {
				return
			}
			if again, err := v.Encode(); err != nil || !bytes.Equal(again, b) {
				t.Fatalf("%T: %x encodes as %x (%v)", v, b, again, err)
			}
		}
		pass, err := DecodePass(b)
		same(pass, err)
		change, err := DecodeChange(b)
		same(change, err)
		first, err := DecodeFirst(b)
		same(first, err)
		changePass, err := DecodeChangeWithPass(b)
		same(changePass, err)
		state, err := DecodeState(b)
		same(state, err)
		signed, err := DecodeSigned(b)
		same(signed, err)
	})
}
