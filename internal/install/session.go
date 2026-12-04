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

package install

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/release"
)

// Installer is `lem install`, `lem update` and `lem uninstall` as logic
// over injected paths and interfaces (ADR-0005 §6.1): main builds it from
// the environment and the real system; tests from a temporary HOME and
// fakes.
type Installer struct {
	Layout  Layout
	Env     map[string]string // the shell's HOME, XDG_*, PATH
	EUID    int
	Arch    string // runtime.GOARCH
	Version string // this binary's version, for messages
	Self    string // this binary's path, for a re-run in a transient unit
	Keys    release.KeySet

	Systemd Systemd
	Runner  Runner // runs tmux -V
	Host    Host
	Prompt  Prompter
	Clock   Clock
	Enroll  Enroller
	Out     io.Writer

	// DefaultCP is the control plane an unenrolled machine is enrolled to
	// when no --cp is given (enroll.DefaultCPOrigin, the hosted service).
	// Empty: there is none, and an interactive run asks for one.
	DefaultCP string

	// HTTP fetches releases for `lem update` without --from (fetch.go);
	// nil means fetching is not available. Download, if set, is a mirror
	// directory URL (https only) instead of the GitHub release URLs.
	HTTP     *http.Client
	Download string

	// hook, if set (tests only), is called after each named step; an error
	// stops the run there, as a crash would (I-02).
	hook func(step string) error
}

func (in *Installer) say(format string, args ...any) {
	fmt.Fprintf(in.Out, format+"\n", args...)
}

func (in *Installer) step(name string) error {
	if in.hook != nil {
		return in.hook(name)
	}
	return nil
}

// session is one locked run over ~/.local/lib/lem.
type session struct {
	in   *Installer
	ctx  context.Context
	lib  *dir
	lock *os.File
	rec  *record
	// offSaid: this run has said that the engine is off in Login Items.
	offSaid bool
}

// open takes the lock and loads install.json. With create, the library
// directory is made first (and recorded as made once the record exists).
// With lenient, an unreadable record is treated as empty (uninstall: a
// corrupt record can only shrink what is deleted).
func (in *Installer) open(ctx context.Context, create, lenient bool) (*session, error) {
	if err := in.Layout.check(); err != nil {
		return nil, err
	}
	lib := in.Layout.Lib()
	var made []string
	if create {
		var err error
		if made, err = mkdirChain(in.Layout.Home, lib); err != nil {
			return nil, err
		}
	}
	d, err := openDir(lib)
	if errors.Is(err, os.ErrNotExist) {
		return nil, refuse(ErrNotInstalled, "lem is not installed here ("+lib+" does not exist)", "install it with lem install")
	}
	if err != nil {
		return nil, err
	}
	if st, err := d.f.Stat(); err == nil && st.Mode().Perm()&0o077 != 0 {
		if err := d.f.Chmod(0o700); err != nil {
			d.close()
			return nil, err
		}
	}
	s := &session{in: in, ctx: ctx, lib: d}
	if err := s.takeLock(); err != nil {
		d.close()
		return nil, err
	}
	b, ok, err := d.readFile(recordName, maxRecord)
	switch {
	case err != nil:
		s.close()
		return nil, err
	case !ok:
		s.rec = newRecord()
	default:
		s.rec, err = parseRecord(b)
		if err != nil {
			if !lenient || !errors.Is(err, ErrCorruptRecord) {
				s.close()
				return nil, err
			}
			in.say("warning: %v; nothing it listed will be deleted", err)
			s.rec = newRecord()
			s.rec.Schema = 0 // never written back
		}
	}
	if s.rec.Schema == RecordSchema {
		changed := s.rec.recordHash(d.join(lockName), sum(nil))
		for _, m := range made {
			changed = s.rec.recordDir(m) || changed
		}
		if changed || !ok {
			if err := s.save(); err != nil {
				s.close()
				return nil, err
			}
		}
	}
	return s, nil
}

