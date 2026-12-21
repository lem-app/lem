// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"errors"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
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

// A State nobody made admits nothing and takes no change, whatever is shown to it.
func TestZeroStateRefuses(t *testing.T) {
	_, signed, now := goodPass(t)
	if _, err := (State{}).VerifyPass(signed, now); !errors.Is(err, ErrNoState) {
		t.Errorf("VerifyPass: %v", err)
	}
	if _, err := (State{}).Apply(signed); !errors.Is(err, ErrNoState) {
		t.Errorf("Apply: %v", err)
	}
	if b, err := (State{}).Encode(); err == nil {
		t.Errorf("encoded as %x", b)
	}
}

func TestUnverifiedPassProvesNothing(t *testing.T) {
	if err := VerifyConnectionProof(VerifiedPass{}, []byte("x"), make([]byte, 64)); !errors.Is(err, ErrBrowser) {
		t.Errorf("connection: %v", err)
	}
	if err := VerifyOperationProof(VerifiedPass{}, [32]byte{}, make([]byte, 64)); !errors.Is(err, ErrBrowser) {
		t.Errorf("operation: %v", err)
	}
	if err := VerifySecretProof(VerifiedPass{}, [32]byte{}, make([]byte, 64)); !errors.Is(err, ErrBrowser) {
		t.Errorf("secret: %v", err)
	}
}

func TestInputLimits(t *testing.T) {
	state, signed, now := goodPass(t)
	pass, err := state.VerifyPass(signed, now)
	if err != nil {
		t.Fatal(err)
	}
	for _, n := range []int{0, maxTranscript + 1} {
		if err := VerifyConnectionProof(pass, make([]byte, n), make([]byte, 64)); !errors.Is(err, ErrSize) {
			t.Errorf("a transcript of %d bytes: %v", n, err)
		}
	}
	if err := VerifyConnectionProof(pass, make([]byte, maxTranscript), make([]byte, 64)); !errors.Is(err, ErrProof) {
		t.Errorf("the longest transcript: %v", err)
	}
	if _, err := DecodeSigned(make([]byte, maxSigned+1)); !errors.Is(err, ErrSize) {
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
	if err := VerifyAssertion(state.Passkeys(), Expected{}, long.Assertion); !errors.Is(err, ErrSize) {
		t.Errorf("verifying client data over the limit: %v", err)
	}
	for name, decode := range map[string]func([]byte) error{
		"pass":   func(b []byte) error { _, err := DecodePass(b); return err },
		"change": func(b []byte) error { _, err := DecodeChange(b); return err },
		"first":  func(b []byte) error { _, err := DecodeFirst(b); return err },
	} {
		if err := decode(make([]byte, maxStatement+1)); !errors.Is(err, ErrSize) {
			t.Errorf("decoding a %s over the limit: %v", name, err)
		}
	}
}

func TestStartRefusesWhatDecodingWould(t *testing.T) {
	state, _, _ := goodPass(t)
	f := First{AccountID: state.AccountID(), RPID: state.RPID(), Origins: state.Origins()}
	if _, err := Start(f); !errors.Is(err, ErrPasskeys) {
		t.Errorf("a first set with no passkey: %v", err)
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
	state.Passkeys()[0].PublicKey[30] ^= 1
	state.Passkeys()[0].CredentialID[0] ^= 1
	state.Origins()[0] = "https://other.example"
	if b, err := state.Encode(); err != nil || !bytes.Equal(b, c.States["base"]) {
		t.Fatalf("the state changed from outside: %v", err)
	}

	f := First{AccountID: state.AccountID(), RPID: state.RPID(), Origins: state.Origins(), Passkeys: state.Passkeys()}
	started, err := Start(f)
	if err != nil {
		t.Fatal(err)
	}
	before, _ := started.Encode()
	f.Origins[0] = "https://other.example"
	f.Passkeys[0].PublicKey[30] ^= 1
	if after, err := started.Encode(); err != nil || !bytes.Equal(before, after) {
		t.Fatalf("the started state changed from outside: %v", err)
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
		state, err := DecodeState(b)
		same(state, err)
		signed, err := DecodeSigned(b)
		same(signed, err)
	})
}
