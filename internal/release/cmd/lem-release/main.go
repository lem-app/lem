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

// Command lem-release is the release pipeline's own tool (ADR-0005 §4,
// §5.4). It is never shipped; it runs inside the pinned release-builder
// container (docker/release.Dockerfile) and in the release workflows.
//
//	lem-release licenses -vendor DIR -goroot DIR -o DIR MODULE...
//	lem-release manifest -version V -commit SHA -date D -formats FILE -units DIR -dir DIR -o FILE NAME...
//	lem-release verify (-pinned | -pub FILE) [-list] DIR
//	lem-release key-id (-pub FILE | -installsh FILE)
//
// licenses writes one licence file per Go module under the frozen names
// (release.LicenseName). manifest hashes the named files of DIR into an
// unsigned lem-release.txt, checks every engine tarball with the
// installer's own archive check (allowlist, ELF architecture) and its
// units/ against the source tree's templates byte for byte (R-13).
// verify is the gate before publication: the manifest and install.sh
// signed by the given key (or, with -pinned, by this build's production
// key set, the key of the ceremony of 2026-11-29), every listed file
// present with its signed size and hash, install.sh pinning that same key,
// and every engine tarball's lem pinning it and not the test key (a static
// byte check); it refuses an unsigned or wrongly signed release. key-id prints a
// key's ID ("none" for install.sh's empty development key).
package main

import (
	"bufio"
	"bytes"
	"crypto/sha256"
	"errors"
	"flag"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/release"
)

