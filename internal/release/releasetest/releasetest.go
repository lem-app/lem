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

// Package releasetest makes signed test releases for Go tests: a minisign
// signer, test keys, tarballs with any entries, and release directories as
// `lem update --from DIR` reads them.
//
// It signs with test keys only, and it refuses to exist outside a test
// binary: its init panics unless testing.Testing(), so a production
// binary that imported it by mistake would not start.
package releasetest

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"golang.org/x/crypto/blake2b"

	"github.com/lem-app/lem/internal/release"
)

func init() {
	if !testing.Testing() {
		panic("releasetest is for tests only")
	}
}

// Key is a minisign signing key.
type Key struct {
	ID   [8]byte
	Priv ed25519.PrivateKey
}

// NewKey makes a random key.
func NewKey() *Key {
	_, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		panic(err)
	}
	k := &Key{Priv: priv}
	_, _ = rand.Read(k.ID[:])
	return k
}

// LoadMinisignKey reads an unencrypted minisign secret key file (minisign
// -G -W), such as internal/release/testdata/minisign/test-a.key.
func LoadMinisignKey(path string) (*Key, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return nil, err
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(lines) != 2 {
		return nil, fmt.Errorf("%s: not a minisign secret key", path)
	}
	raw, err := base64.StdEncoding.DecodeString(lines[1])
	if err != nil || len(raw) != 158 || string(raw[:2]) != "Ed" || string(raw[4:6]) != "B2" {
		return nil, fmt.Errorf("%s: not a minisign secret key", path)
	}
	if raw[2] != 0 || raw[3] != 0 {
		return nil, fmt.Errorf("%s: an encrypted key; test keys are made with -W", path)
	}
	k := &Key{Priv: ed25519.PrivateKey(bytes.Clone(raw[62:126]))}
	copy(k.ID[:], raw[54:62])
	// minisign 0.11 -W leaves the checksum zero for an unencrypted key;
	// otherwise it is BLAKE2b-256(sig_alg || key ID || secret key).
	chk := blake2b.Sum256(append(append([]byte("Ed"), raw[54:62]...), raw[62:126]...))
	if !bytes.Equal(raw[126:158], make([]byte, 32)) && !bytes.Equal(chk[:], raw[126:158]) {
		return nil, fmt.Errorf("%s: checksum mismatch", path)
	}
	if !bytes.Equal(ed25519.NewKeyFromSeed(k.Priv.Seed()).Public().(ed25519.PublicKey), k.Priv.Public().(ed25519.PublicKey)) {
		return nil, fmt.Errorf("%s: the secret key's public half does not match its seed", path)
	}
	return k, nil
}

// Public is the minisign public-key string.
func (k *Key) Public() string {
	b := append(append([]byte("Ed"), k.ID[:]...), k.Priv.Public().(ed25519.PublicKey)...)
	return base64.StdEncoding.EncodeToString(b)
}

// IDString is the key ID as minisign prints it.
func (k *Key) IDString() string {
	return fmt.Sprintf("%016X", binary.LittleEndian.Uint64(k.ID[:]))
}

// KeySet is a set holding this key and others.
func KeySet(keys ...*Key) release.KeySet {
	var s []string
	for _, k := range keys {
		s = append(s, k.Public())
	}
	ks, err := release.NewKeySet(s...)
	if err != nil {
		panic(err)
	}
	return ks
}

// Sign makes a prehashed (ED) minisign signature file over msg.
func (k *Key) Sign(msg []byte, trustedComment string) []byte {
	h := blake2b.Sum512(msg)
	return k.sign("ED", h[:], trustedComment)
}

// SignLegacy makes a legacy (Ed) signature over the raw message.
func (k *Key) SignLegacy(msg []byte, trustedComment string) []byte {
	return k.sign("Ed", msg, trustedComment)
}

func (k *Key) sign(alg string, signed []byte, tc string) []byte {
	sig := ed25519.Sign(k.Priv, signed)
	global := ed25519.Sign(k.Priv, append(bytes.Clone(sig), tc...))
	line := append(append([]byte(alg), k.ID[:]...), sig...)
	return []byte("untrusted comment: signature from minisign secret key\n" +
		base64.StdEncoding.EncodeToString(line) + "\n" +
		"trusted comment: " + tc + "\n" +
		base64.StdEncoding.EncodeToString(global) + "\n")
}

// ELF returns the start of a 64-bit little-endian ELF executable for
// arch, padded with marker: enough for the archive's architecture check.
func ELF(arch, marker string) []byte {
	machine := map[string]uint16{"amd64": 62, "arm64": 183}[arch]
	h := make([]byte, 64)
	copy(h, "\x7fELF")
	h[4], h[5], h[6] = 2, 1, 1
	binary.LittleEndian.PutUint16(h[16:], 2)
	binary.LittleEndian.PutUint16(h[18:], machine)
	return append(h, marker...)
}

