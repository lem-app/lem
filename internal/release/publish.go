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

const InstallScriptName = "install.sh"

const InstallScriptSignatureName = "install.sh.minisig"

const installScriptCommentFmt = "lem install.sh v1 %s"

func InstallScriptComment(v Version) string { return fmt.Sprintf(installScriptCommentFmt, v) }

func ManifestComment(v Version) string { return fmt.Sprintf(trustedCommentFmt, v) }

func VerifyDetached(ks KeySet, msg, sig []byte) (trustedComment, keyID string, err error) {
	tc, k, err := ks.verifySignature(msg, sig)
	if err != nil {
		return "", "", err
	}
	return tc, k.IDString(), nil
}

func (k PublicKey) Literal() string {
	b := make([]byte, 0, 42)
	b = append(append(append(b, 'E', 'd'), k.ID[:]...), k.Key[:]...)
	return base64.StdEncoding.EncodeToString(b)
}

func (ks KeySet) Literals() []string {
	out := make([]string, len(ks.keys))
	for i, k := range ks.keys {
		out[i] = k.Literal()
	}
	return out
}

// Parsed back and must give m again, so the pipeline can only write what every installer reads.
func (m *Manifest) Encode() ([]byte, error) {
	var b bytes.Buffer
	fmt.Fprintf(&b, "lem-release v2\nversion %s\ncommit %s\ndate %s\n", m.Version, m.Commit, m.Date)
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

var ErrLicenseName = errors.New("release: no allowlisted licence file name for this module")

var licenseUnsafe = regexp.MustCompile(`[^a-z0-9._-]`)

// FROZEN at v0.1.0 with the archive allowlist: a name that would not match is refused, never shortened.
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
