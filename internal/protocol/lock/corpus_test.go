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
	AAGUID       text   `json:"aaguid"`
	Syncable     bool   `json:"syncable"`
	Transports   uint8  `json:"transports"`
	SealedName   text   `json:"sealed_name"`
}

type corpusFields struct {
	LockID     text            `json:"lock_id"`
	Pass       *corpusFields   `json:"pass"`
	Prev       text            `json:"prev"`
	AccountID  string          `json:"account_id"`
	BrowserKey text            `json:"browser_key"`
	IssuedAt   uint64          `json:"issued_at"`
	NotAfter   uint64          `json:"not_after"`
	Epoch      text            `json:"epoch"`
	Seq        uint32          `json:"seq"`
	Locked     bool            `json:"locked"`
	RPID       string          `json:"rp_id"`
	Origins    []string        `json:"origins"`
	Passkeys   []corpusPasskey `json:"passkeys"`
	NamesKeyID text            `json:"names_key_id"`
}

func (f corpusFields) passkeys() (out []Passkey) {
	for _, p := range f.Passkeys {
		out = append(out, Passkey{CredentialID: p.CredentialID, Algorithm: Algorithm(p.Algorithm), PublicKey: p.PublicKey, AddedAt: p.AddedAt,
			AAGUID: [16]byte(p.AAGUID), Syncable: p.Syncable, Transports: p.Transports, SealedName: p.SealedName})
	}
	return out
}