// MachO is a minimal 64-bit Mach-O executable header for darwin/arm64
// (MH_MAGIC_64, CPU_TYPE_ARM64, MH_EXECUTE), then marker; cpu overrides
// the CPU type when non-zero (an x86_64 binary is 0x01000007).
func MachO(cpu uint32, marker string) []byte {
	if cpu == 0 {
		cpu = 0x0100000c
	}
	h := make([]byte, 32)
	binary.LittleEndian.PutUint32(h[0:], 0xfeedfacf)
	binary.LittleEndian.PutUint32(h[4:], cpu)
	binary.LittleEndian.PutUint32(h[12:], 2)
	return append(h, marker...)
}

// TarEntry is one archive entry.
type TarEntry struct {
	Name     string
	Body     []byte
	Mode     int64 // default 0644, 0755 for lem
	Type     byte  // default tar.TypeReg
	Linkname string
	Size     int64 // if non-zero, the header's size (for oversize headers)
}

// Tarball gzips a tar of the entries, in order.
func Tarball(entries []TarEntry) []byte {
	var buf bytes.Buffer
	zw := gzip.NewWriter(&buf)
	tw := tar.NewWriter(zw)
	for _, e := range entries {
		h := &tar.Header{Name: e.Name, Mode: e.Mode, Size: int64(len(e.Body)), Typeflag: e.Type, Linkname: e.Linkname, Format: tar.FormatGNU}
		if h.Typeflag == 0 {
			h.Typeflag = tar.TypeReg
		}
		if h.Mode == 0 {
			h.Mode = 0o644
			if e.Name == "lem" {
				h.Mode = 0o755
			}
		}
		if h.Typeflag != tar.TypeReg {
			h.Size = 0
		}
		if e.Size != 0 {
			h.Size = e.Size
		}
		if err := tw.WriteHeader(h); err != nil {
			panic(err)
		}
		if len(e.Body) > 0 {
			if _, err := tw.Write(e.Body); err != nil {
				panic(err)
			}
		}
	}
	_ = tw.Close()
	_ = zw.Close()
	return buf.Bytes()
}

// Templates are unit templates a test release carries. The zero value is
// replaced by Default's.
type Templates struct {
	Engine, Tmux, Conf string
}

// DefaultTemplates are minimal valid templates in the frozen placeholder
// contexts.
func DefaultTemplates() Templates {
	return Templates{
		Engine: "[Unit]\nDescription=Lem Engine\nWants=lem-tmux.service\nAfter=lem-tmux.service\nStartLimitIntervalSec=60\nStartLimitBurst=5\n\n[Service]\nExecStart=@LEM_BIN@ engine run\nEnvironment=LEM_TMUX_BIN=@TMUX_BIN@\nRestart=on-failure\nRestartPreventExitStatus=3 4\n\n[Install]\nWantedBy=default.target\n",
		Tmux:   "[Unit]\nDescription=Lem terminal server (tmux)\n\n[Service]\nExecStart=@TMUX_BIN@ -D -S %t/lem-tmux/tmux.sock -f %E/lem/tmux.conf\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n",
		Conf:   "set -s exit-empty off\n",
	}
}

// DarwinTemplates are minimal LaunchAgent templates in the frozen plist
// context (ADR-0008 §6.2): each placeholder the whole text of a <string>.
func DarwinTemplates() Templates {
	const head = `<?xml version="1.0" encoding="UTF-8"?>` + "\n" +
		`<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">` + "\n"
	return Templates{
		Engine: head + "<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>gg.lem.engine</string>\n" +
			"  <key>ProgramArguments</key>\n  <array><string>@LEM_BIN@</string><string>engine</string><string>run</string></array>\n" +
			"  <key>EnvironmentVariables</key>\n  <dict>\n    <key>LEM_TMUX_BIN</key><string>@TMUX_BIN@</string>\n" +
			"    <key>LEM_TMUX_SOCK</key><string>@TMUX_SOCK@</string>\n    <key>LEM_LOG_FILE</key><string>@ENGINE_LOG@</string>\n  </dict>\n" +
			"  <key>RunAtLoad</key><true/>\n</dict>\n</plist>\n",
		Tmux: head + "<plist version=\"1.0\">\n<dict>\n  <key>Label</key><string>gg.lem.tmux</string>\n" +
			"  <key>ProgramArguments</key>\n  <array><string>@TMUX_BIN@</string><string>-D</string><string>-S</string><string>@TMUX_SOCK@</string>" +
			"<string>-f</string><string>@TMUX_CONF@</string></array>\n  <key>RunAtLoad</key><true/>\n</dict>\n</plist>\n",
		Conf: "set -s exit-empty off\n",
	}
}

