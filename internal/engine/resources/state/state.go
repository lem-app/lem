// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A newer schema is never rewritten or renamed (the engine runs degraded); a corrupt file is
// renamed aside; a row that fails validation is kept on disk byte for byte, never served.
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

// Schemas 2 (shares), 3 (app program pins) and 4 (services and machines' access) are written only while
// needed, so an older engine that would not enforce them runs degraded instead of reading them.
const SchemaVersion = SchemaMachines

// Every engine writes schema 1 until it holds a share, so an update to this release asks no
// format consent and curl | sh still goes through.
const ReleaseSchema = schemaBase

const (
	schemaBase      = 1
	SchemaShares    = 2
	SchemaAppShares = 3
	SchemaMachines  = 4
)

const MaxShares = 256

// Past the bound, those that expire first go first, so state.json stays small whatever policy.revoke sends.
const MaxShareTombstones = 4096

type Share struct {
	ID        string        `json:"id"`
	Resource  resource.Ref  `json:"resource"`
	Grantee   string        `json:"grantee"`
	Role      protocol.Role `json:"role"`
	NotAfter  time.Time     `json:"not_after"`
	Display   string        `json:"display,omitempty"`
	OpID      string        `json:"op_id"`
	CreatedAt time.Time     `json:"created_at"`
	Program   *ProgramPin   `json:"program,omitempty"`
}

const (
	PinUID     = "uid"
	PinProgram = "program"
)

// Salted hash, so the state holds nothing from which the program's arguments could be read back.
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
	case PinUID:
		return p.Salt == "" && p.Hash == ""
	case PinProgram:
		s, err1 := base64.RawURLEncoding.DecodeString(p.Salt)
		h, err2 := base64.RawURLEncoding.DecodeString(p.Hash)
		return err1 == nil && err2 == nil && len(s) == 16 && len(h) == 32
	}
	return false
}

func (s Share) Protocol() protocol.Share {
	return protocol.Share{ID: s.ID, Subject: s.Grantee, Resource: s.Resource, Role: s.Role, NotAfter: s.NotAfter}
}

type ShareTombstone struct {
	ID       string    `json:"id"`
	NotAfter time.Time `json:"not_after"`
}

// Dropped, never served: dropping a share only takes access away.
func validShare(s Share) bool {
	kind, ok := protocol.RoleKind(s.Role)
	// An app share without its program pin is dropped, never served unpinned.
	return protocol.ValidShareID(s.ID) && ok && s.Resource.Kind == kind && resource.ValidRef(s.Resource) &&
		s.Grantee != "" && len(s.Grantee) <= 255 && !s.NotAfter.IsZero() &&
		(kind == resource.KindApp) == (s.Program != nil) && (s.Program == nil || s.Program.valid())
}

type Revoked struct {
	PermitID string    `json:"permit_id"`
	NotAfter time.Time `json:"not_after"`
}

type TerminalRecord struct {
	Spec    resource.TerminalSpec   `json:"spec"`
	Status  resource.TerminalStatus `json:"status"`
	Local   resource.TerminalLocal  `json:"local"`
	EndedAt *time.Time              `json:"ended_at,omitempty"`
}

type AppRecord struct {
	Spec         resource.AppSpec         `json:"spec"`
	Pin          resource.ListenerPin     `json:"listener_uid"`
	Reachability resource.AppReachability `json:"reachability"`
}

type Resource struct {
	resource.Meta
	Terminal *TerminalRecord `json:"terminal,omitempty"`
	App      *AppRecord      `json:"app,omitempty"`
	Service  *ServiceRecord  `json:"service,omitempty"`
}

type State struct {
	Schema          int
	StateID         string
	InventorySeq    uint64
	PolicyEpochMax  uint64
	Revoked         []Revoked
	Resources       []Resource
	Quarantined     []json.RawMessage
	Operations      []resource.Operation
	Shares          []Share
	ShareTombstones []ShareTombstone
	MachineGrants   []MachineGrant
	Links           []Link

	// Which state of those two lists this is, in memory alone: new at each start, and whenever something
	// was taken away or altered. An operation names the one its maker saw.
	AccessRev string
}

type file struct {
	Schema          int                  `json:"schema"`
	StateID         string               `json:"state_id"`
	InventorySeq    uint64               `json:"inventory_seq"`
	PolicyEpochMax  uint64               `json:"policy_epoch_max"`
	Revoked         []Revoked            `json:"revoked"`
	Resources       []json.RawMessage    `json:"resources"`
	Operations      []resource.Operation `json:"operations"`
	Shares          []Share              `json:"shares,omitempty"`
	ShareTombstones []ShareTombstone     `json:"share_tombstones,omitempty"`
	MachineGrants   []MachineGrant       `json:"machine_grants,omitempty"`
	Links           []Link               `json:"links,omitempty"`
}

func NewStateID() string { return random16() }

func random16() string {
	var b [16]byte
	if _, err := rand.Read(b[:]); err != nil {
		panic(fmt.Sprintf("state: crypto/rand failed: %v", err))
	}
	return base64.RawURLEncoding.EncodeToString(b[:])
}

