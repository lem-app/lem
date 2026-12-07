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
	"sort"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// SchemaVersion is the newest state.json schema this binary reads and
// writes. Schema 2 adds shares and share tombstones (ADR-0010 §6.1); a
// state holding neither is still written as schema 1, so an engine that
// predates sharing reads it as before. One that holds shares stops such an
// engine (it runs degraded, newer_schema, and rewrites nothing) instead of
// letting it read a state whose shares it would not enforce or keep.
// Schema 3 (ADR-0013 §5.2) adds an app share's program pin; it is written
// only while the engine holds a share of an app, so that an engine at
// schema 2 (v0.1.7 and v0.1.8, which would admit an app's guests without
// the pin) never reads one.
const SchemaVersion = SchemaAppShares

// ReleaseSchema is the state schema a release's manifest declares (format
// state, ADR-0005 §8.3): the one every engine writes, schema 1. Schema 2
// is written only once the engine holds a share, which needs a control
// plane with sharing on and the owner's confirmation; the rollback floor
// reads the schema on disk, so a rollback across a written share is
// refused as for any format change, while an update to this release asks
// no consent for a format most machines never write (and a
// non-interactive update, curl | sh, still goes through).
const ReleaseSchema = schemaBase

const (
	schemaBase      = 1
	SchemaShares    = 2
	SchemaAppShares = 3
)

// MaxShares bounds the shares one engine holds (the inventory's grants).
const MaxShares = 256

// MaxShareTombstones bounds the revoked share IDs one engine keeps. A
// tombstone lives protocol.ShareTombstoneRetention (minutes); past the
// bound, those that expire first go first, so state.json stays small
// whatever policy.revoke sends (review finding 4, #190).
const MaxShareTombstones = 4096

// Share is one share the engine holds (ADR-0010 §6.1): the authority for
// a non-owner's admission. NotAfter and CreatedAt are CP time.
type Share struct {
	ID        string        `json:"id"`
	Resource  resource.Ref  `json:"resource"`
	Grantee   string        `json:"grantee"` // a Lem user ID
	Role      protocol.Role `json:"role"`
	NotAfter  time.Time     `json:"not_after"`
	Display   string        `json:"display,omitempty"`
	OpID      string        `json:"op_id"`
	CreatedAt time.Time     `json:"created_at"`
	// Program is an app share's program pin (schema 3), never sent
	// anywhere; nil on a terminal share.
	Program *ProgramPin `json:"program,omitempty"`
}

// Program pin states (ADR-0013 §5.2).
const (
	// PinPending: nothing (of the app's UID) listened when the share was
	// granted or repinned; the program is pinned at the next dial.
	PinPending = "pending"
	// PinUID: the app's listener is another user's, or the app is pinned
	// "none": no program can be read, and the UID pin alone holds.
	PinUID = "uid"
	// PinProgram: the program is pinned (Salt, Hash).
	PinProgram = "program"
)

// ProgramPin is what an app share's guests may be served by: Hash is
// SHA-256(Salt ‖ the program's digest, loopback.ProgramDigest), both
// base64url, so the state holds nothing from which the program's
// arguments could be read back.
type ProgramPin struct {
	State string `json:"state"`
	Salt  string `json:"salt,omitempty"`
	Hash  string `json:"hash,omitempty"`
}

func (p *ProgramPin) valid() bool {
	if p == nil {
		return false
	}
	switch p.State {
	case PinPending, PinUID:
		return p.Salt == "" && p.Hash == ""
	case PinProgram:
		s, err1 := base64.RawURLEncoding.DecodeString(p.Salt)
		h, err2 := base64.RawURLEncoding.DecodeString(p.Hash)
		return err1 == nil && err2 == nil && len(s) == 16 && len(h) == 32
	}
	return false
}

// Protocol is the share as the verifier reads it.
func (s Share) Protocol() protocol.Share {
	return protocol.Share{ID: s.ID, Subject: s.Grantee, Resource: s.Resource, Role: s.Role, NotAfter: s.NotAfter}
}

// ShareTombstone keeps a revoked share's ID until NotAfter (CP time), so
// that it is never added again (ADR-0010 §6.2).
type ShareTombstone struct {
	ID       string    `json:"id"`
	NotAfter time.Time `json:"not_after"`
}

// validShare is the load-time check of one share: a row that fails it is
// dropped, never served (a share grants access; dropping one only takes
// access away).
func validShare(s Share) bool {
	kind, ok := protocol.RoleKind(s.Role)
	// An app share always carries its program pin, and only it does: an
	// app share without one (an engine at schema 2 could only have been
	// sent it by a control plane that should not have) is dropped, never
	// served unpinned.
	return protocol.ValidShareID(s.ID) && ok && s.Resource.Kind == kind && resource.ValidRef(s.Resource) &&
		s.Grantee != "" && len(s.Grantee) <= 255 && !s.NotAfter.IsZero() &&
		(kind == resource.KindApp) == (s.Program != nil) && (s.Program == nil || s.Program.valid())
}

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
	// Shares and ShareTombstones (schema 2): every write keeps only the
	// shares whose resource is present and, for a terminal, not ended
	// (ADR-0010 §8.4: an ended resource's shares end with it).
	Shares          []Share
	ShareTombstones []ShareTombstone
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
	// Schema 2 only.
	Shares          []Share          `json:"shares,omitempty"`
	ShareTombstones []ShareTombstone `json:"share_tombstones,omitempty"`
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
	return &State{Schema: schemaBase, StateID: NewStateID(), Revoked: []Revoked{}, Operations: []resource.Operation{}}
}

