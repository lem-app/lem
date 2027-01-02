// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"syscall"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func machines(ids ...string) (out []lock.RosterMachine) {
	for i, id := range ids {
		out = append(out, lock.RosterMachine{ID: id, KeyVersion: 1, KeyAlg: protocol.KeyAlgEd25519, KeyID: protocol.KeyID{byte(i + 1)}})
	}
	return out
}

func rosterHead(t *testing.T, s lock.Signed) string {
	t.Helper()
	r, err := lock.DecodeRoster(s.Statement)
	if err != nil {
		t.Fatal(err)
	}
	h, err := r.Head()
	if err != nil {
		t.Fatal(err)
	}
	return protocol.EncodeBase64URL(h[:])
}

func (r *rig) bring(s lock.Signed, changes ...lock.Signed) string {
	t := locktest.Take(r.lock.Head(), changes...)
	t.Roster = locktest.Text(s)
	return r.brings(t)
}

// brings is why the roster was not taken, or why the Changes were not.
func (r *rig) brings(t wire.LockTake) string {
	r.t.Helper()
	changes, roster := r.g.TakeAll(t)
	if changes != "" {
		if roster != "" {
			r.t.Errorf("the roster is said to be %q beside Changes that are %q", roster, changes)
		}
		return "changes: " + changes
	}
	return roster
}

func (r *rig) rosterReport(from uint32, held wire.RosterPlace) (rep wire.LockReport) {
	r.t.Helper()
	b, err := r.g.Report(from, "", []wire.LockShare{}, false, nil, RosterAnswer{Held: &held})
	if err != nil || json.Unmarshal(b, &rep) != nil {
		r.t.Fatalf("report: %s %v", b, err)
	}
	if len(b) > maxReport {
		r.t.Fatalf("a part of %d bytes", len(b))
	}
	return rep
}

// holds is what the machine says of its roster, to a browser and at the machine, now and after a restart.
func (r *rig) holds(s lock.Signed, what string) {
	r.t.Helper()
	want, err := lock.DecodeRoster(s.Statement)
	if err != nil {
		r.t.Fatal(err)
	}
	for range 2 {
		rep := r.rosterReport(1, wire.RosterPlace{})
		if rep.RosterSeq == nil || *rep.RosterSeq != want.Seq || rep.RosterHead != rosterHead(r.t, s) || rep.Roster != locktest.Text(s) {
			r.t.Fatalf("%s: reported %+v, want number %d", what, rep, want.Seq)
		}
		if st := r.inspect(); st.Roster == nil || st.Roster.Seq != want.Seq || st.Roster.Lapsed != nil || !slices.Equal(st.Roster.Machines, want.Machines) {
			r.t.Fatalf("%s: at the machine %+v", what, st.Roster)
		}
		if got := r.g.InNetwork(); !slices.Equal(got, want.Machines) {
			r.t.Fatalf("%s: in the network %+v", what, got)
		}
		r.open()
	}
}

func (r *rig) holdsNone(what string) {
	r.t.Helper()
	for range 2 {
		if rep := r.rosterReport(1, wire.RosterPlace{}); rep.RosterSeq == nil || *rep.RosterSeq != 0 || rep.RosterHead != "" || rep.Roster != "" {
			r.t.Fatalf("%s: reported %+v", what, rep)
		}
		if st, got := r.inspect(), r.g.InNetwork(); st.Roster != nil || got != nil {
			r.t.Fatalf("%s: at the machine %+v, in the network %+v", what, st.Roster, got)
		}
		r.open()
	}
}

