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

package state

import (
	"bytes"
	"errors"
	"net/netip"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func dir(t *testing.T) string {
	t.Helper()
	d := filepath.Join(t.TempDir(), "lem")
	if err := CheckDir(d, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	return d
}

func open(t *testing.T, d string, key bool) (*Store, Opened) {
	t.Helper()
	s, op, err := Open(d, key, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	return s, op
}

func appRow(addr string) Resource {
	now := time.Now().UTC()
	return Resource{
		Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindApp, ID: resource.NewID(resource.PrefixApp, now)}, Label: "app", CreatedAt: now, UpdatedAt: now},
		App:  &AppRecord{Spec: resource.AppSpec{Upstream: resource.Upstream{Kind: resource.UpstreamLoopback, Addr: netip.MustParseAddrPort(addr)}}},
	}
}

func TestFreshAndReopen(t *testing.T) {
	d := dir(t)
	s, op := open(t, d, false)
	if op.Lost || op.Degraded != "" {
		t.Fatalf("first start: %+v", op)
	}
	id := s.Snapshot().StateID
	if err := s.Update(func(st *State) error { st.Resources = append(st.Resources, appRow("127.0.0.1:8080")); return nil }); err != nil {
		t.Fatal(err)
	}
	s2, op2 := open(t, d, true)
	if op2.Lost || s2.Snapshot().StateID != id || len(s2.Snapshot().Resources) != 1 {
		t.Fatalf("reopen: %+v %+v", op2, s2.Snapshot())
	}
	fi, _ := os.Stat(filepath.Join(d, FileName))
	di, _ := os.Stat(d)
	if fi.Mode().Perm() != 0o600 || di.Mode().Perm() != 0o700 {
		t.Fatalf("modes %v %v", fi.Mode(), di.Mode())
	}
}

// A corrupt state.json, and a missing one with key
// material present, start a new state_id and report state loss; the
// corrupt file is moved aside, not deleted.
func TestStateLossLineage(t *testing.T) {
	d := dir(t)
	s, _ := open(t, d, true)
	old := s.Snapshot().StateID
	if err := os.WriteFile(filepath.Join(d, FileName), []byte(`{"schema":1,"state_id":`), 0o600); err != nil {
		t.Fatal(err)
	}
	s2, op := open(t, d, true)
	if !op.Lost || op.CorruptPath == "" || s2.Snapshot().StateID == old {
		t.Fatalf("corrupt: %+v", op)
	}
	if b, err := os.ReadFile(op.CorruptPath); err != nil || !bytes.HasPrefix(b, []byte(`{"schema":1`)) {
		t.Fatalf("corrupt file not kept: %v", err)
	}
	mid := s2.Snapshot().StateID
	_ = os.Remove(filepath.Join(d, FileName))
	s3, op := open(t, d, true)
	if !op.Lost || s3.Snapshot().StateID == mid {
		t.Fatalf("missing with key material: %+v", op)
	}
	_ = os.Remove(filepath.Join(d, FileName))
	if _, op := open(t, d, false); op.Lost {
		t.Fatal("missing without key material is a first start, not state loss")
	}
}

// Enrollment of a new machine writes the first state.json (Create): the
// engine's first start, with key material, finds it and reports no state
// loss. The file is schema 1 (ReleaseSchema), which every release's
// `format state 1` reads, so enrollment raises no rollback floor.
func TestCreateFirstRunIsNotStateLoss(t *testing.T) {
	d := dir(t)
	created, err := Create(d)
	if err != nil || !created {
		t.Fatalf("Create: %v %v", created, err)
	}
	b, err := os.ReadFile(filepath.Join(d, FileName))
	if err != nil {
		t.Fatal(err)
	}
	if n, err := PeekSchema(b); err != nil || n != ReleaseSchema {
		t.Fatalf("the enrolled state's schema is %d (%v), want %d: it would raise the rollback floor", n, err, ReleaseSchema)
	}
	if fi, _ := os.Stat(filepath.Join(d, FileName)); fi.Mode().Perm() != 0o600 {
		t.Fatalf("mode %v", fi.Mode())
	}
	_, id, _ := peek(b)
	s, op := open(t, d, true)
	if op.Lost || op.Degraded != "" || op.CorruptPath != "" {
		t.Fatalf("the first start after enrollment reported %+v", op)
	}
	if st := s.Snapshot(); st.StateID != id || len(st.Resources) != 0 || len(st.Shares) != 0 {
		t.Fatalf("the first start did not keep the enrolled state: %+v", st)
	}
}

// Create never touches a state.json that is there, whatever it holds: a
// running engine's state (with an app share, schema 3) stays byte for
// byte, so the schema the rollback floor reads is unchanged.
func TestCreateKeepsAnExistingState(t *testing.T) {
	d := dir(t)
	path := filepath.Join(d, FileName)
	for _, body := range [][]byte{
		[]byte(`{"schema":3,"state_id":"AAAAAAAAAAAAAAAAAAAAAA","shares":[{"id":"s"}]}`),
		[]byte(`{"schema":1,"state_id":`), // corrupt: left for Open to move aside
	} {
		if err := os.WriteFile(path, body, 0o600); err != nil {
			t.Fatal(err)
		}
		if created, err := Create(d); err != nil || created {
			t.Fatalf("Create over an existing file: %v %v", created, err)
		}
		if got, _ := os.ReadFile(path); !bytes.Equal(got, body) {
			t.Fatalf("Create rewrote an existing state.json:\n%s", got)
		}
	}
}

// state loss is still detected once enrollment writes the first
// state. A state.json removed after the engine ran (by accident or to
// shed the grants it holds), or before its first start, is state loss
// with key material present: a new state_id and state_lost, never a
// first run. The control plane relies on it to end the shares the engine
// can no longer enforce.
func TestStateDeletedAfterEnrollmentIsStateLoss(t *testing.T) {
	d := dir(t)
	if _, err := Create(d); err != nil {
		t.Fatal(err)
	}
	s, op := open(t, d, true)
	if op.Lost {
		t.Fatal("the first start after enrollment reported state loss")
	}
	first := s.Snapshot().StateID
	if err := s.Update(func(st *State) error { st.Resources = append(st.Resources, appRow("127.0.0.1:8080")); return nil }); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(d, FileName)); err != nil {
		t.Fatal(err)
	}
	s2, op := open(t, d, true)
	if !op.Lost || s2.Snapshot().StateID == first || len(s2.Snapshot().Resources) != 0 {
		t.Fatalf("state.json deleted after the first run was not reported as state loss: %+v", op)
	}
	// Deleted again, before the next start: still loss, every time.
	second := s2.Snapshot().StateID
	if err := os.Remove(filepath.Join(d, FileName)); err != nil {
		t.Fatal(err)
	}
	if s3, op := open(t, d, true); !op.Lost || s3.Snapshot().StateID == second {
		t.Fatalf("state.json deleted again was not reported as state loss: %+v", op)
	}
	// Removed between enrollment and the engine's first start: there is no
	// telling that from a loss, and it is reported as one.
	d2 := dir(t)
	if _, err := Create(d2); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(filepath.Join(d2, FileName)); err != nil {
		t.Fatal(err)
	}
	if _, op := open(t, d2, true); !op.Lost {
		t.Fatalf("the enrolled state removed before the first start was not reported as state loss: %+v", op)
	}
}

