// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"bytes"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/x509"
	"encoding/json"
	"errors"
	"fmt"
	"math/big"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (r *rig) report(from uint32, shares ...string) (rep wire.LockReport) {
	r.t.Helper()
	held := []wire.LockShare{}
	for _, id := range shares {
		held = append(held, wire.LockShare{ID: id, Resource: "trm_01J00000000000000000000001", Grantee: "u_guest", Role: "terminal.viewer", NotAfter: 1})
	}
	b, err := r.g.Report(from, "", held)
	if err != nil || json.Unmarshal(b, &rep) != nil {
		r.t.Fatalf("report: %s %v", b, err)
	}
	return rep
}

func endedIn(rep wire.LockReport) (ids []string) {
	for _, s := range rep.Shares {
		if s.Ended {
			ids = append(ids, s.ID)
		}
	}
	return ids
}

func (r *rig) join(l *locktest.Lock) {
	r.t.Helper()
	if err := Join(r.dir, l.ID, l.Head()); err != nil {
		r.t.Fatal(err)
	}
	r.lock = l
	r.open()
}

// Nobody comes in, whatever they show.
func (r *rig) waits(what string) {
	r.t.Helper()
	if r.g.Off() {
		r.t.Fatalf("%s: read as no lock", what)
	}
	for _, shown := range []string{"", "AA", r.connection(r.browser)} {
		_, err := r.g.Connection(conn(), "", shown)
		r.want(err, MachineBehind, what+": a connection")
	}
	if _, err := r.g.Connection(conn(), share, ""); err == nil {
		r.t.Errorf("%s: a guest came in", what)
	}
	o := r.opened("k")
	r.want(r.g.Operation(o, r.operation(r.browser, o)), MachineBehind, what+": an operation")
	r.want(r.g.SecretRequest([32]byte{}, ""), MachineBehind, what+": the secret")
	r.want(r.g.Holds(Admission{}), MachineBehind, what+": a session")
	if _, err := r.g.Use("k", o.NotAfter); err == nil {
		r.t.Errorf("%s: an operation may run", what)
	}
	if err := r.g.Shared(share, 1<<50, r.g.epoch); err == nil {
		r.t.Errorf("%s: a share was taken", what)
	}
	if rep := r.report(0); rep.State != "joining" {
		r.t.Errorf("%s: reported %+v", what, rep)
	}
	if st, err := Inspect(r.dir, account); err != nil || !st.On || !st.Joining {
		r.t.Errorf("%s: lem lock status has %+v %v", what, st, err)
	}
}

// A machine added while Lock is on lets nobody in until it has the chain up to the head it was
// added with. The control plane brings the chain and may stop short, before a passkey was removed.
func TestJoining(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	stolen := locktest.NewBrowser()
	l.Grant(r.other, stolen, r.now, time.Hour)
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	at1 := *l
	l.Change(r.passkey, locktest.Remove(1))
	r.join(l)
	r.waits("at first")

	if got := r.g.Take(locktest.Take(l.Head(), l.Changes...)); got != refusedGap {
		t.Errorf("Changes with no First: %q", got)
	}
	theirs := locktest.New(account, locktest.NewPasskey(), locktest.NewBrowser(), r.now, time.Hour)
	if got := r.g.Take(theirs.JoinTake(theirs.Head())); got != refusedBad {
		t.Errorf("another lock's chain: %q", got)
	}
	r.waits("after another lock's chain")

	if got := r.g.Take(l.JoinTake(at1.Head(), l.Changes[0])); got != refusedGap {
		t.Fatalf("the first part: %q", got)
	}
	r.waits("on a chain cut short")
	if _, err := r.enter(stolen); err == nil {
		t.Error("a removed passkey's browser came in on a chain cut short")
	}
	r.open()
	r.waits("on a chain cut short, after a restart")
	r.take(l, refusedGap, l.Changes[1])
	r.waits("on the end of a chain with no beginning")

	if got := r.g.Take(l.JoinTake(at1.Head(), l.Changes[0])); got != refusedGap {
		t.Fatalf("the first part again: %q", got)
	}
	r.take(l, "", l.Changes[1])
	_, err := r.enter(r.browser)
	r.want(err, PassRequired, "a pass from before the removal")
	l.Grant(r.passkey, r.browser, r.now, time.Hour)
	r.mustEnter(r.browser)
	if _, err := r.enter(stolen); err == nil {
		t.Error("a removed passkey's browser came in")
	}
	if rep := r.report(0); rep.State != "on" || rep.Seq != 3 {
		t.Errorf("joined: %+v", rep)
	}
	r.open()
	r.mustEnter(r.browser)
}

