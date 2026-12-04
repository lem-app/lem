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
	"crypto/sha256"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"

	"golang.org/x/sys/unix"
)

// The release's own file names, in a release directory (--from DIR) and in
// each installed version directory.
const (
	ManifestName  = "lem-release.txt"
	SignatureName = "lem-release.txt.minisig"
)

// Errors for the tarball.
var (
	// ErrNoTarball: the manifest lists no engine tarball for this
	// architecture (R-05).
	ErrNoTarball = errors.New("release: this release has no engine tarball for this machine's architecture")
	// ErrUnsupportedArch: Lem releases are for linux/amd64 and linux/arm64.
	ErrUnsupportedArch = errors.New("release: Lem releases exist for Linux amd64 and arm64 only")
	// ErrHash: a file's size or SHA-256 differs from its manifest line.
	ErrHash = errors.New("release: a release file does not match the signed manifest")
)

// Release is a manifest whose signature has passed, with the exact bytes
// that were verified (written into the version directory as they are).
type Release struct {
	Manifest  *Manifest
	Raw       []byte // lem-release.txt
	Signature []byte // lem-release.txt.minisig
	KeyID     string // the pinned key that signed it
}

// Verify checks sig over the exact manifest bytes against ks and only then
// parses them (R-03: nothing is parsed before the signature passes), and
// requires grammar v2 and the trusted comment "lem-release v2 <version>"
// (R-02).
func Verify(ks KeySet, manifest, sig []byte) (*Release, error) {
	if len(manifest) > MaxManifest {
		return nil, fmt.Errorf("%w: larger than %d bytes", ErrManifest, MaxManifest)
	}
	tc, key, err := ks.verifySignature(manifest, sig)
	if err != nil {
		return nil, err
	}
	m, err := ParseManifest(manifest)
	if err != nil {
		return nil, err
	}
	if m.Grammar != ManifestGrammar {
		return nil, ErrManifestOld
	}
	if tc != fmt.Sprintf(trustedCommentFmt, m.Version) {
		return nil, fmt.Errorf("%w (it says %q)", ErrTrustedComment, tc)
	}
	return &Release{
		Manifest:  m,
		Raw:       bytes.Clone(manifest),
		Signature: bytes.Clone(sig),
		KeyID:     key.IDString(),
	}, nil
}

// ReadDir reads the manifest and its signature from a release directory
// (--from DIR), bounded in size, and verifies them.
func ReadDir(ks KeySet, dir string) (*Release, error) {
	m, err := readBounded(filepath.Join(dir, ManifestName), MaxManifest)
	if err != nil {
		return nil, err
	}
	s, err := readBounded(filepath.Join(dir, SignatureName), maxSignatureFile)
	if err != nil {
		return nil, err
	}
	return Verify(ks, m, s)
}

// readBounded reads at most max bytes of a regular file; a larger file, a
// FIFO or a device is refused.
func readBounded(path string, max int64) ([]byte, error) {
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return nil, fmt.Errorf("release: %w", err)
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("release: %s: not a regular file", path)
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, fmt.Errorf("release: %s: %w", path, err)
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("release: %s: larger than %d bytes", path, max)
	}
	return b, nil
}

// TarballName is the Linux engine tarball's name for version v and a
// GOARCH.
func TarballName(v Version, arch string) (string, error) {
	switch arch {
	case "amd64", "arm64":
		return fmt.Sprintf("lem_%s_linux_%s.tar.gz", v, arch), nil
	}
	return "", fmt.Errorf("%w (this is %s)", ErrUnsupportedArch, arch)
}

// TarballNameFor is the engine tarball's name for version v, a GOOS and a
// GOARCH. linux is TarballName; darwin is arm64 only (ADR-0008 §2, §12 Q2:
// Apple silicon only).
func TarballNameFor(v Version, goos, arch string) (string, error) {
	switch goos {
	case "linux":
		return TarballName(v, arch)
	case "darwin":
		if arch == "arm64" {
			return fmt.Sprintf("lem_%s_darwin_arm64.tar.gz", v), nil
		}
		return "", fmt.Errorf("%w: on macOS, Apple silicon (arm64) only (this is %s)", ErrUnsupportedArch, arch)
	}
	return "", fmt.Errorf("%w (this is %s/%s)", ErrUnsupportedArch, goos, arch)
}

// Tarball selects this architecture's Linux tarball by its computed name.
func (r *Release) Tarball(arch string) (File, error) {
	return r.TarballFor("linux", arch)
}

// TarballFor selects the tarball for a GOOS and a GOARCH by its computed
// name. A Linux updater never computes a darwin name, so a darwin line in a
// manifest is invisible to it (ADR-0008 §4.4).
func (r *Release) TarballFor(goos, arch string) (File, error) {
	name, err := TarballNameFor(r.Manifest.Version, goos, arch)
	if err != nil {
		return File{}, err
	}
	f, ok := r.Manifest.File(name)
	if !ok {
		return File{}, fmt.Errorf("%w (%s, version %s)", ErrNoTarball, name, r.Manifest.Version)
	}
	return f, nil
}

// CopyVerified copies the file at src into the directory dst (an open
// directory) under name, hashing while it copies, and refuses unless the
// size and SHA-256 equal want's. The source is opened exactly once and
// never again: from here on only the copy is used (R-06, copy, hash, use
// only the copy). name is created exclusively and without following a
// symlink; on a refusal the partial copy is removed.
func CopyVerified(src string, dst *os.File, name string, want File) (err error) {
	in, err := os.OpenFile(src, os.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("release: %w", err)
	}
	defer in.Close()
	if fi, err := in.Stat(); err != nil || !fi.Mode().IsRegular() {
		return fmt.Errorf("release: %s: not a regular file", src)
	}
	fd, err := unix.Openat(int(dst.Fd()), name, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return fmt.Errorf("release: staging %s: %w", name, err)
	}
	out := os.NewFile(uintptr(fd), name)
	defer func() {
		_ = out.Close()
		if err != nil {
			_ = unix.Unlinkat(int(dst.Fd()), name, 0)
		}
	}()
	h := sha256.New()
	n, err := io.Copy(io.MultiWriter(out, h), io.LimitReader(in, want.Size+1))
	if err != nil {
		return fmt.Errorf("release: copying %s: %w", src, err)
	}
	if n != want.Size || !bytes.Equal(h.Sum(nil), want.SHA256[:]) {
		return fmt.Errorf("%w: %s", ErrHash, want.Name)
	}
	if err := out.Sync(); err != nil {
		return fmt.Errorf("release: %w", err)
	}
	return nil
}
