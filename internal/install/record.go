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

// Any change to the record's shape bumps it; a binary that finds a newer one changes nothing.
const RecordSchema = 1

const maxRecord = 1 << 20

// Write-ahead: the path and hash are recorded before each write, so an interrupted run leaves
// nothing unrecorded.
type record struct {
	Schema   int                    `json:"schema"`
	Dirs     []string               `json:"dirs"`
	Files    []fileRec              `json:"files"`
	Versions map[string]*versionRec `json:"versions"`
	Linger   bool                   `json:"linger_enabled_by_lem,omitempty"`
	Pending  *pending               `json:"pending,omitempty"`
	Result   string                 `json:"result,omitempty"`
}

type fileRec struct {
	Path   string   `json:"path"`
	SHA256 []string `json:"sha256,omitempty"`
	Links  []string `json:"links,omitempty"`
}

type versionRec struct {
	Failed bool `json:"failed,omitempty"` // kept for diagnosis, never a rollback target
}

type pending struct {
	Op           string `json:"op"`
	From         string `json:"from"`
	To           string `json:"to"`
	PrevBefore   string `json:"previous_before,omitempty"`
	Step         string `json:"step"`
	OldConnected bool   `json:"old_connected"`
	Reason       string `json:"reason,omitempty"`
	Manual       bool   `json:"manual,omitempty"`
	// Read before anything boots the job out, so a resumed run decides as the first did. The key
	// keeps an earlier name: install.json refuses unknown members, so renaming it is a schema change.
	EngineOff bool `json:"agent_off,omitempty"`
}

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
	stepSwitching = "switching"
	stepSwitched  = "switched"
	stepRestarted = "restarted"
)

func newRecord() *record {
	return &record{Schema: RecordSchema, Versions: map[string]*versionRec{}}
}

func sum(b []byte) string {
	h := sha256.Sum256(b)
	return hex.EncodeToString(h[:])
}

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

func (r *record) forget(path string) {
	r.Files = slices.DeleteFunc(r.Files, func(f fileRec) bool { return f.Path == path })
}

func (r *record) forgetDir(path string) {
	r.Dirs = slices.DeleteFunc(r.Dirs, func(d string) bool { return d == path })
}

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