// takeLock flocks .lock without waiting: a second concurrent run refuses.
func (s *session) takeLock() error {
	fd, err := unix.Openat(s.lib.fd(), lockName, unix.O_CREAT|unix.O_RDWR|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return notRegular(s.lib.join(lockName), err)
	}
	if err := unix.Flock(fd, unix.LOCK_EX|unix.LOCK_NB); err != nil {
		_ = unix.Close(fd)
		if errors.Is(err, unix.EWOULDBLOCK) {
			return refuse(ErrLocked, "another lem install, update or uninstall is running", "wait for it to finish, then run this again")
		}
		return err
	}
	s.lock = os.NewFile(uintptr(fd), s.lib.join(lockName))
	return nil
}

func (s *session) close() {
	if s.lock != nil {
		_ = unix.Flock(int(s.lock.Fd()), unix.LOCK_UN)
		_ = s.lock.Close()
	}
	s.lib.close()
}

// save writes install.json durably. A record read leniently as corrupt
// (schema 0) is never written back.
func (s *session) save() error {
	if s.rec.Schema != RecordSchema {
		return nil
	}
	b, err := s.rec.marshal()
	if err != nil {
		return err
	}
	return s.lib.writeAtomic(recordName, b, 0o600)
}

// mkdirChain creates the missing directories from below home down to path
// (0700) and returns those it created, outermost first. Only path itself
// must not be a symlink; it is opened with O_NOFOLLOW afterwards.
func mkdirChain(home, path string) ([]string, error) {
	if !isUnder(path, home) || path == home {
		return nil, refuse(ErrLayout, path+" is not inside HOME", "")
	}
	var chain []string
	for q := path; q != home; q = filepath.Dir(q) {
		chain = append([]string{q}, chain...)
	}
	var made []string
	for _, q := range chain {
		err := os.Mkdir(q, 0o700)
		switch {
		case err == nil:
			made = append(made, q)
		case errors.Is(err, os.ErrExist):
		default:
			return made, fmt.Errorf("install: %w", err)
		}
	}
	return made, nil
}

// dirAt opens path (inside HOME), creating missing components: each one is
// recorded as made before it is made.
func (s *session) dirAt(path string) (*dir, error) {
	home := s.in.Layout.Home
	var chain []string
	for q := path; q != home && isUnder(q, home); q = filepath.Dir(q) {
		chain = append([]string{q}, chain...)
	}
	for _, q := range chain {
		if _, err := os.Lstat(q); err == nil {
			continue
		} else if !errors.Is(err, os.ErrNotExist) {
			return nil, err
		}
		if s.rec.recordDir(q) {
			if err := s.save(); err != nil {
				return nil, err
			}
		}
		if err := os.Mkdir(q, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			return nil, fmt.Errorf("install: %w", err)
		}
	}
	return openDir(path)
}

// subdir opens (creating, recorded) the directory name inside d.
func (s *session) subdir(d *dir, name string) (*dir, error) {
	if _, ok, err := d.lstat(name); err != nil {
		return nil, err
	} else if !ok {
		if s.rec.recordDir(d.join(name)) {
			if err := s.save(); err != nil {
				return nil, err
			}
		}
		if err := d.mkdir(name); err != nil && !errors.Is(err, unix.EEXIST) {
			return nil, fmt.Errorf("install: mkdir %s: %w", d.join(name), err)
		}
	}
	return d.sub(name)
}

// maxFile bounds a file the installer reads back to compare.
const maxFile = release.MaxArchive + 1

// putMode says what to do with an existing file that is not ours.
type putMode int

const (
	strict  putMode = iota // refuse (version directories, ca.pem)
	keep                   // report with a diff and keep it (units, tmux.conf)
	replace                // overwrite it (--force and yes)
)