// Spec describes a test release.
type Spec struct {
	Version   string // X.Y.Z
	OS        string // "" (linux) or darwin: a darwin/arm64 tarball with plists (ADR-0008)
	Arch      string // default amd64 (arm64 for darwin)
	Commit    string
	Date      string
	Formats   []release.Format // default enrollment 1, install 1, state 1
	Templates Templates
	Binary    []byte     // lem's content; default ELF(arch, "lem "+Version)
	Extra     []TarEntry // more archive entries (licences, or hostile ones)
	Entries   []TarEntry // if set, the whole archive instead
	// Manifest, if set, replaces the generated manifest bytes (signed as
	// they are).
	Manifest []byte
	// TrustedComment overrides "lem-release v2 <version>".
	TrustedComment string
}

// Built is a written release directory.
type Built struct {
	Dir      string
	Manifest []byte
	Tarball  []byte
	Name     string // tarball name
}

// Write builds spec's tarball and manifest, signs it with k and writes the
// three files into dir.
func Write(dir string, k *Key, spec Spec) (*Built, error) {
	darwin := spec.OS == "darwin"
	goos, engineName, tmuxName, d := "linux", "units/lem-engine.service", "units/lem-tmux.service", DefaultTemplates()
	if darwin {
		goos, engineName, tmuxName, d = "darwin", "units/gg.lem.engine.plist", "units/gg.lem.tmux.plist", DarwinTemplates()
		if spec.Arch == "" {
			spec.Arch = "arm64"
		}
		if spec.Binary == nil {
			spec.Binary = MachO(0, "lem "+spec.Version)
		}
	}
	if spec.Arch == "" {
		spec.Arch = "amd64"
	}
	if spec.Commit == "" {
		spec.Commit = strings.Repeat("ab", 20)
	}
	if spec.Date == "" {
		spec.Date = "2026-11-28"
	}
	if spec.Formats == nil {
		spec.Formats = []release.Format{{Kind: "enrollment", Schema: 1}, {Kind: "install", Schema: 1}, {Kind: "state", Schema: 1}}
	}
	if spec.Templates.Engine == "" {
		spec.Templates.Engine = d.Engine
	}
	if spec.Templates.Tmux == "" {
		spec.Templates.Tmux = d.Tmux
	}
	if spec.Templates.Conf == "" {
		spec.Templates.Conf = d.Conf
	}
	if spec.Binary == nil {
		spec.Binary = ELF(spec.Arch, "lem "+spec.Version)
	}
	entries := spec.Entries
	if entries == nil {
		entries = []TarEntry{
			{Name: "lem", Body: spec.Binary},
			{Name: engineName, Body: []byte(spec.Templates.Engine)},
			{Name: tmuxName, Body: []byte(spec.Templates.Tmux)},
			{Name: "units/tmux.conf", Body: []byte(spec.Templates.Conf)},
			{Name: "LICENSE", Body: []byte("AGPL-3.0-or-later\n")},
			{Name: "SOURCE", Body: []byte(spec.Commit + "\n")},
		}
		entries = append(entries, spec.Extra...)
	}
	tgz := Tarball(entries)
	v, err := release.ParseVersion(spec.Version)
	if err != nil {
		return nil, err
	}
	name, err := release.TarballNameFor(v, goos, spec.Arch)
	if err != nil {
		return nil, err
	}
	manifest := spec.Manifest
	if manifest == nil {
		var b strings.Builder
		fmt.Fprintf(&b, "lem-release v2\nversion %s\ncommit %s\ndate %s\n", spec.Version, spec.Commit, spec.Date)
		for _, f := range spec.Formats {
			fmt.Fprintf(&b, "format %s %d\n", f.Kind, f.Schema)
		}
		sum := sha256.Sum256(tgz)
		fmt.Fprintf(&b, "file %s %d %s\n", hex.EncodeToString(sum[:]), len(tgz), name)
		manifest = []byte(b.String())
	}
	tc := spec.TrustedComment
	if tc == "" {
		tc = "lem-release v2 " + spec.Version
	}
	if err := os.MkdirAll(dir, 0o700); err != nil {
		return nil, err
	}
	for n, b := range map[string][]byte{
		release.ManifestName:  manifest,
		release.SignatureName: k.Sign(manifest, tc),
		name:                  tgz,
	} {
		if err := os.WriteFile(filepath.Join(dir, n), b, 0o600); err != nil {
			return nil, err
		}
	}
	return &Built{Dir: dir, Manifest: manifest, Tarball: tgz, Name: name}, nil
}
