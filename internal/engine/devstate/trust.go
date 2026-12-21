// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"syscall"

	"github.com/lem-app/lem/internal/protocol"
)

// The roster this machine admits. lem approve pins it, from what a person confirmed in this
// machine's terminal; after that it only grows, by entries the browsers already on it signed.
// Nothing the control plane says changes it.
const TrustFile = "trust.json"

const trustSchema = 1

// One lem approve --replace: when, and the heads before and after.
type TrustReplaced struct {
	At      int64  `json:"at"`
	OldHead string `json:"old_head"`
	NewHead string `json:"new_head"`
}

// A browser on this roster signed under a head the roster never had: somewhere there is a
// second roster with the same beginning.
type TrustFork struct {
	At     int64  `json:"at"`
	Seq    uint32 `json:"seq"`
	Theirs string `json:"theirs"`
	By     string `json:"by"`
}

type Trust struct {
	Schema int `json:"schema"`
	// The enrollment the roster was pinned for: a machine enrolled again starts with none.
	MachineID string `json:"machine_id"`
	// The whole chain, first entry first, each as its maker signed it. The head, and who is on
	// the roster, are read from it and from nowhere else.
	Roster []protocol.RosterEntry `json:"-"`
	// The names browsers gave themselves when lem approve showed them, by key name. A browser
	// that another browser added has none here.
	Names    map[string]string `json:"names,omitempty"`
	Replaced []TrustReplaced   `json:"replaced,omitempty"`
	// The sequence from which each member has been on the roster without a break, by key name, as
	// this machine saw it: what the chain kept no longer shows of members older than its window.
	Joined map[string]uint32 `json:"joined,omitempty"`
	// How often lem approve replaced the roster: in every roster acknowledgement, so one from
	// before a replace is told from one after.
	Pin   uint32      `json:"pin,omitempty"`
	Forks []TrustFork `json:"forks,omitempty"`
	// Each browser's operation counter, by key name. Kept through every lem approve, a replacing
	// one too: a counter a browser used is never good again on this machine.
	Ctr map[string]protocol.OpCounter `json:"ctr,omitempty"`
}

type trustFile struct {
	*trustAlias
	Roster []json.RawMessage `json:"roster"`
}

type trustAlias Trust

// At most this many replacements and forks are remembered, the newest.
const maxReplaced = 32

// Every browser that ever operated this machine, across replaced rosters too.
const maxCounters = 1024

func NewTrust(machineID string, roster []protocol.RosterEntry, names map[protocol.DeviceID]string) *Trust {
	t := &Trust{Schema: trustSchema, MachineID: machineID, Roster: append([]protocol.RosterEntry(nil), roster...)}
	for id, name := range names {
		if t.Names == nil {
			t.Names = map[string]string{}
		}
		t.Names[protocol.EncodeBase64URL(id[:])] = name
	}
	return t
}

func (t *Trust) Name(id protocol.DeviceID) string { return t.Names[protocol.EncodeBase64URL(id[:])] }

func (t *Trust) HeadHash() string {
	h, err := t.Head()
	if err != nil {
		return ""
	}
	return protocol.EncodeBase64URL(h.Hash[:])
}

// What a secret made for this roster records: its account epoch and the replaces before it.
func (t *Trust) SecretMark() SecretMark {
	m := SecretMark{Replaces: t.Pin}
	if h, err := t.Head(); err == nil {
		m.AccountEpoch = h.Epoch
	}
	return m
}

// The sequence each member joined at, as this machine recorded it, by key.
func (t *Trust) JoinedIDs() map[protocol.DeviceID]uint32 {
	out := make(map[protocol.DeviceID]uint32, len(t.Joined))
	for k, s := range t.Joined {
		b, err := protocol.DecodeBase64URL(k)
		if err != nil || len(b) != len(protocol.DeviceID{}) {
			continue
		}
		out[protocol.DeviceID(b)] = s
	}
	return out
}

func (t *Trust) SetJoined(j map[protocol.DeviceID]uint32) {
	t.Joined = nil
	if len(j) == 0 {
		return
	}
	t.Joined = make(map[string]uint32, len(j))
	for id, s := range j {
		t.Joined[protocol.EncodeBase64URL(id[:])] = s
	}
}

// The replacement of prev by t, recorded in t.
func (t *Trust) Replaces(prev *Trust, atUnixMs int64) {
	t.Pin = prev.Pin + 1
	t.KeepCounters(prev)
	t.Replaced = append(append([]TrustReplaced(nil), prev.Replaced...),
		TrustReplaced{At: atUnixMs, OldHead: prev.HeadHash(), NewHead: t.HeadHash()})
	if n := len(t.Replaced); n > maxReplaced {
		t.Replaced = t.Replaced[n-maxReplaced:]
	}
}

