// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package gate

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	account = "u_owner"
	share   = "shr_01J00000000000000000000001"
)

var machineKey = [32]byte(ed25519.NewKeyFromSeed(make([]byte, 32)).Public().(ed25519.PublicKey))

var here = lock.Machine{CPOrigin: "https://app.lem.test", MachineID: "m_test", KeyVersion: 1}

// A machine and its owner's browser, on a clock moved by hand.
type rig struct {
	t       *testing.T
	dir     *devstate.Dir
	now     time.Time
	g       *Gate
	lock    *locktest.Lock
	passkey *locktest.Passkey
	other   *locktest.Passkey
	browser *locktest.Browser
	secrets []uint32
}

func newRig(t *testing.T) *rig {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("the state directory checks need a non-root user")
	}
	d, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	r := &rig{t: t, dir: d, now: time.Unix(1795000000, 0), passkey: locktest.NewPasskey(), other: locktest.NewPasskey(), browser: locktest.NewBrowser()}
	r.open()
	return r
}

func (r *rig) open() {
	r.t.Helper()
	g, err := Open(Config{Dir: r.dir, Machine: here, Account: account, Key: machineKey, Now: func() time.Time { return r.now }})
	if err != nil {
		r.t.Fatal(err)
	}
	r.g = g
	g.Secret(func(_ protocol.MachineSecret, epoch uint32) { r.secrets = append(r.secrets, epoch) })
}

func (r *rig) seal(shown []byte) string {
	r.t.Helper()
	b, err := protocol.SealLockShown(r.g.box, r.g.key.PublicKey().Bytes(), shown)
	if err != nil {
		r.t.Fatal(err)
	}
	return protocol.EncodeBase64URL(b)
}

func (r *rig) opened(key string) protocol.OpenedOperation {
	return protocol.OpenedOperation{RequestHash: sha256.Sum256([]byte(key)), Key: key, NotAfter: uint64(r.now.Add(time.Minute).UnixMilli())}
}

func (r *rig) operation(b *locktest.Browser, o protocol.OpenedOperation) string {
	return r.seal(r.lock.Operation(b, lock.OperationProof{Machine: here, Head: r.lock.Head(), RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter}))
}

func (r *rig) start(l *locktest.Lock) error {
	o := r.opened("start")
	old := r.lock
	r.lock = l
	err := r.g.Start(l.StartArgs(), o, r.operation(r.browser, o))
	if err != nil {
		r.lock = old
	}
	return err
}

func (r *rig) newLock() *locktest.Lock {
	return locktest.New(account, r.passkey, r.browser, r.now, 30*24*time.Hour, r.other)
}

func (r *rig) turnOn() {
	r.t.Helper()
	if err := r.start(r.newLock()); err != nil {
		r.t.Fatal(err)
	}
	if r.g.Off() || r.g.Problem() != nil {
		r.t.Fatalf("not on after lock.start: %v", r.g.Problem())
	}
}

func conn() lock.ConnectionProof {
	return lock.ConnectionProof{Machine: here, ConnectionID: "cid", PermitHash: [32]byte{1}, Resource: "trm_1", Action: "terminal.attach",
		HostFingerprint: [32]byte{2}, BrowserFingerprint: [32]byte{3}}
}

func (r *rig) connection(b *locktest.Browser) string {
	p := conn()
	p.Head = r.lock.Head()
	return r.seal(r.lock.Connection(b, p))
}

func (r *rig) enter(b *locktest.Browser) (Admission, error) {
	return r.g.Connection(conn(), "", r.connection(b))
}

func (r *rig) mustEnter(b *locktest.Browser) Admission {
	r.t.Helper()
	a, err := r.enter(b)
	if err != nil {
		r.t.Fatalf("a browser with a good pass: %v", err)
	}
	return a
}

func (r *rig) want(err error, code Code, what string) {
	r.t.Helper()
	if err == nil || CodeOf(err) != code {
		r.t.Errorf("%s: %v, want %q", what, err, code)
	}
}

func (r *rig) take(l *locktest.Lock, refused string, changes ...lock.Signed) {
	r.t.Helper()
	if got := r.g.Take(locktest.Take(l.Head(), changes...)); got != refused {
		r.t.Fatalf("changes: refused %q, want %q", got, refused)
	}
}

