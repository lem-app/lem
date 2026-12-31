// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// What the names in these tests are sealed under.
var namesKey = [32]byte{5}

// An enrolled machine in this test's own state directory, with Lock on if asked.
func lockHome(t *testing.T, on bool, changes ...func(*lock.Trust)) *devstate.Dir {
	t.Helper()
	return newLockHome(t, on, changes...).dir
}

type lockedHome struct {
	dir     *devstate.Dir
	gate    *gate.Gate
	lock    *locktest.Lock
	passkey *locktest.Passkey
}

func newLockHome(t *testing.T, on bool, changes ...func(*lock.Trust)) lockedHome {
	t.Helper()
	stateHome(t)
	d, err := openState()
	if err != nil {
		t.Fatal(err)
	}
	key, err := devstate.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	const origin, owner = "https://app.lem.test", "u_owner"
	anchor := key.Public()
	if err := d.SaveKey(key); err != nil {
		t.Fatal(err)
	}
	if err := d.SaveEnrollment(&devstate.Enrollment{CPOrigin: origin, MachineID: "m_test", KeyVersion: 1,
		Owner:           devstate.Owner{Iss: origin, Sub: owner, Ten: "t_owner"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor[:])}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32))}); err != nil {
		t.Fatal(err)
	}
	h := lockedHome{dir: d}
	if !on {
		return h
	}
	m := lock.Machine{CPOrigin: origin, MachineID: "m_test", KeyVersion: 1}
	g, err := gate.Open(gate.Config{Dir: d, Machine: m, Account: owner, Now: time.Now})
	if err != nil {
		t.Fatal(err)
	}
	km, epoch := g.Secret(nil)
	k, err := km.LockKey(protocol.OpBinding{CPOrigin: origin, MachineID: "m_test", KeyVersion: 1, Epoch: epoch})
	if err != nil {
		t.Fatal(err)
	}
	b, p := locktest.NewBrowser(), locktest.NewPasskey()
	l := locktest.New(owner, p, b, time.Now(), time.Hour)
	o := protocol.OpenedOperation{RequestHash: sha256.Sum256(nil), Key: "k", NotAfter: uint64(time.Now().Add(time.Minute).UnixMilli())}
	shown, err := protocol.SealLockShown(protocol.SecretBinding{CPOrigin: origin, MachineID: "m_test", KeyVersion: 1}, k.PublicKey().Bytes(),
		l.Operation(b, lock.OperationProof{Machine: m, Head: l.Head(), RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter}))
	if err != nil {
		t.Fatal(err)
	}
	if err := g.Start(l.StartArgs(), o, protocol.EncodeBase64URL(shown)); err != nil {
		t.Fatal(err)
	}
	h.gate, h.lock, h.passkey = g, l, p
	for _, bend := range changes {
		h.change(t, bend)
	}
	return h
}

func (h lockedHome) change(t *testing.T, bend func(*lock.Trust)) {
	t.Helper()
	c := h.lock.Change(h.passkey, bend)
	take := locktest.Take(h.lock.Head(), c)
	take.NamesKey = protocol.EncodeBase64URL(namesKey[:])
	if refused := h.gate.Take(take); refused != "" {
		t.Fatal(refused)
	}
}

// A machine takes a name unread, so what reaches the terminal is judged here.
func TestLockStatusNamesThePasskeys(t *testing.T) {
	for name, want := range map[string]string{
		"Mac · Brave": "passkey:        Mac · Brave, ", "Mac\x1b[2J": "", "Mac\u202eevarB": "", "Mac\x00Brave": "", "\u3164": "", "Mac #2": "",
	} {
		d := lockHome(t, true, locktest.Name(namesKey, 0, name))
		st, err := gate.Inspect(d, "u_owner")
		if err != nil {
			t.Fatal(err)
		}
		if want == "" {
			want = "passkey:        "
		}
		if code, out := lockStatus(t); code != 0 || !strings.Contains(out, want+st.Trust.Passkeys[0].Name()+", added ") {
			t.Errorf("%q: exit %d, not %q in\n%s", name, code, want, out)
		}
	}
}

func lemRun(stdin io.Reader, stdout io.Writer, args ...string) (int, string) {
	var errb bytes.Buffer
	return run(args, stdin, stdout, &errb), errb.String()
}

func lockStatus(t *testing.T) (int, string) {
	t.Helper()
	var out bytes.Buffer
	code, stderr := lemRun(strings.NewReader(""), &out, "lock", "status")
	if stderr != "" {
		t.Errorf("lem lock status: %s", stderr)
	}
	return code, out.String()
}

