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
	"errors"
	"fmt"
	"math"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

const (
	FileName    = "state.json"
	tmpName     = "state.json.tmp"
	JournalName = "journal.log"
)

const (
	DegradedNewerSchema = "newer_schema"
	DegradedStateLost   = "state_lost"
)

func DefaultDir() (string, error) {
	if d := os.Getenv("XDG_STATE_HOME"); d != "" && filepath.IsAbs(d) {
		return filepath.Join(d, "lem"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", err
	}
	return filepath.Join(home, ".local", "state", "lem"), nil
}

// The engine refuses euid 0 and a state directory that is not a real directory owned by euid.
func CheckDir(dir string, euid int) error {
	if euid == 0 {
		return fmt.Errorf("state: refusing to run as root")
	}
	fi, err := os.Lstat(dir)
	if os.IsNotExist(err) {
		if err := os.MkdirAll(dir, 0o700); err != nil {
			return err
		}
		fi, err = os.Lstat(dir)
	}
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.IsDir() || !ok {
		return fmt.Errorf("state: %s is not a directory", dir)
	}
	if int(st.Uid) != euid {
		return fmt.Errorf("state: %s belongs to uid %d, not %d", dir, st.Uid, euid)
	}
	if fi.Mode().Perm() != 0o700 {
		return os.Chmod(dir, 0o700)
	}
	return nil
}

type Opened struct {
	Degraded    string
	Lost        bool
	CorruptPath string
	Quarantined []error
}

// The in-memory copy is swapped only after the rename succeeded.
type Store struct {
	dir      string
	mu       sync.Mutex
	cur      atomic.Pointer[State]
	degraded string
	storedID string

	rename func(oldpath, newpath string) error
	cpNow  atomic.Pointer[func() (time.Time, bool)]
}

func (s *Store) SetCPClock(now func() (time.Time, bool)) { s.cpNow.Store(&now) }

func Open(dir string, keyMaterial bool, now time.Time) (*Store, Opened, error) {
	s := &Store{dir: dir, rename: os.Rename}
	var op Opened
	path := filepath.Join(dir, FileName)
	b, err := os.ReadFile(path)
	switch {
	case os.IsNotExist(err):
		op.Lost = keyMaterial
		return s, op, s.start(Fresh())
	case err != nil:
		return nil, op, err
	}
	schema, storedID, perr := peek(b)
	if perr == nil && schema > SchemaVersion {
		s.storedID = storedID
		// Never renamed, never rewritten: a newer engine's state stays as it was for that engine.
		s.degraded = DegradedNewerSchema
		op.Degraded = DegradedNewerSchema
		return s, op, nil
	}
	var st *State
	if perr == nil {
		st, op.Quarantined, perr = Decode(b)
	}
	if perr != nil {
		op.CorruptPath = path + ".corrupt." + now.UTC().Format("20060102T150405.000000000Z")
		if err := os.Rename(path, op.CorruptPath); err != nil {
			return nil, op, err
		}
		op.Lost = keyMaterial
		return s, op, s.start(Fresh())
	}
	s.cur.Store(st)
	return s, op, nil
}

// Written before enrollment.json, so the first start does not report state_lost. Once enrolled,
// a missing state.json is state loss: a first run is never inferred from absence.
func Create(dir string) (bool, error) {
	if _, err := os.Lstat(filepath.Join(dir, FileName)); !os.IsNotExist(err) {
		return false, err
	}
	s := &Store{dir: dir, rename: os.Rename}
	if err := s.write(Fresh()); err != nil {
		return false, err
	}
	return true, nil
}

func (s *Store) start(st *State) error {
	if err := s.write(st); err != nil {
		return err
	}
	s.cur.Store(st)
	return nil
}

func (s *Store) Dir() string { return s.dir }

func (s *Store) StoredStateID() string { return s.storedID }

func (s *Store) Degraded() string { return s.degraded }

var ErrUnavailable = resource.Errorf(resource.ErrStateUnavailable, "engine state is unavailable", "newer schema")

// It must not be modified.
func (s *Store) Snapshot() *State { return s.cur.Load() }

func (s *Store) Update(fn func(*State) error) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	cur := s.cur.Load()
	if s.degraded != "" || cur == nil {
		return ErrUnavailable
	}
	next := cur.Clone()
	if err := fn(next); err != nil {
		return err
	}
	next.PruneShares()
	if f := s.cpNow.Load(); f != nil {
		if now, ok := (*f)(); ok {
			next.PruneExpired(now)
		}
	}
	next.boundTombstones()
	if err := s.write(next); err != nil {
		return err
	}
	s.cur.Store(next)
	return nil
}