// The first promise: a machine nobody turned Lock on at admits as it did, and has nothing of Lock's.
func TestOffIsAsBefore(t *testing.T) {
	r := newRig(t)
	if a, err := r.g.Connection(conn(), "", ""); err != nil || r.g.Holds(a) != nil {
		t.Errorf("the owner: %v", err)
	}
	if _, err := r.g.Connection(conn(), share, ""); err != nil {
		t.Errorf("a guest: %v", err)
	}
	if err := errors.Join(r.g.Operation(r.opened("k"), ""), r.g.SecretRequest([32]byte{}, "")); err != nil {
		t.Error(err)
	}
	for range 2 {
		if before, err := r.g.Use("k", 1); before || err != nil {
			t.Errorf("an operation's key with Lock off: %v %v", before, err)
		}
	}
	nothing := func(but string) {
		t.Helper()
		ents, err := os.ReadDir(r.dir.Path())
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range ents {
			if e.Name() != devstate.SecretFile && e.Name() != but {
				t.Errorf("a file of Lock's with Lock never on: %s", e.Name())
			}
		}
	}
	nothing("")
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	nothing(guardFile)
	if _, epoch, err := r.dir.MachineSecret(); err != nil || epoch != 1 {
		t.Errorf("the operation secret was replaced: epoch %d, %v", epoch, err)
	}
}

func TestOnlyAPassAndItsProof(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	r.mustEnter(r.browser)

	_, err := r.g.Connection(conn(), "", "")
	r.want(err, PassRequired, "a permit alone")
	_, err = r.g.Connection(conn(), "", "AA")
	r.want(err, PassRequired, "a browser that says it has no pass")
	_, err = r.g.Connection(conn(), share, r.connection(r.browser))
	if err == nil || CodeOf(err) != "" {
		t.Errorf("a guest under a share nobody proved: %v", err)
	}
	r.want(r.g.Operation(r.opened("k"), ""), PassRequired, "an operation on its permit alone")
	r.want(r.g.SecretRequest([32]byte{9}, ""), PassRequired, "the secret on a permit alone")

	// The control plane has seen the pass, and holds a key of its own.
	thief := locktest.NewBrowser()
	thief.Pass = r.browser.Pass
	_, err = r.enter(thief)
	r.want(err, PassRequired, "somebody else's pass")

	mine := locktest.NewPasskey()
	own := locktest.NewBrowser()
	forged := locktest.New(account, mine, own, r.now, time.Hour)
	p := conn()
	p.Head = r.lock.Head()
	_, err = r.g.Connection(conn(), "", r.seal(forged.Connection(own, p)))
	r.want(err, PassRequired, "a pass from a passkey that is not in the set")
}

func TestAProofIsForOneThing(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	for name, bend := range map[string]func(*lock.ConnectionProof){
		"another control plane":       func(p *lock.ConnectionProof) { p.Machine.CPOrigin = "https://other.lem.test" },
		"another machine":             func(p *lock.ConnectionProof) { p.Machine.MachineID = "m_other" },
		"another machine key":         func(p *lock.ConnectionProof) { p.Machine.KeyVersion = 2 },
		"another connection":          func(p *lock.ConnectionProof) { p.ConnectionID = "other" },
		"another permit":              func(p *lock.ConnectionProof) { p.PermitHash[0]++ },
		"another resource":            func(p *lock.ConnectionProof) { p.Resource = "trm_2" },
		"another action":              func(p *lock.ConnectionProof) { p.Action = "terminal.view" },
		"another machine certificate": func(p *lock.ConnectionProof) { p.HostFingerprint[0]++ },
		"another browser certificate": func(p *lock.ConnectionProof) { p.BrowserFingerprint[0]++ },
	} {
		p := conn()
		p.Head = r.lock.Head()
		bend(&p)
		_, err := r.g.Connection(conn(), "", r.seal(r.lock.Connection(r.browser, p)))
		r.want(err, PassRequired, "a proof for "+name)
	}

	o := r.opened("k")
	good := r.operation(r.browser, o)
	if err := r.g.Operation(o, good); err != nil {
		t.Fatalf("an operation with its proof: %v", err)
	}
	for name, bend := range map[string]func(*protocol.OpenedOperation){
		"request": func(o *protocol.OpenedOperation) { o.RequestHash[0]++ },
		"key":     func(o *protocol.OpenedOperation) { o.Key = "other" },
		"end":     func(o *protocol.OpenedOperation) { o.NotAfter++ },
	} {
		p := o
		bend(&p)
		r.want(r.g.Operation(p, good), PassRequired, "an operation of another "+name)
	}
	secret := r.seal(r.lock.Secret(r.browser, lock.SecretProof{Machine: here, Head: r.lock.Head(), RequestHash: [32]byte{7}}))
	if err := r.g.SecretRequest([32]byte{7}, secret); err != nil {
		t.Fatalf("a secret request with its proof: %v", err)
	}
	r.want(r.g.SecretRequest([32]byte{8}, secret), PassRequired, "the secret for another one-time key")
	r.want(r.g.SecretRequest(o.RequestHash, good), PassRequired, "the secret on an operation's proof")
	_, err := r.g.Connection(conn(), "", good)
	r.want(err, PassRequired, "a connection on an operation's proof")
}