func TestJoiningAtOnce(t *testing.T) {
	r := newRig(t)
	// Turned off here before by a person at the machine, and brought back by the owner's browser.
	r.turnOn()
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	l := r.lock
	r.join(l)
	if got := r.g.Take(l.JoinTake(l.Head())); got != "" {
		t.Fatalf("a chain with no Change: %q", got)
	}
	r.mustEnter(r.browser)

	r = newRig(t)
	l = locktest.New("u_other", r.passkey, r.browser, r.now, time.Hour)
	r.join(l)
	if got := r.g.Take(l.JoinTake(l.Head())); got != refusedBad {
		t.Errorf("another account's lock: %q", got)
	}
	r.waits("another account's lock")
	if err := Forget(r.dir); err != nil || !r.g.Off() {
		t.Errorf("lem lock off of a machine that waits: %v, off %v", err, r.g.Off())
	}
}

func (r *rig) guest() error {
	_, err := r.g.Connection(conn(), share, "")
	return err
}

func (r *rig) shared() {
	r.t.Helper()
	if err := r.g.Shared(share, r.now.Add(time.Hour).UnixMilli(), r.g.epoch); err != nil {
		r.t.Fatal(err)
	}
}

func TestSharesBelongToTheLockAndItsEpoch(t *testing.T) {
	r := newRig(t)
	r.shared()
	if _, err := os.Stat(filepath.Join(r.dir.Path(), File)); !os.IsNotExist(err) {
		t.Fatal("a share wrote a file of Lock's with Lock never on")
	}
	before, err := r.g.Connection(conn(), share, "")
	if err != nil {
		t.Fatal(err)
	}
	ended := func(what string, a Admission) {
		t.Helper()
		if r.g.Holds(a) == nil {
			t.Errorf("%s: a guest's session goes on", what)
		}
		if err := r.guest(); err == nil || CodeOf(err) != "" {
			t.Errorf("%s: a guest comes in: %v", what, err)
		}
		if got := endedIn(r.report(200, share)); len(got) != 1 || got[0] != share {
			t.Errorf("%s: the owner is told of %v", what, got)
		}
	}
	old := r.g.epoch
	r.turnOn()
	ended("Lock turned on", before)
	if err := r.g.Shared(share, 1<<50, old); err == nil || r.guest() == nil {
		t.Error("a share asked for before Lock was on counts after")
	}

	good := func(what string) Admission {
		t.Helper()
		r.shared()
		r.open()
		a, err := r.g.Connection(conn(), share, "")
		if err != nil || r.g.Holds(a) != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if rep := r.report(200, share); len(rep.Shares) != 1 || len(endedIn(rep)) != 0 {
			t.Errorf("%s: %+v", what, rep.Shares)
		}
		return a
	}
	a := good("a proven share")
	if r.g.Holds(before) == nil {
		t.Error("a session from before Lock was on came back with the share")
	}
	if _, err := r.g.Connection(conn(), "shr_01J00000000000000000000002", ""); err == nil {
		t.Error("a guest on a share the owner did not prove")
	}
	r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.take(r.lock, "", r.lock.Changes[0])
	if err := r.g.Holds(a); err != nil || r.guest() != nil {
		t.Errorf("a passkey added ended a share: %v", err)
	}
	for i, bend := range []func(*lock.Trust){locktest.Remove(1), locktest.NewEpoch} {
		r.lock.Change(r.passkey, bend)
		r.take(r.lock, "", r.lock.Changes[i+1])
		ended("after a removal or a new epoch", a)
		again := good("proven again")
		if r.g.Holds(a) == nil {
			t.Error("a session from before came back with the share")
		}
		a = again
	}

	// Another key under the ID of a passkey is a removal of that passkey.
	r.lock.Change(r.passkey, func(p *lock.Trust) {
		locktest.NewEpoch(p)
		id := p.Passkeys[1].CredentialID
		p.Passkeys[1] = locktest.NewPasskey().Entry()
		p.Passkeys[1].CredentialID = id
	})
	r.take(r.lock, "", r.lock.Changes[3])
	ended("after another key took a passkey's ID", a)
	a = good("and once more")

	// The secret changes for reasons of its own, which are none of a share's.
	if err := os.Remove(filepath.Join(r.dir.Path(), usedFile)); err != nil {
		t.Fatal(err)
	}
	was := r.g.epoch
	r.open()
	if r.g.epoch == was || r.g.Holds(a) != nil || r.guest() != nil {
		t.Errorf("a new secret, epoch %d after %d, ended a share", r.g.epoch, was)
	}
	full := filepath.Join(r.dir.Path(), markerFile+".tmp")
	if err := errors.Join(os.Mkdir(full, 0o700), os.Remove(filepath.Join(r.dir.Path(), markerFile))); err != nil {
		t.Fatal(err)
	}
	r.open()
	if r.g.Holds(a) == nil || r.guest() == nil {
		t.Error("a guest on a machine that cannot write its lock")
	}
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}

	// Off ends nothing, and brings nothing back.
	off := r.lock.Change(r.passkey, locktest.TurnOff)
	r.take(r.lock, "", off)
	if !r.g.Off() || r.guest() != nil || r.g.Holds(a) != nil {
		t.Error("Lock off ended a share")
	}
	if _, err := r.g.Connection(conn(), "shr_01J00000000000000000000002", ""); err == nil {
		t.Error("Lock off brought back a share it had ended")
	}
	if err := Forget(r.dir); err != nil || r.guest() != nil {
		t.Errorf("lem lock off ended a share: %v", err)
	}
	r.shared()
	r.now = r.now.Add(48 * time.Hour)
	if err := r.g.Shared("shr_01J00000000000000000000003", r.now.Add(time.Hour).UnixMilli(), r.g.epoch); err != nil || r.guest() == nil {
		t.Errorf("a share long over is still kept: %v", err)
	}
	if err := r.dir.WriteFile(File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	if r.guest() == nil || r.g.Holds(a) == nil {
		t.Error("a guest on a machine that cannot read its lock")
	}
}