// A schema-4 file (newer than this engine) whose resources member is not even an array stays
// byte-identical; the store is degraded and refuses every write.
func TestNewerSchemaNeverRewritten(t *testing.T) {
	d := dir(t)
	newer := []byte(`{"schema": 4, "state_id": "x", "resources": {"incompatible": true}, "future": [1,2,3]}`)
	path := filepath.Join(d, FileName)
	if err := os.WriteFile(path, newer, 0o600); err != nil {
		t.Fatal(err)
	}
	s, op := open(t, d, true)
	if op.Degraded != DegradedNewerSchema || op.Lost || s.Snapshot() != nil {
		t.Fatalf("newer schema: %+v", op)
	}
	if err := s.Update(func(*State) error { return nil }); resource.CodeOf(err) != resource.ErrStateUnavailable {
		t.Fatalf("write while degraded: %v", err)
	}
	_ = s.RaiseEpoch(9)
	_ = s.Revoke(9, []string{"p"}, time.Now())
	if got, _ := os.ReadFile(path); !bytes.Equal(got, newer) {
		t.Fatalf("newer-schema file changed:\n%s", got)
	}
	ents, _ := os.ReadDir(d)
	for _, e := range ents {
		if strings.Contains(e.Name(), "corrupt") {
			t.Fatalf("newer-schema file renamed aside: %s", e.Name())
		}
	}
	if !s.Revoked("anything") || s.PolicyEpochMax() == 0 {
		t.Fatal("a degraded store must refuse every permit")
	}
}

