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
	"fmt"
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

// Journal bounds (review 1 S5): journal.log is rotated to journal.log.1
// and journal.log.2 when it reaches JournalMaxBytes, so it never holds
// more than JournalFiles x JournalMaxBytes (30 MiB), whatever the traffic;
// age-based pruning (30 days) applies on top. An entry is a few hundred
// bytes, so one file holds tens of thousands of decisions.
const (
	JournalMaxBytes = 10 << 20
	JournalFiles    = 3
	maxEntryBytes   = 64 << 10
)

// Journal is the append-only local journal, 0600. Each Append marshals
// only its entry and writes one line to an open file.
type Journal struct {
	mu       sync.Mutex
	path     string
	f        *os.File
	size     int64
	maxBytes int64
}

// OpenJournal returns the journal in dir. The file is opened on first use.
func OpenJournal(dir string) *Journal {
	return &Journal{path: filepath.Join(dir, JournalName), maxBytes: JournalMaxBytes}
}

func (j *Journal) openLocked() error {
	if j.f != nil {
		return nil
	}
	f, err := os.OpenFile(j.path, os.O_CREATE|os.O_APPEND|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return err
	}
	fi, err := f.Stat()
	if err != nil {
		_ = f.Close()
		return err
	}
	j.f, j.size = f, fi.Size()
	return nil
}

func (j *Journal) closeLocked() {
	if j.f != nil {
		_ = j.f.Close()
		j.f = nil
	}
}

// rotateLocked shifts journal.log -> .1 -> .2, dropping the oldest.
func (j *Journal) rotateLocked() error {
	j.closeLocked()
	for i := JournalFiles - 1; i > 0; i-- {
		from := j.path
		if i > 1 {
			from = fmt.Sprintf("%s.%d", j.path, i-1)
		}
		if err := os.Rename(from, fmt.Sprintf("%s.%d", j.path, i)); err != nil && !os.IsNotExist(err) {
			return err
		}
	}
	return syncDir(filepath.Dir(j.path))
}

// Append writes one entry. Errors are returned for the caller to log; a
// journal failure never blocks an operation.
func (j *Journal) Append(e Entry) error {
	b, err := json.Marshal(e)
	if err != nil {
		return err
	}
	if len(b) > maxEntryBytes {
		e.Args, e.Detail = nil, "entry truncated"
		if b, err = json.Marshal(e); err != nil {
			return err
		}
	}
	b = append(b, '\n')
	j.mu.Lock()
	defer j.mu.Unlock()
	if j.size > 0 && j.size+int64(len(b)) > j.maxBytes {
		if err := j.rotateLocked(); err != nil {
			return err
		}
	}
	if err := j.openLocked(); err != nil {
		return err
	}
	n, err := j.f.Write(b)
	j.size += int64(n)
	return err
}

// Close closes the journal file.
func (j *Journal) Close() {
	j.mu.Lock()
	defer j.mu.Unlock()
	j.closeLocked()
}

// Prune drops entries older than retention from journal.log, rewriting it
// atomically, and removes rotated files last written before the cutoff.
// A line it cannot read fails the prune and leaves the file as it was.
func (j *Journal) Prune(now time.Time, retention time.Duration) error {
	j.mu.Lock()
	defer j.mu.Unlock()
	cut := now.Add(-retention)
	for i := 1; i < JournalFiles; i++ {
		p := fmt.Sprintf("%s.%d", j.path, i)
		if fi, err := os.Lstat(p); err == nil && fi.ModTime().Before(cut) {
			_ = os.Remove(p)
		}
	}
	b, err := os.ReadFile(j.path)
	if os.IsNotExist(err) {
		return nil
	}
	if err != nil {
		return err
	}
	var kept bytes.Buffer
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), 2*maxEntryBytes)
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
	if err := sc.Err(); err != nil {
		return fmt.Errorf("journal: prune: %w", err)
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
	j.closeLocked()
	if err := os.Rename(tmp, j.path); err != nil {
		return err
	}
	return syncDir(filepath.Dir(j.path))
}