func identity() lock.MachineIdentity { return lock.MachineIdentity{Machine: here, Key: machineKey} }

func TestEndorsement(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	put := func(e []byte, refused, what string) {
		t.Helper()
		take := locktest.Take(r.lock.Head())
		take.Endorsement = protocol.EncodeBase64URL(e)
		if got := r.g.Take(take); got != refused {
			t.Errorf("%s: refused %q, want %q", what, got, refused)
		}
	}
	id := identity()
	other := id
	other.Key = [32]byte(ed25519.NewKeyFromSeed(append(make([]byte, 31), 1)).Public().(ed25519.PublicKey))
	put(r.lock.Endorse(r.browser, other), refusedEndorsement, "another key's")
	thief := locktest.NewBrowser()
	thief.Pass = r.browser.Pass
	put(r.lock.Endorse(thief, id), refusedEndorsement, "by somebody without the pass's key")
	if rep := r.report(0); rep.Endorsement != "" {
		t.Fatal("one that was refused is shown")
	}
	b := locktest.NewBrowser()
	r.lock.Grant(r.passkey, b, r.now, time.Hour)
	short := r.lock.Endorse(b, id)
	put(short, "", "one for an hour")
	first := r.lock.Endorse(r.browser, id)
	put(first, "", "one that holds longer")
	put(short, "", "the control plane brings the first back")
	r.open()
	if got := r.report(1).Endorsement; got != protocol.EncodeBase64URL(first) {
		t.Fatal("an older one that ends sooner took the place of the one it had")
	}
	r.now = r.now.Add(2 * time.Hour)
	put(short, refusedEndorsement, "one that is over, again")
	r.now = r.now.Add(30 * 24 * time.Hour)
	if r.report(1).Endorsement != "" {
		t.Error("one that is over is shown")
	}
	r.lock.Grant(r.passkey, r.browser, r.now, time.Hour)
	first = r.lock.Endorse(r.browser, id)
	put(first, "", "one after it")

	// Changes that come with a bad one count all the same.
	c := r.lock.Change(r.passkey, locktest.NewEpoch)
	take := locktest.Take(r.lock.Head(), c)
	take.Endorsement = protocol.EncodeBase64URL(first)
	if got := r.g.Take(take); got != refusedEndorsement || r.g.built.head() != r.lock.Head() {
		t.Errorf("an older epoch's beside a Change: %q", got)
	}
}

