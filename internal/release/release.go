// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

const (
	ManifestName  = "lem-release.txt"
	SignatureName = "lem-release.txt.minisig"
)

var (
	ErrNoTarball       = errors.New("release: this release has no engine tarball for this machine's architecture")
	ErrUnsupportedArch = errors.New("release: Lem releases exist for Linux amd64 and arm64 only")
	ErrHash            = errors.New("release: a release file does not match the signed manifest")
)

// A v2 release whose signature and trusted comment passed; it is still refused.
type TmuxReleaseError struct{ Manifest *Manifest }

func (e *TmuxReleaseError) Error() string { return ErrManifestTmux.Error() }
func (e *TmuxReleaseError) Unwrap() error { return ErrManifestTmux }

type Release struct {
	Manifest  *Manifest
	Raw       []byte
	Signature []byte
	KeyID     string
}

// Parsed only after the signature passes.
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
	switch m.Grammar {
	case ManifestGrammar:
	case 2:
		// Its version is named only when the trusted comment binds it, as a v2 release was signed: an
		// updater that finds such a release older than its own installs nothing and fails nothing.
		if tc == fmt.Sprintf("lem-release v2 %s", m.Version) {
			return nil, &TmuxReleaseError{Manifest: m}
		}
		return nil, ErrManifestTmux
	default:
		return nil, ErrManifestOld
	}
	if tc != ManifestComment(m.Version) {
		return nil, fmt.Errorf("%w (it says %q)", ErrTrustedComment, tc)
	}
	return &Release{
		Manifest:  m,
		Raw:       bytes.Clone(manifest),
		Signature: bytes.Clone(sig),
		KeyID:     key.IDString(),
	}, nil
}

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

func TarballName(v Version, arch string) (string, error) {
	switch arch {
	case "amd64", "arm64":
		return fmt.Sprintf("lem_%s_linux_%s.tar.gz", v, arch), nil
	}
	return "", fmt.Errorf("%w (this is %s)", ErrUnsupportedArch, arch)
}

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

func (r *Release) Tarball(arch string) (File, error) {
	return r.TarballFor("linux", arch)
}

// A Linux updater never computes a darwin name, so a darwin line is invisible to it.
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

// The source is opened once; only the copy is used after.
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