func main() {
	if len(os.Args) < 2 {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	err := run(os.Args[1:], os.Stdout)
	if errors.Is(err, errUsage) {
		fmt.Fprint(os.Stderr, usage)
		os.Exit(2)
	}
	if err != nil {
		fmt.Fprintf(os.Stderr, "lem-release %s: %v\n", os.Args[1], err)
		os.Exit(1)
	}
}

var errUsage = errors.New("usage")

// run is the command line: the subcommand and its arguments. The darwin
// gate's state is DarwinReleased, passed here and nowhere else (review
// macos-phase3-1, S1: TestDarwinGateCLI ties it).
func run(args []string, stdout io.Writer) error {
	switch args[0] {
	case "licenses":
		return licenses(args[1:])
	case "manifest":
		return manifestGate(DarwinReleased, args[1:])
	case "verify":
		return verifyGate(DarwinReleased, args[1:], stdout)
	case "key-id":
		return keyID(args[1:])
	}
	return errUsage
}

const usage = `usage:
  lem-release licenses -vendor DIR -goroot DIR -o DIR MODULE...
  lem-release manifest -version V -commit SHA -date D -formats FILE -units DIR -dir DIR -o FILE NAME...
  lem-release verify (-pinned | -pub FILE) [-list] DIR
  lem-release key-id (-pub FILE | -installsh FILE)
`

// licenceFileRE: the files of a module root that carry its licence terms.
var licenceFileRE = regexp.MustCompile(`(?i)^(licen[cs]e|copying|notice|patents|unlicense)([._-].*)?$`)

func licenses(args []string) error {
	fs := flag.NewFlagSet("licenses", flag.ContinueOnError)
	vendor := fs.String("vendor", "", "the vendor directory (go mod vendor)")
	goroot := fs.String("goroot", "", "GOROOT, for the Go toolchain's own licence")
	out := fs.String("o", "", "the licenses/ directory to write")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *vendor == "" || *goroot == "" || *out == "" {
		return errors.New("-vendor, -goroot and -o are required")
	}
	if err := os.MkdirAll(*out, 0o755); err != nil {
		return err
	}
	written := map[string]string{}
	write := func(module, dir string) error {
		name, err := release.LicenseName(module)
		if err != nil {
			return err
		}
		if prev, dup := written[name]; dup {
			return fmt.Errorf("modules %s and %s both give the licence name %s", prev, module, name)
		}
		written[name] = module
		ents, err := os.ReadDir(dir)
		if err != nil {
			return fmt.Errorf("%s: %w", module, err)
		}
		var files []string
		for _, e := range ents {
			if e.Type().IsRegular() && licenceFileRE.MatchString(e.Name()) {
				files = append(files, e.Name())
			}
		}
		if len(files) == 0 {
			return fmt.Errorf("%s: no licence file in %s; a module without one cannot ship", module, dir)
		}
		slices.Sort(files)
		var b bytes.Buffer
		for i, f := range files {
			c, err := os.ReadFile(filepath.Join(dir, f))
			if err != nil {
				return err
			}
			if len(files) > 1 {
				if i > 0 {
					b.WriteString("\n")
				}
				fmt.Fprintf(&b, "==> %s/%s <==\n", module, f)
			}
			b.Write(c)
		}
		return os.WriteFile(filepath.Join(*out, name), b.Bytes(), 0o644)
	}
	if err := write("go", *goroot); err != nil {
		return err
	}
	mods := slices.Clone(fs.Args())
	slices.Sort(mods)
	for _, m := range slices.Compact(mods) {
		if err := write(m, filepath.Join(*vendor, filepath.FromSlash(m))); err != nil {
			return err
		}
	}
	return nil
}

func hashFile(path string) (release.File, error) {
	f, err := os.Open(path)
	if err != nil {
		return release.File{}, err
	}
	defer f.Close()
	if fi, err := f.Stat(); err != nil || !fi.Mode().IsRegular() {
		return release.File{}, fmt.Errorf("%s: not a regular file", path)
	}
	h := sha256.New()
	n, err := io.Copy(h, f)
	if err != nil {
		return release.File{}, err
	}
	out := release.File{Name: filepath.Base(path), Size: n}
	copy(out.SHA256[:], h.Sum(nil))
	return out, nil
}

var (
	tarballRE       = regexp.MustCompile(`^lem_(.+)_linux_(amd64|arm64)\.tar\.gz$`)
	darwinTarballRE = regexp.MustCompile(`^lem_(.+)_darwin_arm64\.tar\.gz$`)
)

func manifestGate(released bool, args []string) error {
	fs := flag.NewFlagSet("manifest", flag.ContinueOnError)
	version := fs.String("version", "", "X.Y.Z")
	commit := fs.String("commit", "", "the 40-hex commit")
	date := fs.String("date", "", "YYYY-MM-DD (the commit's date, for reproducibility)")
	formats := fs.String("formats", "", "a file of `format <kind> <n>` lines (lem version --formats)")
	units := fs.String("units", "", "the source tree's unit templates (R-13)")
	dir := fs.String("dir", "", "the directory holding the files")
	out := fs.String("o", "", "the manifest to write")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if *dir == "" || *out == "" || *formats == "" || *units == "" || fs.NArg() == 0 {
		return errors.New("-dir, -o, -formats, -units and at least one file name are required")
	}
	v, err := release.ParseVersion(*version)
	if err != nil {
		return err
	}
	m := &release.Manifest{Version: v, Commit: *commit, Date: *date}
	fb, err := os.ReadFile(*formats)
	if err != nil {
		return err
	}
	sc := bufio.NewScanner(bytes.NewReader(fb))
	for sc.Scan() {
		f := strings.Fields(sc.Text())
		if len(f) != 3 || f[0] != "format" {
			return fmt.Errorf("%s: not a format line: %q", *formats, sc.Text())
		}
		n, err := strconv.Atoi(f[2])
		if err != nil {
			return fmt.Errorf("%s: %q: %w", *formats, sc.Text(), err)
		}
		m.Formats = append(m.Formats, release.Format{Kind: f[1], Schema: n})
	}
	if len(m.Formats) == 0 {
		return fmt.Errorf("%s: no format lines", *formats)
	}
	names := slices.Clone(fs.Args())
	slices.Sort(names)
	arches := map[string]bool{}
	for _, n := range names {
		f, err := hashFile(filepath.Join(*dir, n))
		if err != nil {
			return err
		}
		m.Files = append(m.Files, f)
		if t := tarballRE.FindStringSubmatch(n); t != nil {
			if t[1] != v.String() {
				return fmt.Errorf("%s is not version %s's tarball", n, v)
			}
			if err := checkTarball(filepath.Join(*dir, n), "linux", t[2], *units); err != nil {
				return err
			}
			arches[t[2]] = true
		}
		// A darwin tarball (ADR-0008 §4.4) is checked the same way; it is
		// never required. Only a test-key build lists one before ADR-0008
		// phase 3 (scripts/release/package.sh, DARWIN_IN_RELEASE).
		if t := darwinTarballRE.FindStringSubmatch(n); t != nil {
			if t[1] != v.String() {
				return fmt.Errorf("%s is not version %s's tarball", n, v)
			}
			if err := checkTarball(filepath.Join(*dir, n), "darwin", "arm64", *units); err != nil {
				return err
			}
			if err := darwinGate(filepath.Join(*dir, n), released); err != nil {
				return err
			}
		}
	}
	if !arches["amd64"] || !arches["arm64"] {
		return errors.New("a release has an engine tarball for amd64 and for arm64")
	}
	b, err := m.Encode()
	if err != nil {
		return err
	}
	return os.WriteFile(*out, b, 0o644)
}

// checkTarball is the installer's archive check, before anything is
// signed, plus R-13: the tarball's units/ are the source tree's templates.
func checkTarball(path, goos, arch, units string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	a, err := release.OpenArchiveFor(f, goos, arch)
	if err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	seen := 0
	for _, e := range a.Entries {
		if !strings.HasPrefix(e.Name, "units/") {
			continue
		}
		want, err := hashFile(filepath.Join(units, strings.TrimPrefix(e.Name, "units/")))
		if err != nil {
			return err
		}
		if want.SHA256 != e.SHA256 || want.Size != e.Size {
			return fmt.Errorf("%s: %s differs from the template the binary embeds (R-13)", filepath.Base(path), e.Name)
		}
		seen++
	}
	if seen != 3 {
		return fmt.Errorf("%s: %d unit files, want 3", filepath.Base(path), seen)
	}
	return nil
}

// testKeyA is the test key every lem_testkeys build pins
// (internal/release/keys_testkeys.go; its secret is in the repository, so
// a binary pinning it accepts releases anyone can sign). A test checks the
// literal against the key file.
const testKeyA = "RWQrkqTID9xELZEFL+SE1sj7tUmHwyrB+aDU+1FzGpih0S1hSMhfJIYn"

// ErrDarwinGate: a darwin tarball where none may be before ADR-0008 phase 3,
// or an install.sh that would accept a Mac.
var ErrDarwinGate = errors.New("the darwin gate")

// DarwinReleased is the compiled half of the darwin gate (with
// DARWIN_IN_RELEASE in scripts/release/package.sh and install.sh's
// macos_builds line; TestDarwinGateOwnersAgree ties the three): true since
// the owner's checks on a real Mac (docs/macos/manual-checks.md). While it
// was false lem-release writes a manifest with a darwin tarball
// only for a test-key build, and its verify, the gate before publication,
// refuses any manifest that lists one (review macos-installer-1, N1); once
// true, verify requires one. It lives in the release tool, not in
// internal/release, which the engine links: so flipping it changes no byte
// of the engine binaries (a source change in a linked package changes their
// Go build ID).
const DarwinReleased = true

// darwinOffLine is install.sh's line that refuses a Mac at once while the
// gate is closed; package.sh turns it into darwinOnLine only in a test-key
// release that lists the darwin tarball. Once the gate is open the tree's
// install.sh holds darwinOnLine itself.
const (
	darwinOffLine = "\tmacos_builds=no"
	darwinOnLine  = "\tmacos_builds=yes"
	// darwinGuardLine is the one line that reads the variable.
	darwinGuardLine = "\t\t[ \"$macos_builds\" = yes ] || die \"macOS support is coming; no macOS build in this release\""
)

// darwinScript requires that every line of install.sh mentioning
// macos_builds is, verbatim, either the one assignment the gate's state
// wants (darwinOffLine while closed, darwinOnLine once open) or the one
// guard line, and that each occurs exactly once. A line that sets the
// variable in any other way (a second assignment, ${macos_builds=...},
// macos_builds+=yes, for macos_builds in yes, read, unset, export, a
// comment) is refused, whether or not it contains "macos_builds=" (review
// macos-phase2-1, S1 and N7). It is a tripwire against accidents, not a
// proof: a script can still neutralise the guard without naming the
// variable (redefining die, editing the Darwin branch, eval of a spliced
// name). Against that, the release key's signature over install.sh is the
// control (review macos-phase3-1, N3).
func darwinScript(script []byte, released bool) error {
	want := darwinOffLine
	if released {
		want = darwinOnLine
	}
	sets, guards := 0, 0
	var other []string
	for _, l := range strings.Split(string(script), "\n") {
		if !strings.Contains(l, "macos_builds") {
			continue
		}
		switch l {
		case want:
			sets++
		case darwinGuardLine:
			guards++
		default:
			other = append(other, l)
		}
	}
	if sets != 1 || guards != 1 || len(other) != 0 {
		return fmt.Errorf("%w: install.sh must mention macos_builds on exactly two lines, %q and the guard %q; it has %d and %d of them, and %q besides (lem-release DarwinReleased is %v)",
			ErrDarwinGate, want, darwinGuardLine, sets, guards, other, released)
	}
	return nil
}

// darwinGate: before ADR-0008 phase 3 (lem-release DarwinReleased false) a
// manifest may list a darwin tarball only for a test-key build, whose lem
// pins test key A (a static byte check, as checkPins does): the macOS CI
// job's test releases. A release build's is refused.
func darwinGate(path string, released bool) error {
	if released {
		return nil
	}
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	a, err := release.OpenArchiveFor(f, "darwin", "arm64")
	if err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	var bin []byte
	if err := a.Extract(func(e release.Entry, r io.Reader) error {
		if e.Name != "lem" {
			return nil
		}
		var err error
		bin, err = io.ReadAll(io.LimitReader(r, release.MaxArchive+1))
		return err
	}); err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	if !bytes.Contains(bin, []byte(testKeyA)) {
		return fmt.Errorf("%w: %s is a release build's, and no release lists a darwin tarball before ADR-0008 phase 3 (lem-release DarwinReleased; only a lem_testkeys build may, for the macOS CI job)",
			ErrDarwinGate, filepath.Base(path))
	}
	return nil
}

// ErrUnexpectedFile: the manifest lists a file outside a release's closed
// set.
var ErrUnexpectedFile = errors.New("the manifest lists a file a release does not have")

// closedSet refuses a manifest listing any file but a release's (review
// macos-phase3-1, N1): install.sh, the source tarball, the two Linux engine
// tarballs, the control-plane tarball (optional), and the darwin tarball
// exactly when the gate is open. So what a release may publish is the
// gate's property, not only package.sh's.
func closedSet(m *release.Manifest, released bool) error {
	v := m.Version.String()
	allowed := map[string]bool{
		release.InstallScriptName:                  true,
		"lem-" + v + "-src.tar.gz":                 true,
		"lem_" + v + "_linux_amd64.tar.gz":         true,
		"lem_" + v + "_linux_arm64.tar.gz":         true,
		"lem-control_" + v + "_linux_amd64.tar.gz": true,
	}
	if released {
		allowed["lem_"+v+"_darwin_arm64.tar.gz"] = true
	}
	for _, f := range m.Files {
		if !allowed[f.Name] {
			return fmt.Errorf("%w: %s (version %s, darwin released %v)", ErrUnexpectedFile, f.Name, v, released)
		}
	}
	return nil
}

// ErrPins: a tarball's lem does not pin the release key, or pins a test key.
var ErrPins = errors.New("a shipped lem does not pin exactly the release key")

// checkPins opens an engine tarball with the installer's own archive check
// and refuses unless its lem holds every key of ks as the string literal a
// build pins, and does not hold test key A's (review installer-release-1,
// S-6). Static: nothing is run, so every architecture is checked.
func checkPins(path, goos, arch string, ks release.KeySet) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	a, err := release.OpenArchiveFor(f, goos, arch)
	if err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	var bin []byte
	if err := a.Extract(func(e release.Entry, r io.Reader) error {
		if e.Name != "lem" {
			return nil
		}
		var err error
		bin, err = io.ReadAll(io.LimitReader(r, release.MaxArchive+1))
		return err
	}); err != nil {
		return fmt.Errorf("%s: %w", filepath.Base(path), err)
	}
	if bytes.Contains(bin, []byte(testKeyA)) {
		return fmt.Errorf("%w: %s's lem pins test key A (a lem_testkeys build)", ErrPins, filepath.Base(path))
	}
	for _, k := range ks.Literals() {
		if !bytes.Contains(bin, []byte(k)) {
			return fmt.Errorf("%w: %s's lem does not pin %s", ErrPins, filepath.Base(path), k)
		}
	}
	return nil
}