// One touch takes a new epoch and signs the pass that goes on after it. The control plane drops that
// Change; the laptop it was signed on is stolen, and the owner takes a new epoch from elsewhere.
func TestAPassWithAChangeNobodyTook(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	stolen, mine := locktest.NewBrowser(), locktest.NewBrowser()
	dropped := *r.lock
	dropped.Adopt(dropped.NextWithPass(r.passkey, stolen, r.now, time.Hour, locktest.NewEpoch))
	later := locktest.NewBrowser()
	dropped.Grant(r.passkey, later, r.now, time.Hour)
	raise := r.lock.NextWithPass(r.passkey, mine, r.now, time.Hour, locktest.NewEpoch)
	r.lock.Adopt(raise)
	r.take(r.lock, "", raise)
	_, err := r.enter(stolen)
	r.want(err, PassRequired, "a pass from a Change that was dropped")
	_, err = r.enter(later)
	r.want(err, PassRequired, "a pass of its own, signed after that Change")
	o := r.opened("k")
	r.want(r.g.Operation(o, r.operation(stolen, o)), PassRequired, "an operation on it")
	p := conn()
	_, err = r.g.Connection(p, "", r.seal(r.lock.Delegate(stolen, identity(), p.Resource, p.Action).Connection(p)))
	r.want(err, PassRequired, "a tab on it")
	take := locktest.Take(r.lock.Head())
	take.Endorsement = protocol.EncodeBase64URL(r.lock.Endorse(stolen, identity()))
	if got := r.g.Take(take); got != refusedEndorsement {
		t.Errorf("an endorsement on it: %q", got)
	}
	r.mustEnter(mine)
	r.open()
	r.mustEnter(mine)
}

func TestCodes(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	before := r.connection(r.browser)
	ahead := *r.lock
	ahead.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	p := conn()
	p.Head = ahead.Head()
	_, err := r.g.Connection(conn(), "", r.seal(ahead.Connection(r.browser, p)))
	r.want(err, MachineBehind, "a browser that has seen a later state")

	first := r.lock.Head()
	r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.take(r.lock, "", r.lock.Changes...)
	p.Head = first
	_, err = r.g.Connection(conn(), "", r.seal(r.lock.Connection(r.browser, p)))
	r.want(err, BrowserBehind, "a browser that holds an earlier state")

	r.lock.Change(r.passkey, locktest.NewEpoch)
	r.take(r.lock, "", r.lock.Changes[1])
	_, err = r.g.Connection(conn(), "", before)
	r.want(err, AskAgain, "a proof sealed to the key of the secret before")

	r.want(refusalOf(lock.ErrProofTime), Clock, "a proof for another time")
	b := locktest.NewBrowser()
	r.lock.Grant(r.passkey, b, r.now.Add(time.Hour), time.Hour)
	_, err = r.enter(b)
	r.want(err, Clock, "a pass from the future")
	r.now = r.now.Add(3 * time.Hour)
	_, err = r.enter(b)
	r.want(err, PassEnded, "a pass that is over")
}

// What a browser its owner does not trust is given. The page chooses the end, and the passkey signs it.
func TestAPassOfTwelveHours(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	b := locktest.NewBrowser()
	r.lock.Grant(r.passkey, b, r.now, 12*time.Hour)
	in := r.mustEnter(b)
	if left, ends := r.g.Until(in); !ends || left != 12*time.Hour {
		t.Errorf("a pass of 12 hours has %v left", left)
	}

	short := b.Pass
	pass, err := lock.DecodePass(short.Statement)
	if err != nil {
		t.Fatal(err)
	}
	pass.NotAfter += uint64((29 * 24 * time.Hour) / time.Second)
	if b.Pass.Statement, err = pass.Encode(); err != nil {
		t.Fatal(err)
	}
	_, err = r.enter(b)
	r.want(err, PassRequired, "a pass whose end was moved after the touch")
	b.Pass = short

	r.now = r.now.Add(12*time.Hour - time.Second)
	r.mustEnter(b)
	r.now = r.now.Add(time.Second)
	r.want(r.g.Holds(in), PassEnded, "a session past its 12 hours")
	_, err = r.enter(b)
	r.want(err, PassEnded, "a pass past its 12 hours")
}

