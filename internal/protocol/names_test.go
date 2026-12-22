// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package protocol

import (
	"bytes"
	"encoding/hex"
	"errors"
	"fmt"
	"slices"
	"strings"
	"testing"
)

type vecNamesEntry struct {
	MachineID  string `json:"machine_id"`
	KeyVersion uint32 `json:"key_version"`
	Epoch      uint32 `json:"epoch"`
	NameKey    string `json:"name_key_hex"`
	Pub        string `json:"pub_hex"`
	Name       string `json:"name"`
}

type vecOneAccount struct {
	A          string `json:"a_hex"`
	Generation uint32 `json:"generation"`
	Wraps      string `json:"wraps_b64"`
	Names      string `json:"names_b64"`
}

type namesVectorFile struct {
	CPOrigin string `json:"cp_origin"`
	Account  string `json:"account"`
	Machines []struct {
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Epoch      uint32 `json:"epoch"`
		KM         string `json:"km_hex"`
		NameKey    string `json:"name_key_hex"`
	} `json:"machines"`
	Names []struct {
		ID       string `json:"id"`
		Machine  int    `json:"machine"`
		Kind     string `json:"kind"`
		Resource string `json:"resource"`
		Name     string `json:"name"`
		Nonce    string `json:"nonce_hex"`
		Sealed   string `json:"sealed_b64"`
	} `json:"names"`
	NamesNo []struct {
		ID         string `json:"id"`
		Account    string `json:"account"`
		MachineID  string `json:"machine_id"`
		KeyVersion uint32 `json:"key_version"`
		Epoch      uint32 `json:"epoch"`
		Kind       string `json:"kind"`
		Resource   string `json:"resource"`
		Sealed     string `json:"sealed_b64"`
	} `json:"names_refused"`
	Key struct {
		A          string `json:"a_hex"`
		Generation uint32 `json:"generation"`
		ID         string `json:"id_hex"`
	} `json:"account_key"`
	Wraps struct {
		Nonces []string `json:"nonces_hex"`
		Wraps  string   `json:"wraps_b64"`
	} `json:"wraps"`
	WrapsNo []struct {
		ID         string `json:"id"`
		Account    string `json:"account"`
		Machine    int    `json:"machine"`
		KeyVersion uint32 `json:"key_version"`
		Epoch      uint32 `json:"epoch"`
		Wraps      string `json:"wraps_b64"`
	} `json:"wraps_refused"`
	Docs []struct {
		ID       string          `json:"id"`
		Doc      string          `json:"doc"`
		Version  uint32          `json:"version"`
		Machines []vecNamesEntry `json:"machines"`
		Plain    string          `json:"plaintext_hex"`
		Nonce    string          `json:"nonce_hex"`
		Blob     string          `json:"blob_b64"`
	} `json:"documents"`
	DocsNo []struct {
		ID          string `json:"id"`
		Account     string `json:"account"`
		Doc         string `json:"doc"`
		SeenVersion uint32 `json:"seen_version"`
		SeenSum     string `json:"seen_sum_hex"`
		Blob        string `json:"blob_b64"`
	} `json:"documents_refused"`
	Race struct {
		Winner vecOneAccount `json:"winner"`
		Loser  vecOneAccount `json:"loser"`
	} `json:"two_first_browsers"`
	Rotated vecOneAccount `json:"rotated"`
}

type namesFixture struct {
	namesVectorFile
	acct     Account
	machines []HeldMachine
	key      AccountKey
}

func loadNames(t testing.TB) namesFixture {
	t.Helper()
	var f namesFixture
	readVectorFile(t, "names-v1-vectors.json", &f.namesVectorFile)
	f.acct = Account{CPOrigin: f.CPOrigin, ID: f.Account}
	for _, m := range f.Machines {
		f.machines = append(f.machines, HeldMachine{MachineRef: MachineRef{MachineID: m.MachineID, KeyVersion: m.KeyVersion, Epoch: m.Epoch}, KM: MachineSecret(unhex(t, m.KM))})
	}
	f.key = AccountKey{Account: f.acct, Generation: f.Key.Generation, A: [32]byte(unhex(t, f.Key.A))}
	return f
}

func namesOf(t testing.TB, a Account, m HeldMachine) *Names {
	t.Helper()
	k, err := m.KM.NameKey(a, m.MachineRef)
	if err != nil {
		t.Fatal(err)
	}
	n, err := k.Names(a, m.MachineRef)
	if err != nil {
		t.Fatal(err)
	}
	return n
}