func readPub(path string) (string, error) {
	b, err := os.ReadFile(path)
	if err != nil {
		return "", err
	}
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(lines) != 2 || !strings.HasPrefix(lines[0], "untrusted comment: ") {
		return "", fmt.Errorf("%s: not a minisign public key file", path)
	}
	return lines[1], nil
}

func verifyGate(released bool, args []string, stdout io.Writer) error {
	fs := flag.NewFlagSet("verify", flag.ContinueOnError)
	pinned := fs.Bool("pinned", false, "verify with the production key set compiled into this build (keys_production.go; lem-release.pub is its public file)")
	pub := fs.String("pub", "", "verify with this minisign public key file (tests, a throwaway key)")
	list := fs.Bool("list", false, "print the files to publish, one per line")
	if err := fs.Parse(args); err != nil {
		return err
	}
	if fs.NArg() != 1 || (*pinned == (*pub != "")) {
		return errors.New("give exactly one of -pinned and -pub, and the release directory")
	}
	dir := fs.Arg(0)
	var ks release.KeySet
	if *pinned {
		if release.TestKeysBuild() {
			return errors.New("this is a test-key build; -pinned verifies only with a production build")
		}
		ks = release.Pinned()
		if len(ks.IDs()) == 0 {
			return fmt.Errorf("%w: this tree pins no production key (from before the key ceremony, or a fork): it publishes nothing (docs/release/README.md §1)", release.ErrNoKeys)
		}
	} else {
		k, err := readPub(*pub)
		if err != nil {
			return err
		}
		if ks, err = release.NewKeySet(k); err != nil {
			return err
		}
	}
	rel, err := release.ReadDir(ks, dir)
	if err != nil {
		return fmt.Errorf("lem-release.txt: %w", err)
	}
	v := rel.Manifest.Version
	for _, f := range rel.Manifest.Files {
		got, err := hashFile(filepath.Join(dir, f.Name))
		if err != nil {
			return err
		}
		if got != f {
			return fmt.Errorf("%w: %s", release.ErrHash, f.Name)
		}
	}
	for _, arch := range []string{"amd64", "arm64"} {
		f, err := rel.Tarball(arch)
		if err != nil {
			return err
		}
		if err := checkPins(filepath.Join(dir, f.Name), "linux", arch, ks); err != nil {
			return err
		}
	}
	// The darwin tarball: none may be published before ADR-0008 phase 3;
	// once the gate is open every release carries one, and it pins the key
	// too (a release without it would leave every Mac on its last version,
	// and lem update there failing).
	switch f, err := rel.TarballFor("darwin", "arm64"); {
	case err == nil && !released:
		return fmt.Errorf("%w: the manifest lists %s, and no release carries a darwin tarball before ADR-0008 phase 3 (lem-release DarwinReleased)", ErrDarwinGate, f.Name)
	case err == nil:
		if err := checkPins(filepath.Join(dir, f.Name), "darwin", "arm64", ks); err != nil {
			return err
		}
	case !errors.Is(err, release.ErrNoTarball):
		return err
	case released:
		return fmt.Errorf("%w: the manifest lists no darwin/arm64 tarball, and every release carries one once darwin is released (lem-release DarwinReleased)", ErrDarwinGate)
	}
	src := fmt.Sprintf("lem-%s-src.tar.gz", v)
	if _, ok := rel.Manifest.File(src); !ok {
		return fmt.Errorf("the manifest lists no source tarball %s", src)
	}
	if _, ok := rel.Manifest.File(release.InstallScriptName); !ok {
		return errors.New("the manifest lists no install.sh")
	}
	if err := closedSet(rel.Manifest, released); err != nil {
		return err
	}
	script, err := os.ReadFile(filepath.Join(dir, release.InstallScriptName))
	if err != nil {
		return err
	}
	// The install.sh half of the darwin gate has a compiled owner too
	// (review macos-installer-1, V2): before ADR-0008 phase 3 the published
	// install.sh refuses a Mac at once, by its one macos_builds=no line;
	// after it, its one line says yes.
	if err := darwinScript(script, released); err != nil {
		return err
	}
	ssig, err := os.ReadFile(filepath.Join(dir, release.InstallScriptSignatureName))
	if err != nil {
		return err
	}
	tc, id, err := release.VerifyDetached(ks, script, ssig)
	if err != nil {
		return fmt.Errorf("install.sh: %w", err)
	}
	if tc != release.InstallScriptComment(v) {
		return fmt.Errorf("install.sh: %w (it says %q)", release.ErrTrustedComment, tc)
	}
	key, err := release.InstallScriptKey(script)
	if err != nil {
		return err
	}
	sk, err := release.NewKeySet(key)
	if err != nil || key == "" || sk.IDs()[0] != id || sk.IDs()[0] != rel.KeyID {
		return fmt.Errorf("install.sh pins %q, not the key %s that signed the release", key, rel.KeyID)
	}
	fmt.Fprintf(os.Stderr, "verified release %s (%s, commit %s): %d files, signed by key %s\n",
		v, rel.Manifest.Date, rel.Manifest.Commit, len(rel.Manifest.Files), rel.KeyID)
	if *list {
		for _, f := range rel.Manifest.Files {
			fmt.Fprintln(stdout, f.Name)
		}
		fmt.Fprintln(stdout, release.ManifestName)
		fmt.Fprintln(stdout, release.SignatureName)
		fmt.Fprintln(stdout, release.InstallScriptSignatureName)
	}
	return nil
}

func keyID(args []string) error {
	fs := flag.NewFlagSet("key-id", flag.ContinueOnError)
	pub := fs.String("pub", "", "a minisign public key file")
	script := fs.String("installsh", "", "an install.sh")
	if err := fs.Parse(args); err != nil {
		return err
	}
	var key string
	switch {
	case *pub != "" && *script == "":
		k, err := readPub(*pub)
		if err != nil {
			return err
		}
		key = k
	case *script != "" && *pub == "":
		b, err := os.ReadFile(*script)
		if err != nil {
			return err
		}
		if key, err = release.InstallScriptKey(b); err != nil {
			return err
		}
		if key == "" {
			fmt.Println("none")
			return nil
		}
	default:
		return errors.New("give exactly one of -pub and -installsh")
	}
	k, err := release.ParsePublicKey(key)
	if err != nil {
		return err
	}
	fmt.Println(k.IDString())
	return nil
}
