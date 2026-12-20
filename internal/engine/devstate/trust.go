// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package devstate

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"

	"github.com/lem-app/lem/internal/protocol"
)

// The roster this machine admits: written only by lem approve, from what a person confirmed in
// this machine's terminal. Nothing the control plane sends ever changes it.
const TrustFile = "trust.json"

const trustSchema = 1

type TrustMember struct {
	Sig string `json:"sig"`
	Box string `json:"box"`
	// The browser's own name for itself as lem approve showed it; absent for a browser the
	// roster brought that no ceremony named.
	Name string `json:"name,omitempty"`
}

// One lem approve --replace: when, and the heads before and after.
type TrustReplaced struct {
	At      int64  `json:"at"`
	OldHead string `json:"old_head"`
	NewHead string `json:"new_head"`
}

type Trust struct {
	Schema int `json:"schema"`
	// The enrollment the roster was pinned for: a machine enrolled again starts with none.
	MachineID string          `json:"machine_id"`
	Root      string          `json:"root"`
	HeadSeq   uint32          `json:"head_seq"`
	HeadHash  string          `json:"head_hash"`
	Members   []TrustMember   `json:"members"`
	Replaced  []TrustReplaced `json:"replaced,omitempty"`
}

// At most this many replacements are remembered, the newest.
const maxReplaced = 32

func NewTrust(machineID string, head protocol.RosterHead, names map[protocol.DeviceID]string) *Trust {
	t := &Trust{
		Schema: trustSchema, MachineID: machineID,
		Root: protocol.EncodeBase64URL(head.Root[:]), HeadSeq: head.Seq, HeadHash: protocol.EncodeBase64URL(head.Hash[:]),
	}
	for _, m := range head.Members {
		t.Members = append(t.Members, TrustMember{
			Sig: protocol.EncodeBase64URL(m.Sig[:]), Box: protocol.EncodeBase64URL(m.Box[:]), Name: names[m.ID()],
		})
	}
	return t
}

// The replacement of prev by t, recorded in t.
func (t *Trust) Replaces(prev *Trust, atUnixMs int64) {
	t.Replaced = append(append([]TrustReplaced(nil), prev.Replaced...),
		TrustReplaced{At: atUnixMs, OldHead: prev.HeadHash, NewHead: t.HeadHash})
	if n := len(t.Replaced); n > maxReplaced {
		t.Replaced = t.Replaced[n-maxReplaced:]
	}
}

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
	root, err := protocol.DecodeBase64URL(t.Root)
	if err != nil || len(root) != 32 {
		return bad("root is not 32 bytes of base64url")
	}
	hash, err := protocol.DecodeBase64URL(t.HeadHash)
	if err != nil || len(hash) != 32 {
		return bad("head_hash is not 32 bytes of base64url")
	}
	if len(t.Members) == 0 || len(t.Members) > protocol.MaxRosterMembers || len(t.Replaced) > maxReplaced {
		return bad("members or replaced out of range")
	}
	h := protocol.RosterHead{Root: [32]byte(root), Seq: t.HeadSeq, Hash: [32]byte(hash)}
	seen := map[protocol.DeviceID]bool{}
	for _, m := range t.Members {
		sig, err1 := protocol.DecodeBase64URL(m.Sig)
		box, err2 := protocol.DecodeBase64URL(m.Box)
		if err1 != nil || err2 != nil || len(sig) != protocol.P256PublicKeyLen || len(box) != protocol.P256PublicKeyLen {
			return bad("a member's key is not 65 bytes of base64url")
		}
		id, err := protocol.DeviceIDOf(sig)
		if err != nil || seen[id] || len(m.Name) > protocol.MaxLinkName {
			return bad("a member is not a P-256 key, is there twice, or its name is too long")
		}
		seen[id] = true
		h.Members = append(h.Members, protocol.RosterDevice{Sig: [protocol.P256PublicKeyLen]byte(sig), Box: [protocol.P256PublicKeyLen]byte(box)})
	}
	return h, nil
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
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var t Trust
	if err := dec.Decode(&t); err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", TrustFile, err)
	}
	if dec.More() {
		return nil, fmt.Errorf("devstate: %s: trailing data", TrustFile)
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
	b, err := json.MarshalIndent(t, "", "  ")
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	return d.WriteFile(TrustFile, append(b, '\n'))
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
