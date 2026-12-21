// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package lock

import (
	"bytes"
	"encoding/json"
	"errors"
	"go/ast"
	"go/parser"
	"go/token"
	"os"
	"path/filepath"
	"strconv"
	"testing"
	"time"
)

// Bytes as the corpus writes them, read strictly.
type text []byte

func (b *text) UnmarshalJSON(j []byte) error {
	var s string
	if err := json.Unmarshal(j, &s); err != nil {
		return err
	}
	v, err := decodeText(s)
	*b = v
	return err
}

type corpusPasskey struct {
	CredentialID text   `json:"credential_id"`
	Algorithm    int32  `json:"algorithm"`
	PublicKey    text   `json:"public_key"`
	AddedAt      uint64 `json:"added_at"`
}

type corpusFields struct {
	AccountID  string          `json:"account_id"`
	BrowserKey text            `json:"browser_key"`
	IssuedAt   uint64          `json:"issued_at"`
	NotAfter   uint64          `json:"not_after"`
	Epoch      uint32          `json:"epoch"`
	Seq        uint32          `json:"seq"`
	Locked     bool            `json:"locked"`
	RPID       string          `json:"rp_id"`
	Origins    []string        `json:"origins"`
	Passkeys   []corpusPasskey `json:"passkeys"`
}

func (f corpusFields) passkeys() (out []Passkey) {
	for _, p := range f.Passkeys {
		out = append(out, Passkey{CredentialID: p.CredentialID, Algorithm: Algorithm(p.Algorithm), PublicKey: p.PublicKey, AddedAt: p.AddedAt})
	}
	return out
}

func (f corpusFields) statement(t *testing.T, kind string) interface{ Encode() ([]byte, error) } {
	switch kind {
	case "pass":
		return Pass{AccountID: f.AccountID, BrowserKey: f.BrowserKey, IssuedAt: f.IssuedAt, NotAfter: f.NotAfter, Epoch: f.Epoch}
	case "change":
		return Change{AccountID: f.AccountID, Seq: f.Seq, Epoch: f.Epoch, Locked: f.Locked, RPID: f.RPID, Origins: f.Origins, Passkeys: f.passkeys()}
	case "first":
		return First{AccountID: f.AccountID, RPID: f.RPID, Origins: f.Origins, Passkeys: f.passkeys()}
	}
	t.Fatalf("no statement kind %q", kind)
	return nil
}

type corpusFile struct {
	Statements []struct {
		ID        string       `json:"id"`
		Kind      string       `json:"kind"`
		Want      Refusal      `json:"want"`
		Fields    corpusFields `json:"fields"`
		Encoding  text         `json:"encoding"`
		Challenge text         `json:"challenge"`
	} `json:"statements"`
	Packaging struct {
		Statement         text `json:"statement"`
		CredentialID      text `json:"credential_id"`
		AuthenticatorData text `json:"authenticator_data"`
		ClientDataJSON    text `json:"client_data_json"`
		Signature         text `json:"signature"`
		Signed            text `json:"signed"`
	} `json:"packaging"`
	States map[string]text `json:"states"`
	Cases  []struct {
		ID     string  `json:"id"`
		Do     string  `json:"do"`
		State  string  `json:"state"`
		Now    int64   `json:"now"`
		Signed text    `json:"signed"`
		Want   Refusal `json:"want"`
		After  text    `json:"after"`
	} `json:"cases"`
	Files []struct {
		ID    string  `json:"id"`
		Do    string  `json:"do"`
		Input text    `json:"input"`
		Want  Refusal `json:"want"`
		After text    `json:"after"`
	} `json:"files"`
	Proofs []struct {
		ID      string  `json:"id"`
		Do      string  `json:"do"`
		State   string  `json:"state"`
		Now     int64   `json:"now"`
		Pass    text    `json:"pass"`
		Input   text    `json:"input"`
		Message text    `json:"message"`
		Sig     text    `json:"sig"`
		Want    Refusal `json:"want"`
	} `json:"proofs"`
}

func readCorpus(t testing.TB) corpusFile {
	t.Helper()
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "lock-corpus-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var c corpusFile
	if err := json.Unmarshal(b, &c); err != nil {
		t.Fatal(err)
	}
	if len(c.Statements) == 0 || len(c.Cases) == 0 || len(c.Files) == 0 || len(c.Proofs) == 0 {
		t.Fatal("the corpus has an empty section")
	}
	return c
}

func (c corpusFile) state(t testing.TB, name string) State {
	t.Helper()
	s, err := DecodeState(c.States[name])
	if err != nil {
		t.Fatalf("state %q: %v", name, err)
	}
	return s
}

// The very refusal, not just any: a case refused for another reason tests nothing it names.
func wantRefusal(t *testing.T, err error, want Refusal) {
	t.Helper()
	switch {
	case want == "" && err != nil:
		t.Fatalf("refused: %v", err)
	case want != "" && !errors.Is(err, want):
		t.Fatalf("got %v, want %v", err, want)
	}
}