// A pre-existing 0644 state.json.tmp ends up 0600; a symlinked .tmp
// is refused; a failed rename leaves the in-memory state unchanged.
func TestAtomicWrite(t *testing.T) {
	d := dir(t)
	s, _ := open(t, d, false)
	tmp := filepath.Join(d, tmpName)
	if err := os.WriteFile(tmp, []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(tmp, 0o644)
	s.rename = func(string, string) error { return nil } // keep the tmp to inspect it
	if err := s.Update(func(st *State) error { st.InventorySeq = 1; return nil }); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(tmp); fi.Mode().Perm() != 0o600 {
		t.Fatalf("pre-existing tmp mode %v", fi.Mode().Perm())
	}

	_ = os.Remove(tmp)
	target := filepath.Join(t.TempDir(), "elsewhere")
	if err := os.Symlink(target, tmp); err != nil {
		t.Fatal(err)
	}
	s.rename = os.Rename
	if err := s.Update(func(st *State) error { st.InventorySeq = 2; return nil }); err == nil {
		t.Fatal("wrote through a symlinked tmp")
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("symlink target created")
	}
	_ = os.Remove(tmp)

	before := s.Snapshot()
	s.rename = func(string, string) error { return errors.New("injected rename failure") }
	if err := s.Update(func(st *State) error { st.InventorySeq = 99; return nil }); err == nil {
		t.Fatal("rename failure not reported")
	}
	if s.Snapshot() != before || s.Snapshot().InventorySeq == 99 {
		t.Fatal("in-memory state swapped before the rename succeeded")
	}
}

// Quarantine: a row failing Validate is kept on disk byte for byte, not
// served; the rest of the file loads.
func TestQuarantineKeepsRow(t *testing.T) {
	d := dir(t)
	s, _ := open(t, d, false)
	if err := s.Update(func(st *State) error { st.Resources = append(st.Resources, appRow("127.0.0.1:8080")); return nil }); err != nil {
		t.Fatal(err)
	}
	path := filepath.Join(d, FileName)
	b, _ := os.ReadFile(path)
	b = bytes.Replace(b, []byte(`127.0.0.1:8080`), []byte(`10.0.0.1:8080`), 1)
	_ = os.WriteFile(path, b, 0o600)
	s2, op := open(t, d, false)
	if len(op.Quarantined) != 1 || len(s2.Snapshot().Resources) != 0 || len(s2.Snapshot().Quarantined) != 1 {
		t.Fatalf("quarantine: %+v", op)
	}
	if err := s2.Update(func(st *State) error { st.InventorySeq++; return nil }); err != nil {
		t.Fatal(err)
	}
	after, _ := os.ReadFile(path)
	if !bytes.Contains(after, []byte(`10.0.0.1:8080`)) {
		t.Fatal("quarantined row dropped on rewrite")
	}
	if ref, ok := QuarantinedRef(s2.Snapshot().Quarantined[0]); !ok || ref.Kind != resource.KindApp {
		t.Fatalf("quarantined ref %v %v", ref, ok)
	}
}

// Revocations and the epoch persist; the epoch only
// rises; revoked IDs are pruned after their retention.
func TestPolicyPersisted(t *testing.T) {
	d := dir(t)
	s, _ := open(t, d, true)
	cp := time.Unix(1_800_000_000, 0)
	if err := s.Revoke(5, []string{"P"}, cp); err != nil {
		t.Fatal(err)
	}
	if err := s.RaiseEpoch(3); err != nil {
		t.Fatal(err)
	}
	s2, _ := open(t, d, true)
	if !s2.Revoked("P") || s2.PolicyEpochMax() != 5 {
		t.Fatalf("after restart: revoked=%v epoch=%d", s2.Revoked("P"), s2.PolicyEpochMax())
	}
	if err := s2.Revoke(5, nil, cp.Add(time.Hour)); err != nil {
		t.Fatal(err)
	}
	if s2.Revoked("P") {
		t.Fatal("revocation kept past its retention")
	}
}

// A revoked permit ID is kept 180 s of CP time from receipt, longer than
// any connection permit lives, and is dropped only after that.
func TestRevokedPermitIDKept180Seconds(t *testing.T) {
	s, _ := open(t, dir(t), true)
	cp := time.Unix(1_800_000_000, 0)
	if err := s.Revoke(0, []string{"P"}, cp); err != nil {
		t.Fatal(err)
	}
	if err := s.Revoke(0, nil, cp.Add(179*time.Second)); err != nil {
		t.Fatal(err)
	}
	if !s.Revoked("P") {
		t.Fatal("a revoked permit ID was dropped 179 s after receipt, want it kept 180 s")
	}
	if err := s.Revoke(0, nil, cp.Add(180*time.Second)); err != nil {
		t.Fatal(err)
	}
	if s.Revoked("P") {
		t.Fatal("a revoked permit ID was still kept 180 s after receipt, want it dropped then")
	}
}

func TestCheckDir(t *testing.T) {
	// Root, and a directory owned by another UID, are refused.
	if err := CheckDir(t.TempDir(), 0); err == nil {
		t.Fatal("euid 0 accepted")
	}
	if os.Geteuid() != 0 {
		if err := CheckDir("/", os.Geteuid()); err == nil {
			t.Fatal("a root-owned directory accepted")
		}
	}
	d := filepath.Join(t.TempDir(), "s")
	_ = os.Mkdir(d, 0o755)
	if err := CheckDir(d, os.Geteuid()); err != nil {
		t.Fatal(err)
	}
	if fi, _ := os.Stat(d); fi.Mode().Perm() != 0o700 {
		t.Fatalf("mode %v", fi.Mode().Perm())
	}
	link := filepath.Join(t.TempDir(), "link")
	_ = os.Symlink(d, link)
	if err := CheckDir(link, os.Geteuid()); err == nil {
		t.Fatal("a symlinked state directory accepted")
	}
}

func TestJournalPruneAndMode(t *testing.T) {
	d := dir(t)
	j := OpenJournal(d)
	now := time.Now()
	_ = j.Append(Entry{Time: now.Add(-31 * 24 * time.Hour), Event: "operation", OpID: "old"})
	_ = j.Append(Entry{Time: now, Event: "operation", OpID: "new"})
	if err := j.Prune(now, resource.Retention); err != nil {
		t.Fatal(err)
	}
	b, _ := os.ReadFile(filepath.Join(d, JournalName))
	if bytes.Contains(b, []byte(`"old"`)) || !bytes.Contains(b, []byte(`"new"`)) {
		t.Fatalf("prune: %s", b)
	}
	if fi, _ := os.Stat(filepath.Join(d, JournalName)); fi.Mode().Perm() != 0o600 {
		t.Fatalf("journal mode %v", fi.Mode().Perm())
	}
}

func FuzzOpenState(f *testing.F) {
	f.Add([]byte(`{"schema":1,"state_id":"AAAAAAAAAAAAAAAAAAAAAA","inventory_seq":0,"policy_epoch_max":0,"revoked":[],"resources":[],"operations":[]}`))
	f.Add([]byte(`{"schema":4,"resources":{}}`))
	f.Add([]byte(`{"schema":1,"resources":[{"ref":{"kind":"app","id":"x"}}]}`))
	f.Add([]byte(`[]`))
	f.Fuzz(func(t *testing.T, b []byte) {
		d := filepath.Join(t.TempDir(), "lem")
		if err := CheckDir(d, os.Geteuid()); err != nil {
			t.Skip()
		}
		path := filepath.Join(d, FileName)
		if err := os.WriteFile(path, b, 0o600); err != nil {
			t.Fatal(err)
		}
		s, op, err := Open(d, true, time.Now())
		if err != nil {
			t.Fatal(err)
		}
		if op.Degraded != "" {
			if got, _ := os.ReadFile(path); !bytes.Equal(got, b) {
				t.Fatal("newer-schema file changed")
			}
			return
		}
		st := s.Snapshot()
		for _, r := range st.Resources {
			if err := Validate(r); err != nil {
				t.Fatalf("served an invalid row: %v", err)
			}
		}
		if _, _, err := Decode(mustMarshal(t, st)); err != nil {
			t.Fatalf("state does not round-trip: %v", err)
		}
	})
}

func mustMarshal(t *testing.T, st *State) []byte {
	b, err := st.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	return b
}
