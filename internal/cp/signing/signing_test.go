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

package signing_test

import (
	"context"
	"crypto/sha256"
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

const origin = "https://app.lem.test"

var now = time.Unix(1_800_000_000, 0)

func setup(t *testing.T) (*store.DB, string) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(context.Background(), filepath.Join(dir, "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, filepath.Join(dir, "permit.key")
}

func TestGenerateThenReload(t *testing.T) {
	db, path := setup(t)
	s, withdrawn, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil || len(withdrawn) != 0 {
		t.Fatal(err, withdrawn)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode %v %v", fi.Mode(), err)
	}
	again, withdrawn, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil || len(withdrawn) != 0 || again.KID() != s.KID() {
		t.Fatalf("reload: %v %v %s/%s", err, withdrawn, again.KID(), s.KID())
	}
	anchors := s.Anchors()
	if len(anchors) != 1 || signing.KIDOf(anchors[s.KID()]) != s.KID() {
		t.Fatalf("anchors %v", anchors)
	}
	if _, err := protocol.NewAnchorSet(anchors); err != nil {
		t.Fatalf("the agent would refuse these anchors: %v", err)
	}
	keys, _ := db.SigningKeys(context.Background())
	if len(keys) != 1 || keys[0].KID != s.KID() || keys[0].State != "active" {
		t.Fatalf("metadata %+v", keys)
	}
}

func TestKeyFilePermissions(t *testing.T) {
	db, path := setup(t)
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0o644, 0o640, 0o604, 0o200} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if _, _, err := signing.Load(context.Background(), path, origin, db, now); !errors.Is(err, signing.ErrKeyFileMode) {
			t.Errorf("mode %o: %v", mode, err)
		}
	}
	if err := os.Chmod(path, 0o400); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Errorf("mode 0400: %v", err)
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), link, origin, db, now); !errors.Is(err, signing.ErrKeyFileMode) {
		t.Errorf("symlink: %v", err)
	}
	if err := os.WriteFile(path+".junk", []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path+".junk", origin, db, now); err == nil {
		t.Error("garbage key file accepted")
	}
}

func TestMissingKeyOnUsedDatabase(t *testing.T) {
	db, path := setup(t)
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); !errors.Is(err, signing.ErrKeyFileMissing) {
		t.Fatalf("missing key on a used database: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a key was generated anyway")
	}
}

// A different key in the file withdraws the old kid (raising every
// machine's epoch, §11), and the withdrawn key can never sign again.
func TestReplacedKeyIsWithdrawn(t *testing.T) {
	ctx := context.Background()
	db, path := setup(t)
	first, _, err := signing.Load(ctx, path, origin, db, now)
	if err != nil {
		t.Fatal(err)
	}
	firstFile, _ := os.ReadFile(path)
	machineWithEpoch(t, db)

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := signing.Generate(path); err != nil {
		t.Fatal(err)
	}
	second, withdrawn, err := signing.Load(ctx, path, origin, db, now)
	if err != nil || len(withdrawn) != 1 || withdrawn[0] != first.KID() || second.KID() == first.KID() {
		t.Fatalf("%v %v", err, withdrawn)
	}
	if _, ok := second.Anchors()[first.KID()]; ok {
		t.Fatal("withdrawn kid is still an anchor")
	}
	var epoch int
	if err := db.SQL().QueryRow(`SELECT policy_epoch FROM machines`).Scan(&epoch); err != nil || epoch != 1 {
		t.Fatalf("epoch %d %v", epoch, err)
	}
	if evs, _ := db.AuditEvents(ctx, audit.SigningKeyWithdrawn); len(evs) != 1 || evs[0].KID != first.KID() {
		t.Fatalf("audit %+v", evs)
	}
	// Putting the old key back is refused.
	if err := os.WriteFile(path, firstFile, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(ctx, path, origin, db, now); !errors.Is(err, store.ErrKeyWithdrawn) {
		t.Fatalf("withdrawn key reloaded: %v", err)
	}
}

func machineWithEpoch(t *testing.T, db *store.DB) {
	t.Helper()
	ctx := context.Background()
	u, tn, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "s"}, "u_1", "t_1", "Personal", now)
	if err != nil {
		t.Fatal(err)
	}
	pub := token.Random(32)
	h := func(s string) []byte { x := sha256.Sum256([]byte(s)); return x[:] }
	if err := db.CreateEnrollment(ctx, store.Enrollment{
		ID: "e_1", DeviceCodeHash: h("d"), UserCodeHash: h("u"), DevicePub: pub, EnrollChallenge: h("c"),
		StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}, 3, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
		t.Fatal(err)
	}
	if err := db.ApproveEnrollment(ctx, store.Approval{EnrollmentID: "e_1", TenantID: tn.ID, ApproverUserID: u.ID, Alias: "m", Now: now},
		audit.Event{Type: audit.EnrollmentApproved}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_1", NewMachineID: "m_1", Now: now}); err != nil {
		t.Fatal(err)
	}
}