func (f corpusFields) statement(t *testing.T, kind string) interface{ Encode() ([]byte, error) } {
	lockID := [32]byte(f.LockID)
	if kind == "pass" {
		return Pass{LockID: lockID, AccountID: f.AccountID, BrowserKey: f.BrowserKey, IssuedAt: f.IssuedAt, NotAfter: f.NotAfter, Epoch: [32]byte(f.Epoch)}
	}
	var keyID [32]byte
	copy(keyID[:], f.NamesKeyID)
	trust := Trust{LockID: lockID, AccountID: f.AccountID, Seq: f.Seq, Epoch: [32]byte(f.Epoch), Prev: [32]byte(f.Prev), Locked: f.Locked,
		RPID: f.RPID, Origins: f.Origins, Passkeys: f.passkeys(), NamesKeyID: keyID}
	switch kind {
	case "change-with-pass":
		return ChangeWithPass{Change{trust}, f.Pass.statement(t, "pass").(Pass)}
	case "change":
		return Change{trust}
	case "first":
		return First{LockID: lockID, AccountID: f.AccountID, RPID: f.RPID, Origins: f.Origins, Passkeys: f.passkeys(), NamesKeyID: keyID, Pass: f.Pass.statement(t, "pass").(Pass)}
	case "state":
		return State{trust}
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
		Head      text         `json:"head"`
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
	Runs []struct {
		ID      string  `json:"id"`
		State   string  `json:"state"`
		Changes []text  `json:"changes"`
		Head    text    `json:"head"`
		Want    Refusal `json:"want"`
		After   text    `json:"after"`
	} `json:"runs"`
	Files []struct {
		ID      string  `json:"id"`
		Do      string  `json:"do"`
		Input   text    `json:"input"`
		LockID  text    `json:"lock_id"`
		Genesis text    `json:"genesis"`
		Changes []text  `json:"changes"`
		Head    text    `json:"head"`
		Want    Refusal `json:"want"`
		After   text    `json:"after"`
	} `json:"files"`
	Vouches []struct {
		ID     string `json:"id"`
		State  string `json:"state"`
		Now    int64  `json:"now"`
		Blob   text   `json:"blob"`
		Pass   text   `json:"pass"`
		Fields struct {
			CPOrigin           string `json:"cp_origin"`
			MachineID          string `json:"machine_id"`
			KeyVersion         uint32 `json:"key_version"`
			MachineKey         text   `json:"machine_key"`
			ConnectionID       string `json:"connection_id"`
			PermitHash         text   `json:"permit_hash"`
			Resource           string `json:"resource"`
			Action             string `json:"action"`
			HostFingerprint    text   `json:"host_fingerprint"`
			BrowserFingerprint text   `json:"browser_fingerprint"`
		} `json:"fields"`
		Sig  text    `json:"sig"`
		Want Refusal `json:"want"`
	} `json:"vouches"`
	Proofs []struct {
		ID     string `json:"id"`
		Do     string `json:"do"`
		State  string `json:"state"`
		Now    int64  `json:"now"`
		Pass   text   `json:"pass"`
		Fields struct {
			CPOrigin           string `json:"cp_origin"`
			MachineID          string `json:"machine_id"`
			KeyVersion         uint32 `json:"key_version"`
			Head               text   `json:"head"`
			ConnectionID       string `json:"connection_id"`
			PermitHash         text   `json:"permit_hash"`
			Resource           string `json:"resource"`
			Action             string `json:"action"`
			HostFingerprint    text   `json:"host_fingerprint"`
			BrowserFingerprint text   `json:"browser_fingerprint"`
			RequestHash        text   `json:"request_hash"`
			Key                string `json:"key"`
			NotAfter           uint64 `json:"not_after"`
		} `json:"fields"`
		Sig  text    `json:"sig"`
		Want Refusal `json:"want"`
	} `json:"proofs"`
	Rosters struct {
		Statements []struct {
			ID     string  `json:"id"`
			Want   Refusal `json:"want"`
			Fields *struct {
				LockID    text   `json:"lock_id"`
				AccountID string `json:"account_id"`
				Epoch     text   `json:"epoch"`
				Seq       uint32 `json:"seq"`
				Machines  []struct {
					ID         string `json:"machine"`
					KeyVersion uint32 `json:"key_version"`
					Alg        string `json:"alg"`
					KeyID      text   `json:"key_id"`
				} `json:"machines"`
			} `json:"fields"`
			Encoding  text `json:"encoding"`
			Challenge text `json:"challenge"`
			Head      text `json:"head"`
		} `json:"statements"`
		Cases []struct {
			ID     string  `json:"id"`
			State  string  `json:"state"`
			Held   text    `json:"held"`
			Signed text    `json:"signed"`
			Want   Refusal `json:"want"`
			Taken  bool    `json:"taken"`
		} `json:"cases"`
	} `json:"rosters"`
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
	if len(c.Statements) == 0 || len(c.Cases) == 0 || len(c.Runs) == 0 || len(c.Vouches) == 0 || len(c.Files) == 0 || len(c.Proofs) == 0 ||
		len(c.Rosters.Statements) == 0 || len(c.Rosters.Cases) == 0 {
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
			case "change-with-pass":
				back, err = DecodeChangeWithPass(c.Encoding)
			case "state":
				var s State
				s, err = DecodeState(c.Encoding)
				if head, herr := s.Head(); herr != nil || !bytes.Equal(head[:], c.Head) {
					t.Errorf("head %x (%v), want %x", head, herr, []byte(c.Head))
				}
				back = s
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

func signedRun(t *testing.T, changes []text) (run []Signed) {
	for _, b := range changes {
		signed, err := DecodeSigned(b)
		if err != nil {
			t.Fatal(err)
		}
		run = append(run, signed)
	}
	return run
}

func TestRuns(t *testing.T) {
	corpus := readCorpus(t)
	for _, c := range corpus.Runs {
		t.Run(c.ID, func(t *testing.T) {
			state := corpus.state(t, c.State)
			after, err := state.ApplyRun(signedRun(t, c.Changes), [32]byte(c.Head))
			wantRefusal(t, err, c.Want)
			want := []byte(c.After)
			if err != nil {
				// None of it: neither the state it started from nor a part of the way.
				if _, err := after.Encode(); !errors.Is(err, ErrNoState) {
					t.Fatalf("a refused run gave a state: %v", err)
				}
				after, want = state, corpus.States[c.State]
			}
			if got, err := after.Encode(); err != nil || !bytes.Equal(got, want) {
				t.Fatalf("the state differs: %v", err)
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
				var signed Signed
				if signed, err = DecodeSigned(c.Input); err == nil {
					s, err = Start([32]byte(c.LockID), signed, c.Genesis, signedRun(t, c.Changes), [32]byte(c.Head))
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
			state, now := corpus.state(t, c.State), time.Unix(c.Now, 0)
			f := c.Fields
			m, head := Machine{CPOrigin: f.CPOrigin, MachineID: f.MachineID, KeyVersion: f.KeyVersion}, [32]byte(f.Head)
			switch c.Do {
			case "connection":
				err = VerifyConnectionProof(state, signed, ConnectionProof{Machine: m, Head: head, ConnectionID: f.ConnectionID,
					PermitHash: [32]byte(f.PermitHash), Resource: f.Resource, Action: f.Action,
					HostFingerprint: [32]byte(f.HostFingerprint), BrowserFingerprint: [32]byte(f.BrowserFingerprint)}, c.Sig, now)
			case "operation":
				err = VerifyOperationProof(state, signed, OperationProof{Machine: m, Head: head, RequestHash: [32]byte(f.RequestHash),
					Key: f.Key, NotAfter: f.NotAfter}, c.Sig, now)
			case "secret":
				err = VerifySecretProof(state, signed, SecretProof{Machine: m, Head: head, RequestHash: [32]byte(f.RequestHash)}, c.Sig, now)
			default:
				t.Fatalf("no such case kind %q", c.Do)
			}
			wantRefusal(t, err, c.Want)
		})
	}
}

func TestVouches(t *testing.T) {
	corpus := readCorpus(t)
	for _, c := range corpus.Vouches {
		t.Run(c.ID, func(t *testing.T) {
			state, now, f := corpus.state(t, c.State), time.Unix(c.Now, 0), c.Fields
			m := MachineIdentity{Machine{CPOrigin: f.CPOrigin, MachineID: f.MachineID, KeyVersion: f.KeyVersion}, [32]byte(f.MachineKey)}
			signed, err := VerifyTabProof(state, c.Blob, TabProof{Machine: m, ConnectionID: f.ConnectionID, PermitHash: [32]byte(f.PermitHash),
				Resource: f.Resource, Action: f.Action, HostFingerprint: [32]byte(f.HostFingerprint), BrowserFingerprint: [32]byte(f.BrowserFingerprint)}, c.Sig, now)
			wantRefusal(t, err, c.Want)
			wantPass(t, signed, err, c.Pass)
		})
	}
}

// The pass a vouch stands under when it holds, and none when it does not.
func wantPass(t *testing.T, signed Signed, refused error, want []byte) {
	t.Helper()
	if refused != nil {
		if signed.Statement != nil {
			t.Fatal("a refused vouch gave a pass")
		}
		return
	}
	if got, err := signed.Encode(); err != nil || !bytes.Equal(got, want) {
		t.Fatalf("not the pass it stands under: %v", err)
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
	for _, c := range corpus.Runs {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Files {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Vouches {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Proofs {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Rosters.Statements {
		seen[string(c.Want)] = true
	}
	for _, c := range corpus.Rosters.Cases {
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