func TestSessionsEnd(t *testing.T) {
	r := newRig(t)
	early, err := r.g.Connection(conn(), "", "")
	if err != nil {
		t.Fatal(err)
	}
	r.turnOn()
	r.want(r.g.Holds(early), PassRequired, "a session from before Lock")

	// A pass by the other passkey, on another browser.
	b := locktest.NewBrowser()
	r.lock.Grant(r.other, b, r.now, time.Hour)
	mine, theirs := r.mustEnter(r.browser), r.mustEnter(b)
	if left, ends := r.g.Until(theirs); !ends || left != time.Hour {
		t.Errorf("an hour's pass has %v left", left)
	}

	r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	r.take(r.lock, "", r.lock.Changes[0])
	if err := errors.Join(r.g.Holds(mine), r.g.Holds(theirs)); err != nil {
		t.Errorf("a passkey added ended a session: %v", err)
	}

	r.now = r.now.Add(time.Hour)
	r.want(r.g.Holds(theirs), PassEnded, "a session past its pass")
	r.lock.Grant(r.other, b, r.now, time.Hour)
	theirs = r.mustEnter(b)

	// The stolen passkey is the second.
	epoch := r.g.epoch
	r.lock.Change(r.passkey, locktest.Remove(1))
	r.take(r.lock, "", r.lock.Changes[1])
	r.want(r.g.Holds(theirs), PassRequired, "a session of a removed passkey")
	r.want(r.g.Holds(mine), PassRequired, "any session over a removal")
	if r.g.epoch != epoch+1 || r.secrets[len(r.secrets)-1] != epoch+1 {
		t.Errorf("a removal kept the operation secret: epoch %d", r.g.epoch)
	}
	r.lock.Grant(r.passkey, r.browser, r.now, time.Hour)
	mine = r.mustEnter(r.browser)

	r.lock.Change(r.passkey, locktest.NewEpoch)
	r.take(r.lock, "", r.lock.Changes[2])
	r.want(r.g.Holds(mine), PassRequired, "a session of an older epoch")
	if r.g.epoch != epoch+2 {
		t.Errorf("a new epoch kept the operation secret: epoch %d", r.g.epoch)
	}
}

func (r *rig) closed(what string) {
	r.t.Helper()
	r.open()
	if r.g.Off() {
		r.t.Fatalf("%s: read as no lock", what)
	}
	_, err := r.g.Connection(conn(), "", r.connection(r.browser))
	r.want(err, Unreadable, what+": a connection")
	r.want(r.g.Operation(r.opened("k"), ""), Unreadable, what+": an operation")
	r.want(r.g.SecretRequest([32]byte{}, ""), Unreadable, what+": the secret")
	r.want(r.g.Holds(Admission{}), Unreadable, what+": a session")
	if _, err := Inspect(r.dir, account); err == nil {
		r.t.Errorf("%s: lem lock status finds nothing wrong", what)
	}
	b, err := r.g.Report(0, "", nil)
	var rep wire.LockReport
	if err != nil || json.Unmarshal(b, &rep) != nil || rep.State != "unreadable" || rep.Head != "" {
		r.t.Errorf("%s: reported as %s (%v)", what, b, err)
	}
}

func TestADamagedFileAdmitsNobody(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	path := filepath.Join(r.dir.Path(), File)
	good, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	put := func(b []byte) {
		if err := r.dir.WriteFile(File, b); err != nil {
			t.Fatal(err)
		}
	}
	for n := 0; n < len(good); n += 97 {
		put(good[:n])
		r.closed("cut short")
	}
	for i := 0; i < len(good); i += 31 {
		bad := append([]byte(nil), good...)
		bad[i] ^= 1 << (i % 7)
		put(bad)
		r.closed("a bit flipped")
	}
	put(append(append([]byte(nil), good...), '\n'))
	r.closed("a byte more")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	r.closed("gone")
	if err := os.Mkdir(path, 0o700); err != nil {
		t.Fatal(err)
	}
	r.closed("a directory")
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}

	// A whole file, well sealed, that is not this machine's.
	c, err := unseal[content](good)
	if err != nil {
		t.Fatal(err)
	}
	foreign := locktest.New("u_other", r.passkey, locktest.NewBrowser(), r.now, time.Hour)
	args := foreign.StartArgs()
	c.Chain = &chain{LockID: args.LockID, Genesis: args.Genesis, Head: args.Head, First: locktest.Text(foreign.First), Changes: []string{}}
	b, _ := seal(c)
	put(b)
	r.closed("another account's")
	c.Chain.Head = args.LockID
	b, _ = seal(c)
	put(b)
	r.closed("a head its chain does not make")

	put(good)
	r.open()
	r.mustEnter(r.browser)
}

