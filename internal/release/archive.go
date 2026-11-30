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
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/sha256"
	"encoding/binary"
	"errors"
	"fmt"
	"io"
	"os"
	"regexp"
)

// Archive limits (ADR-0005 §6.5).
const (
	// MaxArchive bounds the sum of the entries' sizes: 128 MiB.
	MaxArchive = 128 << 20
	// MaxTarball bounds the compressed tarball.
	MaxTarball = 128 << 20
	// maxEntries bounds the entry count (a header bomb).
	maxEntries = 1024
	// maxStream bounds the decompressed stream, headers and padding included.
	maxStream = MaxArchive + maxEntries*3*512
)

// ErrArchive wraps every archive refusal (R-04, R-05).
var ErrArchive = errors.New("release: the release archive is not acceptable")

// The archive allowlist, frozen at v0.1.0 as patterns (§6.5, §8.1): fixed
// names, plus one licence file per name at depth 1 under licenses/, so a new
// Go module's licence passes an old updater. Only regular files; the two
// directory entries units/ and licenses/ are tolerated and ignored (the
// installer creates directories itself).
var (
	allowedFiles = map[string]bool{
		"lem":                     true,
		"units/lem-agent.service": true,
		"units/lem-tmux.service":  true,
		"units/tmux.conf":         true,
		"LICENSE":                 true,
		"THIRD_PARTY_NOTICES.md":  true,
		"SOURCE":                  true,
	}
	allowedDirs   = map[string]bool{"units/": true, "licenses/": true}
	licenseFileRE = regexp.MustCompile(`^licenses/[a-z0-9][a-z0-9._-]{0,127}$`)
	// requiredFiles must be present: what the installer uses.
	requiredFiles = []string{"lem", "units/lem-agent.service", "units/lem-tmux.service", "units/tmux.conf"}
)

// DarwinReleased is the compiled half of the darwin gate (the other is
// DARWIN_IN_RELEASE in scripts/release/package.sh): false until ADR-0008
// phase 3, the macOS lifecycle lane, lands. While it is false lem-release
// writes a manifest with a darwin tarball only for a test-key build, and
// its verify, the gate before publication, refuses any manifest that lists
// one (review macos-installer-1, N1). Phase 3 flips both.
const DarwinReleased = false

// The darwin tarball's allowlist (ADR-0008 §4.4): the two LaunchAgent
// templates in place of the two systemd units; the rest, the licence
// pattern and the tolerated directories are the Linux rules. It is frozen
// at the first release that lists a darwin tarball (none does before
// ADR-0008 phase 3), as the Linux set is frozen at v0.1.0.
var (
	allowedDarwinFiles = map[string]bool{
		"lem":                      true,
		"units/gg.lem.agent.plist": true,
		"units/gg.lem.tmux.plist":  true,
		"units/tmux.conf":          true,
		"LICENSE":                  true,
		"THIRD_PARTY_NOTICES.md":   true,
		"SOURCE":                   true,
	}
	requiredDarwinFiles = []string{"lem", "units/gg.lem.agent.plist", "units/gg.lem.tmux.plist", "units/tmux.conf"}
)

// Allowed reports whether name is on the archive allowlist. The
// uninstaller uses the same rule to compute what it may delete inside a
// version directory.
func Allowed(name string) bool {
	return allowedFiles[name] || licenseFileRE.MatchString(name)
}

// AllowedFor is Allowed for a GOOS: linux is Allowed, darwin the darwin
// set; any other GOOS has no allowlist.
func AllowedFor(goos, name string) bool {
	switch goos {
	case "linux":
		return Allowed(name)
	case "darwin":
		return allowedDarwinFiles[name] || licenseFileRE.MatchString(name)
	}
	return false
}

// Entry is one allowlisted regular file.
type Entry struct {
	Name   string
	Mode   os.FileMode // 0755 for lem, 0644 for the rest (what the installer writes)
	Size   int64
	SHA256 [32]byte
}

// Archive is a checked tarball: its entries in archive order.
type Archive struct {
	f       *os.File
	goos    string
	arch    string
	Entries []Entry
}