// The counters prev took, taken in t too.
func (t *Trust) KeepCounters(prev *Trust) {
	for k, c := range prev.Ctr {
		if t.Ctr == nil {
			t.Ctr = map[string]protocol.OpCounter{}
		}
		if have, ok := t.Ctr[k]; !ok || have.Max < c.Max {
			t.Ctr[k] = c
		}
	}
}

func (t *Trust) SawFork(f TrustFork) {
	for _, x := range t.Forks {
		if x.Seq == f.Seq && x.Theirs == f.Theirs {
			return
		}
	}
	t.Forks = append(t.Forks, f)
	if n := len(t.Forks); n > maxReplaced {
		t.Forks = t.Forks[n-maxReplaced:]
	}
}

// The chain is verified every time it is read: a file edited into something that is not a
// roster is no roster.
func (t *Trust) Head() (protocol.RosterHead, error) {
	bad := func(what string) (protocol.RosterHead, error) {
		return protocol.RosterHead{}, fmt.Errorf("devstate: %s: %s", TrustFile, what)
	}
	if t.Schema != trustSchema {
		return bad(fmt.Sprintf("schema %d, want %d", t.Schema, trustSchema))
	}
	if !str16(t.MachineID) {
		return bad("bad machine_id")
	}
	if len(t.Replaced) > maxReplaced || len(t.Forks) > maxReplaced || len(t.Names) > protocol.MaxRosterMembers || len(t.Ctr) > maxCounters {
		return bad("names, replaced or forks out of range")
	}
	for _, n := range t.Names {
		if len(n) > protocol.MaxLinkName {
			return bad("a name is too long")
		}
	}
	h, err := protocol.VerifyRoster(t.Roster)
	if err != nil {
		return bad("the roster does not verify")
	}
	return h, nil
}

func (t *Trust) MarshalJSON() ([]byte, error) {
	f := trustFile{trustAlias: (*trustAlias)(t)}
	for _, e := range t.Roster {
		b, err := json.Marshal(e)
		if err != nil {
			return nil, err
		}
		f.Roster = append(f.Roster, b)
	}
	return json.Marshal(f)
}

func (t *Trust) UnmarshalJSON(b []byte) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	f := trustFile{trustAlias: (*trustAlias)(t)}
	if err := dec.Decode(&f); err != nil {
		return err
	}
	entries, err := protocol.ParseRoster(f.Roster)
	if err != nil {
		return fmt.Errorf("roster: %w", err)
	}
	t.Roster = entries
	return nil
}

// ErrNotExist when no roster is pinned.
func (d *Dir) LoadTrust() (*Trust, error) {
	b, err := d.ReadFile(TrustFile, 256<<10)
	if err != nil {
		return nil, err
	}
	var peek struct {
		Schema int `json:"schema"`
	}
	if json.Unmarshal(b, &peek) == nil && peek.Schema > trustSchema {
		return nil, fmt.Errorf("%w (%s has schema %d; this engine reads %d)", ErrNewerSchema, TrustFile, peek.Schema, trustSchema)
	}
	var t Trust
	if err := json.Unmarshal(b, &t); err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", TrustFile, err)
	}
	if _, err := t.Head(); err != nil {
		return nil, err
	}
	return &t, nil
}

// Durable before lem approve says it is done.
func (d *Dir) SaveTrust(t *Trust) error {
	t.Schema = trustSchema
	if _, err := t.Head(); err != nil {
		return err
	}
	raw, err := json.Marshal(t)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	var b bytes.Buffer
	if err := json.Indent(&b, raw, "", "  "); err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	b.WriteByte('\n')
	return d.WriteFile(TrustFile, b.Bytes())
}

// What changes when the file does, without reading it: the engine looks at this to learn that
// lem approve ran.
func (d *Dir) TrustStamp() (string, error) {
	fi, err := statFile(d.file(TrustFile))
	if errors.Is(err, ErrNotExist) {
		return "", nil
	}
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("%d/%d/%d", fi.ModTime().UnixNano(), fi.Size(), inode(fi)), nil
}

// The engine and lem approve are two processes that both read the roster's file and write it
// back. Each holds this for its read and write together, so neither writes over the other's.
func (d *Dir) LockTrust() (unlock func(), err error) {
	f, err := os.OpenFile(d.file(TrustFile+".lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	if err := syscall.Flock(int(f.Fd()), syscall.LOCK_EX); err != nil {
		_ = f.Close()
		return nil, fmt.Errorf("devstate: %w", err)
	}
	return func() { _ = f.Close() }, nil
}