// The marker alone is lost with a crash between the two writes: the lock is what counts.
func TestTheMarkerIsMadeGood(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	if err := os.Remove(filepath.Join(r.dir.Path(), markerFile)); err != nil {
		t.Fatal(err)
	}
	r.open()
	r.mustEnter(r.browser)
	if err := os.Remove(filepath.Join(r.dir.Path(), File)); err != nil {
		t.Fatal(err)
	}
	r.closed("gone after the marker was made good")
}

func TestACrashAfterTheWrite(t *testing.T) {
	r := newRig(t)
	crash := func(f func()) {
		r.g.afterWrite = func() { panic("power lost") }
		defer func() {
			if recover() == nil {
				t.Fatal("no write to crash after")
			}
		}()
		f()
	}
	old := r.g.secret
	next := r.newLock()
	crash(func() { _ = r.start(next) })
	r.lock = next
	if s, _, _ := r.dir.MachineSecret(); s != old {
		t.Fatal("the secret was replaced before the lock was written")
	}
	r.open()
	if r.g.Off() || r.g.secret == old {
		t.Fatalf("after the crash: off %v, the old secret %v", r.g.Off(), r.g.secret == old)
	}
	r.mustEnter(r.browser)

	old = r.g.secret
	removal := r.lock.Change(r.passkey, locktest.Remove(1))
	crash(func() { r.g.Take(locktest.Take(r.lock.Head(), removal)) })
	r.open()
	if r.g.secret == old || r.g.built.state.Trust().Seq != 2 {
		t.Fatal("a removal written before a crash was not carried out after it")
	}
	r.lock.Grant(r.passkey, r.browser, r.now, time.Hour)
	r.mustEnter(r.browser)

	kept, err := r.dir.ReadFile(devstate.SecretFile, 256)
	if err != nil {
		t.Fatal(err)
	}
	old = r.g.secret
	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	if err := r.dir.WriteFile(devstate.SecretFile, kept); err != nil {
		t.Fatal(err)
	}
	r.open()
	if !r.g.Off() || r.g.secret == old {
		t.Fatal("lem lock off cut short left the secret from before it in use")
	}
}

// lem lock off has its turn while the engine waits for its own: what the engine held in memory until
// then is not what is on disk.
func TestUnlockWinsOverAWriterThatWaits(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	unlock := func() {
		r.g.beforeTurn = nil
		if err := Forget(r.dir); err != nil {
			t.Fatal(err)
		}
	}
	raise := r.lock.Change(r.passkey, locktest.NewEpoch)
	r.g.beforeTurn = unlock
	r.take(r.lock, refusedGap, raise)
	if !r.g.Off() {
		t.Fatal("a Change that waited turned Lock on again")
	}
	r.open()
	if !r.g.Off() {
		t.Fatal("Lock is on again after a restart")
	}
	r.turnOn()
	same := *r.lock
	r.g.beforeTurn = unlock
	if err := r.start(&same); !errors.Is(err, ErrEnded) || !r.g.Off() {
		t.Fatalf("the lock that lem lock off took off meanwhile, started again: %v", err)
	}
	end := r.now.Add(time.Hour).UnixMilli()
	for what, write := range map[string]func() error{
		"given":     func() error { return r.g.Shared(share, end, r.g.epoch) },
		"shortened": func() error { return r.g.Shorten(share, end-1) },
	} {
		r.turnOn()
		if err := r.g.Shared(share, end, r.g.epoch); err != nil {
			t.Fatal(err)
		}
		r.g.beforeTurn = unlock
		_ = write()
		if r.open(); !r.g.Off() {
			t.Fatalf("a share %s meanwhile turned Lock on again", what)
		}
	}
}