func TestARosterIsTaken(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.holdsNone("a lock just turned on")
	one := r.lock.Roster(r.passkey, 1, machines("m_a", "m_b")...)
	if refused := r.bring(one); refused != "" {
		t.Fatalf("the first: %q", refused)
	}
	r.holds(one, "the first")
	if st := r.inspect(); st.Roster.By != r.passkey.Entry().Name() {
		t.Errorf("signed with %q", st.Roster.By)
	}
	// Nobody has the ones between. An algorithm to come is kept.
	later := machines("m_a", "m_c")
	later[1].KeyAlg = "ML-DSA-65"
	nine := r.lock.Roster(r.other, 9, later...)
	if refused := r.bring(nine); refused != "" {
		t.Fatalf("a later one: %q", refused)
	}
	r.holds(nine, "a later one")
	_, before := r.file()
	for what, again := range map[string]lock.Signed{"the same": nine, "the same list by another passkey": r.passkey.Sign(nine.Statement)} {
		if refused := r.bring(again); refused != "" {
			t.Errorf("%s: %q", what, refused)
		}
		if _, after := r.file(); !bytes.Equal(before, after) {
			t.Fatalf("%s changes nothing and was written down", what)
		}
	}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey())))
	r.holds(nine, "after a passkey was added")
}

func TestTheLastMachineIsTakenOut(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	first := r.lock.Roster(r.passkey, 1, machines("m_a")...)
	if refused := r.bring(first); refused != "" {
		t.Fatalf("the first: %q", refused)
	}
	r.holds(first, "the first")
	none := r.lock.Roster(r.passkey, 2)
	if refused := r.bring(none); refused != "" {
		t.Fatalf("one with nobody in it: %q", refused)
	}
	r.holds(none, "one with nobody in it")
	if refused := r.bring(first); refused != refusedBad {
		t.Errorf("the one before it: %q, want %q", refused, refusedBad)
	}
	r.holds(none, "after the one before it")
}

func TestARosterThatIsNotGoodIsRefused(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	removed := r.other
	was := *r.lock
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.Remove(1)))
	held := r.lock.Roster(r.passkey, 4, machines("m_a", "m_b")...)
	if refused := r.bring(held); refused != "" {
		t.Fatal(refused)
	}
	anothers, anotherAccounts := *r.lock, *r.lock
	anothers.ID = [32]byte{9}
	anotherAccounts.Account = "u_other"
	many := make([]string, 129)
	for i := range many {
		many[i] = fmt.Sprintf("m_%03d", i)
	}
	long := slices.Clone(many[:128])
	for i := range long {
		long[i] += strings.Repeat("a", 90)
	}
	bad := map[string]struct {
		roster lock.Signed
		why    string
	}{
		"by a passkey that was never in the set":  {r.lock.Roster(locktest.NewPasskey(), 5, machines("m_a")...), refusedBad},
		"by a key under a credential of the set":  {r.lock.Roster(r.passkey.Impostor(), 5, machines("m_a")...), refusedBad},
		"by the removed passkey":                  {r.lock.Roster(removed, 5, machines("m_a")...), refusedBad},
		"by the removed passkey, before":          {was.Roster(removed, 5, machines("m_a")...), refusedBad},
		"of the epoch before, by one that stayed": {was.Roster(r.passkey, 5, machines("m_a")...), refusedBad},
		"an older one":                            {r.lock.Roster(r.passkey, 3, machines("m_a")...), refusedBad},
		"another with the same number":            {r.lock.Roster(r.passkey, 4, machines("m_a")...), refusedFork},
		"of another lock":                         {anothers.Roster(r.passkey, 5, machines("m_a")...), refusedBad},
		"of another account":                      {anotherAccounts.Roster(r.passkey, 5, machines("m_a")...), refusedBad},
		"out of order":                            {r.lock.Roster(r.passkey, 5, machines("m_b", "m_a")...), refusedBad},
		"with one machine twice":                  {r.lock.Roster(r.passkey, 5, machines("m_a", "m_a")...), refusedBad},
		"with 129 machines":                       {r.lock.Roster(r.passkey, 5, machines(many...)...), refusedBad},
		"over 16 KiB":                             {r.passkey.Sign(make([]byte, 16<<10+1)), refusedBad},
		"over 16 KiB in long names":               {r.lock.Roster(r.passkey, 5, machines(long...)...), refusedBad},
		"a Change":                                {r.lock.Next(r.passkey, locktest.Add(locktest.NewPasskey())), refusedBad},
	}
	for range 2 {
		for what, b := range bad {
			tk := locktest.Take(r.lock.Head())
			tk.Roster = unchecked(b.roster)
			if refused := r.brings(tk); refused != b.why {
				t.Errorf("%s: %q, want %q", what, refused, b.why)
			}
			r.holds(held, what)
		}
		r.open()
	}
	if refused := r.bring(r.lock.Roster(r.passkey, 5, machines(many[:128]...)...)); refused != "" {
		t.Errorf("128 machines: %q", refused)
	}
}

