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
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"sort"
	"sync"
	"time"
)

// PolicyFile holds the ADR-0004 §6.2 policy state: policy_epoch_max and
// the revoked permit IDs with the CP time until which each is kept.
//
// INTERIM (integration): ADR-0004 §8 places these two members in
// state.json, which the resource side owns. Until the halves are joined
// the transport keeps them in this file, with the same member names and
// the same write sequence; integration moves them into state.json and
// deletes this file.
const PolicyFile = "policy.json"

type policyDoc struct {
	Schema         int          `json:"schema"`
	PolicyEpochMax uint64       `json:"policy_epoch_max"`
	Revoked        []revokedRow `json:"revoked"`
}

type revokedRow struct {
	PermitID string `json:"permit_id"`
	NotAfter int64  `json:"not_after"` // Unix ms, CP time
}

// Policy is the persisted policy state. It implements
// protocol.PolicyState. Every change is written durably before the
// in-memory copy changes, so a check never sees state that a crash could
// lose; the agent calls PermitVerifier.PolicyChanged after a change
// returns, never while holding anything Policy locks.
type Policy struct {
	d  *Dir
	wm sync.Mutex // serialises writers

	mu       sync.Mutex
	epochMax uint64
	revoked  map[string]int64
}

// OpenPolicy loads policy.json, or starts empty when it does not exist.
func (d *Dir) OpenPolicy() (*Policy, error) {
	p := &Policy{d: d, revoked: map[string]int64{}}
	b, err := d.ReadFile(PolicyFile, 1<<20)
	if errors.Is(err, ErrNotExist) {
		return p, nil
	}
	if err != nil {
		return nil, err
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	var doc policyDoc
	if err := dec.Decode(&doc); err != nil {
		return nil, fmt.Errorf("devstate: %s: %w", PolicyFile, err)
	}
	if doc.Schema != 1 {
		return nil, fmt.Errorf("devstate: %s: schema %d, want 1", PolicyFile, doc.Schema)
	}
	p.epochMax = doc.PolicyEpochMax
	for _, r := range doc.Revoked {
		p.revoked[r.PermitID] = r.NotAfter
	}
	return p, nil
}

// PolicyEpochMax implements protocol.PolicyState.
func (p *Policy) PolicyEpochMax() uint64 {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.epochMax
}

// Revoked implements protocol.PolicyState.
func (p *Policy) Revoked(permitID string) bool {
	p.mu.Lock()
	defer p.mu.Unlock()
	_, ok := p.revoked[permitID]
	return ok
}

// Apply raises policy_epoch_max to epoch (never lowers it) and adds ids,
// each kept until notAfter (CP time). It reports whether anything changed.
func (p *Policy) Apply(epoch uint64, ids []string, notAfter time.Time) (bool, error) {
	return p.update(func(epochMax *uint64, revoked map[string]int64) bool {
		changed := false
		if epoch > *epochMax {
			*epochMax, changed = epoch, true
		}
		na := notAfter.UnixMilli()
		for _, id := range ids {
			if old, ok := revoked[id]; !ok || old < na {
				revoked[id] = na
				changed = true
			}
		}
		return changed
	})
}

// Prune drops revoked IDs whose not_after is at or before now (CP time).
func (p *Policy) Prune(now time.Time) error {
	_, err := p.update(func(_ *uint64, revoked map[string]int64) bool {
		changed := false
		for id, na := range revoked {
			if na <= now.UnixMilli() {
				delete(revoked, id)
				changed = true
			}
		}
		return changed
	})
	return err
}

func (p *Policy) update(f func(epochMax *uint64, revoked map[string]int64) bool) (bool, error) {
	p.wm.Lock()
	defer p.wm.Unlock()
	p.mu.Lock()
	epochMax := p.epochMax
	revoked := make(map[string]int64, len(p.revoked))
	for k, v := range p.revoked {
		revoked[k] = v
	}
	p.mu.Unlock()
	if !f(&epochMax, revoked) {
		return false, nil
	}
	doc := policyDoc{Schema: 1, PolicyEpochMax: epochMax, Revoked: []revokedRow{}}
	for id, na := range revoked {
		doc.Revoked = append(doc.Revoked, revokedRow{PermitID: id, NotAfter: na})
	}
	sort.Slice(doc.Revoked, func(i, j int) bool { return doc.Revoked[i].PermitID < doc.Revoked[j].PermitID })
	b, err := json.Marshal(doc)
	if err != nil {
		return false, fmt.Errorf("devstate: %w", err)
	}
	if err := p.d.WriteFile(PolicyFile, b); err != nil {
		return false, err
	}
	p.mu.Lock()
	p.epochMax, p.revoked = epochMax, revoked
	p.mu.Unlock()
	return true, nil
}