func Fresh() *State {
	return &State{Schema: schemaBase, StateID: NewStateID(), Revoked: []Revoked{}, Operations: []resource.Operation{}}
}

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
	if st.holdsMachines() {
		schema = SchemaMachines
	}
	f := file{Schema: schema, StateID: st.StateID, InventorySeq: st.InventorySeq, PolicyEpochMax: st.PolicyEpochMax,
		Revoked: st.Revoked, Operations: st.Operations, Resources: []json.RawMessage{},
		Shares: st.Shares, ShareTombstones: st.ShareTombstones, MachineGrants: st.MachineGrants, Links: st.Links}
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

// No encoding round trip: every write clones. Quarantined rows are never modified in place, so they are shared.
func (st *State) Clone() *State {
	c := *st
	c.Revoked = append([]Revoked{}, st.Revoked...)
	c.Shares = append([]Share(nil), st.Shares...)
	for i := range c.Shares {
		c.Shares[i].Program = clonePtr(c.Shares[i].Program)
	}
	c.ShareTombstones = append([]ShareTombstone(nil), st.ShareTombstones...)
	c.MachineGrants = append([]MachineGrant(nil), st.MachineGrants...)
	c.Links = append([]Link(nil), st.Links...)
	for i := range c.Links {
		c.Links[i].Listen = clonePtr(c.Links[i].Listen)
	}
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
		r.Service = clonePtr(r.Service)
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

// Every other member is skipped unread, so a newer schema is still recognised.
func PeekSchema(b []byte) (int, error) {
	n, _, err := peek(b)
	return n, err
}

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
	if f.Schema < schemaBase || f.Schema > SchemaVersion {
		return nil, nil, fmt.Errorf("state: schema %d", f.Schema)
	}
	if f.Schema == schemaBase && (f.Shares != nil || f.ShareTombstones != nil) {
		return nil, nil, fmt.Errorf("state: shares in a schema-1 state")
	}
	if f.Schema < SchemaMachines && (f.MachineGrants != nil || f.Links != nil) {
		return nil, nil, fmt.Errorf("state: machines' access in a schema-%d state", f.Schema)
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
	for _, id := range st.decodeMachines(f) {
		bad = append(bad, fmt.Errorf("machine access %q dropped", id))
	}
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
		if err == nil && r.Service != nil && f.Schema < SchemaMachines {
			err = fmt.Errorf("a service in a schema-%d state", f.Schema)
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

func Validate(r Resource) error {
	if !resource.ValidRef(r.Ref) {
		return fmt.Errorf("bad ref %+v", r.Ref)
	}
	if err := resource.ValidateLabel(r.Label); err != nil {
		return err
	}
	switch r.Ref.Kind {
	case resource.KindTerminal:
		if r.Terminal == nil || r.App != nil || r.Service != nil {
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
		if r.App == nil || r.Terminal != nil || r.Service != nil {
			return fmt.Errorf("app row without its app part")
		}
		if err := resource.ValidateUpstream(r.App.Spec.Upstream); err != nil {
			return err
		}
	case resource.KindService:
		if r.Service == nil || r.Terminal != nil || r.App != nil {
			return fmt.Errorf("service row without its service part")
		}
		if !resource.ValidTypedName(r.Label) {
			return fmt.Errorf("a service's name is not one to type")
		}
		if err := resource.ValidateUpstream(r.Service.Spec.Upstream); err != nil {
			return err
		}
	}
	return nil
}

func QuarantinedRef(raw json.RawMessage) (resource.Ref, bool) {
	var r struct {
		Ref resource.Ref `json:"ref"`
	}
	if json.Unmarshal(raw, &r) != nil || !resource.ValidRef(r.Ref) {
		return resource.Ref{}, false
	}
	return r.Ref, true
}

func (st *State) FindShare(id string) int {
	for i := range st.Shares {
		if st.Shares[i].ID == id {
			return i
		}
	}
	return -1
}

func (st *State) Tombstoned(id string) bool {
	for _, t := range st.ShareTombstones {
		if t.ID == id {
			return true
		}
	}
	return false
}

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

func (st *State) boundTombstones() {
	if len(st.ShareTombstones) <= MaxShareTombstones {
		return
	}
	sort.SliceStable(st.ShareTombstones, func(i, j int) bool {
		return st.ShareTombstones[i].NotAfter.After(st.ShareTombstones[j].NotAfter)
	})
	st.ShareTombstones = st.ShareTombstones[:MaxShareTombstones]
}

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

func (st *State) Find(id string) int {
	for i := range st.Resources {
		if st.Resources[i].Ref.ID == id {
			return i
		}
	}
	return -1
}

// Unfinished operations are never dropped.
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

func (st *State) FindOp(id string) *resource.Operation {
	for i := range st.Operations {
		if st.Operations[i].ID == id {
			return &st.Operations[i]
		}
	}
	return nil
}