// Marshal encodes st as state.json: schema 3 if it holds a share of an
// app, else 2 if it holds shares or share tombstones, else schema 1
// (SchemaVersion).
func (st *State) Marshal() ([]byte, error) {
	schema := schemaBase
	if len(st.Shares) > 0 || len(st.ShareTombstones) > 0 {
		schema = SchemaShares
	}
	for _, s := range st.Shares {
		if s.Program != nil {
			schema = SchemaAppShares
		}
	}
	f := file{Schema: schema, StateID: st.StateID, InventorySeq: st.InventorySeq, PolicyEpochMax: st.PolicyEpochMax,
		Revoked: st.Revoked, Operations: st.Operations, Resources: []json.RawMessage{},
		Shares: st.Shares, ShareTombstones: st.ShareTombstones}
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
	c.Shares = append([]Share(nil), st.Shares...)
	for i := range c.Shares {
		c.Shares[i].Program = clonePtr(c.Shares[i].Program)
	}
	c.ShareTombstones = append([]ShareTombstone(nil), st.ShareTombstones...)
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

// Decode decodes a schema-1, 2 or 3 state.json strictly. Rows that fail
// to decode or Validate are returned in Quarantined with their errors in
// bad; a share that fails validShare, repeats an ID or carries a program
// pin below schema 3, is dropped with its error in bad. A file that is not
// such a state at all is an error (corrupt), schema-1 with shares included.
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
	if f.Schema != schemaBase && f.Schema != SchemaShares && f.Schema != SchemaAppShares {
		return nil, nil, fmt.Errorf("state: schema %d", f.Schema)
	}
	if f.Schema == schemaBase && (f.Shares != nil || f.ShareTombstones != nil) {
		return nil, nil, fmt.Errorf("state: shares in a schema-1 state")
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
	shareSeen := map[string]bool{}
	for _, s := range f.Shares {
		if !validShare(s) || shareSeen[s.ID] || len(st.Shares) >= MaxShares || (s.Program != nil && f.Schema < SchemaAppShares) {
			bad = append(bad, fmt.Errorf("share %q dropped", s.ID))
			continue
		}
		shareSeen[s.ID] = true
		st.Shares = append(st.Shares, s)
	}
	for _, t := range f.ShareTombstones {
		if protocol.ValidShareID(t.ID) {
			st.ShareTombstones = append(st.ShareTombstones, t)
		}
	}
	st.boundTombstones()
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

// FindShare returns the index of the share with id, or -1.
func (st *State) FindShare(id string) int {
	for i := range st.Shares {
		if st.Shares[i].ID == id {
			return i
		}
	}
	return -1
}

// Tombstoned reports whether id is a revoked share's, kept until its
// tombstone's not_after.
func (st *State) Tombstoned(id string) bool {
	for _, t := range st.ShareTombstones {
		if t.ID == id {
			return true
		}
	}
	return false
}

// PruneExpired drops the shares and tombstones whose not_after has passed
// at cpNow. Store.Update runs it on every write once CP time is known, so
// state.json goes back to schema 1 when nothing is held any more (review
// finding 4, #190).
func (st *State) PruneExpired(cpNow time.Time) {
	if len(st.ShareTombstones) > 0 {
		kept := st.ShareTombstones[:0]
		for _, t := range st.ShareTombstones {
			if t.NotAfter.After(cpNow) {
				kept = append(kept, t)
			}
		}
		st.ShareTombstones = kept
	}
	if len(st.Shares) > 0 {
		kept := st.Shares[:0]
		for _, s := range st.Shares {
			if s.NotAfter.After(cpNow) {
				kept = append(kept, s)
			}
		}
		st.Shares = kept
	}
	if len(st.Shares) == 0 {
		st.Shares = nil
	}
	if len(st.ShareTombstones) == 0 {
		st.ShareTombstones = nil
	}
}

// boundTombstones keeps the MaxShareTombstones that expire last.
func (st *State) boundTombstones() {
	if len(st.ShareTombstones) <= MaxShareTombstones {
		return
	}
	sort.SliceStable(st.ShareTombstones, func(i, j int) bool {
		return st.ShareTombstones[i].NotAfter.After(st.ShareTombstones[j].NotAfter)
	})
	st.ShareTombstones = st.ShareTombstones[:MaxShareTombstones]
}

// PruneShares keeps only the shares whose resource is present, of the
// share's kind and, for a terminal, not ended (ADR-0010 §8.4). Store.Update
// runs it on every write, so a share never outlives its resource in
// state.json.
func (st *State) PruneShares() {
	if len(st.Shares) == 0 {
		return
	}
	kept := st.Shares[:0]
	for _, s := range st.Shares {
		i := st.Find(s.Resource.ID)
		if i < 0 || st.Resources[i].Ref.Kind != s.Resource.Kind {
			continue
		}
		if t := st.Resources[i].Terminal; t != nil && (t.Status.State.Ended() || t.Status.State == resource.TermStopping) {
			continue
		}
		kept = append(kept, s)
	}
	st.Shares = kept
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
