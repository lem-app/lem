// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package release

import (
	"os"
	"path/filepath"
)

// A release binary carries its commit and no version: a candidate and the stable release promoted
// from it are the same bytes. The version is the signed manifest's, which the installer keeps beside
// the binary (a version directory, or install.sh's staging directory). A manifest counts only if it
// verifies with ks and names this binary's commit; anything else gives no version.
func VersionIn(ks KeySet, dir, commit string) (Version, bool) {
	if !commitRE.MatchString(commit) {
		return Version{}, false
	}
	rel, err := ReadDir(ks, dir)
	if err != nil || rel.Manifest.Commit != commit {
		return Version{}, false
	}
	return rel.Manifest.Version, true
}

// The directory of the running binary, symlinks resolved: ~/.local/bin/lem and current/ lead to the
// version directory, whose manifest is the one to read.
func ExecutableDir() (string, error) {
	p, err := os.Executable()
	if err != nil {
		return "", err
	}
	if p, err = filepath.EvalSymlinks(p); err != nil {
		return "", err
	}
	return filepath.Dir(p), nil
}

// SelfVersion is the running binary's release version, as VersionIn finds it beside the binary with
// the key set it pins, or "" when it has none.
func SelfVersion(commit string) string {
	dir, err := ExecutableDir()
	if err != nil {
		return ""
	}
	v, ok := VersionIn(Pinned(), dir, commit)
	if !ok {
		return ""
	}
	return v.String()
}