// What does not fit the last part comes in one more.
func TestTheReportsLastPart(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	take := locktest.Take(r.lock.Head())
	take.Endorsement = protocol.EncodeBase64URL(r.lock.Endorse(r.browser, identity()))
	if got := r.g.Take(take); got != "" {
		t.Fatal(got)
	}
	if rep := r.report(0); rep.More || rep.Endorsement == "" {
		t.Errorf("one part is enough: %+v", rep)
	}
	for !r.report(0).More {
		r.take(r.lock, "", r.lock.Change(r.passkey, func(*lock.Trust) {}))
	}
	rep := r.report(0, share)
	if rep.Endorsement != "" || rep.Shares != nil {
		t.Errorf("more to come, and the last part's members are in this one")
	}
	if rep = r.report(1+uint32(len(rep.Changes)), share); rep.More || rep.Endorsement == "" || len(endedIn(rep)) != 1 {
		t.Errorf("the last part: %d changes, more %v, %v", len(rep.Changes), rep.More, rep.Shares)
	}
}

// As many as a machine keeps, with user IDs as long as told.
func manyShares(grantee int) []wire.LockShare {
	out := []wire.LockShare{}
	for i := range 256 {
		out = append(out, wire.LockShare{ID: fmt.Sprintf("shr_01J00000000000000000000%03d", i), Resource: "app_01J00000000000000000000001",
			Grantee: strings.Repeat("u", grantee), Role: "terminal.viewer", NotAfter: 1795800070123, Held: "listener_changed"})
	}
	return out
}

// everything reads the lock as a browser does: from the last it got, for as long as there is more.
func (r *rig) everything(shares []wire.LockShare) wire.LockReport {
	r.t.Helper()
	from := uint32(0)
	for range 2000 {
		var rep wire.LockReport
		b, err := r.g.Report(from, "", shares)
		if err != nil || json.Unmarshal(b, &rep) != nil {
			r.t.Fatalf("report: %v", err)
		}
		if len(b) > maxReport {
			r.t.Fatalf("a part of %d bytes", len(b))
		}
		if !rep.More {
			return rep
		}
		from = max(from, 1) + uint32(len(rep.Changes))
	}
	r.t.Fatal("the report has no end")
	return wire.LockReport{}
}