// put makes d/name hold content by the write-ahead rule: an identical
// file is only recorded; a file that is ours (a recorded hash, or one of
// alsoOurs) is replaced after the new hash is recorded; any other file is
// handled by mode. It reports whether it wrote.
func (s *session) put(d *dir, name string, content []byte, perm os.FileMode, mode putMode, alsoOurs map[string]bool) (bool, error) {
	path := d.join(name)
	h := sum(content)
	cur, exists, err := d.readFile(name, maxFile)
	if err != nil {
		return false, err
	}
	if exists && sum(cur) == h {
		if s.rec.recordHash(path, h) {
			return false, s.save()
		}
		return false, nil
	}
	if exists && !s.rec.hasHash(path, sum(cur)) && !alsoOurs[sum(cur)] {
		switch mode {
		case strict:
			return false, refuse(ErrNotOurs, path+" exists and was not written by this installer", "move it aside, then run the command again")
		case keep:
			s.in.say("%s was changed by someone else; it is kept as it is. The release's version differs:\n%s", path, diff(cur, content))
			s.in.say("  to replace it: lem install --from DIR --force")
			return false, nil
		}
	}
	if s.rec.recordHash(path, h) {
		if err := s.save(); err != nil {
			return false, err
		}
	}
	if err := d.writeAtomic(name, content, perm); err != nil {
		return false, err
	}
	return true, s.in.step("wrote " + path)
}

// link makes d/name a symlink to target, if it is absent or already a
// link this installer set (or, for ~/.local/bin/lem, any link into the
// library directory).
func (s *session) link(d *dir, name, target string, ours func(cur string) bool) (bool, error) {
	path := d.join(name)
	cur, exists, err := d.readlink(name)
	if err != nil {
		return false, err
	}
	if exists && cur == target {
		if s.rec.recordLink(path, target) {
			return false, s.save()
		}
		return false, nil
	}
	if exists && !s.rec.hasLink(path, cur) && (ours == nil || !ours(cur)) {
		return false, refuse(ErrNotOurs, fmt.Sprintf("%s is a symlink to %s, which this installer did not make", path, cur), "move it aside, then run the command again")
	}
	if s.rec.recordLink(path, target) {
		if err := s.save(); err != nil {
			return false, err
		}
	}
	if err := d.symlink(name, target); err != nil {
		return false, err
	}
	return true, s.in.step("linked " + path)
}

