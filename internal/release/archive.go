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

const (
	MaxArchive = 128 << 20
	MaxTarball = 128 << 20
	maxEntries = 1024
	maxStream  = MaxArchive + maxEntries*3*512
)

var ErrArchive = errors.New("release: the release archive is not acceptable")

// Frozen at v0.1.4: an older updater must accept every newer release's archive. One licence file per name
// under licenses/ lets a new Go module's licence pass an old updater.
var (
	allowedFiles = map[string]bool{
		"lem":                      true,
		"units/lem-engine.service": true,
		"units/lem-tmux.service":   true,
		"units/tmux.conf":          true,
		"LICENSE":                  true,
		"THIRD_PARTY_NOTICES.md":   true,
		"SOURCE":                   true,
	}
	allowedDirs   = map[string]bool{"units/": true, "licenses/": true}
	licenseFileRE = regexp.MustCompile(`^licenses/[a-z0-9][a-z0-9._-]{0,127}$`)
	requiredFiles = []string{"lem", "units/lem-engine.service", "units/lem-tmux.service", "units/tmux.conf"}
)

// Frozen at v0.1.4, as the Linux set is.
var (
	allowedDarwinFiles = map[string]bool{
		"lem":                       true,
		"units/gg.lem.engine.plist": true,
		"units/gg.lem.tmux.plist":   true,
		"units/tmux.conf":           true,
		"LICENSE":                   true,
		"THIRD_PARTY_NOTICES.md":    true,
		"SOURCE":                    true,
	}
	requiredDarwinFiles = []string{"lem", "units/gg.lem.engine.plist", "units/gg.lem.tmux.plist", "units/tmux.conf"}
)

// The uninstaller uses the same rule for what it may delete in a version directory.
func Allowed(name string) bool {
	return allowedFiles[name] || licenseFileRE.MatchString(name)
}

func AllowedFor(goos, name string) bool {
	switch goos {
	case "linux":
		return Allowed(name)
	case "darwin":
		return allowedDarwinFiles[name] || licenseFileRE.MatchString(name)
	}
	return false
}

type Entry struct {
	Name   string
	Mode   os.FileMode
	Size   int64
	SHA256 [32]byte
}

type Archive struct {
	f       *os.File
	goos    string
	arch    string
	Entries []Entry
}

func archiveErr(format string, args ...any) error {
	return fmt.Errorf("%w: %s", ErrArchive, fmt.Sprintf(format, args...))
}

// f is the staged, hashed copy, never the source, and is checked in full before anything is extracted.
func OpenArchive(f *os.File, arch string) (*Archive, error) {
	return OpenArchiveFor(f, "linux", arch)
}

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

// fn must check the content against Entry.SHA256 before committing it. A second walk that differs is refused.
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