// A pass signed with a Change carries all of that Change, and an endorsement all of the pass.
func (r *rig) largeEndorsement() string {
	r.t.Helper()
	change := r.lock.NextWithPass(r.passkey, r.browser, r.now, 30*24*time.Hour, func(t *lock.Trust) {
		t.Passkeys = t.Passkeys[:1]
		locktest.NewEpoch(t)
		for i := range 7 {
			label := strings.Repeat(string(rune('a'+i)), 60)
			t.Origins = append(t.Origins, "https://"+strings.Repeat(label+".", 3)+locktest.RPID)
			n := new(big.Int).SetBit(big.NewInt(int64(2*i+1)), 4095, 1)
			key, err := x509.MarshalPKIXPublicKey(&rsa.PublicKey{N: n, E: 65537})
			if err != nil {
				r.t.Fatal(err)
			}
			t.Passkeys = append(t.Passkeys, lock.Passkey{CredentialID: bytes.Repeat([]byte{byte(i + 1)}, 1023), Algorithm: -257, PublicKey: key})
		}
	})
	r.lock.Adopt(change)
	take := locktest.Take(r.lock.Head(), change)
	take.Endorsement = protocol.EncodeBase64URL(r.lock.Endorse(r.browser, identity()))
	if got := r.g.Take(take); got != "" {
		r.t.Fatalf("a large endorsement: %q", got)
	}
	return take.Endorsement
}

func TestTheReportCarriesEveryShare(t *testing.T) {
	r := newRig(t)
	if rep := r.everything(manyShares(28)); rep.State != "off" || len(rep.Shares) != 256 || rep.SharesCut || len(endedIn(rep)) != 0 {
		t.Errorf("with Lock never on: %d shares, cut %v, %d ended", len(rep.Shares), rep.SharesCut, len(endedIn(rep)))
	}
	r.turnOn()
	take := locktest.Take(r.lock.Head())
	take.Endorsement = protocol.EncodeBase64URL(r.lock.Endorse(r.browser, identity()))
	if got := r.g.Take(take); got != "" {
		t.Fatal(got)
	}
	rep := r.everything(manyShares(28))
	if len(rep.Shares) != 256 || rep.SharesCut || len(endedIn(rep)) != 256 || rep.Endorsement == "" {
		t.Errorf("with Lock on: %d shares, cut %v, %d ended", len(rep.Shares), rep.SharesCut, len(endedIn(rep)))
	}
	want := manyShares(28)[0]
	want.Ended = true
	if rep.Shares[0] != want {
		t.Errorf("%+v, want %+v", rep.Shares[0], want)
	}
	if rep := r.everything([]wire.LockShare{}); rep.Shares == nil {
		t.Error("no shares reads as shares it could not read")
	}
	if rep := r.everything(nil); rep.Shares != nil {
		t.Error("shares it could not read read as none")
	}
	if err := r.dir.WriteFile(File, []byte("{")); err != nil {
		t.Fatal(err)
	}
	if rep := r.everything(manyShares(28)); rep.State != "unreadable" || len(endedIn(rep)) != 256 {
		t.Errorf("a machine that lets nobody in: %s, %d ended", rep.State, len(endedIn(rep)))
	}
}

// The end a report gives a share that lets somebody in is the one the gate goes by, whatever the list
// of shares has.
func TestTheReportGivesTheGatesEnd(t *testing.T) {
	r := newRig(t)
	listed := manyShares(28)[:2]
	if got := r.everything(listed).Shares; got[0] != listed[0] || got[1] != listed[1] {
		t.Errorf("with Lock never on: %+v", got)
	}
	r.turnOn()
	proven := r.now.Add(48 * time.Hour).UnixMilli()
	if err := r.g.Shared(listed[0].ID, proven, r.g.epoch); err != nil {
		t.Fatal(err)
	}
	got := r.everything(listed).Shares
	if got[0].NotAfter != proven || got[0].Ended {
		t.Errorf("proven until %d, and reported as %+v", proven, got[0])
	}
	if got[1].NotAfter != listed[1].NotAfter || !got[1].Ended {
		t.Errorf("one nobody proved: %+v", got[1])
	}
}

