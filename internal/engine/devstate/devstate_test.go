// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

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

// N-14 (engine half): identity.key 0644 makes the engine refuse to start.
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

// A18: a state file that is not a regular file (here a FIFO) is refused,
// and opening it does not block.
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

// N1: a revocation is durable.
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
	// ADR-0005 §8.3: status.json is read leniently, so a member another
	// engine version writes does not make lem status (or the installer's
	// health check) fail; malformed JSON still does.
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

// ADR-0005 §8.3: an enrollment.json with a newer schema is ErrNewerSchema
// (lem engine run's exit status 4), told apart from a corrupt file, even
// when it carries members this binary does not know.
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