// A disk that is full for a while: nobody is let in, nobody is sent to lem lock off, and it goes on
// by itself.
func TestAWriteThatFailsForAWhile(t *testing.T) {
	for _, file := range []string{markerFile, devstate.SecretFile} {
		r := newRig(t)
		full := filepath.Join(r.dir.Path(), file+".tmp")
		if err := os.Mkdir(full, 0o700); err != nil {
			t.Fatal(err)
		}
		l := r.newLock()
		if err := r.start(l); err == nil || CodeOf(err) != "" {
			t.Errorf("%s: lock.start answered %v", file, err)
		}
		r.lock = l
		_, err := r.enter(r.browser)
		r.want(err, Unwritable, file)
		_, err = r.g.Connection(conn(), "", "")
		r.want(err, Unwritable, file+", the permit alone")
		if got := r.g.Take(locktest.Take(l.Head(), l.First)); got != string(Unwritable) {
			t.Errorf("%s: Changes refused with %q", file, got)
		}
		r.open()
		_, err = r.enter(r.browser)
		r.want(err, Unwritable, file+", after a restart")
		if err := os.Remove(full); err != nil {
			t.Fatal(err)
		}
		if r.g.Off() || r.g.Problem() != nil {
			t.Fatalf("%s: it does not go on once the disk does: %v", file, r.g.Problem())
		}
		r.mustEnter(r.browser)
	}
	r := newRig(t)
	r.turnOn()
	full := filepath.Join(r.dir.Path(), File+".tmp")
	if err := os.Mkdir(full, 0o700); err != nil {
		t.Fatal(err)
	}
	was := *r.lock
	raise := r.lock.Change(r.passkey, locktest.NewEpoch)
	r.take(r.lock, string(Unwritable), raise)
	r.mustEnterAt(was)
	if err := os.Remove(full); err != nil {
		t.Fatal(err)
	}
	r.take(r.lock, "", raise)
}

// With one descriptor free the file cannot be read. That is not "off", which a browser would believe
// of a signed report.
func TestAReportWithNoDescriptorsLeft(t *testing.T) {
	r := newRig(t)
	never := r.g
	r.open()
	r.turnOn()
	raw, err := r.dir.ReadFile(File, maxFile)
	if err != nil {
		t.Fatal(err)
	}
	if err := r.dir.WriteFile(File, raw); err != nil {
		t.Fatal(err)
	}
	var limit syscall.Rlimit
	if err := syscall.Getrlimit(syscall.RLIMIT_NOFILE, &limit); err != nil {
		t.Fatal(err)
	}
	low := limit
	low.Cur = 128
	if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &low); err != nil {
		t.Fatal(err)
	}
	var held []*os.File
	free := func() {
		for _, f := range held {
			f.Close()
		}
		held = nil
		if err := syscall.Setrlimit(syscall.RLIMIT_NOFILE, &limit); err != nil {
			t.Error(err)
		}
	}
	defer free()
	for {
		f, err := os.Open(os.DevNull)
		if err != nil {
			break
		}
		held = append(held, f)
	}
	held[0].Close()
	held = held[1:]
	state := func(g *Gate) string {
		var rep wire.LockReport
		b, err := g.Report(0, "", nil)
		if err != nil || json.Unmarshal(b, &rep) != nil {
			t.Errorf("report: %s %v", b, err)
		}
		return rep.State
	}
	knows, does := state(never), state(r.g)
	_, err = r.g.Connection(conn(), "", "")
	free()
	if knows != string(Unwritable) || does != "on" {
		t.Errorf("a machine that has not read its lock says %q, and one that has %q", knows, does)
	}
	r.want(err, Unwritable, "with no descriptors")
	r.mustEnter(r.browser)
	if never.Off() {
		t.Error("it did not read the lock once it could")
	}
}

// Whoever turns Lock on writes the credential IDs in it.
func TestAStrangersPasskeyHasAnotherName(t *testing.T) {
	r := newRig(t)
	owners := r.passkey.Entry().Name()
	r.passkey = r.passkey.Impostor()
	r.turnOn()
	if by := r.g.Status().By; by == owners || by != r.passkey.Entry().Name() {
		t.Fatalf("turned on by %q", by)
	}
}