// Shorten only ever brings an end forward, and gives nobody a share.
func TestShorten(t *testing.T) {
	r := newRig(t)
	at := func(d time.Duration) int64 { return r.now.Add(d).UnixMilli() }
	shorten := func(end int64) {
		t.Helper()
		if err := r.g.Shorten(share, end); err != nil {
			t.Fatal(err)
		}
	}
	r.turnOn()
	shorten(at(time.Hour))
	if r.g.ShareGood(share) {
		t.Fatal("a share nobody proved was made")
	}
	if err := r.g.Shared(share, at(48*time.Hour), r.g.epoch); err != nil {
		t.Fatal(err)
	}
	shorten(at(72 * time.Hour))
	if s := r.report(1, share).Shares[0]; s.NotAfter != at(48*time.Hour) {
		t.Errorf("a later end was taken: %+v", s)
	}
	shorten(at(time.Hour))
	if s := r.report(1, share).Shares[0]; s.NotAfter != at(time.Hour) || s.Ended {
		t.Errorf("the earlier end was not: %+v", s)
	}
	r.open()
	r.now = r.now.Add(time.Hour)
	if r.g.ShareGood(share) {
		t.Error("after a restart its guest comes in past the earlier end")
	}
}

// What does not fit is left out and said to be, and whoever can come in is not among it.
func TestTheReportEndsAndCutsTheEndedSharesFirst(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	e := r.largeEndorsement()
	if len(e) < 18000 {
		t.Fatalf("an endorsement of %d characters proves nothing here", len(e))
	}
	shares := manyShares(255)
	last := shares[len(shares)-1].ID
	if err := r.g.Shared(last, r.now.Add(time.Hour).UnixMilli(), r.g.epoch); err != nil {
		t.Fatal(err)
	}
	rep := r.everything(shares)
	if rep.Endorsement != e {
		t.Error("the endorsement was left out")
	}
	if !rep.SharesCut || len(rep.Shares) == 0 || len(rep.Shares) >= 256 {
		t.Fatalf("%d shares, cut %v", len(rep.Shares), rep.SharesCut)
	}
	if first := rep.Shares[0]; first.ID != last || first.Ended {
		t.Errorf("the one share that lets somebody in is not first: %+v", first)
	}
}

// A tab comes in to its one resource on the pass above it, and ends with that.
func TestATab(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	b := locktest.NewBrowser()
	r.lock.Grant(r.other, b, r.now, time.Hour)
	p := conn()
	tab := r.lock.Delegate(b, identity(), p.Resource, p.Action)
	enter := func(tab *locktest.Tab, bend func(*lock.ConnectionProof)) (Admission, error) {
		signed := p
		if bend != nil {
			bend(&signed)
		}
		return r.g.Connection(p, "", r.seal(tab.Connection(signed)))
	}
	a, err := enter(tab, nil)
	if err != nil {
		t.Fatal(err)
	}
	if left, ends := r.g.Until(a); !ends || left != time.Hour {
		t.Errorf("a tab under an hour's pass has %v", left)
	}
	for what, bend := range map[string]func(*lock.ConnectionProof){
		"connection":          func(p *lock.ConnectionProof) { p.ConnectionID = "other" },
		"permit":              func(p *lock.ConnectionProof) { p.PermitHash[0]++ },
		"machine certificate": func(p *lock.ConnectionProof) { p.HostFingerprint[0]++ },
		"browser certificate": func(p *lock.ConnectionProof) { p.BrowserFingerprint[0]++ },
	} {
		_, err := enter(tab, bend)
		r.want(err, PassRequired, "a tab's proof for another "+what)
	}
	elsewhere := identity()
	elsewhere.Machine.MachineID = "m_other"
	thief := locktest.NewBrowser()
	thief.Pass = b.Pass
	for what, bad := range map[string]*locktest.Tab{
		"another resource":       r.lock.Delegate(b, identity(), "trm_2", p.Action),
		"another action":         r.lock.Delegate(b, identity(), p.Resource, "terminal.view"),
		"another machine":        r.lock.Delegate(b, elsewhere, p.Resource, p.Action),
		"a pass without its key": r.lock.Delegate(thief, identity(), p.Resource, p.Action),
	} {
		_, err := enter(bad, nil)
		r.want(err, PassRequired, "a tab delegated for "+what)
	}
	shown := r.seal(tab.Connection(p))
	r.want(r.g.Operation(r.opened("k"), shown), PassRequired, "a tab's operation")
	r.want(r.g.SecretRequest([32]byte{}, shown), PassRequired, "a tab that asks for the secret")

	r.now = r.now.Add(time.Hour)
	r.want(r.g.Holds(a), PassEnded, "a tab past the pass above it")
	r.lock.Grant(r.other, b, r.now, time.Hour)
	tab = r.lock.Delegate(b, identity(), p.Resource, p.Action)
	if a, err = enter(tab, nil); err != nil {
		t.Fatal(err)
	}
	r.lock.Change(r.passkey, locktest.Remove(1))
	r.take(r.lock, "", r.lock.Changes[0])
	r.want(r.g.Holds(a), PassRequired, "a tab of a removed passkey")
	_, err = enter(tab, nil)
	r.want(err, PassRequired, "a tab of a removed passkey, again")
}