func archiveErr(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrArchive, fmt.Sprintf(format, args...))
}

// OpenArchive checks the staged tarball f (the hashed copy, never the
// source) in full before anything is extracted: every entry is an
// allowlisted regular file, or one of the two tolerated directories, with
// mode at most 0755, no link, device, absolute path or "..", no name twice,
// at most 128 MiB in all, the required files present, and lem an ELF
// executable for arch.
func OpenArchive(f *os.File, arch string) (*Archive, error) {
	return OpenArchiveFor(f, "linux", arch)
}

// OpenArchiveFor is OpenArchive for a GOOS: linux is OpenArchive; darwin
// checks the darwin allowlist and requires lem to be a 64-bit Mach-O
// executable for arm64 (ADR-0008 §4.4).
func OpenArchiveFor(f *os.File, goos, arch string) (*Archive, error) {
	if goos != "linux" && goos != "darwin" {
		return nil, archiveErr("no allowlist for %s", goos)
	}
	a := &Archive{f: f, goos: goos, arch: arch}
	if err := a.walk(nil); err != nil {
		return nil, err
	}
	return a, nil
}

// Extract walks the archive again and hands each entry, with the size and
// hash found by OpenArchive, to fn with a reader of exactly its content.
// fn must check the content against Entry.SHA256 before it commits it (the
// installer writes to a temporary name, hashes, then renames). A second
// walk that differs from the first in any entry is refused.
func (a *Archive) Extract(fn func(e Entry, r io.Reader) error) error {
	return a.walk(fn)
}

func (a *Archive) walk(fn func(Entry, io.Reader) error) error {
	if _, err := a.f.Seek(0, io.SeekStart); err != nil {
		return fmt.Errorf("release: %w", err)
	}
	stream := &limitedReader{r: io.LimitReader(a.f, MaxTarball+1), n: MaxTarball}
	zr, err := gzip.NewReader(stream)
	if err != nil {
		return archiveErr("not gzip: %v", err)
	}
	defer zr.Close()
	plain := &limitedReader{r: zr, n: maxStream}
	tr := tar.NewReader(plain)
	seen := map[string]bool{}
	var total int64
	i := 0
	for count := 0; ; count++ {
		if count > maxEntries {
			return archiveErr("more than %d entries", maxEntries)
		}
		h, err := tr.Next()
		if errors.Is(err, io.EOF) {
			break
		}
		if err != nil {
			if stream.over || plain.over {
				return archiveErr("larger than %d bytes", MaxArchive)
			}
			return archiveErr("%v", err)
		}
		if err := checkHeader(a.goos, h); err != nil {
			return err
		}
		if h.Typeflag == tar.TypeDir {
			continue
		}
		if seen[h.Name] {
			return archiveErr("%s twice", h.Name)
		}
		seen[h.Name] = true
		total += h.Size
		if total > MaxArchive {
			return archiveErr("larger than %d bytes", MaxArchive)
		}
		e := Entry{Name: h.Name, Mode: 0o644, Size: h.Size}
		if h.Name == "lem" {
			e.Mode = 0o755
		}
		hr := &hashingReader{r: tr, h: sha256.New()}
		if fn == nil {
			if h.Name == "lem" {
				check := checkELF
				if a.goos == "darwin" {
					check = checkMachO
				}
				if err := check(hr, a.arch); err != nil {
					return err
				}
			}
			if _, err := io.Copy(io.Discard, hr); err != nil {
				return archiveErr("%s: %v", h.Name, err)
			}
			copy(e.SHA256[:], hr.h.Sum(nil))
			a.Entries = append(a.Entries, e)
			continue
		}
		if i >= len(a.Entries) || a.Entries[i].Name != e.Name || a.Entries[i].Size != e.Size {
			return archiveErr("changed between the check and the extraction")
		}
		if err := fn(a.Entries[i], hr); err != nil {
			return err
		}
		if _, err := io.Copy(io.Discard, hr); err != nil {
			return archiveErr("%s: %v", h.Name, err)
		}
		if !bytes.Equal(hr.h.Sum(nil), a.Entries[i].SHA256[:]) {
			return archiveErr("%s changed between the check and the extraction", h.Name)
		}
		i++
	}
	if stream.over || plain.over {
		return archiveErr("larger than %d bytes", MaxArchive)
	}
	if fn != nil {
		if i != len(a.Entries) {
			return archiveErr("changed between the check and the extraction")
		}
		return nil
	}
	required := requiredFiles
	if a.goos == "darwin" {
		required = requiredDarwinFiles
	}
	for _, name := range required {
		if !seen[name] {
			return archiveErr("no %s", name)
		}
	}
	return nil
}

