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
	"bufio"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
	"sync"
	"syscall"
	"time"
)

// Entry is one journal.log line (§9 "Local journal"): operations with
// their args and principal, admission decisions (resource, action,
// outcome, permit ID), quarantined rows and error detail. Terminal bytes
// never reach it.
type Entry struct {
	Time      time.Time       `json:"time"`
	Event     string          `json:"event"` // admission | operation | state
	Principal string          `json:"principal,omitempty"`
	PermitID  string          `json:"permit_id,omitempty"`
	Resource  string          `json:"resource,omitempty"`
	Action    string          `json:"action,omitempty"`
	Outcome   string          `json:"outcome,omitempty"`
	OpID      string          `json:"op_id,omitempty"`
	Args      json.RawMessage `json:"args,omitempty"`
	Detail    string          `json:"detail,omitempty"`
}

// Journal is the append-only local journal, 0600, kept for 30 days.
type Journal struct {
	mu   sync.Mutex
	path string
}

// OpenJournal returns the journal in dir.
func OpenJournal(dir string) *Journal { return &Journal{path: filepath.Join(dir, JournalName)} }

// Append writes one entry. Errors are returned for the caller to log; a
// journal failure never blocks an operation.
func (j *Journal) Append(e Entry) error {
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	j.mu.Lock()
	defer j.mu.Unlock()
	f, err := os.OpenFile(j.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if err := f.Chmod(0o600); err != nil {
		return err
	}
	_, err = f.Write(append(b, '\n'))
	return err
}

// Prune drops entries older than retention, rewriting the file atomically.
func (j *Journal) Prune(now time.Time, retention time.Duration) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	b, err := os.ReadFile(j.path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var kept bytes.Buffer
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	cut := now.Add(-retention)
	for sc.Scan() {
		var e struct {
			Time time.Time `json:"time"`
		}
		if json.Unmarshal(sc.Bytes(), &e) == nil && e.Time.Before(cut) {
			continue
		}
		kept.Write(sc.Bytes())
		kept.WriteByte('\n')
	}
	tmp := j.path + ".tmp"
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	err = f.Chmod(0o600)
	if err == nil {
		_, err = f.Write(kept.Bytes())
	}
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err != nil {
		return err
	}
	if err := os.Rename(tmp, j.path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(j.path))
}