// unchecked writes a signed statement out whatever its size.
func unchecked(s lock.Signed) string {
	var b []byte
	for _, p := range [][]byte{s.Statement, s.Assertion.CredentialID, s.Assertion.AuthenticatorData, s.Assertion.ClientDataJSON, s.Assertion.Signature} {
		b = append(append(b, byte(len(p)>>8), byte(len(p))), p...)
	}
	return protocol.EncodeBase64URL(b)
}

// A stolen passkey signs the highest sequence there is. Its removal has to make room for the next roster,
// and nothing of the epoch before may come back.
func TestTheRosterGoesWithItsEpoch(t *testing.T) {
	for what, bend := range map[string]func(*lock.Trust){"a removal": locktest.Remove(1), "a new epoch alone": locktest.NewEpoch} {
		t.Run(what, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			was := *r.lock
			highest := was.Roster(r.other, 1<<32-1, machines("m_a", "m_thief")...)
			if refused := r.bring(highest); refused != "" {
				t.Fatalf("the highest sequence: %q", refused)
			}
			r.holds(highest, "the highest sequence")
			change := r.lock.Next(r.passkey, bend)
			ahead := *r.lock
			ahead.Adopt(change)
			one := ahead.Roster(r.passkey, 1, machines("m_a")...)
			if refused := r.bring(one); refused != refusedBad {
				t.Errorf("a roster before the Change that made its epoch: %q", refused)
			}
			r.holds(highest, "a roster before its Change")

			written := false
			r.g.afterWrite = func() {
				if _, raw := r.file(); bytes.Contains(raw, []byte(`"roster"`)) {
					t.Error("the Change is on disk and the roster of the epoch before still is")
				}
				written = true
			}
			r.lock.Adopt(change)
			r.take(r.lock, "", change)
			if !written {
				t.Fatal("nothing was written")
			}
			r.holdsNone("after the new epoch")
			for n, old := range []lock.Signed{highest, was.Roster(r.passkey, 5, machines("m_a", "m_thief")...)} {
				if refused := r.bring(old); refused != refusedBad {
					t.Errorf("roster %d of the epoch before: %q", n, refused)
				}
			}
			if refused := r.bring(one); refused != "" {
				t.Fatalf("roster 1 of the new epoch: %q", refused)
			}
			r.holds(one, "roster 1 of the new epoch")
		})
	}
}

func TestARosterComesWithItsChange(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	fork := *r.lock
	change := r.lock.Change(r.passkey, locktest.NewEpoch)
	one := r.lock.Roster(r.passkey, 1, machines("m_a")...)
	if refused := r.bring(one, change); refused != "" {
		t.Fatalf("both in one: %q", refused)
	}
	r.holds(one, "both in one")

	branch := fork.Change(r.passkey, locktest.NewEpoch)
	tk := locktest.Take(fork.Head(), branch)
	tk.Roster = locktest.Text(r.lock.Roster(r.passkey, 2, machines("m_a", "m_b")...))
	if refused := r.brings(tk); refused != "changes: "+refusedFork {
		t.Errorf("beside a Change of another branch: %q", refused)
	}
	r.holds(one, "beside a Change that was refused")

	next := r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	if refused := r.bring(r.lock.Roster(locktest.NewPasskey(), 2, machines("m_a")...), next); refused != refusedBad {
		t.Errorf("one that is not good, beside a Change that is: %q", refused)
	}
	if r.inspect().Head != r.lock.Head() {
		t.Error("the Change was not taken with it")
	}
	r.holds(one, "beside a Change that was taken")
}

