// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/release"
)

type Installer struct {
	Layout Layout
	Env    map[string]string
	EUID   int
	Arch   string
	Self   string
	Keys   release.KeySet

	Systemd Systemd
	Runner  Runner
	Host    Host
	Prompt  Prompter
	Clock   Clock
	Enroll  Enroller
	Out     io.Writer

	DefaultCP string

	HTTP     *http.Client
	Download string

	// The coding agents an install or an update adds Lem's plugin to, where they are.
	Agents agentsetup.Agents

	// Whether this machine's state has Lock on, or a lock that cannot be read. Nil: it has none.
	Locked func() bool

	// Removes this machine from its account, by its own key.
	Leave func(ctx context.Context) error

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

type session struct {
	in      *Installer
	ctx     context.Context
	lib     *dir
	lock    *os.File
	plugins bool // the agents' plugins have been seen to
	rec     *record
	offSaid bool
	// The person said yes to connecting a removed machine again (reconnect.go).
	reconnect bool
	// With reconnect: the engine was off in Login Items before this run touched it.
	engineWasOff bool
	// tmuxFor's, resolved once per run.
	tmux           string
	tmuxNoticeSaid bool
}

// With lenient, an unreadable record is treated as empty: a corrupt record can only shrink
// what uninstall deletes.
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

// Only path itself must not be a symlink; it is opened with O_NOFOLLOW afterwards.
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

// Each component is recorded as made before it is made.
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

const maxFile = release.MaxArchive + 1

type putMode int

const (
	strict putMode = iota
	keep
	replace
)

// Write-ahead: a file of ours is replaced only after its new hash is recorded.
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

// Only a regular file whose content is a recorded hash is deleted; anything else stays.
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

// Its key may no longer be trusted, so the recorded hash is checked, not the signature.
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

type staging struct {
	s       *session
	name    string
	d       *dir
	archive *release.Archive
	tgz     *os.File
}

var stagingRE = regexp.MustCompile(`^\.staging-[A-Za-z0-9]{1,64}$`)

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

// Only the copy is read from here on.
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

// File by file, never recursively.
func (st *staging) remove() {
	if st.tgz != nil {
		_ = st.tgz.Close()
	}
	_ = st.s.removeStagingDir(st.d, st.name)
}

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

// Never built by renaming the staging directory.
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

var versionFiles = []string{"lem", "LICENSE", "THIRD_PARTY_NOTICES.md", "SOURCE", release.ManifestName, release.SignatureName}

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
		for _, n := range s.in.Layout.allTemplateNames() {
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
