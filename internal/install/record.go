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

package install

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"slices"
)

// RecordSchema is install.json's schema, under the format rule (ADR-0005
// §8.3): a binary that finds a newer one changes nothing. Any change to the
// record's shape bumps it, and the release's `format install N` line says so.
const RecordSchema = 1

const maxRecord = 1 << 20

// record is install.json, the write-ahead record (§6.5): before each write
// the path and the hash about to be written are recorded (for a directory,
// that this installer is creating it), so an interrupted run leaves
// nothing unrecorded. A path is "ours" if its content equals a recorded
// hash (or a template rendered for this machine).
type record struct {
	Schema   int                    `json:"schema"`
	Dirs     []string               `json:"dirs"`  // created by this installer
	Files    []fileRec              `json:"files"` // regular files and symlinks
	Versions map[string]*versionRec `json:"versions"`
	// Linger is true if this installer enabled linger (uninstall may then
	// offer to disable it, and only then).
	Linger  bool     `json:"linger_enabled_by_lem,omitempty"`
	Pending *pending `json:"pending,omitempty"`
	// Result is the last update's outcome when it needs telling, such as
	// "update to 0.2.0 failed; cannot roll back across a format change".
	Result string `json:"result,omitempty"`
}

type fileRec struct {
	Path   string   `json:"path"`
	SHA256 []string `json:"sha256,omitempty"` // every content this installer wrote or was about to write
	Links  []string `json:"links,omitempty"`  // for a symlink: the targets it was set to
}

type versionRec struct {
	Failed bool `json:"failed,omitempty"` // kept for diagnosis, never a rollback target
}

// pending is an update between "about to switch" and "healthy" (§6.7).
type pending struct {
	Op           string `json:"op"` // "update" or "rollback"
	From         string `json:"from"`
	To           string `json:"to"`
	PrevBefore   string `json:"previous_before,omitempty"`
	Step         string `json:"step"` // see the step* constants
	OldConnected bool   `json:"old_connected"`
	Reason       string `json:"reason,omitempty"`
	Manual       bool   `json:"manual,omitempty"` // a --rollback, not a failed update
	// EngineOff (macOS): the engine was off in Login Items when the operation
	// began (engineOff), so it is not started. Read then, before anything of
	// this run's boots the job out, so that a resumed run decides as the
	// first did (owner's checks 2026-12-01, F7). The JSON key keeps the
	// engine's earlier name: install.json is under the format rule and read
	// with unknown members refused, so renaming the key is a schema change
	// (RecordSchema 2) that every older lem would refuse, for a key that
	// exists only while an update is in flight.
	EngineOff bool `json:"agent_off,omitempty"`
}

// what names the interrupted operation in the direction it was going. A
// rollback keeps the update's From and To and goes back to From: "a
// rollback from From to To" named the wrong direction (owner's checks
// 2026-12-01, F6).
func (p *pending) what() string {
	switch {
	case p.Op != "rollback":
		return fmt.Sprintf("update from %s to %s", p.From, p.To)
	case p.Manual:
		return fmt.Sprintf("rollback from %s to %s", p.To, p.From)
	default:
		return fmt.Sprintf("rollback to %s after the update from %s to %s", p.From, p.From, p.To)
	}
}

const (
	stepSwitching = "switching" // nothing switched yet
	stepSwitched  = "switched"  // current names To; units may be placed
	stepRestarted = "restarted" // the engine was restarted on To
)

func newRecord() *record {
	return &record{Schema: RecordSchema, Versions: map[string]*versionRec{}}
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

// parseRecord decodes install.json: the schema first, leniently, so that
// a newer record is told apart from a corrupt one.
func parseRecord(b []byte) (*record, error) {
	var peek struct {
		Schema *int `json:"schema"`
	}
	if err := json.Unmarshal(b, &peek); err != nil || peek.Schema == nil {
		return nil, refuse(ErrCorruptRecord, "install.json is not a readable install record",
			"move ~/.local/lib/lem/install.json aside and run lem install again; files it listed are then treated as not the installer's")
	}
	if *peek.Schema > RecordSchema {
		return nil, refuse(ErrNewerRecord, fmt.Sprintf("install.json has schema %d, written by a newer lem; this one (schema %d) changes nothing", *peek.Schema, RecordSchema),
			"run the newer lem (~/.local/bin/lem, or ~/.local/lib/lem/current/lem)")
	}
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.DisallowUnknownFields()
	r := newRecord()
	if err := dec.Decode(r); err != nil || *peek.Schema != RecordSchema {
		return nil, refuse(ErrCorruptRecord, "install.json does not decode as an install record",
			"move ~/.local/lib/lem/install.json aside and run lem install again; files it listed are then treated as not the installer's")
	}
	if r.Versions == nil {
		r.Versions = map[string]*versionRec{}
	}
	return r, nil
}

func (r *record) file(path string) *fileRec {
	for i := range r.Files {
		if r.Files[i].Path == path {
			return &r.Files[i]
		}
	}
	return nil
}

// recordHash notes that path is about to hold content with hash h.
func (r *record) recordHash(path, h string) bool {
	f := r.file(path)
	if f == nil {
		r.Files = append(r.Files, fileRec{Path: path, SHA256: []string{h}})
		return true
	}
	if slices.Contains(f.SHA256, h) {
		return false
	}
	f.SHA256 = append(f.SHA256, h)
	return true
}

func (r *record) recordLink(path, target string) bool {
	f := r.file(path)
	if f == nil {
		r.Files = append(r.Files, fileRec{Path: path, Links: []string{target}})
		return true
	}
	if slices.Contains(f.Links, target) {
		return false
	}
	f.Links = append(f.Links, target)
	return true
}

func (r *record) hasHash(path, h string) bool {
	f := r.file(path)
	return f != nil && slices.Contains(f.SHA256, h)
}

func (r *record) hasLink(path, target string) bool {
	f := r.file(path)
	return f != nil && slices.Contains(f.Links, target)
}

func (r *record) recordDir(path string) bool {
	if slices.Contains(r.Dirs, path) {
		return false
	}
	r.Dirs = append(r.Dirs, path)
	return true
}

func (r *record) createdDir(path string) bool { return slices.Contains(r.Dirs, path) }

// forget drops a path that was removed.
func (r *record) forget(path string) {
	r.Files = slices.DeleteFunc(r.Files, func(f fileRec) bool { return f.Path == path })
}

func (r *record) forgetDir(path string) {
	r.Dirs = slices.DeleteFunc(r.Dirs, func(d string) bool { return d == path })
}

// prune keeps, for path, only the hash h (after a run that wrote h and
// will not need the older contents to recognise the file as ours).
func (r *record) prune(path, h string) {
	if f := r.file(path); f != nil && slices.Contains(f.SHA256, h) {
		f.SHA256 = []string{h}
	}
}

func (r *record) failed(v string) bool {
	vr := r.Versions[v]
	return vr != nil && vr.Failed
}

func (r *record) marshal() ([]byte, error) {
	b, err := json.MarshalIndent(r, "", "  ")
	if err != nil {
		return nil, err
	}
	return append(b, '\n'), nil
}