func TestOnlyAMachineUnderItsLockTakesARoster(t *testing.T) {
	refused := func(r *rig, what string) {
		r.t.Helper()
		if got := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); got == "" {
			r.t.Errorf("%s: taken", what)
		}
		if raw, err := os.ReadFile(filepath.Join(r.dir.Path(), File)); err == nil && bytes.Contains(raw, []byte(`"roster"`)) {
			r.t.Errorf("%s: written down", what)
		}
	}
	t.Run("never on", func(t *testing.T) {
		r := newRig(t)
		r.lock = r.newLock()
		refused(r, "a machine that never had a lock")
		if _, err := os.Stat(filepath.Join(r.dir.Path(), File)); !errors.Is(err, os.ErrNotExist) {
			t.Errorf("it got a file: %v", err)
		}
	})
	t.Run("joining", func(t *testing.T) {
		r := newRig(t)
		l := r.newLock()
		first := l.Head()
		l.Change(r.passkey, locktest.NewEpoch)
		r.join(l)
		refused(r, "one that has no chain yet")
		tk := l.JoinTake(first)
		tk.Roster = locktest.Text(l.Roster(r.passkey, 1, machines("m_a")...))
		if got := r.brings(tk); got != "changes: "+refusedGap {
			t.Errorf("with a part of the chain: %q", got)
		}
		r.waits("with a roster and a part of the chain")
		one := l.Roster(r.passkey, 1, machines("m_a")...)
		tk = l.JoinTake(l.Head(), l.Changes...)
		tk.Roster = locktest.Text(one)
		if got := r.brings(tk); got != "" {
			t.Errorf("with the whole chain: %q", got)
		}
		r.holds(one, "joined")
	})
	t.Run("unreadable", func(t *testing.T) {
		r := newRig(t)
		r.turnOn()
		if err := r.dir.WriteFile(File, []byte("{}")); err != nil {
			t.Fatal(err)
		}
		if got := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); got != "changes: "+string(Unreadable) {
			t.Errorf("%q", got)
		}
		if rep := r.rosterReport(1, wire.RosterPlace{}); rep.State != string(Unreadable) || rep.RosterSeq != nil {
			t.Errorf("it says that it holds none: %+v", rep)
		}
	})
	for what, off := range map[string]func(*rig){
		"turned off": func(r *rig) { r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff)) },
		"lem lock off": func(r *rig) {
			if err := Forget(r.dir); err != nil {
				r.t.Fatal(err)
			}
		},
	} {
		t.Run(what, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			if got := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); got != "" {
				t.Fatal(got)
			}
			if f, _ := r.file(); f.Schema != RosterSchema {
				t.Errorf("with a roster in format %d", f.Schema)
			}
			off(r)
			if !r.g.Off() {
				t.Fatal("Lock is on")
			}
			r.holdsNone(what)
			refused(r, what)
			if f, _ := r.file(); f.Schema != FileSchema {
				t.Errorf("without one in format %d", f.Schema)
			}
		})
	}
}

