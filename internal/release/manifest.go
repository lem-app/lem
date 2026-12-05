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

package release

import (
	"encoding/hex"
	"errors"
	"fmt"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// The manifest lem-release.txt, grammar v2 (ADR-0005 §5.2), frozen at
// v0.1.4 (§8.1):
//
//	lem-release v2
//	version X.Y.Z
//	commit <40 lower-case hex>
//	date YYYY-MM-DD
//	format <kind> <n>                       zero or more
//	file <64 lower-case hex> <size> <name>  one or more
//
// ASCII, LF line ends (the last line too), single spaces, at most 16 KiB.
// The first four lines appear once each, in this order; every format line
// comes before the first file line. Kinds are any [a-z]+, unique: a binary
// applies the rollback floor only to kinds it knows (a kind ending in
// ReadsSuffix is what a release reads of another, Reads). File names match
// fileNameRE and are unique. Any other line type is a new manifest
// version, lem-release v3, which this parser refuses (ErrManifestVersion).
//
// v2 has v1's lines exactly. The header changed at v0.1.4 because the
// release's contents did: the engine was renamed (Lem Engine), and with it
// the archive's unit templates and a placeholder (archive.go, plist.go),
// which a v1 updater cannot place. A v1 updater (v0.1.0 to v0.1.3) refuses
// a v2 manifest before it changes anything, in ErrManifestVersion's own
// words: install it by hand, which is the installer (install.sh).

// MaxManifest is the manifest's size limit.
const MaxManifest = 16 << 10

// Errors for a manifest that does not parse.
var (
	// ErrManifest: the manifest breaks the grammar.
	ErrManifest = errors.New("release: the release manifest is malformed")
	// ErrManifestVersion: a later manifest version (lem-release v3, ...).
	ErrManifestVersion = errors.New("release: this release uses a newer manifest format than this lem can read; install it by hand as its release notes say")
	// ErrManifestOld: a v1 manifest, a release from before v0.1.4, offered
	// for installing (removes the pre-v0.1.4 names; delete after v0.2). Its
	// archive holds the old unit templates, which this lem does not place.
	ErrManifestOld = errors.New("release: this release predates v0.1.4 (lem-release v1); this lem installs v0.1.4 and later only")
)

// ManifestGrammar is the grammar this lem writes and verifies.
const ManifestGrammar = 2

// File is one file line.
type File struct {
	Name   string
	Size   int64
	SHA256 [32]byte
}

// Format is one format line: release V reads and writes schema N of the
// persisted file of this kind (§8.3).
type Format struct {
	Kind   string
	Schema int
}

// Manifest is a parsed lem-release manifest.
type Manifest struct {
	// Grammar is the header's version: 2, or 1 in the manifest the installer
	// stored for a version installed before v0.1.4 (removes the pre-v0.1.4
	// names; delete after v0.2). Verify accepts only ManifestGrammar.
	Grammar int
	Version Version
	Commit  string
	Date    string
	Formats []Format
	Files   []File
}

var (
	headerRE   = regexp.MustCompile(`^lem-release v([1-9][0-9]{0,3})$`)
	commitRE   = regexp.MustCompile(`^[0-9a-f]{40}$`)
	dateRE     = regexp.MustCompile(`^[0-9]{4}-[0-9]{2}-[0-9]{2}$`)
	kindRE     = regexp.MustCompile(`^[a-z]{1,32}$`)
	numberRE   = regexp.MustCompile(`^(0|[1-9][0-9]{0,11})$`)
	sha256RE   = regexp.MustCompile(`^[0-9a-f]{64}$`)
	fileNameRE = regexp.MustCompile(`^[a-z0-9][a-z0-9._-]{0,127}$`)
)

func manifestErr(line int, format string, args ...any) error {
	return fmt.Errorf("%w: line %d: %s", ErrManifest, line, fmt.Sprintf(format, args...))
}

// ParseManifest parses b by the v2 grammar, or by v1 (the same lines under
// another header) so that the installer can read the manifest it stored
// for a version installed before v0.1.4. Callers parse only bytes whose
// signature has passed (Verify, which accepts v2 only), or bytes the
// installer stored and recorded the hash of itself.
func ParseManifest(b []byte) (*Manifest, error) {
	if len(b) > MaxManifest {
		return nil, fmt.Errorf("%w: larger than %d bytes", ErrManifest, MaxManifest)
	}
	if len(b) == 0 || b[len(b)-1] != '\n' {
		return nil, fmt.Errorf("%w: does not end with a line feed", ErrManifest)
	}
	for _, c := range b {
		if c != '\n' && (c < 0x20 || c > 0x7e) {
			return nil, fmt.Errorf("%w: a byte that is not printable ASCII (0x%02x)", ErrManifest, c)
		}
	}
	lines := strings.Split(string(b[:len(b)-1]), "\n")
	if m := headerRE.FindStringSubmatch(lines[0]); m == nil {
		return nil, manifestErr(1, "not a lem-release header")
	} else if m[1] != "1" && m[1] != "2" {
		return nil, fmt.Errorf("%w (lem-release v%s)", ErrManifestVersion, m[1])
	}
	if len(lines) < 5 {
		return nil, fmt.Errorf("%w: too few lines", ErrManifest)
	}
	m := &Manifest{Grammar: int(lines[0][len(lines[0])-1] - '0')}
	fixed := []struct {
		key string
		re  *regexp.Regexp
		dst *string
	}{{"version", versionRE, nil}, {"commit", commitRE, &m.Commit}, {"date", dateRE, &m.Date}}
	for i, f := range fixed {
		val, ok := strings.CutPrefix(lines[i+1], f.key+" ")
		if !ok || !f.re.MatchString(val) {
			return nil, manifestErr(i+2, "want %q", f.key+" ...")
		}
		if f.dst != nil {
			*f.dst = val
		} else {
			m.Version, _ = ParseVersion(val) // matched versionRE
		}
	}
	if d, err := time.Parse(time.DateOnly, m.Date); err != nil || d.Format(time.DateOnly) != m.Date {
		return nil, manifestErr(4, "not a calendar date")
	}
	kinds := map[string]bool{}
	names := map[string]bool{}
	for i, l := range lines[4:] {
		n := i + 5
		f := strings.Split(l, " ")
		switch {
		case f[0] == "format" && len(f) == 3:
			if len(m.Files) > 0 {
				return nil, manifestErr(n, "format after a file line")
			}
			if !kindRE.MatchString(f[1]) || !numberRE.MatchString(f[2]) || kinds[f[1]] {
				return nil, manifestErr(n, "bad or repeated format line")
			}
			s, err := strconv.Atoi(f[2])
			if err != nil || s < 1 || s > 1<<30 {
				return nil, manifestErr(n, "bad schema number")
			}
			kinds[f[1]] = true
			m.Formats = append(m.Formats, Format{Kind: f[1], Schema: s})
		case f[0] == "file" && len(f) == 4:
			if !sha256RE.MatchString(f[1]) || !numberRE.MatchString(f[2]) || !fileNameRE.MatchString(f[3]) {
				return nil, manifestErr(n, "bad file line")
			}
			if names[f[3]] {
				return nil, manifestErr(n, "file %s twice", f[3])
			}
			size, err := strconv.ParseInt(f[2], 10, 64)
			if err != nil || size > MaxTarball {
				return nil, manifestErr(n, "file size out of range")
			}
			var file File
			file.Name, file.Size = f[3], size
			_, _ = hex.Decode(file.SHA256[:], []byte(f[1])) // matched sha256RE
			names[f[3]] = true
			m.Files = append(m.Files, file)
		default:
			return nil, manifestErr(n, "unknown or malformed line")
		}
	}
	if len(m.Files) == 0 {
		return nil, fmt.Errorf("%w: no file line", ErrManifest)
	}
	return m, nil
}

// Schema returns the schema this release declares for kind, if any.
func (m *Manifest) Schema(kind string) (int, bool) {
	for _, f := range m.Formats {
		if f.Kind == kind {
			return f.Schema, true
		}
	}
	return 0, false
}

// ReadsSuffix makes a format kind that states what a release reads beyond
// what it declares (ADR-0005 implementation notes, "What a release reads";
// ADR-0010 §16 item 10): `format statereads 2` says this release also reads
// state.json up to schema 2, while `format state 1` stays the schema it
// writes on a machine that uses nothing newer, the one the format-change
// consent compares. It is a format line with a kind of its own, so the
// signature covers it, and an updater from before it (v0.1.4 to v0.1.6),
// which applies the floor and the consent only to kinds it knows, ignores
// it: such an updater still refuses a rollback onto a release that does
// not declare the schema on disk, and still updates forward.
const ReadsSuffix = "reads"

// Reads returns the newest schema of kind this release reads: its
// `format <kind>` line's or, if larger, its `format <kind>reads` line's.
// The rollback floor compares the schema on disk with it.
func (m *Manifest) Reads(kind string) (int, bool) {
	n, ok := m.Schema(kind)
	if r, rok := m.Schema(kind + ReadsSuffix); rok && (!ok || r > n) {
		n, ok = r, true
	}
	return n, ok
}

// File returns the file line for name.
func (m *Manifest) File(name string) (File, bool) {
	for _, f := range m.Files {
		if f.Name == name {
			return f, true
		}
	}
	return File{}, false
}
