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

// Package state is the engine's durable state (ADR-0004 §8): one atomic,
// 0600 state.json in a 0700 directory, holding resources, operations, the
// inventory sequence, the policy epoch and revocations, and a 0600
// journal.log beside it.
//
// The schema is read before anything else and a newer schema is never
// rewritten or renamed: the engine runs degraded. A corrupt file is renamed
// aside and a fresh state with a new state_id begins. A row that fails
// validation is quarantined: kept on disk byte for byte, not served.
package state

import (
	"bytes"
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// SchemaVersion is the state.json schema this binary reads and writes.
const SchemaVersion = 1

// Revoked is one persisted revocation; NotAfter is in CP time.
type Revoked struct {
	PermitID string    `json:"permit_id"`
	NotAfter time.Time `json:"not_after"`
}

// TerminalRecord is a terminal row's kind-specific part.
type TerminalRecord struct {
	Spec    resource.TerminalSpec   `json:"spec"`
	Status  resource.TerminalStatus `json:"status"`
	Local   resource.TerminalLocal  `json:"local"`
	EndedAt *time.Time              `json:"ended_at,omitempty"`
}

// AppRecord is an app row's kind-specific part.
type AppRecord struct {
	Spec         resource.AppSpec         `json:"spec"`
	Pin          resource.ListenerPin     `json:"listener_uid"`
	Reachability resource.AppReachability `json:"reachability"`
}

// Resource is one resource row: the envelope plus exactly one kind part.
type Resource struct {
	resource.Meta
	Terminal *TerminalRecord `json:"terminal,omitempty"`
	App      *AppRecord      `json:"app,omitempty"`
}

// State is the decoded state.json.
type State struct {
	Schema         int
	StateID        string
	InventorySeq   uint64
	PolicyEpochMax uint64
	Revoked        []Revoked
	Resources      []Resource           // valid rows
	Quarantined    []json.RawMessage    // rows that failed Validate, kept verbatim
	Operations     []resource.Operation // the journal of operations, 30 days
}

// file is the on-disk shape.
type file struct {
	Schema         int                  `json:"schema"`
	StateID        string               `json:"state_id"`
	InventorySeq   uint64               `json:"inventory_seq"`
	PolicyEpochMax uint64               `json:"policy_epoch_max"`
	Revoked        []Revoked            `json:"revoked"`
	Resources      []json.RawMessage    `json:"resources"`
	Operations     []resource.Operation `json:"operations"`
}

// NewStateID returns 128 random bits, base64url (the wire id16 format).
func NewStateID() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(fmt.Sprintf("state: crypto/rand failed: %v", err))
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

// Fresh is a new, empty state with a new state_id.
func Fresh() *State {
	return &State{Schema: SchemaVersion, StateID: NewStateID(), Revoked: []Revoked{}, Operations: []resource.Operation{}}
}

// Marshal encodes st as state.json.
func (st *State) Marshal() ([]byte, error) {
	f := file{Schema: st.Schema, StateID: st.StateID, InventorySeq: st.InventorySeq, PolicyEpochMax: st.PolicyEpochMax,
		Revoked: st.Revoked, Operations: st.Operations, Resources: []json.RawMessage{}}
	if f.Revoked == nil {
		f.Revoked = []Revoked{}
	}
	if f.Operations == nil {
		f.Operations = []resource.Operation{}
	}
	for _, r := range st.Resources {
		b, err := json.Marshal(r)
		if err != nil {
			return nil, err
		}
		f.Resources = append(f.Resources, b)
	}
	f.Resources = append(f.Resources, st.Quarantined...)
	return json.MarshalIndent(f, "", " ")
}

// Clone deep-copies st field by field (no encoding round trip: every
// write clones, so its cost matters; review 1 S4). Quarantined rows are
// never modified in place and are shared.
func (st *State) Clone() *State {
	c := *st
	c.Revoked = append([]Revoked{}, st.Revoked...)
	c.Quarantined = append([]json.RawMessage(nil), st.Quarantined...)
	c.Resources = make([]Resource, len(st.Resources))
	for i, r := range st.Resources {
		if r.Terminal != nil {
			t := *r.Terminal
			t.Status.ExitCode = clonePtr(t.Status.ExitCode)
			t.Status.LastAttachedAt = clonePtr(t.Status.LastAttachedAt)
			t.Status.Local = clonePtr(t.Status.Local)
			t.EndedAt = clonePtr(t.EndedAt)
			r.Terminal = &t
		}
		if r.App != nil {
			a := *r.App
			r.App = &a
		}
		c.Resources[i] = r
	}
	c.Operations = make([]resource.Operation, len(st.Operations))
	for i, op := range st.Operations {
		op.FinishedAt = clonePtr(op.FinishedAt)
		if op.Error != nil {
			e := *op.Error
			e.Listener = clonePtr(e.Listener)
			op.Error = &e
		}
		c.Operations[i] = op
	}
	return &c
}

func clonePtr[T any](p *T) *T {
	if p == nil {
		return nil
	}
	v := *p
	return &v
}

// PeekSchema decodes only {"schema": N}. Every other member is skipped
// unread, so a newer schema with incompatible members is still recognised.
func PeekSchema(b []byte) (int, error) {
	n, _, err := peek(b)
	return n, err
}

// peek decodes only "schema" and "state_id". The state_id of a newer
// schema is reported only if it is a well-formed id16 string; it is as
// safe to read as the schema number (review 1 S8).
func peek(b []byte) (int, string, error) {
	var p struct {
		Schema  *int            `json:"schema"`
		StateID json.RawMessage `json:"state_id"`
	}
	if err := json.Unmarshal(b, &p); err != nil {
		return 0, "", err
	}
	if p.Schema == nil || *p.Schema < 1 {
		return 0, "", fmt.Errorf("state: no schema")
	}
	var id string
	if json.Unmarshal(p.StateID, &id) != nil || !validStateID(id) {
		id = ""
	}
	return *p.Schema, id, nil
}

// Decode decodes a schema-1 state.json strictly. Rows that fail to decode
// or Validate are returned in Quarantined with their errors in bad; a file
// that is not a schema-1 state at all is an error (corrupt).
func Decode(b []byte) (*State, []error, error) {
	var f file
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	if err := dec.Decode(&f); err != nil {
		return nil, nil, fmt.Errorf("state: %w", err)
	}
	if dec.More() {
		return nil, nil, fmt.Errorf("state: trailing data")
	}
	if f.Schema != SchemaVersion {
		return nil, nil, fmt.Errorf("state: schema %d", f.Schema)
	}
	if !validStateID(f.StateID) {
		return nil, nil, fmt.Errorf("state: bad state_id")
	}
	st := &State{Schema: f.Schema, StateID: f.StateID, InventorySeq: f.InventorySeq, PolicyEpochMax: f.PolicyEpochMax,
		Revoked: f.Revoked, Operations: f.Operations}
	if st.Revoked == nil {
		st.Revoked = []Revoked{}
	}
	if st.Operations == nil {
		st.Operations = []resource.Operation{}
	}
	var bad []error
	seen := map[string]bool{}
	for _, raw := range f.Resources {
		var r Resource
		d := json.NewDecoder(bytes.NewReader(raw))
		d.DisallowUnknownFields()
		err := d.Decode(&r)
		if err == nil {
			err = Validate(r)
		}
		if err == nil && seen[r.Ref.ID] {
			err = fmt.Errorf("duplicate id %s", r.Ref.ID)
		}
		if err != nil {
			bad = append(bad, err)
			st.Quarantined = append(st.Quarantined, append(json.RawMessage(nil), raw...))
			continue
		}
		seen[r.Ref.ID] = true
		st.Resources = append(st.Resources, r)
	}
	return st, bad, nil
}

func validStateID(s string) bool {
	b, err := base64.RawURLEncoding.Strict().DecodeString(s)
	return err == nil && len(b) == 16
}

// Validate checks one row on load (§8): a well-formed ID of its kind, a
// valid label, exactly the kind part its kind has, and, for an app, the
// resolver's Validate.
func Validate(r Resource) error {
	if !resource.ValidRef(r.Ref) {
		return fmt.Errorf("bad ref %+v", r.Ref)
	}
	if err := resource.ValidateLabel(r.Label); err != nil {
		return err
	}
	switch r.Ref.Kind {
	case resource.KindTerminal:
		if r.Terminal == nil || r.App != nil {
			return fmt.Errorf("terminal row without its terminal part")
		}
		switch r.Terminal.Status.State {
		case resource.TermStarting, resource.TermRunning, resource.TermStopping, resource.TermStopped,
			resource.TermExited, resource.TermLost, resource.TermFailed:
		default:
			return fmt.Errorf("terminal state %q", r.Terminal.Status.State)
		}
		if r.Terminal.Local.Session != "" && r.Terminal.Local.Session != "lem-"+r.Ref.ID {
			return fmt.Errorf("terminal session name does not match its id")
		}
		if strings.ContainsAny(r.Terminal.Spec.Cwd, "#;") {
			return fmt.Errorf("terminal cwd not allowed")
		}
	case resource.KindApp:
		if r.App == nil || r.Terminal != nil {
			return fmt.Errorf("app row without its app part")
		}
		if err := resource.ValidateUpstream(r.App.Spec.Upstream); err != nil {
			return err
		}
	}
	return nil
}

// QuarantinedRef best-effort reads the ref of a quarantined row, so that
// app.delete can remove it (§5: quarantined -> app.delete).
func QuarantinedRef(raw json.RawMessage) (resource.Ref, bool) {
	var r struct {
		Ref resource.Ref `json:"ref"`
	}
	if json.Unmarshal(raw, &r) != nil || !resource.ValidRef(r.Ref) {
		return resource.Ref{}, false
	}
	return r.Ref, true
}

// Find returns the index of the row with id, or -1.
func (st *State) Find(id string) int {
	for i := range st.Resources {
		if st.Resources[i].Ref.ID == id {
			return i
		}
	}
	return -1
}

// CapOperations bounds the operation log by count, beside the 30-day
// retention: the oldest refused operations beyond maxRefused go first,
// then the oldest finished ones beyond maxFinished. Unfinished operations
// are never dropped. Operations are appended in creation order.
func (st *State) CapOperations(maxFinished, maxRefused int) {
	finished, refused := 0, 0
	for _, op := range st.Operations {
		if op.State.Finished() {
			finished++
			if op.Refused {
				refused++
			}
		}
	}
	if finished <= maxFinished && refused <= maxRefused {
		return
	}
	kept := st.Operations[:0]
	for _, op := range st.Operations {
		switch {
		case !op.State.Finished():
		case op.Refused && refused > maxRefused:
			refused--
			finished--
			continue
		case finished > maxFinished:
			finished--
			if op.Refused {
				refused--
			}
			continue
		}
		kept = append(kept, op)
	}
	st.Operations = kept
}

// FindOp returns the operation with id, or nil.
func (st *State) FindOp(id string) *resource.Operation {
	for i := range st.Operations {
		if st.Operations[i].ID == id {
			return &st.Operations[i]
		}
	}
	return nil
}