// The signer is out of the set, or the origin it signed at, with the epoch as it was: the roster counts for
// nothing, and no older one takes its place.
func TestARosterLapsesWithWhatItWasSignedUnder(t *testing.T) {
	const other = "https://lem.app.lem.test"
	origins := func(o ...string) func(*lock.Trust) { return func(t *lock.Trust) { t.Origins = o } }
	for what, bend := range map[string]func(r *rig) []lock.Signed{
		"the origin": func(r *rig) []lock.Signed {
			return []lock.Signed{r.lock.Change(r.passkey, origins(locktest.Origin))}
		},
		"the signer, over an epoch that came back": func(r *rig) []lock.Signed {
			epoch := r.lock.State.Trust().Epoch
			return []lock.Signed{r.lock.Change(r.passkey, locktest.Remove(1)), r.lock.Change(r.passkey, func(t *lock.Trust) { t.Epoch = epoch })}
		},
	} {
		t.Run(what, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			r.take(r.lock, "", r.lock.Change(r.passkey, origins(locktest.Origin, other)))
			four := r.other.SignAt(other, r.lock.Roster(r.other, 4, machines("m_a")...).Statement)
			if refused := r.bring(four); refused != "" {
				t.Fatal(refused)
			}
			r.take(r.lock, "", bend(r)...)
			for range 2 {
				if r.g.Problem() != nil || r.g.Off() {
					t.Fatalf("the lock: %v", r.g.Problem())
				}
				if st := r.inspect(); st.Roster == nil || st.Roster.Lapsed == nil || st.Roster.Seq != 4 {
					t.Errorf("at the machine %+v", st.Roster)
				}
				if got := r.g.InNetwork(); got != nil {
					t.Errorf("in the network %+v", got)
				}
				if rep := r.rosterReport(1, wire.RosterPlace{}); rep.RosterSeq == nil || *rep.RosterSeq != 4 {
					t.Errorf("reported %+v", rep)
				}
				r.open()
			}
			if what == "the origin" {
				r.take(r.lock, "", r.lock.Change(r.passkey, origins(locktest.Origin, other)))
				r.holds(four, "at the origin again")
			}
			if refused := r.bring(r.lock.Roster(r.passkey, 3, machines("m_a", "m_b")...)); refused != refusedBad {
				t.Errorf("an older one: %q", refused)
			}
			if refused := r.bring(r.lock.Roster(r.passkey, 4, machines("m_a", "m_b")...)); refused != refusedFork {
				t.Errorf("another with its number: %q", refused)
			}
			if what != "the origin" {
				if refused := r.bring(locktest.NewPasskey().Sign(four.Statement)); refused != refusedBad {
					t.Errorf("the same list, signed by a stranger: %q", refused)
				}
				if got := r.g.InNetwork(); got != nil {
					t.Errorf("signed by a stranger it names %+v", got)
				}
			}
			again := r.passkey.Sign(four.Statement)
			if what == "the origin" {
				r.take(r.lock, "", r.lock.Change(r.passkey, origins(locktest.Origin)))
			}
			if refused := r.bring(again); refused != "" {
				t.Errorf("the same list, signed again: %q", refused)
			}
			r.holds(again, "signed again")
			five := r.lock.Roster(r.passkey, 5, machines("m_a")...)
			if refused := r.bring(five); refused != "" {
				t.Errorf("the next: %q", refused)
			}
			r.holds(five, "the next")
		})
	}
}

func TestARosterThatCouldNotBeWritten(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	one := r.lock.Roster(r.passkey, 1, machines("m_a")...)
	if refused := r.bring(one); refused != "" {
		t.Fatal(refused)
	}
	full := filepath.Join(r.dir.Path(), File+".tmp")
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	two := r.lock.Roster(r.passkey, 2, machines("m_a", "m_b")...)
	if refused := r.bring(two); refused != string(Unwritable) {
		t.Errorf("with a full disk: %q", refused)
	}
	r.holds(one, "with a full disk")
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	if refused := r.bring(two); refused != "" {
		t.Errorf("once it is not: %q", refused)
	}
	r.holds(two, "once it is not")
}

// Nobody whose network has no list sees a difference, and a page of today none at all: it refuses a report
// with a member it does not know.
func TestWithoutARosterAllIsAsBefore(t *testing.T) {
	r := newRig(t)
	asked := func(state string) {
		t.Helper()
		if rep := r.rosterReport(1, wire.RosterPlace{}); rep.State != state || rep.RosterSeq == nil || *rep.RosterSeq != 0 || rep.RosterHead != "" || rep.Roster != "" {
			t.Errorf("a browser that asks is told %+v", rep)
		}
		for _, names := range []bool{false, true} {
			if b, err := r.g.Report(0, "", []wire.LockShare{}, names, &MachineAccess{}, RosterAnswer{}); err != nil || bytes.Contains(b, []byte("roster")) {
				t.Errorf("one that does not is told %s %v", b, err)
			}
		}
	}
	asked("off")
	r.turnOn()
	asked("on")
	plain, raw := r.file()
	r.name(namesKey, 0, "Mac")
	named, rawNamed := r.file()
	if plain.Schema != FileSchema || named.Schema != NamesSchema || bytes.Contains(raw, []byte("roster")) || bytes.Contains(rawNamed, []byte("roster")) {
		t.Errorf("formats %d and %d: %s", plain.Schema, named.Schema, rawNamed)
	}
	r.mustEnterAt(*r.lock)
	r.open()
	r.mustEnterAt(*r.lock)

	if refused := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); refused != "" {
		t.Fatal(refused)
	}
	if b, err := r.g.Report(0, "", []wire.LockShare{}, true, &MachineAccess{}, RosterAnswer{}); err != nil || bytes.Contains(b, []byte("roster")) {
		t.Errorf("with a roster, a browser that does not ask is told %s %v", b, err)
	}
	r.take(r.lock, "", r.lock.Change(r.passkey, locktest.NewEpoch))
	if f, _ := r.file(); f.Schema != NamesSchema {
		t.Errorf("once it is gone the file stays in format %d", f.Schema)
	}
}

