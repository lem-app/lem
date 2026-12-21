// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"crypto/ed25519"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
)

func openTemp(t *testing.T) *Dir {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("permission checks need a non-root user")
	}
	d, err := Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func TestOpenCreates0700AndRefusesLooseModes(t *testing.T) {
	d := openTemp(t)
	fi, err := os.Stat(d.Path())
	if err != nil {
		t.Fatal(err)
	}
	if fi.Mode().Perm() != 0o700 {
		t.Fatalf("mode %04o, want 0700", fi.Mode().Perm())
	}
	if err := os.Chmod(d.Path(), 0o750); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(d.Path()); err == nil {
		t.Fatal("a 0750 state directory was accepted")
	}
}

func TestOpenRefusesSymlinkAndRelative(t *testing.T) {
	if os.Geteuid() == 0 {
		t.Skip("non-root only")
	}
	base := t.TempDir()
	real := filepath.Join(base, "real")
	if err := os.Mkdir(real, 0o700); err != nil {
		t.Fatal(err)
	}
	link := filepath.Join(base, "link")
	if err := os.Symlink(real, link); err != nil {
		t.Fatal(err)
	}
	if _, err := Open(link); err == nil {
		t.Fatal("a symlinked state directory was accepted")
	}
	if _, err := Open("relative/lem"); err == nil {
		t.Fatal("a relative path was accepted")
	}
}

func TestDefaultPathFollowsXDG(t *testing.T) {
	t.Setenv("XDG_STATE_HOME", "/x/state")
	if p, _ := DefaultPath(); p != "/x/state/lem" {
		t.Fatalf("got %s", p)
	}
	t.Setenv("XDG_STATE_HOME", "relative") // ignored, per the XDG spec
	t.Setenv("HOME", "/home/u")
	if p, _ := DefaultPath(); p != "/home/u/.local/state/lem" {
		t.Fatalf("got %s", p)
	}
}

func TestKeyRoundTripAndPermissionCheck(t *testing.T) {
	d := openTemp(t)
	k, err := GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := d.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(filepath.Join(d.Path(), KeyFile))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("identity.key mode %04o", fi.Mode().Perm())
	}
	got, err := d.LoadKey()
	if err != nil {
		t.Fatal(err)
	}
	if got.Public() != k.Public() {
		t.Fatal("public key changed across save/load")
	}
	pub := k.Public()
	if !ed25519.Verify(pub[:], []byte("m"), got.Sign([]byte("m"))) {
		t.Fatal("loaded key does not sign for its public key")
	}
	for _, mode := range []os.FileMode{0o644, 0o640, 0o604, 0o660} {
		if err := os.Chmod(filepath.Join(d.Path(), KeyFile), mode); err != nil {
			t.Fatal(err)
		}
		if _, err := d.LoadKey(); err == nil {
			t.Fatalf("identity.key %04o was accepted", mode)
		}
	}
}

func TestLoadKeyRefusesSymlinkAndJunk(t *testing.T) {
	d := openTemp(t)
	k, _ := GenerateKey()
	other := openTemp(t)
	if err := other.SaveKey(k); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(filepath.Join(other.Path(), KeyFile), filepath.Join(d.Path(), KeyFile)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LoadKey(); err == nil {
		t.Fatal("a symlinked identity.key was accepted")
	}
	_ = os.Remove(filepath.Join(d.Path(), KeyFile))
	if err := d.WriteFile(KeyFile, []byte("-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY-----\n")); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LoadKey(); err == nil {
		t.Fatal("junk identity.key was accepted")
	}
}

func TestHumanFingerprintMatchesProtocol(t *testing.T) {
	k, _ := GenerateKey()
	pub := k.Public()
	want, _ := protocol.HumanFingerprint(pub[:])
	if k.Fingerprint() != want || len(want) != 24 {
		t.Fatalf("fingerprint %q, want %q", k.Fingerprint(), want)
	}
}

func TestWriteFileFixesModeAndSyncsDirectory(t *testing.T) {
	d := openTemp(t)
	synced := 0
	d.syncDir = func(p string) error { synced++; return fsyncDir(p) }
	// A stale temporary file with a loose mode must not leak that mode.
	if err := os.WriteFile(filepath.Join(d.Path(), "x.tmp"), []byte("old"), 0o666); err != nil {
		t.Fatal(err)
	}
	if err := d.WriteFile("x", []byte("new")); err != nil {
		t.Fatal(err)
	}
	fi, _ := os.Stat(filepath.Join(d.Path(), "x"))
	if fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %04o", fi.Mode().Perm())
	}
	if synced != 1 {
		t.Fatalf("directory fsync ran %d times, want 1", synced)
	}
	d.syncDir = func(string) error { return errors.New("injected") }
	if err := d.WriteFile("x", []byte("newer")); err == nil {
		t.Fatal("a failed directory fsync was not reported")
	}
}