func TestLockStatus(t *testing.T) {
	d := lockHome(t, false)
	key, err := d.LoadKey()
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public()
	check, err := protocol.HumanFingerprint(pub[:])
	if err != nil {
		t.Fatal(err)
	}
	if code, out := lockStatus(t); code != 0 || !strings.HasPrefix(out, "lock: off\n") || !strings.Contains(out, check) {
		t.Errorf("never on: exit %d\n%s", code, out)
	}
	d = lockHome(t, true)
	st, err := gate.Inspect(d, "u_owner")
	if err != nil {
		t.Fatal(err)
	}
	if code, out := lockStatus(t); code != 0 || !strings.HasPrefix(out, "lock: on\n") || strings.Count(out, "passkey: ") != 1 ||
		!strings.Contains(out, "turned on:      "+st.Since.Format("2006-01-02 15:04 MST")+" by this machine's clock, with passkey "+st.By+"\n") || !strings.Contains(out, "lem lock off") {
		t.Errorf("on: exit %d\n%s", code, out)
	} else if want := "(number 1, epoch " + hex.EncodeToString(st.Trust.Epoch[:8]) + ")\n"; !strings.Contains(out, want) {
		t.Errorf("not %q in\n%s", want, out)
	}
	added := locktest.NewPasskey()
	d = lockHome(t, true, locktest.Add(added), locktest.TurnOff)
	if st, err = gate.Inspect(d, "u_owner"); err != nil {
		t.Fatal(err)
	}
	day := time.Unix(int64(added.Entry().AddedAt), 0).UTC().Format("2006-01-02")
	if code, out := lockStatus(t); code != 0 || !strings.Contains(out, "  changed:        passkey "+added.Entry().Name()+" added, signed with passkey "+st.By+
		", "+day+" by the date it was signed with\n  changed:        turned off, signed with passkey "+st.By+"\n") {
		t.Errorf("after two changes: exit %d\n%s", code, out)
	}
	d = lockHome(t, false)
	if err := gate.Join(d, [32]byte{1}, [32]byte{2}); err != nil {
		t.Fatal(err)
	}
	if code, out := lockStatus(t); code != 0 || !strings.HasPrefix(out, "lock: on, and nobody is let in") || !strings.Contains(out, "lem lock off") {
		t.Errorf("waiting for its lock: exit %d\n%s", code, out)
	}
	if err := d.WriteFile(gate.File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	code, out := lockStatus(t)
	if code != 1 || !strings.Contains(out, "nobody is let in") || !strings.Contains(out, "lem lock off") {
		t.Errorf("damaged: exit %d\n%s", code, out)
	}
	if b, _ := d.ReadFile(gate.File, 64); string(b) != "{" {
		t.Error("lem lock status changed the file")
	}
}

func TestLockedHere(t *testing.T) {
	if d := lockHome(t, false); lockedHere() {
		t.Error("with Lock never on")
	} else if err := gate.Join(d, [32]byte{1}, [32]byte{2}); err != nil || !lockedHere() {
		t.Errorf("waiting for its lock: %v", err)
	}
	d := lockHome(t, true)
	if !lockedHere() {
		t.Error("with Lock on")
	}
	if err := gate.Forget(d); err != nil || lockedHere() {
		t.Errorf("after lem lock off: %v", err)
	}
	if code, out := lockStatus(t); code != 0 || !strings.HasPrefix(out, "lock: off, turned off at this machine\n") || !strings.Contains(out, "add it again from a browser that has Lock. If you have lost all your passkeys, run lem lock off on every machine") {
		t.Errorf("after lem lock off: exit %d\n%s", code, out)
	}
	if err := d.WriteFile(gate.File, []byte("{")); err != nil || !lockedHere() {
		t.Errorf("with a lock nobody can read: %v", err)
	}
}

func TestEventLine(t *testing.T) {
	e := gate.Event{What: gate.PasskeyAdded, Passkey: "AAAA", By: "BBBB", Dated: time.Unix(1795000000, 0)}
	if got, want := eventLine(e), "passkey AAAA added, signed with passkey BBBB, 2026-11-18 by the date it was signed with"; got != want {
		t.Errorf("%q, want %q", got, want)
	}
	if got := eventLine(gate.Event{What: gate.TurnedOff, By: "BBBB"}); got != "turned off, signed with passkey BBBB" {
		t.Errorf("with no date: %q", got)
	}
}

func isLocked(t *testing.T, d *devstate.Dir) bool {
	t.Helper()
	st, err := gate.Inspect(d, "u_owner")
	return err != nil || st.On
}

// No script turns Lock off: not with an answer piped in, and there is no flag that says yes.
func TestLockOffNeedsAPersonAtATerminal(t *testing.T) {
	d := lockHome(t, true)
	r, w := pipeFiles(t)
	if _, err := w.WriteString("y\ny\n"); err != nil {
		t.Fatal(err)
	}
	null, err := os.OpenFile(os.DevNull, os.O_RDWR, 0)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = null.Close() })
	for what, in := range map[string]io.Reader{"a pipe": r, "</dev/null": null, "text": strings.NewReader("y\n")} {
		if code, stderr := lemRun(in, null, "lock", "off"); code != 1 || !strings.Contains(stderr, "in a terminal") || !isLocked(t, d) {
			t.Errorf("%s: exit %d, locked %v: %s", what, code, isLocked(t, d), stderr)
		}
	}
	for _, flag := range []string{"--yes", "-y", "now"} {
		if code, _ := lemRun(null, null, "lock", "off", flag); code != 2 || !isLocked(t, d) {
			t.Errorf("lem lock off %s: exit %d", flag, code)
		}
	}
	for _, c := range []struct {
		answer string
		code   int
		locked bool
	}{{"n\n", 1, true}, {"\n", 1, true}, {"y\n", 0, false}} {
		master, tty := newPTY(t)
		seen := screenOf(t, master)
		done := make(chan int, 1)
		go func() {
			code, _ := lemRun(tty, tty, "lock", "off")
			done <- code
		}()
		for !strings.Contains(seen(), "[y/N]") {
			select {
			case code := <-done:
				t.Fatalf("answered nothing: exit %d\n%s", code, seen())
			case <-time.After(5 * time.Millisecond):
			}
		}
		if _, err := master.WriteString(c.answer); err != nil {
			t.Fatal(err)
		}
		if code := <-done; code != c.code || isLocked(t, d) != c.locked {
			t.Errorf("answered %q: exit %d, locked %v", c.answer, code, isLocked(t, d))
		}
	}
	if code, _ := lemRun(null, null, "lock", "off"); code != 0 {
		t.Errorf("with Lock off: exit %d", code)
	}
	// What can start the old lock again stays known.
	if b, err := os.ReadFile(filepath.Join(d.Path(), gate.File)); err != nil || !strings.Contains(string(b), `"ended":["`) {
		t.Errorf("after lem lock off: %s %v", b, err)
	}
}