func TestNameVectors(t *testing.T) {
	f := loadNames(t)
	if len(f.Names) == 0 || len(f.NamesNo) == 0 {
		t.Fatal("no cases")
	}
	for i, m := range f.machines {
		k, err := m.KM.NameKey(f.acct, m.MachineRef)
		if err != nil || hex.EncodeToString(k[:]) != f.Machines[i].NameKey {
			t.Errorf("machine %d: name key %x, %v", i, k, err)
		}
	}
	for _, c := range f.Names {
		n := namesOf(t, f.acct, f.machines[c.Machine])
		if got, err := n.Seal(bytes.NewReader(unhex(t, c.Nonce)), NameKind(c.Kind), c.Resource, c.Name); err != nil || got != c.Sealed {
			t.Errorf("%s: sealed %q, %v", c.ID, got, err)
		}
		if got, err := n.Open(NameKind(c.Kind), c.Resource, c.Sealed); err != nil || got != c.Name {
			t.Errorf("%s: opened %q, %v", c.ID, got, err)
		}
	}
	key := NameKey(unhex(t, f.Machines[0].NameKey))
	for _, c := range f.NamesNo {
		// The key itself, not one derived for the reader's machine: the associated data alone must
		// refuse, as N_m also comes from `names`.
		n, err := key.Names(Account{CPOrigin: f.CPOrigin, ID: c.Account}, MachineRef{MachineID: c.MachineID, KeyVersion: c.KeyVersion, Epoch: c.Epoch})
		if err != nil {
			t.Fatal(err)
		}
		if got, err := n.Open(NameKind(c.Kind), c.Resource, c.Sealed); !errors.Is(err, ErrNames) || err.Error() != ErrNames.Error() || got != "" {
			t.Errorf("%s: %q, %v", c.ID, got, err)
		}
	}
}

func TestWrapVectors(t *testing.T) {
	f := loadNames(t)
	if id, err := f.key.ID(); err != nil || hex.EncodeToString(id[:]) != f.Key.ID {
		t.Fatalf("id %x, %v", id, err)
	}
	var nonces []byte
	for _, n := range f.Wraps.Nonces {
		nonces = append(nonces, unhex(t, n)...)
	}
	got, err := f.key.Wrap(bytes.NewReader(nonces), f.machines)
	if err != nil || EncodeBase64URL(got) != f.Wraps.Wraps {
		t.Fatalf("wraps %v", err)
	}
	for i, m := range f.machines {
		if k, err := f.acct.Unlock(m, got); err != nil || k != f.key {
			t.Errorf("machine %d alone: %v", i, err)
		}
	}
	if len(f.WrapsNo) == 0 {
		t.Fatal("no refusals")
	}
	for _, c := range f.WrapsNo {
		m := f.machines[c.Machine]
		m.KeyVersion, m.Epoch = c.KeyVersion, c.Epoch
		if k, err := (Account{CPOrigin: f.CPOrigin, ID: c.Account}).Unlock(m, b64d(t, c.Wraps)); err != ErrNames || k != (AccountKey{}) {
			t.Errorf("%s: %v", c.ID, err)
		}
	}
	if _, err := f.key.Wrap(nil, []HeldMachine{f.machines[1], f.machines[0]}); err == nil {
		t.Error("wrapped out of order")
	}
}

func TestDocumentVectors(t *testing.T) {
	f := loadNames(t)
	if len(f.Docs) == 0 || len(f.DocsNo) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range f.Docs {
		plain := unhex(t, c.Plain)
		if c.Doc == string(DocNames) {
			var ms []MachineNames
			for _, m := range c.Machines {
				ms = append(ms, MachineNames{MachineID: m.MachineID, KeyVersion: m.KeyVersion, Epoch: m.Epoch,
					NameKey: NameKey(unhex(t, m.NameKey)), Pub: [32]byte(unhex(t, m.Pub)), Name: m.Name})
			}
			if got, err := EncodeNames(ms); err != nil || !bytes.Equal(got, plain) {
				t.Errorf("%s: encoded %x, %v", c.ID, got, err)
			}
			if got, err := ParseNames(plain); err != nil || !slices.Equal(got, ms) {
				t.Errorf("%s: parsed %+v, %v", c.ID, got, err)
			}
		}
		b, err := f.key.SealDoc(bytes.NewReader(unhex(t, c.Nonce)), DocKind(c.Doc), c.Version, plain)
		if err != nil || EncodeBase64URL(b) != c.Blob {
			t.Errorf("%s: sealed otherwise, %v", c.ID, err)
		}
		got, seen, err := f.key.OpenDoc(DocKind(c.Doc), Seen{}, b)
		if err != nil || !bytes.Equal(got, plain) || seen.Version != c.Version {
			t.Errorf("%s: %x %+v %v", c.ID, got, seen, err)
		}
		// The same one again is not a replay.
		if _, _, err := f.key.OpenDoc(DocKind(c.Doc), seen, b); err != nil {
			t.Errorf("%s: read twice: %v", c.ID, err)
		}
	}
	for _, c := range f.DocsNo {
		k := f.key
		k.Account.ID = c.Account
		seen := Seen{Version: c.SeenVersion, Sum: [32]byte(unhex(t, c.SeenSum))}
		plain, got, err := k.OpenDoc(DocKind(c.Doc), seen, b64d(t, c.Blob))
		if err == nil && c.Doc == string(DocNames) {
			_, err = ParseNames(plain)
			got = Seen{}
		}
		if err != ErrNames || got != (Seen{}) {
			t.Errorf("%s: %v", c.ID, err)
		}
	}
}

