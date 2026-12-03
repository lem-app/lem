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
	"fmt"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// S8: a newer-schema file's own state_id is reported, peeked without a
// full parse; a malformed one is not.
func TestStoredStateIDWhenDegraded(t *testing.T) {
	d := dir(t)
	id := NewStateID()
	path := filepath.Join(d, FileName)
	_ = os.WriteFile(path, []byte(fmt.Sprintf(`{"schema":7,"state_id":%q,"resources":"opaque"}`, id)), 0o600)
	s, _ := open(t, d, true)
	if s.StoredStateID() != id {
		t.Fatalf("stored state_id %q, want %q", s.StoredStateID(), id)
	}
	_ = os.WriteFile(path, []byte(`{"schema":7,"state_id":{"not":"an id"}}`), 0o600)
	if s, _ = open(t, d, true); s.StoredStateID() != "" || s.Degraded() == "" {
		t.Fatalf("malformed stored id: %q", s.StoredStateID())
	}
}

// X15: a terminal row whose recorded session name is not lem-<its id> is
// quarantined on load.
func TestSessionNameCheckedOnLoad(t *testing.T) {
	now := time.Now().UTC()
	id := resource.NewID(resource.PrefixTerminal, now)
	r := Resource{Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindTerminal, ID: id}, Label: "t", CreatedAt: now, UpdatedAt: now},
		Terminal: &TerminalRecord{Status: resource.TerminalStatus{State: resource.TermRunning}, Local: resource.TerminalLocal{Session: "lem-" + id}}}
	if err := Validate(r); err != nil {
		t.Fatal(err)
	}
	r.Terminal.Local.Session = "lem-trm_other"
	if err := Validate(r); err == nil {
		t.Fatal("a row naming another session loaded")
	}
}

// Clone is deep: changing the copy leaves the original alone.
func TestCloneIsDeep(t *testing.T) {
	now := time.Now().UTC()
	code := 3
	st := Fresh()
	st.Resources = []Resource{{Meta: resource.Meta{Ref: resource.Ref{Kind: resource.KindTerminal, ID: resource.NewID(resource.PrefixTerminal, now)}, Label: "t"},
		Terminal: &TerminalRecord{Status: resource.TerminalStatus{State: resource.TermRunning, ExitCode: &code, LastAttachedAt: &now}, EndedAt: &now}},
		appRow("127.0.0.1:1")}
	st.Operations = []resource.Operation{{ID: "op", FinishedAt: &now, Error: resource.Errorf(resource.ErrBusy, "b", "")}}
	st.Revoked = []Revoked{{PermitID: "p"}}
	before, _ := st.Marshal()
	c := st.Clone()
	if !reflect.DeepEqual(mustMarshal(t, c), before) {
		t.Fatal("clone differs")
	}
	*c.Resources[0].Terminal.Status.ExitCode = 9
	c.Resources[0].Terminal.Status.State = resource.TermExited
	*c.Resources[0].Terminal.EndedAt = now.Add(time.Hour)
	c.Resources[1].App.Reachability = resource.AppReachable
	c.Operations[0].Error.Code = resource.ErrInternal
	*c.Operations[0].FinishedAt = now.Add(time.Hour)
	c.Revoked[0].PermitID = "q"
	if after, _ := st.Marshal(); !bytes.Equal(after, before) {
		t.Fatal("changing the clone changed the original")
	}
}

// S4: the operation log is capped by count, refused operations first.
func TestCapOperations(t *testing.T) {
	st := Fresh()
	now := time.Now()
	for i := 0; i < 400; i++ {
		op := resource.Operation{ID: fmt.Sprintf("op%d", i), State: resource.OpSucceeded, FinishedAt: &now}
		if i%2 == 0 {
			op.State, op.Refused = resource.OpFailed, true
		}
		st.Operations = append(st.Operations, op)
	}
	st.Operations = append(st.Operations, resource.Operation{ID: "running", State: resource.OpRunning})
	st.CapOperations(resource.MaxFinishedOps, resource.MaxRefusedOps)
	finished, refused := 0, 0
	for _, op := range st.Operations {
		if op.State.Finished() {
			finished++
		}
		if op.Refused {
			refused++
		}
	}
	if finished > resource.MaxFinishedOps || refused > resource.MaxRefusedOps || st.Operations[len(st.Operations)-1].ID != "running" {
		t.Fatalf("finished %d refused %d", finished, refused)
	}
	if st.Operations[len(st.Operations)-2].ID != "op399" {
		t.Fatal("the newest finished operation was dropped")
	}
}

// S5: the journal rotates at its size cap and never holds more than
// JournalFiles files; Prune refuses an unreadable file instead of
// truncating it.
func TestJournalRotationAndPruneError(t *testing.T) {
	d := dir(t)
	j := OpenJournal(d)
	j.maxBytes = 4 << 10
	for i := 0; i < 500; i++ {
		if err := j.Append(Entry{Time: time.Now(), Event: "admission", Resource: strings.Repeat("x", 40)}); err != nil {
			t.Fatal(err)
		}
	}
	j.Close()
	ents, _ := os.ReadDir(d)
	var total int64
	n := 0
	for _, e := range ents {
		if strings.HasPrefix(e.Name(), JournalName) {
			fi, _ := e.Info()
			total += fi.Size()
			n++
		}
	}
	if n != JournalFiles || total > int64(JournalFiles)*j.maxBytes {
		t.Fatalf("%d journal files, %d bytes", n, total)
	}
	huge := append(bytes.Repeat([]byte("y"), 3*maxEntryBytes), '\n')
	path := filepath.Join(d, JournalName)
	_ = os.WriteFile(path, huge, 0o600)
	if err := j.Prune(time.Now(), resource.Retention); err == nil {
		t.Fatal("prune ignored an unreadable line")
	}
	if b, _ := os.ReadFile(path); !bytes.Equal(b, huge) {
		t.Fatal("prune truncated the journal")
	}
	if err := j.Append(Entry{Event: "x", Args: []byte(`"` + strings.Repeat("z", 2*maxEntryBytes) + `"`)}); err != nil {
		t.Fatal(err)
	}
}