// checkHeader is the per-entry allowlist.
func checkHeader(goos string, h *tar.Header) error {
	name := h.Name
	switch h.Typeflag {
	case tar.TypeReg:
		if !AllowedFor(goos, name) {
			return archiveErr("%q is not on the allowlist", name)
		}
	case tar.TypeDir:
		if !allowedDirs[name] {
			return archiveErr("directory %q is not on the allowlist", name)
		}
	case tar.TypeSymlink, tar.TypeLink:
		return archiveErr("%q is a link", name)
	case tar.TypeChar, tar.TypeBlock, tar.TypeFifo:
		return archiveErr("%q is a device or FIFO", name)
	default:
		return archiveErr("%q has entry type %q", name, h.Typeflag)
	}
	if h.Linkname != "" {
		return archiveErr("%q names a link target", name)
	}
	if h.Mode&^0o755 != 0 {
		return archiveErr("%q has mode %04o, more than 0755", name, h.Mode)
	}
	if h.Size < 0 {
		return archiveErr("%q has a negative size", name)
	}
	return nil
}

// checkELF reads the ELF header of lem: a 64-bit little-endian executable
// for arch (R-05: an amd64 tarball for arm64 is refused).
func checkELF(r io.Reader, arch string) error {
	var hdr [20]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return archiveErr("lem is not an ELF executable")
	}
	if string(hdr[:4]) != "\x7fELF" || hdr[4] != 2 || hdr[5] != 1 {
		return archiveErr("lem is not a 64-bit little-endian ELF executable")
	}
	want := map[string]uint16{"amd64": 62, "arm64": 183}[arch]
	if got := binary.LittleEndian.Uint16(hdr[18:20]); want == 0 || got != want {
		return archiveErr("lem is built for another architecture (ELF machine %d), not %s", got, arch)
	}
	return nil
}

// checkMachO reads the Mach-O header of a darwin lem: MH_MAGIC_64
// (little-endian), CPU_TYPE_ARM64 and MH_EXECUTE. darwin is arm64 only.
func checkMachO(r io.Reader, arch string) error {
	var hdr [16]byte
	if _, err := io.ReadFull(r, hdr[:]); err != nil {
		return archiveErr("lem is not a Mach-O executable")
	}
	if binary.LittleEndian.Uint32(hdr[0:4]) != 0xfeedfacf {
		return archiveErr("lem is not a 64-bit little-endian Mach-O executable")
	}
	const cpuTypeARM64 = 0x0100000c
	if got := binary.LittleEndian.Uint32(hdr[4:8]); arch != "arm64" || got != cpuTypeARM64 {
		return archiveErr("lem is built for another architecture (Mach-O CPU type %#x), not darwin/%s", got, arch)
	}
	if binary.LittleEndian.Uint32(hdr[12:16]) != 2 {
		return archiveErr("lem is not a Mach-O executable (MH_EXECUTE)")
	}
	return nil
}

type hashingReader struct {
	r io.Reader
	h interface {
		io.Writer
		Sum([]byte) []byte
	}
}

func (h *hashingReader) Read(p []byte) (int, error) {
	n, err := h.r.Read(p)
	h.h.Write(p[:n])
	return n, err
}

// limitedReader fails once more than n bytes are read, and remembers it.
type limitedReader struct {
	r    io.Reader
	n    int64
	over bool
}

func (l *limitedReader) Read(p []byte) (int, error) {
	n, err := l.r.Read(p)
	l.n -= int64(n)
	if l.n < 0 {
		l.over = true
		return n, errors.New("size limit exceeded")
	}
	return n, err
}