func TestLockSaysWhatThereIs(t *testing.T) {
	d := lockHome(t, true)
	for _, args := range [][]string{{"lock"}, {"lock", "on"}, {"lock", "status", "now"}, {"lock", "off", "--yes"}} {
		code, stderr := lemRun(nil, io.Discard, args...)
		if code != 2 || !strings.Contains(stderr, "lem lock status ") || !strings.Contains(stderr, "lem lock off ") {
			t.Errorf("lem %s: exit %d\n%s", strings.Join(args, " "), code, stderr)
		}
	}
	if !isLocked(t, d) {
		t.Error("one of them turned Lock off")
	}
}

func TestLockStatusListsTheNetwork(t *testing.T) {
	const other = "https://lem.app.lem.test"
	h := newLockHome(t, true, func(t *lock.Trust) { t.Origins = []string{locktest.Origin, other} })
	if _, out := lockStatus(t); strings.Contains(out, "network") || strings.Contains(out, "key ID") {
		t.Errorf("a machine that holds no list says\n%s", out)
	}
	key, err := h.dir.LoadKey()
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public()
	mine := protocol.KeyID(sha256.Sum256([]byte(`{"crv":"Ed25519","kty":"OKP","x":"` + protocol.EncodeBase64URL(pub[:]) + `"}`)))
	list := h.lock.Roster(h.passkey, 3, lock.RosterMachine{ID: "m_b", KeyVersion: 1, KeyAlg: "ML-DSA-65", KeyID: protocol.KeyID{2}},
		lock.RosterMachine{ID: "m_test", KeyVersion: 1, KeyAlg: "Ed25519", KeyID: mine})
	if refused := h.gate.TakeRoster(locktest.Text(h.passkey.SignAt(other, list.Statement))); refused != "" {
		t.Fatal(refused)
	}
	by, own := h.passkey.Entry().Name(), lock.ShortHash(mine)
	_, out := lockStatus(t)
	for _, want := range []string{
		"\n  your network:   list number 3, signed with passkey " + by + "\n" +
			"  machine:        m_b, key ID " + lock.ShortHash([32]byte{2}) + ", ML-DSA-65, which this version cannot check\n" +
			"  machine:        m_test, key ID " + own + "\n",
		"\n  key ID:         " + own + ", this machine's, to compare with the list above\n",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("not %q in\n%s", want, out)
		}
	}

	without := h.lock.Roster(h.passkey, 4, lock.RosterMachine{ID: "m_b", KeyVersion: 1, KeyAlg: "Ed25519", KeyID: protocol.KeyID{2}})
	if refused := h.gate.TakeRoster(locktest.Text(h.passkey.SignAt(other, without.Statement))); refused != "" {
		t.Fatal(refused)
	}
	if _, out = lockStatus(t); strings.Count(out, own) != 1 || !strings.Contains(out, "\n  key ID:         "+own+", this machine's, to compare with the list above\n") {
		t.Errorf("a list that does not name this machine:\n%s", out)
	}

	h.change(t, func(t *lock.Trust) { t.Origins = []string{locktest.Origin} })
	_, out = lockStatus(t)
	if !strings.Contains(out, "counts for nothing until you sign it again: it was signed at an address that this lock no longer has\n") || strings.Contains(out, "refused") {
		t.Errorf("signed at an address that was taken away:\n%s", out)
	}

	var said bytes.Buffer
	sayRoster(&said, &gate.RosterStatus{Seq: 3, Lapsed: lock.ErrNotSigned})
	if want := "  your network:   list number 3, signed with a passkey that was removed\n" +
		"                  counts for nothing until you sign it again: that passkey no longer opens this machine\n"; said.String() != want {
		t.Errorf("got\n%swant\n%s", said.String(), want)
	}
}