// removeOurs deletes d/name if it is a regular file whose content is a
// recorded hash; its fixed temporary name goes if the path is recorded at
// all. Anything else stays. It reports whether something was kept.
func (s *session) removeOurs(d *dir, name string) (kept bool, err error) {
	path := d.join(name)
	if st, ok, err := d.lstat(tmpName(name)); err == nil && ok && st.Mode&unix.S_IFMT == unix.S_IFREG && s.rec.file(path) != nil {
		if err := d.unlink(tmpName(name)); err != nil {
			return false, err
		}
	}
	st, ok, err := d.lstat(name)
	if err != nil || !ok {
		return false, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFREG {
		s.in.say("kept %s: not a regular file", path)
		return true, nil
	}
	b, _, err := d.readFile(name, maxFile)
	if err != nil {
		return true, err
	}
	if !s.rec.hasHash(path, sum(b)) {
		s.in.say("kept %s: not written by this installer, or changed since", path)
		return true, nil
	}
	if err := d.unlink(name); err != nil {
		return false, err
	}
	s.rec.forget(path)
	return false, s.save()
}

// removeLink deletes d/name if it is a symlink to a recorded target (or
// one ours accepts).
func (s *session) removeLink(d *dir, name string, ours func(string) bool) (bool, error) {
	path := d.join(name)
	if st, ok, err := d.lstat(tmpName(name)); err == nil && ok && st.Mode&unix.S_IFMT == unix.S_IFLNK && s.rec.file(path) != nil {
		if err := d.unlink(tmpName(name)); err != nil {
			return false, err
		}
	}
	cur, ok, err := d.readlink(name)
	if !ok {
		return false, nil
	}
	if err != nil {
		s.in.say("kept %s: not a symlink", path)
		return true, nil
	}
	if !s.rec.hasLink(path, cur) || (ours != nil && !ours(cur)) {
		s.in.say("kept %s: a symlink to %s, which this installer did not make", path, cur)
		return true, nil
	}
	if err := d.unlink(name); err != nil {
		return false, err
	}
	s.rec.forget(path)
	return false, s.save()
}

// rmdirOurs removes d/name if it is empty and recorded as made here.
func (s *session) rmdirOurs(d *dir, name string) error {
	path := d.join(name)
	if !s.rec.createdDir(path) {
		return nil
	}
	gone, err := d.rmdir(name)
	if err != nil {
		return err
	}
	if gone {
		s.rec.forgetDir(path)
		return s.save()
	}
	return nil
}

// current and previous read the two version links ("" if absent).
func (s *session) versionLink(name string) (string, error) {
	t, ok, err := s.lib.readlink(name)
	if err != nil || !ok {
		return "", err
	}
	if !release.IsVersionDir(t) {
		return "", refuse(ErrNotOurs, fmt.Sprintf("%s points at %q, not a version directory", s.lib.join(name), t), "move it aside, then run lem install again")
	}
	return t, nil
}

// storedRelease reads a version directory's manifest, as it was verified
// when that version was installed. Its hash must be recorded (its key may
// no longer be trusted, so the signature is not checked again, §8.1).
func (s *session) storedRelease(v string) (*release.Manifest, []byte, error) {
	vd, err := s.lib.sub(v)
	if err != nil {
		return nil, nil, err
	}
	defer vd.close()
	b, ok, err := vd.readFile(release.ManifestName, release.MaxManifest)
	if err != nil {
		return nil, nil, err
	}
	if !ok || !s.rec.hasHash(vd.join(release.ManifestName), sum(b)) {
		return nil, nil, refuse(ErrNotOurs, fmt.Sprintf("version %s has no manifest this installer wrote", v), "reinstall with lem install --from DIR")
	}
	m, err := release.ParseManifest(b)
	if err != nil {
		return nil, nil, err
	}
	if m.Version.String() != v {
		return nil, nil, refuse(ErrNotOurs, fmt.Sprintf("the manifest in %s names version %s", vd.path, m.Version), "reinstall with lem install --from DIR")
	}
	return m, b, nil
}

// staging is a .staging-<random> directory: the marker, the verified
// manifest and signature and the hashed copy of the tarball (§6.2, §6.5).
type staging struct {
	s       *session
	name    string
	d       *dir
	archive *release.Archive
	tgz     *os.File
}

var stagingRE = regexp.MustCompile(`^\.staging-[A-Za-z0-9]{1,64}$`)

// newStaging makes an empty marked staging directory (recorded).
func (s *session) newStaging() (*staging, error) {
	var r [8]byte
	_, _ = rand.Read(r[:])
	name := ".staging-" + hex.EncodeToString(r[:])
	d, err := s.subdir(s.lib, name)
	if err != nil {
		return nil, err
	}
	if err := d.writeAtomic(stagingMark, nil, 0o600); err != nil {
		d.close()
		return nil, err
	}
	return &staging{s: s, name: name, d: d}, nil
}

// stage verifies-by-copy the release's tarball for this architecture
// from dir and checks the staged copy's archive. Only the copy is read
// from here on (R-06).
func (s *session) stage(rel *release.Release, from string) (*staging, error) {
	f, err := rel.TarballFor(s.in.Layout.goos(), s.in.Arch)
	if err != nil {
		return nil, err
	}
	st, err := s.newStaging()
	if err != nil {
		return nil, err
	}
	for name, b := range map[string][]byte{release.ManifestName: rel.Raw, release.SignatureName: rel.Signature} {
		if err := st.d.writeAtomic(name, b, 0o600); err != nil {
			st.remove()
			return nil, err
		}
	}
	if err := release.CopyVerified(filepath.Join(from, f.Name), st.d.f, f.Name, f); err != nil {
		st.remove()
		return nil, err
	}
	if err := s.in.step("staged"); err != nil {
		return nil, err
	}
	fd, err := unix.Openat(st.d.fd(), f.Name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		st.remove()
		return nil, err
	}
	st.tgz = os.NewFile(uintptr(fd), st.d.join(f.Name))
	if st.archive, err = release.OpenArchiveFor(st.tgz, s.in.Layout.goos(), s.in.Arch); err != nil {
		st.remove()
		return nil, err
	}
	return st, nil
}

// stagingFiles are the fixed names a staging directory may hold, the only
// ones removed from it.
func stagingFiles(names []string, darwin bool) []string {
	re := tarballRE
	if darwin {
		re = darwinTarballRE
	}
	out := []string{stagingMark, release.ManifestName, release.SignatureName, "lem"}
	for _, n := range names {
		if re.MatchString(n) {
			out = append(out, n)
		}
	}
	return out
}

var (
	tarballRE       = regexp.MustCompile(`^lem_[0-9a-z.-]{5,40}_linux_(amd64|arm64)\.tar\.gz$`)
	darwinTarballRE = regexp.MustCompile(`^lem_[0-9a-z.-]{5,40}_darwin_arm64\.tar\.gz$`)
)

// remove deletes the staging directory file by file (never recursively).
func (st *staging) remove() {
	if st.tgz != nil {
		_ = st.tgz.Close()
	}
	_ = st.s.removeStagingDir(st.d, st.name)
}

// removeStagingDir removes, by fixed names only, a staging directory that
// holds the marker or is recorded as made by this installer.
func (s *session) removeStagingDir(d *dir, name string) error {
	defer d.close()
	_, marked, _ := d.lstat(stagingMark)
	if !marked && !s.rec.createdDir(d.path) {
		return nil
	}
	names, err := d.names()
	if err != nil {
		return err
	}
	if rd, err := d.sub("render"); err == nil {
		// A run killed during verify leaves the verifier's runtime directory.
		if err := removeVerifyRuntime(rd); err != nil {
			rd.close()
			return err
		}
		for _, n := range []string{s.in.Layout.engineUnit(), s.in.Layout.tmuxUnit()} {
			if err := rd.unlink(n); err != nil {
				rd.close()
				return err
			}
		}
		rd.close()
		_, _ = d.rmdir("render")
	}
	for _, n := range stagingFiles(names, s.in.Layout.darwin()) {
		if st, ok, _ := d.lstat(n); ok && st.Mode&unix.S_IFMT == unix.S_IFREG {
			if err := d.unlink(n); err != nil {
				return err
			}
		}
	}
	gone, err := s.lib.rmdir(name)
	if err != nil {
		return err
	}
	if !gone {
		s.in.say("kept %s: it holds files the installer did not put there", d.path)
	}
	s.rec.forgetDir(d.path)
	return s.save()
}

// cleanStaging removes leftover staging directories of interrupted runs,
// except the one this run was started from (install.sh's).
func (s *session) cleanStaging(from string) error {
	names, err := s.lib.names()
	if err != nil {
		return err
	}
	for _, n := range names {
		if !stagingRE.MatchString(n) || (from != "" && existingReal(from) == existingReal(s.lib.join(n))) {
			continue
		}
		d, err := s.lib.sub(n)
		if err != nil {
			continue // a symlink or a file named like one: not ours, left alone
		}
		if err := s.removeStagingDir(d, n); err != nil {
			return err
		}
	}
	return nil
}

// buildVersion builds ~/.local/lib/lem/V/ from the staged archive's
// allowlisted entries plus the manifest and signature (never by renaming
// the staging directory, §6.4 step 2). An existing V with another manifest
// is the installed version with different hashes, refused (§8.2).
func (s *session) buildVersion(rel *release.Release, st *staging) error {
	v := rel.Manifest.Version.String()
	if _, ok, err := s.lib.lstat(v); err != nil {
		return err
	} else if ok {
		vd, err := s.lib.sub(v)
		if err != nil {
			return err
		}
		b, have, err := vd.readFile(release.ManifestName, release.MaxManifest)
		vd.close()
		if err != nil {
			return err
		}
		if have && sum(b) != sum(rel.Raw) {
			return refuse(ErrSameVersion, fmt.Sprintf("version %s is installed with different contents from this release", v),
				"this is not the release that was installed; check where it came from")
		}
	}
	vd, err := s.subdir(s.lib, v)
	if err != nil {
		return err
	}
	defer vd.close()
	subs := map[string]*dir{"": vd}
	defer func() {
		for k, d := range subs {
			if k != "" {
				d.close()
			}
		}
	}()
	err = st.archive.Extract(func(e release.Entry, r io.Reader) error {
		parent, base := "", e.Name
		if i := strings.IndexByte(e.Name, '/'); i >= 0 {
			parent, base = e.Name[:i], e.Name[i+1:]
		}
		d, ok := subs[parent]
		if !ok {
			var err error
			if d, err = s.subdir(vd, parent); err != nil {
				return err
			}
			subs[parent] = d
		}
		b, err := io.ReadAll(io.LimitReader(r, e.Size+1))
		if err != nil {
			return err
		}
		if int64(len(b)) != e.Size || sum(b) != hex.EncodeToString(e.SHA256[:]) {
			return fmt.Errorf("%w: %s", release.ErrArchive, e.Name)
		}
		_, err = s.put(d, base, b, e.Mode, strict, nil)
		return err
	})
	if err != nil {
		return err
	}
	if _, err := s.put(vd, release.SignatureName, rel.Signature, 0o644, strict, nil); err != nil {
		return err
	}
	if _, err := s.put(vd, release.ManifestName, rel.Raw, 0o644, strict, nil); err != nil {
		return err
	}
	if s.rec.Versions[v] == nil {
		s.rec.Versions[v] = &versionRec{}
	}
	return s.in.step("built " + v)
}

// versionFiles are the names removeVersion may delete at a version
// directory's top level.
var versionFiles = []string{"lem", "LICENSE", "THIRD_PARTY_NOTICES.md", "SOURCE", release.ManifestName, release.SignatureName}

// removeVersion deletes a version directory: only allowlisted names,
// the manifest and signature, each only if ours, opened relative to the
// directory's descriptor without following symlinks (§6.8).
func (s *session) removeVersion(v string) error {
	if !release.IsVersionDir(v) {
		return nil
	}
	vd, err := s.lib.sub(v)
	if err != nil {
		if errors.Is(err, os.ErrNotExist) || errors.Is(err, unix.ENOENT) {
			return nil
		}
		s.in.say("kept %s: %v", s.lib.join(v), err)
		return nil
	}
	defer vd.close()
	for _, n := range versionFiles {
		if _, err := s.removeOurs(vd, n); err != nil {
			return err
		}
	}
	if ud, err := vd.sub("units"); err == nil {
		for _, n := range append(s.in.Layout.templateNames(), s.in.Layout.legacyEngineUnit()) { // legacy.go: the old name, delete after v0.2
			if _, err := s.removeOurs(ud, n); err != nil {
				ud.close()
				return err
			}
		}
		ud.close()
		if err := s.rmdirOurs(vd, "units"); err != nil {
			return err
		}
	}
	if ld, err := vd.sub("licenses"); err == nil {
		names, err := ld.names()
		if err == nil {
			for _, n := range names {
				if release.Allowed("licenses/" + n) {
					if _, err := s.removeOurs(ld, n); err != nil {
						ld.close()
						return err
					}
				}
			}
		}
		ld.close()
		if err := s.rmdirOurs(vd, "licenses"); err != nil {
			return err
		}
	}
	if err := s.rmdirOurs(s.lib, v); err != nil {
		return err
	}
	if _, ok, _ := s.lib.lstat(v); !ok {
		delete(s.rec.Versions, v)
		return s.save()
	}
	return nil
}