// What was proven has the end that was proven, by this machine's clock and whatever the control plane
// says of the time.
func TestAProvenShareEndsOnThisClock(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.shared()
	a, err := r.g.Connection(conn(), share, "")
	if err != nil {
		t.Fatal(err)
	}
	if left, ends := r.g.Until(a); !ends || left != time.Hour {
		t.Errorf("a guest on an hour's share has %v left, %v", left, ends)
	}
	r.now = r.now.Add(time.Hour - time.Millisecond)
	if err := errors.Join(r.guest(), r.g.Holds(a)); err != nil {
		t.Errorf("before its end: %v", err)
	}
	r.now = r.now.Add(time.Millisecond)
	if r.guest() == nil || r.g.Holds(a) == nil {
		t.Error("a guest at the share's end")
	}
	r.now = r.now.Add(365 * 24 * time.Hour)
	r.open()
	if r.guest() == nil {
		t.Error("a guest a year later, after a restart")
	}
}

// Nothing ends a session once Lock is off, so there is nothing to look at again.
func TestNoNextLookWithLockOff(t *testing.T) {
	for what, off := range map[string]func(*rig){
		"a Change": func(r *rig) { r.take(r.lock, "", r.lock.Change(r.passkey, locktest.TurnOff)) },
		"lem lock off": func(r *rig) {
			if err := Forget(r.dir); err != nil {
				t.Fatal(err)
			}
		},
	} {
		r := newRig(t)
		r.turnOn()
		r.shared()
		guest, err := r.g.Connection(conn(), share, "")
		if err != nil {
			t.Fatal(err)
		}
		in := map[string]Admission{"the owner": r.mustEnter(r.browser), "a guest": guest}
		for who, a := range in {
			if left, ends := r.g.Until(a); !ends || left <= 0 {
				t.Errorf("%s, with Lock on: %v %v", who, left, ends)
			}
		}
		off(r)
		for who, a := range in {
			if err := r.g.Holds(a); err != nil {
				t.Errorf("%s: %s is out: %v", what, who, err)
			}
			if left, ends := r.g.Until(a); ends {
				t.Errorf("%s: %s is to be looked at again in %v", what, who, left)
			}
		}
	}
}

// Shares the control plane gave while Lock was off, on a machine that is then added with a lock.
func TestJoiningEndsSharesFromBefore(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.shared()
	if err := r.guest(); err != nil {
		t.Fatalf("a share with Lock off: %v", err)
	}
	l := r.newLock()
	r.join(l)
	if got := r.g.Take(l.JoinTake(l.Head())); got != "" {
		t.Fatal(got)
	}
	if r.guest() == nil {
		t.Error("a share from before the machine was added with a lock lets its guest in")
	}
}

// A tab names no head, so only the wait keeps it out where a chain was cut short before a removal.
func TestJoiningTakesNoTab(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	stolen := locktest.NewBrowser()
	l.Grant(r.other, stolen, r.now, time.Hour)
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	at1 := *l
	l.Change(r.passkey, locktest.Remove(1))
	r.join(l)
	if got := r.g.Take(l.JoinTake(at1.Head(), l.Changes[0])); got != refusedGap {
		t.Fatalf("the first part: %q", got)
	}
	p := conn()
	for who, b := range map[string]*locktest.Browser{"a removed passkey's browser": stolen, "the owner's": r.browser} {
		_, err := r.g.Connection(p, "", r.seal(at1.Delegate(b, identity(), p.Resource, p.Action).Connection(p)))
		r.want(err, MachineBehind, "a tab of "+who)
	}
}