// Two first browsers: whichever set the control plane kept is the account's, for both.
func TestTwoFirstBrowsersEndWithOneKey(t *testing.T) {
	f := loadNames(t)
	win, lose := f.Race.Winner, f.Race.Loser
	mine := AccountKey{Account: f.acct, Generation: 1, A: [32]byte(unhex(t, lose.A))}
	if _, _, err := mine.OpenDoc(DocNames, Seen{}, b64d(t, win.Names)); err != ErrNames {
		t.Fatalf("the loser's key and the winner's document: %v", err)
	}
	k, err := f.acct.Unlock(f.machines[1], b64d(t, win.Wraps))
	if err != nil || hex.EncodeToString(k.A[:]) != win.A {
		t.Fatalf("the loser, through its machine: %v", err)
	}
	if _, _, err := k.OpenDoc(DocNames, Seen{}, b64d(t, win.Names)); err != nil {
		t.Fatal(err)
	}
	if _, _, err := k.OpenDoc(DocNames, Seen{}, b64d(t, lose.Names)); err != ErrNames {
		t.Fatalf("the winner's key and the loser's document: %v", err)
	}
}

// Sizes say nothing of a name's length, and of a document only which of six steps it is.
func TestSealedSizes(t *testing.T) {
	f := loadNames(t)
	n := namesOf(t, f.acct, f.machines[0])
	for _, name := range []string{"a", strings.Repeat("x", 64)} {
		s, err := n.Seal(nil, NameApp, "app_1", name)
		if err != nil || len(b64d(t, s)) != SealedNameLen || SealedNameLen != 92 {
			t.Errorf("a name of %d bytes: %d sealed, %v", len(name), len(b64d(t, s)), err)
		}
	}
	for _, c := range []struct{ plain, want int }{
		{0, 4096}, {4096 - 52, 4096}, {4096 - 51, 8192}, {60000, 65536}, {131072 - 52, 131072}, {131072 - 51, 0},
	} {
		b, err := f.key.SealDoc(nil, DocWorkspace, 1, make([]byte, c.plain))
		if (err == nil) != (c.want != 0) || len(b) != c.want {
			t.Errorf("%d bytes: sealed to %d, want %d (%v)", c.plain, len(b), c.want, err)
		}
	}
	if _, err := f.key.SealDoc(nil, DocNames, 0, nil); err == nil {
		t.Error("sealed version 0")
	}
	for _, bad := range []string{"", strings.Repeat("x", 65), "a#b", "a\nb", "\u202eexe", "a\u200bb", "\xff"} {
		if _, err := n.Seal(nil, NameApp, "app_1", bad); err == nil {
			t.Errorf("sealed %q", bad)
		}
	}
}