func TestALockIsWrittenOrNotTaken(t *testing.T) {
	r := newRig(t)
	if err := os.Mkdir(filepath.Join(r.dir.Path(), File+".tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	old := r.g.secret
	if err := r.start(r.newLock()); err == nil {
		t.Fatal("Lock on with no file to keep it")
	}
	if !r.g.Off() || r.g.secret != old {
		t.Error("a lock that was not written has an effect")
	}
}

func TestStartNeedsAPassThatWorks(t *testing.T) {
	r := newRig(t)
	o := r.opened("start")
	attempt := func(l *locktest.Lock, b *locktest.Browser, o protocol.OpenedOperation) error {
		p := lock.OperationProof{Machine: here, Head: l.Head(), RequestHash: o.RequestHash, Key: o.Key, NotAfter: o.NotAfter}
		return r.g.Start(l.StartArgs(), r.opened("start"), r.seal(l.Operation(b, p)))
	}
	r.want(r.g.Start(r.newLock().StartArgs(), o, ""), PassRequired, "no pass")
	over := locktest.New(account, r.passkey, r.browser, r.now.Add(-2*time.Hour), time.Hour)
	r.want(attempt(over, r.browser, o), PassEnded, "a pass that is over")
	l := r.newLock()
	thief := locktest.NewBrowser()
	thief.Pass = r.browser.Pass
	r.want(attempt(l, thief, o), PassRequired, "a pass nobody here holds the key of")
	r.want(attempt(l, r.browser, r.opened("another")), PassRequired, "a proof for another request")
	if err := attempt(locktest.New("u_other", r.passkey, r.browser, r.now, time.Hour), r.browser, o); !errors.Is(err, ErrNotGood) {
		t.Errorf("another account's lock: %v", err)
	}
	l = r.newLock()
	args := l.StartArgs()
	args.Genesis = r.newLock().StartArgs().Genesis
	r.lock = l
	if err := r.g.Start(args, o, r.operation(r.browser, o)); !errors.Is(err, ErrNotGood) {
		t.Errorf("a lock ID made for another first state: %v", err)
	}
	if !r.g.Off() {
		t.Fatal("a refused lock.start turned Lock on")
	}
	r.turnOn()
	if err := r.start(r.newLock()); !errors.Is(err, ErrOn) {
		t.Errorf("a second lock over the first: %v", err)
	}
}

func TestATurnedOffLockStaysOff(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	first := *r.lock
	firstPass := r.browser.Pass
	off := r.lock.Change(r.passkey, locktest.TurnOff)
	a := r.mustEnterAt(first)
	old := r.g.secret
	r.take(r.lock, "", off)
	if !r.g.Off() || r.g.Holds(a) != nil {
		t.Fatal("the last Change did not turn Lock off, or ended a session")
	}
	if r.g.secret == old {
		t.Error("whoever asks for the secret now can open what was sealed while Lock was on")
	}
	again := func(what string) {
		t.Helper()
		pass := r.browser.Pass
		r.browser.Pass = firstPass
		defer func() { r.browser.Pass = pass }()
		if err := r.start(&first); !errors.Is(err, ErrEnded) {
			t.Errorf("%s: the old lock started again: %v", what, err)
		}
	}
	again("at once")
	r.open()
	again("after a restart")

	r.turnOn()
	r.take(&first, refusedGap, off)
	r.take(r.lock, "") // nothing
	if r.g.Off() {
		t.Fatal("an old lock's off turned the new one off")
	}

	if err := Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	second := *r.lock
	firstPass = r.browser.Pass
	r.open()
	again("after another lock and lem lock off")
	first = second
	again("the lock lem lock off took off")
}

func (r *rig) mustEnterAt(l locktest.Lock) Admission {
	r.t.Helper()
	now := r.lock
	r.lock = &l
	defer func() { r.lock = now }()
	return r.mustEnter(r.browser)
}

func TestTakingChanges(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	fork := *r.lock
	other := fork.Change(r.passkey, locktest.NewEpoch)
	one := r.lock.Change(r.passkey, locktest.Add(locktest.NewPasskey()))
	at1 := *r.lock
	two := r.lock.Change(r.passkey, locktest.Remove(1))

	r.take(r.lock, refusedGap, two)
	r.take(r.lock, refusedBad, one)    // ends elsewhere
	r.take(&at1, refusedBad, one, one) // the second does not follow
	thief := locktest.NewPasskey()
	r.take(&at1, refusedBad, func() lock.Signed { s := one; s.Assertion = thief.Sign(one.Statement).Assertion; return s }())
	if r.g.built.state.Trust().Seq != 1 {
		t.Fatal("part of a refused run was taken")
	}
	r.take(&at1, "", one)
	r.take(&fork, refusedFork, other)
	r.take(r.lock, "", one, two) // one of them again
	r.take(r.lock, "", one, two)
	r.open()
	if got := r.g.built; got.state.Trust().Seq != 3 || got.head() != r.lock.Head() {
		t.Fatalf("after a restart: at %d", got.state.Trust().Seq)
	}
}

func TestAnOperationRunsOnce(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	end := uint64(r.now.Add(time.Minute).UnixMilli())
	use := func(key string, end uint64, want bool) {
		t.Helper()
		if before, err := r.g.Use(key, end); err != nil || before != want {
			t.Errorf("key %s: used before %v (%v), want %v", key, before, err, want)
		}
	}
	use("a", end, false)
	use("a", end, true)
	r.open()
	use("a", end, true)

	// Forgotten once over, and then nothing as old runs, whatever the clock is set back to.
	r.now = r.now.Add(2 * time.Minute)
	use("b", uint64(r.now.Add(time.Minute).UnixMilli()), false)
	if _, ok := r.g.used.Keys[account+" a"]; ok {
		t.Error("a key is kept past its end")
	}
	r.now = r.now.Add(-2 * time.Minute)
	use("a", end, true)

	// Without the list, no request sealed before can be told from a copy.
	for name, spoil := range map[string]func(string) error{
		"gone":    os.Remove,
		"damaged": func(p string) error { return os.WriteFile(p, []byte("{}"), 0o600) },
	} {
		old, epoch := r.g.secret, r.g.epoch
		if err := spoil(filepath.Join(r.dir.Path(), usedFile)); err != nil {
			t.Fatal(err)
		}
		r.open()
		if r.g.secret == old || r.g.epoch != epoch+1 || r.g.Off() {
			t.Errorf("the list of operations %s: the secret they were sealed under is still in use", name)
		}
		r.open()
		if r.g.epoch != epoch+1 {
			t.Errorf("the list of operations %s: a new secret at each start", name)
		}
	}
}

// Beside a running engine: it follows at its next decision, with no restart.
func TestForgetIsSeenByARunningEngine(t *testing.T) {
	r := newRig(t)
	r.turnOn()
	a := r.mustEnter(r.browser)
	old := r.g.secret
	for _, spoil := range []bool{false, true} {
		if spoil {
			if err := r.start(r.newLock()); err != nil {
				t.Fatal(err)
			}
			if err := r.dir.WriteFile(File, []byte("{")); err != nil {
				t.Fatal(err)
			}
			if r.g.Off() {
				t.Fatal("a damaged file read as no lock")
			}
		}
		if err := Forget(r.dir); err != nil {
			t.Fatal(err)
		}
		if !r.g.Off() || r.g.Holds(a) != nil || r.g.secret == old {
			t.Fatalf("lem lock off (damaged %v): off %v, the old secret %v", spoil, r.g.Off(), r.g.secret == old)
		}
		old = r.g.secret
	}
}

func TestReport(t *testing.T) {
	r := newRig(t)
	report := func(from uint32) (rep wire.LockReport) {
		t.Helper()
		b, err := r.g.Report(from, "", nil)
		if err != nil {
			t.Fatal(err)
		}
		if err := json.Unmarshal(b, &rep); err != nil {
			t.Fatal(err)
		}
		return rep
	}
	if rep := report(0); rep.State != "off" || rep.LockID != "" || rep.Key == "" {
		t.Errorf("with no lock: %+v", rep)
	}
	r.turnOn()
	for range 100 {
		r.lock.Change(r.passkey, locktest.NewEpoch)
	}
	for i := 0; i < 100; i += 20 {
		at := *r.lock
		at.State = stateAt(t, r.lock, i+20)
		r.take(&at, "", r.lock.Changes[i:i+20]...)
	}
	// As a browser that has nothing reads it, page by page, and builds the same state.
	first := report(0)
	got, from := first.Changes, uint32(0)
	for rep := first; rep.More; {
		from = uint32(1 + len(got))
		rep = report(from)
		got = append(got, rep.Changes...)
	}
	if from == 0 {
		t.Error("a hundred Changes in one part: the test reads no second one")
	}
	c := chain{LockID: first.LockID, Genesis: first.Genesis, First: first.First, Changes: got, Head: first.Head}
	if b, err := c.build(); err != nil || b.head() != r.lock.Head() || first.Seq != 101 || first.State != "on" {
		t.Errorf("read back: %v, sequence %d, %s", err, first.Seq, first.State)
	}
	if rep := report(101); len(rep.Changes) != 0 || rep.First != "" || rep.More {
		t.Errorf("to a browser that has it all: %+v", rep)
	}
	r.lock.Change(r.passkey, locktest.TurnOff)
	r.take(r.lock, "", r.lock.Changes[100])
	if rep := report(101); rep.State != "off" || len(rep.Changes) != 1 {
		t.Errorf("turned off, it must still hand on the last Change: %+v", rep)
	}
}

func stateAt(t *testing.T, l *locktest.Lock, n int) lock.State {
	t.Helper()
	if n == len(l.Changes) {
		return l.State
	}
	c, err := changed(l.Changes[n])
	if err != nil {
		t.Fatal(err)
	}
	s, err := lock.Start(l.ID, l.First, l.Genesis, l.Changes[:n], c.Prev)
	if err != nil {
		t.Fatal(err)
	}
	return s
}