func TestNoOtherLockStartsWhileJoining(t *testing.T) {
	r := newRig(t)
	r.join(r.newLock())
	if err := r.start(locktest.New(account, locktest.NewPasskey(), r.browser, r.now, time.Hour)); !errors.Is(err, ErrOn) {
		t.Errorf("another lock was started: %v", err)
	}
	if st, err := Inspect(r.dir, account); err != nil || !st.Joining {
		t.Errorf("it waits no longer: %+v %v", st, err)
	}
}

// The control plane has a true Change, made for another head, that turns this lock off.
func TestJoiningOnABranchThatEndsOff(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	branch := *l
	off := branch.Change(r.passkey, locktest.TurnOff)
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.join(l)
	if got := r.g.Take(branch.JoinTake(branch.Head(), off)); got != refusedGap {
		t.Fatalf("the branch: %q", got)
	}
	for range 2 {
		if r.g.Off() || r.guest() == nil {
			t.Error("a branch that ends off opened the machine")
		}
		_, err := r.g.Connection(conn(), "", "")
		r.want(err, MachineBehind, "a permit alone")
		r.open()
	}
}

// A browser on the other side of a split, with a true history of this lock, comes first.
func TestJoiningKeepsNoHistoryWithoutItsHead(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	other := *l
	theirs := other.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.join(l)
	file := func() []byte {
		b, err := r.dir.ReadFile(File, 1<<20)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	before, waiting := file(), fmt.Sprintf("%+v", r.report(0))
	for range 2 {
		if got := r.g.Take(other.JoinTake(other.Head(), theirs)); got != refusedGap {
			t.Errorf("a history without the head it waits for: %q", got)
		}
		r.waits("after the other side's history")
		if !bytes.Equal(before, file()) || fmt.Sprintf("%+v", r.report(0)) != waiting || r.g.Status().Trust != nil {
			t.Error("a history that was refused changed something")
		}
	}
	// The next one starts over, and may be longer than the head it was added with.
	after := *l
	last := after.Change(r.passkey, locktest.NewEpoch)
	if got := r.g.Take(after.JoinTake(after.Head(), l.Changes[0], last)); got != "" {
		t.Fatalf("the history it waits for, and one Change more: %q", got)
	}
	r.lock = &after
	after.Grant(r.passkey, r.browser, r.now, time.Hour)
	r.mustEnter(r.browser)
	if rep := r.report(0); rep.State != "on" || rep.Seq != 3 {
		t.Errorf("joined: %+v", rep)
	}
}

// What an engine from before wrote where the wrong history came first.
func TestJoiningWithAWrongHistoryOnDisk(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	other := *l
	theirs := other.Change(r.passkey, locktest.TurnOff)
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.join(l)
	c := r.g.content
	kept, _, err := r.g.chainFrom(l.ID, other.JoinTake(other.Head(), theirs))
	if err != nil {
		t.Fatal(err)
	}
	c.Chain = kept
	c.Ended = append(c.Ended, kept.LockID)
	if err := write(r.dir, c); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.waits("with the other side's history on disk")
	if got := r.g.Take(l.JoinTake(l.Head(), l.Changes...)); got != "" {
		t.Fatalf("the history it waits for: %q", got)
	}
	r.mustEnter(r.browser)
}

func TestJoiningForgetsAPartInTime(t *testing.T) {
	r := newRig(t)
	l := r.newLock()
	first := *l
	l.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.join(l)
	if got := r.g.Take(first.JoinTake(first.Head())); got != refusedGap {
		t.Fatalf("the first part: %q", got)
	}
	r.now = r.now.Add(offerLife + time.Second)
	r.take(l, refusedGap, l.Changes[0])
	r.waits("on a part that is long over")
}