func TestTheReportCarriesTheRosterInItsLastPart(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	many := make([]string, lock.MaxRosterMachines)
	for i := range many {
		many[i] = fmt.Sprintf("m_%03d%s", i, strings.Repeat("a", 70))
	}
	big := r.lock.Roster(r.passkey, 1, machines(many...)...)
	if refused := r.bring(big); refused != "" {
		t.Fatal(refused)
	}
	for !r.rosterReport(0, wire.RosterPlace{}).More {
		r.take(r.lock, "", r.lock.Change(r.passkey, func(*lock.Trust) {}))
	}
	part := r.rosterReport(0, wire.RosterPlace{})
	if part.Roster != "" || part.Shares != nil || *part.RosterSeq != 1 {
		t.Errorf("a part with more after it: number %d, roster %t, shares %v", *part.RosterSeq, part.Roster != "", part.Shares)
	}
	if last := r.rosterReport(1+uint32(len(part.Changes)), wire.RosterPlace{}); last.More || last.Roster != locktest.Text(big) || last.Shares == nil {
		t.Errorf("the last part: more %t, roster %t", last.More, last.Roster != "")
	}
	head := rosterHead(t, big)
	if rep := r.rosterReport(1, wire.RosterPlace{Seq: 1, Head: head}); rep.Roster != "" || rep.RosterHead != head {
		t.Errorf("a browser that holds it is sent it again: %t", rep.Roster != "")
	}
	if rep := r.rosterReport(1, wire.RosterPlace{Seq: 1, Head: protocol.EncodeBase64URL(make([]byte, 32))}); rep.Roster != locktest.Text(big) && !rep.More {
		t.Error("a browser that holds another with its number is not sent it")
	}
}

// Here the chain alone is longer than a part.
func TestNoPartOfALongChainCarriesTheRoster(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	one := r.lock.Roster(r.passkey, 1, machines("m_a")...)
	if refused := r.bring(one); refused != "" {
		t.Fatal(refused)
	}
	held := wire.RosterPlace{Seq: 1, Head: rosterHead(t, one)}
	for !r.rosterReport(0, held).More {
		r.take(r.lock, "", r.lock.Change(r.passkey, func(*lock.Trust) {}))
	}
	if part := r.rosterReport(0, wire.RosterPlace{}); !part.More || part.Roster != "" || part.RosterSeq == nil || *part.RosterSeq != 1 {
		t.Errorf("a part with more after it: more %t, roster %t", part.More, part.Roster != "")
	}
}

// Its sequence would be forgotten, and an older one taken.
func TestARosterThatCannotBeReadIsNotNone(t *testing.T) {
	for what, bad := range map[string]func(*rig) string{
		"no signed statement": func(*rig) string { return "AAAA" },
		"a signed statement that is no roster": func(r *rig) string {
			return locktest.Text(r.passkey.Sign([]byte("lem-net-roster-v2")))
		},
	} {
		t.Run(what, func(t *testing.T) {
			r := newRig(t)
			r.turnOn()
			c := r.g.content
			c.Roster = bad(r)
			if err := write(r.dir, c); err != nil {
				t.Fatal(err)
			}
			r.open()
			if CodeOf(r.g.Problem()) != Unreadable || r.g.InNetwork() != nil {
				t.Errorf("the lock: %v", r.g.Problem())
			}
			if _, err := r.enter(r.browser); err == nil {
				t.Error("a browser came in")
			}
			if refused := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); refused != "changes: "+string(Unreadable) {
				t.Errorf("another in its place: %q", refused)
			}
		})
	}
}

