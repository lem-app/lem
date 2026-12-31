// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var namesKey = [32]byte{7, 7, 7}

func (r *rig) namesReport() (rep wire.LockReport) {
	r.t.Helper()
	b, err := r.g.Report(0, "", nil, true, nil, RosterAnswer{})
	if err != nil || json.Unmarshal(b, &rep) != nil {
		r.t.Fatalf("report: %s %v", b, err)
	}
	return rep
}

// What a browser holding this machine's operation secret makes of the report's names key.
func (r *rig) unwrapped(s protocol.MachineSecret, epoch uint32, rep wire.LockReport) (key [32]byte, err error) {
	r.t.Helper()
	b, err := protocol.DecodeBase64URL(rep.NamesKey)
	if err != nil {
		r.t.Fatal(err)
	}
	return s.UnwrapLockNames(protocol.OpBinding{CPOrigin: here.CPOrigin, MachineID: here.MachineID, KeyVersion: here.KeyVersion, Epoch: epoch}, r.lock.ID, b)
}

func (r *rig) file() (f sealedFile, raw []byte) {
	r.t.Helper()
	raw, err := os.ReadFile(filepath.Join(r.dir.Path(), File))
	if err != nil || json.Unmarshal(raw, &f) != nil {
		r.t.Fatalf("%s: %s %v", File, raw, err)
	}
	return f, raw
}

func (r *rig) inspect() Status {
	r.t.Helper()
	st, err := Inspect(r.dir, account)
	if err != nil {
		r.t.Fatal(err)
	}
	return st
}

// A Change that gives the lock its first name, with the key in the same message.
func (r *rig) name(key [32]byte, i int, name string) {
	r.t.Helper()
	t := locktest.Take(r.lock.Head(), r.lock.Change(r.passkey, locktest.Name(namesKey, i, name)))
	head := r.lock.Head()
	t.Head, t.NamesKey = protocol.EncodeBase64URL(head[:]), protocol.EncodeBase64URL(key[:])
	if refused := r.g.Take(t); refused != "" {
		r.t.Fatalf("a rename: refused %q", refused)
	}
}

func TestALockGetsNames(t *testing.T) {
	r := newRig(t)
	if rep := r.namesReport(); rep.State != "off" || rep.Reads != lock.Version || rep.NamesKey != "" {
		t.Errorf("a machine that never had a lock: %+v", rep)
	}
	r.turnOn()
	if f, _ := r.file(); f.Schema != FileSchema {
		t.Errorf("a lock without names is written in format %d", f.Schema)
	}
	a, epoch := r.mustEnter(r.browser), r.g.epoch
	if err := r.g.Shared(share, r.now.Add(time.Hour).UnixMilli(), epoch); err != nil {
		t.Fatal(err)
	}

	r.name(namesKey, 0, "Mac · Brave")
	if f, _ := r.file(); f.Schema != NamesSchema {
		t.Errorf("with a name it is written in format %d", f.Schema)
	}
	r.open()
	rep := r.namesReport()
	if got, err := r.unwrapped(r.g.secret, r.g.epoch, rep); err != nil || got != namesKey {
		t.Errorf("the names key in the report: %x %v", got, err)
	}
	if st := r.inspect(); st.Called(st.Trust.Passkeys[0]) != "Mac · Brave" || st.Called(st.Trust.Passkeys[1]) != "" {
		t.Errorf("at the machine the passkeys are %q and %q", st.Called(st.Trust.Passkeys[0]), st.Called(st.Trust.Passkeys[1]))
	}
	// Nothing ends by it: no session, no pass, no share.
	if r.g.epoch != epoch || r.g.Holds(a) != nil || !r.g.ShareGood(share) {
		t.Errorf("a rename: secret %d, was %d, session %v, share %v", r.g.epoch, epoch, r.g.Holds(a), r.g.ShareGood(share))
	}
	r.mustEnter(r.browser)

	// To a dashboard from before names the report is what it was.
	b, err := r.g.Report(0, "", nil, false, nil, RosterAnswer{})
	if err != nil || bytes.Contains(b, []byte("reads")) || bytes.Contains(b, []byte("names_key")) {
		t.Errorf("asked without names: %s %v", b, err)
	}
	if _, err := os.Stat(filepath.Join(r.dir.Path(), usedFile)); err != nil {
		t.Fatal(err)
	}
	if u, err := os.ReadFile(filepath.Join(r.dir.Path(), usedFile)); err != nil || !bytes.HasPrefix(u, []byte(`{"schema":1,`)) {
		t.Errorf("%s: %s %v", usedFile, u, err)
	}

	// A passkey is removed: whoever held the secret from before cannot open what is sealed now.
	old, was := r.g.secret, r.g.epoch
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(1)))
	rep = r.namesReport()
	if got, err := r.unwrapped(r.g.secret, r.g.epoch, rep); err != nil || got != namesKey {
		t.Errorf("after a removal: %x %v", got, err)
	}
	if _, err := r.unwrapped(old, was, rep); err == nil {
		t.Error("after a removal the secret from before opens the names key")
	}
}