type policy struct{}

func (policy) PolicyEpochMax() uint64   { return 0 }
func (policy) Revoked(string) bool      { return false }
func resources(protocol.Ref) bool       { return true }
func owner() protocol.Principal         { return protocol.Principal{Issuer: origin, Subject: "u_1", Tenant: "t_1"} }
func claims() protocol.PermitClaims {
	return protocol.PermitClaims{
		Audience: protocol.AudiencePrefix + "m_1", Subject: "u_1", Tenant: "t_1", PermitID: token.RandomID16(),
		PolicyEpoch: 0, KeyVersion: 1, Version: protocol.PermitVersion,
	}
}

// What the CP signs, the agent's verifier accepts: the service is complete
// for the next task's permit issuance.
func TestPermitsVerifyOnTheHost(t *testing.T) {
	db, path := setup(t)
	s, _, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil {
		t.Fatal(err)
	}
	clock := protocol.SystemClock()
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin: origin, MachineID: "m_1", KeyVersion: 1, Owner: owner(),
		Policy: policy{}, Resources: resources, Clock: clock,
	})
	if err != nil {
		t.Fatal(err)
	}
	anchors, err := protocol.NewAnchorSet(s.Anchors())
	if err != nil {
		t.Fatal(err)
	}
	v.SetSession(protocol.Session{Anchors: anchors, CPTime: protocol.NewCPTime(now, clock.Now())})

	req := []byte(`{"key":"op-1","kind":"terminal.create","target":{"kind":"machine","id":"m_1"},"args":{}}`)
	rqh := protocol.RequestHash(req)
	op := protocol.OperationClaims{PermitClaims: claims(), OpKey: "op-1", RequestHash: protocol.EncodeBase64URL(rqh[:])}
	op.Resource, op.Action = "m_1", protocol.ActTerminalCreate
	permit, err := s.SignOperation(op, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, _, err := v.ForOperationRequest([]byte(permit), req); err != nil {
		t.Fatalf("host refused the CP's operation permit: %v", err)
	}

	var fp protocol.Fingerprint
	fp[0] = 1
	conn := protocol.ConnectionClaims{
		PermitClaims: claims(), SessionID: token.RandomID16(), CID: token.RandomID16(),
		Transport: protocol.TransportAuto, Confirmation: protocol.Confirmation{X5tS256: fp.X5tS256()},
	}
	conn.Resource, conn.Action = "trm_01JABCDEFGHJKMNPQRSTVWXYZ0", protocol.ActTerminalAttach
	cp, err := s.SignConnection(conn, now)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := v.VerifyConnection([]byte(cp), protocol.ConnBinding{CID: conn.CID, LocalFP: fp})
	if err != nil {
		t.Fatalf("host refused the CP's connection permit: %v", err)
	}
	lease.Close()

	// The signer refuses to sign for another issuer, and protocol's own
	// validation still applies.
	bad := op
	bad.Issuer = "https://evil.test"
	if _, err := s.SignOperation(bad, now); err == nil {
		t.Error("signed for another issuer")
	}
	bad = op
	bad.Resource = "trm_01JABCDEFGHJKMNPQRSTVWXYZ0" // terminal.create targets the machine
	if _, err := s.SignOperation(bad, now); err == nil {
		t.Error("signed an invalid scope")
	}
}