// fchmod: the temp file may already exist with another mode.
func (s *Store) write(st *State) error {
	b, err := st.Marshal()
	if err != nil {
		return err
	}
	tmp := filepath.Join(s.dir, tmpName)
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("state: %w", err)
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	if _, err := f.Write(b); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return err
	}
	if err := f.Close(); err != nil {
		return err
	}
	if err := s.rename(tmp, filepath.Join(s.dir, FileName)); err != nil {
		return err
	}
	return syncDir(s.dir)
}

func syncDir(dir string) error {
	d, err := os.Open(dir)
	if err != nil {
		return err
	}
	defer d.Close()
	if err := d.Sync(); err != nil && !errors.Is(err, syscall.EINVAL) {
		return err
	}
	return nil
}

// While degraded nothing is accepted, so the epoch reads as the maximum.
func (s *Store) PolicyEpochMax() uint64 {
	st := s.cur.Load()
	if st == nil {
		return math.MaxUint64
	}
	return st.PolicyEpochMax
}

func (s *Store) Revoked(permitID string) bool {
	st := s.cur.Load()
	if st == nil {
		return true
	}
	for _, r := range st.Revoked {
		if r.PermitID == permitID {
			return true
		}
	}
	return false
}

var _ protocol.PolicyState = (*Store)(nil)

func (s *Store) RaiseEpoch(epoch uint64) error {
	if epoch <= s.PolicyEpochMax() {
		return nil
	}
	return s.Update(func(st *State) error {
		if epoch > st.PolicyEpochMax {
			st.PolicyEpochMax = epoch
		}
		return nil
	})
}

// From memory, never blocking: the verifier calls it with a lease's lock held.
func (s *Store) Share(id string) (protocol.Share, bool) {
	st := s.cur.Load()
	if st == nil {
		return protocol.Share{}, false
	}
	if i := st.FindShare(id); i >= 0 {
		return st.Shares[i].Protocol(), true
	}
	return protocol.Share{}, false
}

// An ID the engine does not hold is tombstoned too, so a revocation that arrives before
// its share.grant still wins.
func (s *Store) RevokeShares(ids []string, cpNow time.Time) error {
	return s.Update(func(st *State) error { st.RevokeShares(ids, cpNow); return nil })
}

func (st *State) RevokeShares(ids []string, cpNow time.Time) {
	until := cpNow.Add(protocol.ShareTombstoneRetention)
	keptT := st.ShareTombstones[:0]
	for _, t := range st.ShareTombstones {
		if t.NotAfter.After(cpNow) {
			keptT = append(keptT, t)
		}
	}
	st.ShareTombstones = keptT
	drop := map[string]bool{}
next:
	for _, id := range ids {
		if !protocol.ValidShareID(id) {
			continue
		}
		drop[id] = true
		for i := range st.ShareTombstones {
			if st.ShareTombstones[i].ID == id {
				if until.After(st.ShareTombstones[i].NotAfter) {
					st.ShareTombstones[i].NotAfter = until
				}
				continue next
			}
		}
		st.ShareTombstones = append(st.ShareTombstones, ShareTombstone{ID: id, NotAfter: until})
	}
	kept := st.Shares[:0]
	for _, sh := range st.Shares {
		if !drop[sh.ID] && sh.NotAfter.After(cpNow) {
			kept = append(kept, sh)
		}
	}
	st.Shares = kept
	if len(st.Shares) == 0 {
		st.Shares = nil
	}
	if len(st.ShareTombstones) == 0 {
		st.ShareTombstones = nil
	}
}

func (s *Store) Revoke(epoch uint64, permitIDs []string, cpNow time.Time) error {
	return s.Update(func(st *State) error {
		if epoch > st.PolicyEpochMax {
			st.PolicyEpochMax = epoch
		}
		until := cpNow.Add(protocol.RevocationRetention)
		kept := st.Revoked[:0]
		for _, r := range st.Revoked {
			if r.NotAfter.After(cpNow) {
				kept = append(kept, r)
			}
		}
		st.Revoked = kept
	next:
		for _, id := range permitIDs {
			for i := range st.Revoked {
				if st.Revoked[i].PermitID == id {
					if until.After(st.Revoked[i].NotAfter) {
						st.Revoked[i].NotAfter = until
					}
					continue next
				}
			}
			st.Revoked = append(st.Revoked, Revoked{PermitID: id, NotAfter: until})
		}
		return nil
	})
}
