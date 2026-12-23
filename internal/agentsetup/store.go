// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"encoding/json"
	"errors"
	"fmt"
	"io/fs"
	"maps"
	"os"
	"path"
	"path/filepath"
	"sort"

	"golang.org/x/sys/unix"
)

const (
	agentDir = "agent"
	// The user's no to a plugin in any agent, those Lem comes to know later included.
	noPlugins = agentDir + "/no-plugins"
)

// store is Lem's own part of one agent's plugin, in Lem's folder: the plugin's files, the record
// of the yes, and that the user took the plugin out, so that neither an install nor an update brings it back.
type store struct{ lib, name string }

func (s store) dir() string      { return agentDir + "/" + s.name }
func (s store) record() string   { return s.dir() + ".json" }
func (s store) removed() string  { return s.dir() + ".removed" }
func (s store) programs() string { return s.dir() + ".programs" }
func (s store) folder() string   { return filepath.Join(s.lib, filepath.FromSlash(s.dir())) }

// The root keeps every path below inside Lem's folder, whatever links are in it.
func (s store) open() (*os.Root, error) {
	r, err := os.OpenRoot(s.lib)
	if err != nil {
		return nil, fail(CodeFailed, "Lem is not installed in "+s.lib, err)
	}
	return r, nil
}

func (s store) locked(do func(*os.Root) error) error {
	r, err := s.open()
	if err != nil {
		return err
	}
	defer r.Close()
	if err := r.MkdirAll(agentDir, 0o700); err != nil {
		return fail(CodeFailed, "Lem's folder cannot be written", err)
	}
	d, err := r.Open(agentDir)
	if err != nil {
		return fail(CodeFailed, "Lem's folder cannot be read", err)
	}
	defer d.Close()
	if err := unix.Flock(int(d.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return fail(CodeBusy, "another change to it is under way", err)
	}
	err = do(r)
	_ = r.Remove(agentDir) // only when nothing is in it
	return err
}

// agreed says whether there is a record, and makes nothing to find out, the lock's folder included.
func (s store) agreed() bool {
	_, err := os.Lstat(filepath.Join(s.lib, filepath.FromSlash(s.record())))
	return err == nil
}

func (s store) hasRecord(r *os.Root) bool {
	_, err := r.Lstat(s.record())
	return err == nil
}

func (s store) readRecord(r *os.Root, rec any) bool {
	b, err := r.ReadFile(s.record())
	return err == nil && strictly(b, rec)
}

func (s store) writeRecord(r *os.Root, rec any) error {
	b, _ := json.Marshal(rec)
	if err := put(r, s.record(), append(b, '\n')); err != nil {
		return fail(CodeFailed, "Lem's record cannot be written", err)
	}
	return nil
}

// readPrograms is what keepPrograms kept, and none of it where that cannot be read.
func (s store) readPrograms() map[string]readProgram {
	b, err := readRegular(filepath.Join(s.lib, filepath.FromSlash(s.programs())), 1<<20)
	known := map[string]readProgram{}
	if err != nil || !strictly(b, &known) {
		return nil
	}
	return known
}

// keepPrograms spares an engine that starts the reading of a program it read before.
func (s store) keepPrograms(r *os.Root, read map[string]readProgram) error {
	if len(read) == 0 || maps.Equal(read, s.readPrograms()) {
		return nil
	}
	b, _ := json.Marshal(read)
	if err := put(r, s.programs(), append(b, '\n')); err != nil {
		return fail(CodeFailed, "Lem's folder cannot be written", err)
	}
	return nil
}

// there says whether anything of the plugin is.
func (s store) there(r *os.Root) bool {
	_, err := r.Lstat(s.dir())
	return err == nil || s.hasRecord(r)
}

func (s store) declined(r *os.Root) bool {
	_, one := r.Lstat(s.removed())
	_, all := r.Lstat(noPlugins)
	return one == nil || all == nil
}

// Decline records that the user wants no plugin: AddNow then adds none. An agent's own Install
// still does.
func Decline(lib string) error {
	return store{lib: lib}.locked(func(r *os.Root) error {
		if err := put(r, noPlugins, nil); err != nil {
			return fail(CodeFailed, "Lem's record cannot be written", err)
		}
		return nil
	})
}

// ForgetDecline is the uninstaller's.
func ForgetDecline(lib string) error {
	return store{lib: lib}.locked(func(r *os.Root) error {
		if err := r.Remove(noPlugins); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fail(CodeFailed, "Lem's record cannot be removed", err)
		}
		return nil
	})
}