func TestStatements(t *testing.T) {
	for _, c := range readCorpus(t).Statements {
		t.Run(c.ID, func(t *testing.T) {
			got, err := c.Fields.statement(t, c.Kind).Encode()
			wantRefusal(t, err, c.Want)
			if c.Want == "" && !bytes.Equal(got, c.Encoding) {
				t.Fatalf("encoding differs:\n got %x\nwant %x", got, []byte(c.Encoding))
			}
			if h := Challenge(c.Encoding); !bytes.Equal(h[:], c.Challenge) {
				t.Fatalf("challenge %x, want %x", h, []byte(c.Challenge))
			}
			var back interface{ Encode() ([]byte, error) }
			switch c.Kind {
			case "pass":
				back, err = DecodePass(c.Encoding)
			case "change":
				back, err = DecodeChange(c.Encoding)
			case "first":
				back, err = DecodeFirst(c.Encoding)
			}
			wantRefusal(t, err, c.Want)
			if c.Want != "" {
				return
			}
			if again, err := back.Encode(); err != nil || !bytes.Equal(again, c.Encoding) {
				t.Fatalf("decoded and encoded again it differs: %v", err)
			}
		})
	}
}

func TestPackaging(t *testing.T) {
	p := readCorpus(t).Packaging
	got, err := Signed{Statement: p.Statement, Assertion: Assertion{
		CredentialID: p.CredentialID, AuthenticatorData: p.AuthenticatorData, ClientDataJSON: p.ClientDataJSON, Signature: p.Signature,
	}}.Encode()
	if err != nil || !bytes.Equal(got, p.Signed) {
		t.Fatalf("signed statement differs: %v", err)
	}
}

func TestSignedStatements(t *testing.T) {
	corpus := readCorpus(t)
	for _, c := range corpus.Cases {
		t.Run(c.ID, func(t *testing.T) {
			state := corpus.state(t, c.State)
			signed, err := DecodeSigned(c.Signed)
			if err != nil {
				wantRefusal(t, err, c.Want)
				return
			}
			switch c.Do {
			case "pass":
				_, err := state.VerifyPass(signed, time.Unix(c.Now, 0))
				wantRefusal(t, err, c.Want)
			case "change":
				after, err := state.Apply(signed)
				wantRefusal(t, err, c.Want)
				if err != nil {
					return
				}
				if got, err := after.Encode(); err != nil || !bytes.Equal(got, c.After) {
					t.Fatalf("the state after differs: %v", err)
				}
			default:
				t.Fatalf("no such case kind %q", c.Do)
			}
			if before, err := state.Encode(); err != nil || !bytes.Equal(before, corpus.States[c.State]) {
				t.Fatalf("the state it was judged against changed: %v", err)
			}
		})
	}
}

func TestStateFiles(t *testing.T) {
	for _, c := range readCorpus(t).Files {
		t.Run(c.ID, func(t *testing.T) {
			var s State
			var err error
			switch c.Do {
			case "state":
				s, err = DecodeState(c.Input)
			case "start":
				var f First
				if f, err = DecodeFirst(c.Input); err == nil {
					s, err = Start(f)
				}
			default:
				t.Fatalf("no such case kind %q", c.Do)
			}
			wantRefusal(t, err, c.Want)
			if err != nil {
				return
			}
			if got, err := s.Encode(); err != nil || !bytes.Equal(got, c.After) {
				t.Fatalf("the state differs: %v", err)
			}
		})
	}
}

func TestProofs(t *testing.T) {
	corpus := readCorpus(t)
	for _, c := range corpus.Proofs {
		t.Run(c.ID, func(t *testing.T) {
			signed, err := DecodeSigned(c.Pass)
			if err != nil {
				t.Fatal(err)
			}
			pass, err := corpus.state(t, c.State).VerifyPass(signed, time.Unix(c.Now, 0))
			if err != nil {
				t.Fatal(err)
			}
			switch c.Do {
			case "connection":
				err = VerifyConnectionProof(pass, c.Input, c.Sig)
			case "operation":
				err = VerifyOperationProof(pass, [32]byte(c.Input), c.Sig)
			case "secret":
				err = VerifySecretProof(pass, [32]byte(c.Input), c.Sig)
			default:
				t.Fatalf("no such case kind %q", c.Do)
			}
			wantRefusal(t, err, c.Want)
		})
	}
}

// A refusal nobody can cause is a check nobody tested: each one declared has a case that expects
// it. no-state has none, since a corpus state is never the zero one.
func TestEveryRefusalHasACase(t *testing.T) {
	corpus := readCorpus(t)
	seen := map[string]bool{string(ErrNoState): true}
	for _, c := range corpus.Statements {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Cases {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Files {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Proofs {
		seen[string(c.Want)] = true
	}
	f, err := parser.ParseFile(token.NewFileSet(), "refusal.go", nil, 0)
	if err != nil {
		t.Fatal(err)
	}
	n := 0
	ast.Inspect(f, func(node ast.Node) bool {
		v, ok := node.(*ast.ValueSpec)
		if !ok {
			return true
		}
		code, err := strconv.Unquote(v.Values[0].(*ast.BasicLit).Value)
		if err != nil {
			t.Fatal(err)
		}
		n++
		if !seen[code] {
			t.Errorf("%s: no case is refused with %q", v.Names[0].Name, code)
		}
		return true
	})
	if n == 0 {
		t.Fatal("found no refusals in refusal.go")
	}
}