// 750 machines fit in `names`, with ids as they are minted and the longest names, and 200 have a
// wrap; more, or a set too long, is refused written or read. The browser has the same numbers.
func TestMachineLimits(t *testing.T) {
	f := loadNames(t)
	rows := func(n, id int, name string) (ms []MachineNames, held []HeldMachine) {
		for i := range n {
			m := MachineRef{MachineID: fmt.Sprintf("m_%0*d", id-2, i), KeyVersion: 1, Epoch: 1}
			ms = append(ms, MachineNames{MachineID: m.MachineID, KeyVersion: 1, Epoch: 1, NameKey: NameKey{1}, Pub: [32]byte(unhex(t, f.Docs[0].Machines[0].Pub)), Name: name})
			held = append(held, HeldMachine{MachineRef: m, KM: MachineSecret{1}})
		}
		return ms, held
	}
	ms, _ := rows(750, 28, strings.Repeat("n", 64))
	plain, err := EncodeNames(ms)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.key.SealDoc(nil, DocNames, 1, plain); err != nil {
		t.Fatalf("%d machines: %v", len(ms), err)
	}
	if ms, _ = rows(751, 28, "n"); true {
		if _, err := EncodeNames(ms); err == nil {
			t.Errorf("named %d machines", len(ms))
		}
	}
	for _, c := range []struct {
		n, id int
		ok    bool
	}{{200, 28, true}, {201, 28, false}, {200, 40, false}} {
		_, held := rows(c.n, c.id, "n")
		if _, err := f.key.Wrap(nil, held); (err == nil) != c.ok {
			t.Errorf("%d wraps, ids of %d bytes: %v", c.n, c.id, err)
		}
	}
	_, held := rows(MaxWraps, 28, "n")
	set, err := f.key.Wrap(nil, held)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := parseWraps(set); err != nil || len(set) != MaxWrapsLen {
		t.Errorf("read a set of %d bytes, the limit %d: %v", len(set), MaxWrapsLen, err)
	}
	held[MaxWraps-1].MachineID += "x"
	if _, err := f.key.Wrap(nil, held); err == nil {
		t.Error("wrote a set a byte over the limit")
	}
	// The same read: the last wrap, made for an id one byte longer.
	last := len(set) - len(set[22:])/MaxWraps
	over := slices.Concat(set[:last], []byte{wrapMachine, 0, 29}, set[last+3:last+31], []byte("x"), set[last+31:])
	if _, err := parseWraps(over); err == nil || len(over) != MaxWrapsLen+1 {
		t.Errorf("read a set of %d bytes: %v", len(over), err)
	}
	// No more than the largest step, though sealed under the key.
	id, a, ad, err := f.key.doc(DocNames, 1)
	if err != nil {
		t.Fatal(err)
	}
	p, err := pad([]byte{0, 0}, 2*MaxDocLen-docOverhead)
	if err != nil {
		t.Fatal(err)
	}
	sealed, err := sealNonce(nil, a, p, ad)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := f.key.OpenDoc(DocNames, Seen{}, append(appendU32(id[:], 1), sealed...)); err != ErrNames {
		t.Errorf("opened %d bytes: %v", 2*MaxDocLen, err)
	}
}

// Equal names must not look equal, and a nonce used twice under one key would open both.
func TestSealedNamesNonceFresh(t *testing.T) {
	f := loadNames(t)
	n := namesOf(t, f.acct, f.machines[0])
	names, docs := map[string]bool{}, map[string]bool{}
	for range 64 {
		s, err := n.Seal(nil, NameTerminal, "trm_1", "build")
		if err != nil {
			t.Fatal(err)
		}
		names[string(b64d(t, s)[:12])] = true
		b, err := f.key.SealDoc(nil, DocNames, 1, []byte{0, 0})
		if err != nil {
			t.Fatal(err)
		}
		docs[string(b[20:32])] = true
	}
	if len(names) != 64 || len(docs) != 64 {
		t.Fatalf("%d and %d nonces of 64", len(names), len(docs))
	}
}

// What a parser takes is the one encoding of what it read.
func FuzzNamesParsers(f *testing.F) {
	v := loadNames(f)
	wraps, _ := DecodeBase64URL(v.Wraps.Wraps)
	f.Add(wraps)
	for _, d := range v.Docs {
		b, _ := hex.DecodeString(d.Plain)
		f.Add(b)
	}
	f.Fuzz(func(t *testing.T, b []byte) {
		if ms, err := ParseNames(b); err == nil {
			if again, err := EncodeNames(ms); err != nil || !bytes.Equal(again, b) {
				t.Fatalf("names: %x read and written as %x, %v", b, again, err)
			}
		}
		if s, err := parseWraps(b); err == nil {
			again := append(appendU32(nil, s.generation), s.id[:]...)
			again = append(again, byte(len(s.wraps)>>8), byte(len(s.wraps)))
			for _, w := range s.wraps {
				again, _ = w.MachineRef.encode(append(again, wrapMachine))
				again = append(again, w.sealed...)
			}
			if !bytes.Equal(again, b) {
				t.Fatalf("wraps: %x read and written as %x", b, again)
			}
		}
	})
}