// The plaintext is sealed, so nothing before the gate judges its members by the session's version.
func TestATakeIsReadAtTheVersionOfItsSession(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	take := locktest.Take(r.lock.Head())
	sealed := func() []byte {
		b, err := json.Marshal(take)
		if err != nil {
			t.Fatal(err)
		}
		s, err := protocol.SealLockTake(r.g.box, r.g.key.PublicKey().Bytes(), b)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	if _, err := r.g.OpenTake(sealed(), wire.VersionLock); err != nil {
		t.Errorf("one with no roster, at the first version with Lock: %v", err)
	}
	take.Roster = locktest.Text(r.lock.Roster(r.passkey, 1, machines("m_a")...))
	if _, err := r.g.OpenTake(sealed(), wire.VersionMachines-1); err == nil {
		t.Error("one with a roster was read below its version")
	}
	if got, err := r.g.OpenTake(sealed(), wire.VersionMachines); err != nil || got.Roster != take.Roster {
		t.Errorf("at its version: %v", err)
	}
}

// placeOf is a machine on r's lock with this roster.
func (r *rig) placeOf(s lock.Signed) wire.LockPlace {
	r.t.Helper()
	list, err := lock.DecodeRoster(s.Statement)
	if err != nil {
		r.t.Fatal(err)
	}
	at := placeIn(wire.LockOn, r.lock)
	at.Roster = &wire.RosterPlace{Seq: list.Seq, Head: rosterHead(r.t, s)}
	return at
}

// What the control plane is told is what it asks for and gives by. The signed report goes on telling the owner
// of one that lapsed.
func TestARosterThatLapsedIsSaidToTheCopyAsNone(t *testing.T) {
	const other = "https://lem.app.lem.test"
	origins := func(o ...string) func(*lock.Trust) { return func(t *lock.Trust) { t.Origins = o } }
	r := newRig(t)
	r.turnOn()
	r.take(r.lock, "", r.lock.Change(r.passkey, origins(locktest.Origin, other)))
	four := r.other.SignAt(other, r.lock.Roster(r.other, 4, machines("m_a")...).Statement)
	if refused := r.bring(four); refused != "" {
		t.Fatal(refused)
	}
	r.at("with one", r.placeOf(four))
	r.take(r.lock, "", r.lock.Change(r.passkey, origins(locktest.Origin)))
	r.at("lapsed", placeIn(wire.LockOn, r.lock))
	if rep := r.rosterReport(1, wire.RosterPlace{}); rep.RosterSeq == nil || *rep.RosterSeq != 4 {
		t.Errorf("reported %+v", rep)
	}
	ask := &wire.LockAsk{LockID: text(r.lock.ID), Roster: &wire.RosterPlace{}}
	if m := r.g.RosterAfter(ask); m != nil {
		t.Errorf("one that lapsed was handed over: %+v", m)
	}
	again := r.passkey.Sign(four.Statement)
	if refused := r.g.TakeRoster(locktest.Text(again)); refused != "" {
		t.Fatal(refused)
	}
	r.at("signed again", r.placeOf(four))
	if m := r.g.RosterAfter(ask); m == nil || m.Roster != locktest.Text(again) {
		t.Errorf("signed again it was not handed over: %+v", m)
	}
}

func TestOnlyARosterThisMachineTookIsHandedOver(t *testing.T) {
	r := newRig(t)
	ask := func(id [32]byte, held *wire.RosterPlace) *wire.LockRoster {
		return r.g.RosterAfter(&wire.LockAsk{LockID: text(id), Roster: held})
	}
	none := &wire.RosterPlace{}
	r.turnOn()
	if refused := r.bring(r.lock.Roster(locktest.NewPasskey(), 3, machines("m_x")...)); refused != refusedBad {
		t.Fatal(refused)
	}
	if m := ask(r.lock.ID, none); m != nil {
		t.Errorf("one it refused was handed over: %+v", m)
	}
	two := r.lock.Roster(r.passkey, 2, machines("m_a")...)
	if refused := r.bring(two); refused != "" {
		t.Fatal(refused)
	}
	if m := ask(r.lock.ID, none); m == nil || m.Roster != locktest.Text(two) {
		t.Fatalf("to a copy that has none: %+v", m)
	}
	if m := ask(r.lock.ID, &wire.RosterPlace{Seq: 1, Head: rosterHead(t, two)}); m == nil {
		t.Error("to a copy that has an older one: nothing")
	}
	for what, m := range map[string]*wire.LockRoster{
		"that does not know of any": ask(r.lock.ID, nil),
		"of another lock":           ask([32]byte{1}, none),
		"that has it":               ask(r.lock.ID, &wire.RosterPlace{Seq: 2, Head: rosterHead(t, two)}),
		"that has a later one":      ask(r.lock.ID, &wire.RosterPlace{Seq: 3, Head: rosterHead(t, two)}),
	} {
		if m != nil {
			t.Errorf("to a control plane %s: %+v", what, m)
		}
	}
	id := r.lock.ID
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	if m := ask(id, none); m != nil {
		t.Errorf("with Lock off: %+v", m)
	}
}

// The list in memory is no list while the file behind it is not known.
func TestNobodyIsInTheNetworkWhileTheLockCannotBeRead(t *testing.T) {
	for _, locked := range []bool{false, true} {
		t.Run(fmt.Sprintf("lock %v", locked), func(t *testing.T) {
			r := newRig(t)
			ms := machines("m_a", "m_b")
			r.turnOn()
			if locked {
				if refused := r.bring(r.lock.Roster(r.passkey, 1, ms...)); refused != "" {
					t.Fatal(refused)
				}
			} else {
				// Only a machine that had a lock has a file that can fail to be read.
				r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
				if !r.g.TakeNetwork(ms) {
					t.Fatal("the control plane's list was not taken")
				}
			}
			known := func(what string) {
				t.Helper()
				if got := r.g.InNetwork(); !slices.Equal(got, ms) {
					t.Errorf("%s: %+v", what, got)
				}
			}
			known("before")
			t.Cleanup(func() { unread = nil })
			unread, r.g.again = func() error { return syscall.EMFILE }, true
			if got := r.g.InNetwork(); got != nil {
				t.Errorf("while the disk fails: %+v", got)
			}
			unread = nil
			known("once it does not")
		})
	}
}

// With Lock off the control plane says who may do what as it is, and nowhere else.
func TestTheHostsListCountsOnlyWhileLockIsOff(t *testing.T) {
	theirs := machines("m_a", "m_liar")
	counts := func(r *rig, what string) {
		r.t.Helper()
		if !r.g.TakeNetwork(theirs) || !slices.Equal(r.g.InNetwork(), theirs) {
			r.t.Fatalf("%s: in the network %+v", what, r.g.InNetwork())
		}
	}
	ignored := func(r *rig, what string) {
		r.t.Helper()
		if r.g.TakeNetwork(theirs) || r.g.InNetwork() != nil {
			r.t.Errorf("%s: in the network %+v", what, r.g.InNetwork())
		}
	}
	t.Run("turned on", func(t *testing.T) {
		r := newRig(t)
		if r.g.InNetwork() != nil {
			t.Error("a machine that was told nothing knows somebody")
		}
		counts(r, "never on")
		r.turnOn()
		if got := r.g.InNetwork(); got != nil {
			t.Errorf("the moment Lock is on: %+v", got)
		}
		ignored(r, "on")
		if refused := r.bring(r.lock.Roster(r.passkey, 1, machines("m_a")...)); refused != "" {
			t.Fatal(refused)
		}
		if r.g.TakeNetwork(theirs) || !slices.Equal(r.g.InNetwork(), machines("m_a")) {
			t.Errorf("beside a signed one: %+v", r.g.InNetwork())
		}
		r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff))
		if got := r.g.InNetwork(); got != nil {
			t.Errorf("a list from before Lock was on, once it is off: %+v", got)
		}
		counts(r, "off again")
	})
	t.Run("joining", func(t *testing.T) {
		r := newRig(t)
		r.join(r.newLock())
		ignored(r, "joining")
	})
	t.Run("unreadable", func(t *testing.T) {
		r := newRig(t)
		counts(r, "before it")
		if err := r.dir.WriteFile(File, []byte("{")); err != nil {
			t.Fatal(err)
		}
		ignored(r, "unreadable")
	})
}