func TestWriteFileRefusesSymlinkedTemp(t *testing.T) {
	d := openTemp(t)
	target := filepath.Join(t.TempDir(), "victim")
	if err := os.WriteFile(target, []byte("keep"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := os.Symlink(target, filepath.Join(d.Path(), "y.tmp")); err != nil {
		t.Fatal(err)
	}
	if err := d.WriteFile("y", []byte("x")); err == nil {
		t.Fatal("wrote through a symlinked temporary file")
	}
	if b, _ := os.ReadFile(target); string(b) != "keep" {
		t.Fatal("symlink target was modified")
	}
}

func validEnrollment(t *testing.T) *Enrollment {
	t.Helper()
	pub, _, _ := ed25519.GenerateKey(nil)
	return &Enrollment{
		CPOrigin:        "https://cp.example",
		MachineID:       "m_1",
		KeyVersion:      1,
		Owner:           Owner{Iss: "https://cp.example", Sub: "u_1", Ten: "t_1"},
		PermitAnchors:   []Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(pub)}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
	}
}

func TestEnrollmentRoundTripAndValidation(t *testing.T) {
	d := openTemp(t)
	if _, err := d.LoadEnrollment(); !errors.Is(err, ErrNotExist) {
		t.Fatalf("missing enrollment: %v", err)
	}
	e := validEnrollment(t)
	if err := d.SaveEnrollment(e); err != nil {
		t.Fatal(err)
	}
	got, err := d.LoadEnrollment()
	if err != nil {
		t.Fatal(err)
	}
	if got.MachineID != "m_1" || got.Principal() != (protocol.Principal{Issuer: "https://cp.example", Subject: "u_1", Tenant: "t_1"}) {
		t.Fatalf("round trip: %+v", got)
	}
	bad := []func(e *Enrollment){
		func(e *Enrollment) { e.CPOrigin = "http://cp.example"; e.Owner.Iss = e.CPOrigin },
		func(e *Enrollment) { e.Owner.Iss = "https://other.example" },
		func(e *Enrollment) { e.KeyVersion = 0 },
		func(e *Enrollment) { e.MachineID = "a b" },
		func(e *Enrollment) { e.ContinuityToken = "short" },
		func(e *Enrollment) { e.PermitAnchors = nil },
		func(e *Enrollment) { e.PermitAnchors = append(e.PermitAnchors, e.PermitAnchors[0]) },
		func(e *Enrollment) { e.PermitAnchors[0].Pub = protocol.EncodeBase64URL(make([]byte, 32)) }, // small order
	}
	for i, f := range bad {
		e := validEnrollment(t)
		f(e)
		if err := d.SaveEnrollment(e); err == nil {
			t.Errorf("case %d: invalid enrollment saved", i)
		}
	}
	if err := d.WriteFile(EnrollmentFile, []byte(`{"schema":1,"extra":1}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LoadEnrollment(); err == nil || !strings.Contains(err.Error(), "extra") {
		t.Fatalf("unknown member accepted: %v", err)
	}
}

// A FIFO: opening it must not block.
func TestReadFileRefusesNonRegularFiles(t *testing.T) {
	d := openTemp(t)
	if err := syscall.Mkfifo(filepath.Join(d.Path(), EnrollmentFile), 0o600); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() { _, err := d.ReadFile(EnrollmentFile, 1024); done <- err }()
	select {
	case err := <-done:
		if err == nil || !strings.Contains(err.Error(), "not a regular file") {
			t.Fatalf("FIFO read: %v", err)
		}
	case <-time.After(5 * time.Second):
		t.Fatal("reading a FIFO blocked")
	}
}

func TestRevokedMarker(t *testing.T) {
	d := openTemp(t)
	if r, err := d.Revoked(); r || err != nil {
		t.Fatalf("%v %v", r, err)
	}
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	if r, err := d.Revoked(); !r || err != nil {
		t.Fatalf("%v %v", r, err)
	}
}

func TestStatusRoundTrip(t *testing.T) {
	d := openTemp(t)
	if _, err := d.LoadStatus(); !errors.Is(err, ErrNotExist) {
		t.Fatal(err)
	}
	s := Status{PID: 7, Control: ControlConnected, Since: 1, Connections: 2}
	if err := d.SaveStatus(s); err != nil {
		t.Fatal(err)
	}
	got, err := d.LoadStatus()
	if err != nil || *got != s {
		t.Fatalf("%+v %v", got, err)
	}
	// status.json is read leniently, so a member another engine version writes
	// does not fail lem status or the installer's health check.
	if err := d.WriteFile(StatusFile, []byte(`{"pid":7,"control":"connected","since":1,"connections":2,"newer":{"x":1}}`)); err != nil {
		t.Fatal(err)
	}
	if got, err := d.LoadStatus(); err != nil || *got != s {
		t.Fatalf("a newer status.json: %+v %v", got, err)
	}
	if err := d.WriteFile(StatusFile, []byte(`{"pid":`)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LoadStatus(); err == nil {
		t.Fatal("malformed status.json accepted")
	}
}

func TestNewerEnrollmentSchema(t *testing.T) {
	d := openTemp(t)
	if err := d.WriteFile(EnrollmentFile, []byte(`{"schema":2,"cp_origin":"https://lem.example","a_member_from_v2":true}`)); err != nil {
		t.Fatal(err)
	}
	if _, err := d.LoadEnrollment(); !errors.Is(err, ErrNewerSchema) {
		t.Fatalf("schema 2: %v", err)
	}
	b, _ := d.ReadFile(EnrollmentFile, 1<<10)
	if !strings.Contains(string(b), "a_member_from_v2") {
		t.Fatal("the newer file was rewritten")
	}
	for _, s := range []string{`{"schema":0}`, `{"schema":1,"extra":1}`, `not json`} {
		if err := d.WriteFile(EnrollmentFile, []byte(s)); err != nil {
			t.Fatal(err)
		}
		if _, err := d.LoadEnrollment(); err == nil || errors.Is(err, ErrNewerSchema) {
			t.Fatalf("%s: %v", s, err)
		}
	}
}

func TestMachineSecretIsMadeOnceAndKept(t *testing.T) {
	d := openTemp(t)
	s, epoch, err := d.MachineSecret()
	if err != nil || s == (protocol.MachineSecret{}) || epoch != 1 {
		t.Fatalf("%x %d %v", s, epoch, err)
	}
	fi, err := os.Stat(filepath.Join(d.Path(), SecretFile))
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("secret file: %v %v", fi, err)
	}
	again, err := Open(d.Path())
	if err != nil {
		t.Fatal(err)
	}
	if s2, e2, err := again.MachineSecret(); err != nil || s2 != s || e2 != 1 {
		t.Fatal("a second read made another secret")
	}
	// Replaced: another secret, the next epoch, kept from then on.
	if e, err := d.ReplaceMachineSecret(); err != nil || e != 2 {
		t.Fatalf("replace: %d %v", e, err)
	}
	s3, e3, err := again.MachineSecret()
	if err != nil || s3 == s || e3 != 2 {
		t.Fatalf("after replace: %d, same %v, %v", e3, s3 == s, err)
	}
	for _, bad := range []string{"AAAA", `{"epoch":0,"km":"` + protocol.EncodeBase64URL(s[:]) + `"}`, `{"epoch":3,"km":"AAAA"}`,
		`{"epoch":3,"km":"` + protocol.EncodeBase64URL(make([]byte, 32)) + `"}`} {
		if err := d.WriteFile(SecretFile, []byte(bad)); err != nil {
			t.Fatal(err)
		}
		if _, _, err := d.MachineSecret(); err == nil {
			t.Fatalf("%s was taken", bad)
		}
	}
}

// A counter is taken on disk, so an engine that restarts refuses it as the one that took it did.
func TestCounterSurvivesRestart(t *testing.T) {
	d := openTemp(t)
	dev := devicetest.New()
	const m = "m_01J0000000000000000000000Z"
	if err := d.SaveTrust(NewTrust(m, dev.Chain, nil)); err != nil {
		t.Fatal(err)
	}
	if ok, err := d.TakeCounter(m, dev.ID, 5); !ok || err != nil {
		t.Fatalf("first take: %v %v", ok, err)
	}
	restarted, err := Open(d.Path())
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := restarted.TakeCounter(m, dev.ID, 5); ok || err != nil {
		t.Fatalf("counter 5 taken again after a restart: %v %v", ok, err)
	}
	if ok, err := restarted.TakeCounter(m, dev.ID, 4); !ok || err != nil {
		t.Fatalf("counter 4, inside the window: %v %v", ok, err)
	}
	if ok, err := restarted.TakeCounter("m_01J0000000000000000000000Y", dev.ID, 9); ok || err == nil {
		t.Fatal("a counter taken for another enrollment")
	}
	// A roster made anew keeps the counters of the browsers it had.
	tr, err := restarted.LoadTrust()
	if err != nil {
		t.Fatal(err)
	}
	next := NewTrust(m, devicetest.New().Chain, nil)
	next.Replaces(tr, 1)
	if err := restarted.SaveTrust(next); err != nil {
		t.Fatal(err)
	}
	if ok, _ := restarted.TakeCounter(m, dev.ID, 5); ok {
		t.Fatal("counter 5 taken again after the roster was replaced")
	}
}
