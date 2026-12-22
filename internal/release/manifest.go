// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// Grammar v2's lines, frozen at v0.1.4; a binary applies the rollback floor only to kinds it knows. v3 has
// v2's lines exactly: the header changed because the releases did. A v3 release ships no tmux unit, which
// an updater of v2 requires, so that updater refuses the release at its header, before it changes anything,
// with ErrManifestVersion's words; the installer (install.sh) runs the new release's own lem. Any other line
// type would be v4, which this parser refuses.

const MaxManifest = 16 << 10

var (
	ErrManifest        = errors.New("release: the release manifest is malformed")
	ErrManifestVersion = errors.New("release: this release uses a newer manifest format than this lem can read; install it by hand as its release notes say")
	ErrManifestOld     = errors.New("release: this release is from before v0.1.4 (lem-release v1); this lem neither installs one nor updates a machine from one")
	// A v2 release keeps its terminals in tmux, or ships its unit; this lem places no tmux unit. Read back from
	// a version directory, a v2 manifest still parses: that version is a rollback target.
	ErrManifestTmux = errors.New("release: this release is from before Lem's terminals left tmux (lem-release v2); this lem installs only releases without it")
)

const ManifestGrammar = 3

type File struct {
	Name   string
	Size   int64
	SHA256 [32]byte
}

type Format struct {
	Kind   string
	Schema int
}

type Manifest struct {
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

// Callers parse only bytes whose signature passed, or bytes the installer stored and hashed itself.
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
	} else if m[1] == "1" {
		return nil, ErrManifestOld
	} else if m[1] != "2" && m[1] != "3" {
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

func (m *Manifest) Schema(kind string) (int, bool) {
	for _, f := range m.Formats {
		if f.Kind == kind {
			return f.Schema, true
		}
	}
	return 0, false
}

// A kind of its own, so the signature covers it and updaters before it (v0.1.4 to v0.1.6) ignore it.
const ReadsSuffix = "reads"

func (m *Manifest) Reads(kind string) (int, bool) {
	n, ok := m.Schema(kind)
	if r, rok := m.Schema(kind + ReadsSuffix); rok && (!ok || r > n) {
		n, ok = r, true
	}
	return n, ok
}

func (m *Manifest) File(name string) (File, bool) {
	for _, f := range m.Files {
		if f.Name == name {
			return f, true
		}
	}
	return File{}, false
}
