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
	"bytes"
	"encoding/base64"
	"errors"
	"fmt"
	"regexp"
	"strings"
)

// What the release pipeline (internal/release/cmd/lem-release) needs
// beyond what an installer does: writing a manifest, the frozen licence
// file naming, the install.sh signature and the key install.sh pins. The
// installer never calls these.

// InstallScriptName is the bootstrap's asset name (ADR-0005 §4.1).
const InstallScriptName = "install.sh"

// InstallScriptSignatureName is its signature, for `minisign -Vm install.sh`.
const InstallScriptSignatureName = "install.sh.minisig"

// installScriptCommentFmt is install.sh.minisig's trusted comment.
const installScriptCommentFmt = "lem install.sh v1 %s"

// InstallScriptComment is the trusted comment install.sh.minisig must
// carry for version v; the signing ceremony passes it to minisign -t.
func InstallScriptComment(v Version) string { return fmt.Sprintf(installScriptCommentFmt, v) }

// ManifestComment is the trusted comment lem-release.txt.minisig must
// carry (§5.2); the signing ceremony passes it to minisign -t.
func ManifestComment(v Version) string { return fmt.Sprintf(trustedCommentFmt, v) }

// VerifyDetached checks a minisign signature over msg against ks, as the
// installer checks the manifest's (prehashed ED only, pinned key ID, both
// signatures), and returns the trusted comment and the key ID. It
// interprets nothing of msg.
func VerifyDetached(ks KeySet, msg, sig []byte) (trustedComment, keyID string, err error) {
	tc, k, err := ks.verifySignature(msg, sig)
	if err != nil {
		return "", "", err
	}
	return tc, k.IDString(), nil
}

// Literal is the key as minisign prints it after -P, and as a binary pins
// it (the string literal in keys_production.go): base64 of "Ed" || ID ||
// key.
func (k PublicKey) Literal() string {
	b := make([]byte, 0, 42)
	b = append(append(append(b, 'E', 'd'), k.ID[:]...), k.Key[:]...)
	return base64.StdEncoding.EncodeToString(b)
}

// Literals are the set's keys as Literal prints them.
func (ks KeySet) Literals() []string {
	out := make([]string, len(ks.keys))
	for i, k := range ks.keys {
		out[i] = k.Literal()
	}
	return out
}

// Encode writes m in the v1 grammar (§5.2), the format lines and the file
// lines in the order given. The result is parsed back with ParseManifest
// and must give m again, so the pipeline can only write what every
// installer reads.
func (m *Manifest) Encode() ([]byte, error) {
	var b bytes.Buffer
	fmt.Fprintf(&b, "lem-release v1\nversion %s\ncommit %s\ndate %s\n", m.Version, m.Commit, m.Date)
	for _, f := range m.Formats {
		fmt.Fprintf(&b, "format %s %d\n", f.Kind, f.Schema)
	}
	for _, f := range m.Files {
		fmt.Fprintf(&b, "file %x %d %s\n", f.SHA256, f.Size, f.Name)
	}
	out := b.Bytes()
	back, err := ParseManifest(out)
	if err != nil {
		return nil, err
	}
	if back.Version != m.Version || back.Commit != m.Commit || back.Date != m.Date ||
		len(back.Formats) != len(m.Formats) || len(back.Files) != len(m.Files) {
		return nil, fmt.Errorf("%w: does not parse back to what was written", ErrManifest)
	}
	for i := range m.Formats {
		if back.Formats[i] != m.Formats[i] {
			return nil, fmt.Errorf("%w: format line %d does not parse back", ErrManifest, i)
		}
	}
	for i := range m.Files {
		if back.Files[i] != m.Files[i] {
			return nil, fmt.Errorf("%w: file line %d does not parse back", ErrManifest, i)
		}
	}
	return out, nil
}

// ErrLicenseName: a Go module path has no licence file name the frozen
// archive allowlist accepts.
var ErrLicenseName = errors.New("release: no allowlisted licence file name for this module")

var licenseUnsafe = regexp.MustCompile(`[^a-z0-9._-]`)

// LicenseName is the file name, under licenses/ in every engine tarball, of
// the licence of the Go module at path (ADR-0005 §6.5; review
// installer-core-1, A5). FROZEN at v0.1.0, like the allowlist pattern
// licenses/[a-z0-9][a-z0-9._-]{0,127} it must satisfy: the path is
// lower-cased, every "/" becomes "_", and any other character outside
// [a-z0-9._-] becomes "-". "go" is the Go toolchain's own licence (the
// standard library and runtime linked into every binary). A name that
// would not match the pattern is refused, never shortened.
func LicenseName(module string) (string, error) {
	if module == "" || strings.ContainsAny(module, "\x00\n") {
		return "", fmt.Errorf("%w: %q", ErrLicenseName, module)
	}
	n := strings.ReplaceAll(strings.ToLower(module), "/", "_")
	n = licenseUnsafe.ReplaceAllString(n, "-")
	if !licenseFileRE.MatchString("licenses/" + n) {
		return "", fmt.Errorf("%w: %q gives %q", ErrLicenseName, module, n)
	}
	return n, nil
}

var installKeyRE = regexp.MustCompile(`^\trelease_key='([A-Za-z0-9+/=]*)'$`)

// InstallScriptKey returns the release key install.sh pins: the one line
// `<tab>release_key='<base64>'`, which must occur exactly once. An empty
// key (a copy from before the key ceremony, or a fork's) is returned as "".
func InstallScriptKey(script []byte) (string, error) {
	found, key := 0, ""
	for _, l := range strings.Split(string(script), "\n") {
		if m := installKeyRE.FindStringSubmatch(l); m != nil {
			found++
			key = m[1]
		}
	}
	if found != 1 {
		return "", fmt.Errorf("release: install.sh has %d release_key lines, want exactly one", found)
	}
	if key != "" {
		if _, err := ParsePublicKey(key); err != nil {
			return "", fmt.Errorf("release: install.sh's release_key: %w", err)
		}
	}
	return key, nil
}