// Anybody can seal a lock_take to this machine.
func TestAnotherNamesKeyIsNotKept(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	bring := func(what string, key [32]byte, want string) {
		t.Helper()
		tk := locktest.Take(r.lock.Head())
		tk.NamesKey = protocol.EncodeBase64URL(key[:])
		if refused := r.g.Take(tk); refused != "" || r.g.content.NamesKey != want {
			t.Errorf("%s: refused %q, kept %q", what, refused, r.g.content.NamesKey)
		}
		if _, raw := r.file(); want == "" && bytes.Contains(raw, []byte(tk.NamesKey)) {
			t.Errorf("%s is on disk", what)
		}
	}
	bring("a key for a lock without names", namesKey, "")
	r.name([32]byte{1}, 0, "Mac")
	if r.g.content.NamesKey != "" || r.namesReport().NamesKey != "" {
		t.Error("another key, beside the Change that says which it is, was kept")
	}
	bring("another key", [32]byte{2}, "")
	mine := protocol.EncodeBase64URL(namesKey[:])
	bring("the lock's own", namesKey, mine)
	bring("another key after it", [32]byte{2}, mine)
}

// Names begun again under another key, once nobody has the first: the machine then says that it has none.
func TestTheOldNamesKeyGoesWithItsID(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.name(namesKey, 0, "Mac")
	again := [32]byte{8, 8, 8}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Name(again, 0, "Family")))
	if rep := r.namesReport(); rep.NamesKey != "" || rep.State != "on" {
		t.Errorf("under another key's ID the report has the first: %+v", rep)
	}
	if f, raw := r.file(); f.Schema != NamesSchema || bytes.Contains(raw, []byte(protocol.EncodeBase64URL(namesKey[:]))) {
		t.Errorf("under another key's ID, format %d, the first is still on disk: %v", f.Schema, bytes.Contains(raw, []byte(protocol.EncodeBase64URL(namesKey[:]))))
	}
	for key, want := range map[[32]byte]string{namesKey: "", again: protocol.EncodeBase64URL(again[:])} {
		tk := locktest.Take(r.lock.Head())
		tk.NamesKey = protocol.EncodeBase64URL(key[:])
		if refused := r.g.Take(tk); refused != "" || want != "" && r.g.content.NamesKey != want {
			t.Errorf("a key brought after it: refused %q, kept %q", refused, r.g.content.NamesKey)
		}
		if r.g.content.NamesKey == protocol.EncodeBase64URL(namesKey[:]) {
			t.Error("the first is taken back")
		}
	}
	r.open()
	if st := r.inspect(); st.Called(st.Trust.Passkeys[0]) != "Family" {
		t.Errorf("at the machine the passkey is %q", st.Called(st.Trust.Passkeys[0]))
	}
}

// A machine that nobody has given the key to yet has a lock that no engine from before names can read.
func TestALockWithNamesIsInTheirFormatWithoutTheKey(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.name([32]byte{1}, 0, "Mac")
	if f, _ := r.file(); r.g.content.NamesKey != "" || f.Schema != NamesSchema {
		t.Errorf("format %d, with key %q", f.Schema, r.g.content.NamesKey)
	}
	r.open()
}