// takeOut records that the user takes the plugin out before remove does it: one cut short is still
// their no.
func (s store) takeOut(r *os.Root, remove func() error) error {
	_, was := r.Lstat(s.removed())
	if err := put(r, s.removed(), nil); err != nil {
		return fail(CodeFailed, "Lem's record cannot be written", err)
	}
	err := remove()
	if err != nil && was != nil {
		return errors.Join(err, s.forget(r))
	}
	return err
}

// forget drops the record that the user took the plugin out.
func (s store) forget(r *os.Root) error {
	if err := r.Remove(s.removed()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fail(CodeFailed, "Lem's record cannot be removed", err)
	}
	return nil
}

func (s store) clear(r *os.Root) error {
	if err := r.RemoveAll(s.dir()); err != nil {
		return fail(CodeFailed, s.folder()+" cannot be removed", err)
	}
	if err := r.Remove(s.programs()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fail(CodeFailed, "Lem's record cannot be removed", err)
	}
	if err := r.Remove(s.record()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return fail(CodeFailed, "Lem's record cannot be removed", err)
	}
	return nil
}

// files are the plugin's on the disk, nil when there are none.
func (s store) files(r *os.Root) ([]File, error) {
	files, err := tree(r.FS(), s.dir())
	if errors.Is(err, fs.ErrNotExist) {
		return nil, nil
	}
	return files, err
}

// tree lists fsys, and refuses anything in it but files and folders.
func tree(fsys fs.FS, root string) ([]File, error) {
	files := []File{}
	err := fs.WalkDir(fsys, root, func(p string, d fs.DirEntry, err error) error {
		if err != nil || d.IsDir() {
			return err
		}
		if !d.Type().IsRegular() {
			return fmt.Errorf("%s is not a regular file", p)
		}
		b, err := fs.ReadFile(fsys, p)
		if err != nil {
			return err
		}
		name := p
		if root != "." {
			name = p[len(root)+1:]
		}
		files = append(files, File{Name: name, Size: len(b), SHA256: shaOf(b)})
		return nil
	})
	sort.Slice(files, func(i, j int) bool { return files[i].Name < files[j].Name })
	return files, err
}

// For tests: before each file of Lem's is written.
var beforePut func()

func put(r *os.Root, name string, b []byte) error {
	if beforePut != nil {
		beforePut()
	}
	tmp := path.Join(path.Dir(name), ".lem-tmp")
	if err := r.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	f, err := r.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0o600)
	if err != nil {
		return err
	}
	_, err = f.Write(b)
	if err == nil {
		err = f.Sync()
	}
	if cerr := f.Close(); err == nil {
		err = cerr
	}
	if err == nil {
		err = r.Rename(tmp, name)
	}
	if err != nil {
		_ = r.Remove(tmp)
	}
	return err
}

// writeFiles makes the plugin's folder exactly files, each as read gives it. Each is replaced
// whole and what is no longer part of it goes last, so a session that starts meanwhile finds a
// plugin.
func (s store) writeFiles(r *os.Root, files []File, read func(name string) ([]byte, error)) error {
	bad := func(err error) error { return fail(CodeFailed, s.folder()+" cannot be written", err) }
	if have, err := tree(r.FS(), s.dir()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		// Something in it is not a file or folder, so not Lem's: made anew.
		if err := r.RemoveAll(s.dir()); err != nil {
			return bad(err)
		}
	} else if err == nil {
		keep := map[string]bool{}
		for _, f := range files {
			keep[f.Name] = true
		}
		defer func() {
			for _, f := range have {
				if !keep[f.Name] {
					_ = r.Remove(path.Join(s.dir(), f.Name))
				}
			}
		}()
	}
	for _, f := range files {
		b, err := read(f.Name)
		if err != nil {
			return bad(err)
		}
		name := path.Join(s.dir(), f.Name)
		if err := r.MkdirAll(path.Dir(name), 0o700); err != nil {
			return bad(err)
		}
		if err := put(r, name, b); err != nil {
			return bad(err)
		}
	}
	return nil
}