// With Lock off whoever the control plane sends is given the operation secret, and could open it.
func TestTheNamesKeyGoesWithTheLock(t *testing.T) {
	for name, off := range map[string]func(*rig){
		"a signed Change": func(r *rig) { r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff)) },
		"lem lock off": func(r *rig) {
			if err := Forget(r.dir); err != nil {
				r.t.Fatal(err)
			}
		},
	} {
		t.Run(name, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			r.name(namesKey, 0, "Mac")
			if _, raw := r.file(); !bytes.Contains(raw, []byte(protocol.EncodeBase64URL(namesKey[:]))) {
				t.Fatal("the key is not on disk: the test looks for nothing")
			}
			off(r)
			if !r.g.Off() {
				t.Fatal("Lock is on")
			}
			if rep := r.namesReport(); rep.NamesKey != "" {
				t.Errorf("reported with Lock off: %+v", rep)
			}
			if _, raw := r.file(); bytes.Contains(raw, []byte(protocol.EncodeBase64URL(namesKey[:]))) {
				t.Error("still on disk with Lock off")
			}
			tk := locktest.Take(r.lock.Head())
			tk.NamesKey = protocol.EncodeBase64URL(namesKey[:])
			if r.g.Take(tk); r.g.content.NamesKey != "" {
				t.Error("taken with Lock off")
			}
		})
	}
}

// A file says which format it is in, and one that says another is not this engine's.
func TestTheFormatIsTheLowestThatHolds(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	_, plain := r.file()
	r.name(namesKey, 0, "Mac")
	_, named := r.file()
	for what, b := range map[string][]byte{
		"a lock without names in the second": bytes.Replace(plain, []byte(`"schema":1`), []byte(`"schema":2`), 1),
		"one with names in the first":        bytes.Replace(named, []byte(`"schema":2`), []byte(`"schema":1`), 1),
		"a third":                            bytes.Replace(named, []byte(`"schema":2`), []byte(`"schema":3`), 1),
	} {
		if err := r.dir.WriteFile(File, b); err != nil {
			t.Fatal(err)
		}
		r.closed(what)
	}
}

// The names key's wrap is the vectors' (protocol/lock-messages-v1.json), which the browser opens too.
func TestNamesWrap(t *testing.T) {
	b, err := os.ReadFile(filepath.Join("..", "..", "..", "protocol", "lock-messages-v1.json"))
	if err != nil {
		t.Fatal(err)
	}
	var v struct {
		Machine struct {
			CPOrigin   string `json:"cp_origin"`
			MachineID  string `json:"machine_id"`
			KeyVersion uint32 `json:"key_version"`
		} `json:"machine"`
		Wrap struct {
			Secret  string `json:"operation_secret"`
			Epoch   uint32 `json:"epoch"`
			LockID  string `json:"lock_id"`
			Wrapped string `json:"wrapped"`
			Key     string `json:"names_key"`
		} `json:"names_wrap"`
	}
	if err := json.Unmarshal(b, &v); err != nil {
		t.Fatal(err)
	}
	secret, err := hash32(v.Wrap.Secret)
	if err != nil {
		t.Fatal(err)
	}
	id, _ := hash32(v.Wrap.LockID)
	key, _ := hash32(v.Wrap.Key)
	wrapped, _ := protocol.DecodeBase64URL(v.Wrap.Wrapped)
	at := protocol.OpBinding{CPOrigin: v.Machine.CPOrigin, MachineID: v.Machine.MachineID, KeyVersion: v.Machine.KeyVersion, Epoch: v.Wrap.Epoch}
	got, err := protocol.MachineSecret(secret).WrapLockNames(bytes.NewReader(wrapped[:12]), at, id, key)
	if err != nil || !bytes.Equal(got, wrapped) {
		t.Errorf("sealed as %x (%v), want %x", got, err, wrapped)
	}
	for what, bend := range map[string]func(*protocol.OpBinding, *[32]byte){
		"another machine": func(b *protocol.OpBinding, _ *[32]byte) { b.MachineID += "x" },
		"another secret":  func(b *protocol.OpBinding, _ *[32]byte) { b.Epoch++ },
		"another lock":    func(_ *protocol.OpBinding, id *[32]byte) { id[0]++ },
	} {
		b, i := at, id
		bend(&b, &i)
		if _, err := protocol.MachineSecret(secret).UnwrapLockNames(b, i, wrapped); err == nil {
			t.Errorf("it opens for %s", what)
		}
	}
}
