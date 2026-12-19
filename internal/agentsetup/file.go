// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"os"
	"path/filepath"

	"golang.org/x/sys/unix"
)

const maxSettings = 4 << 20

// settings is Claude's settings file as it was read. A link is the user's way of keeping the
// file elsewhere: the file it leads to is the one changed, and the link stays.
type settings struct {
	path string // as Claude names it
	real string // where it is
	body []byte
	mode fs.FileMode
	gid  int
	none bool // there is no file
}

func readSettings(path string) (*settings, error) {
	s := &settings{path: path}
	var err error
	if s.real, err = filepath.EvalSymlinks(path); errors.Is(err, fs.ErrNotExist) {
		if _, err := os.Lstat(path); err == nil {
			return nil, fail(CodeSettingsUnsafe, path+" is a link to a file that is not there", nil)
		}
		s.real, s.none, s.mode, s.gid = path, true, 0o600, -1
		// Where it will be, the links on the way resolved: in its folder, or, when that is not
		// there yet either, in the one above.
		dir, file := filepath.Split(path)
		dir = filepath.Clean(dir)
		if real, err := filepath.EvalSymlinks(dir); err == nil {
			s.real = filepath.Join(real, file)
		} else if above, err := filepath.EvalSymlinks(filepath.Dir(dir)); err == nil {
			s.real = filepath.Join(above, filepath.Base(dir), file)
		}
		return s, nil
	} else if err != nil {
		return nil, fail(CodeSettingsUnsafe, path+" cannot be read", err)
	}
	fd, err := unix.Open(s.real, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, fail(CodeSettingsUnsafe, s.real+" cannot be read", err)
	}
	f := os.NewFile(uintptr(fd), s.real)
	defer f.Close()
	var st unix.Stat_t
	if err := unix.Fstat(fd, &st); err != nil {
		return nil, fail(CodeSettingsUnsafe, s.real+" cannot be read", err)
	}
	fi, err := f.Stat()
	if err != nil {
		return nil, fail(CodeSettingsUnsafe, s.real+" cannot be read", err)
	}
	switch {
	case !fi.Mode().IsRegular():
		return nil, fail(CodeSettingsUnsafe, s.real+" is not a regular file", nil)
	case int(st.Uid) != os.Geteuid():
		return nil, fail(CodeSettingsUnsafe, s.real+" belongs to another user", nil)
	case st.Nlink > 1:
		// The file is replaced by a new one: its other names would keep the old text.
		return nil, fail(CodeSettingsUnsafe, s.real+" has more than one name (hard links)", nil)
	}
	s.mode, s.gid = fi.Mode().Perm(), int(st.Gid)
	if s.body, err = io.ReadAll(io.LimitReader(f, maxSettings+1)); err != nil {
		return nil, fail(CodeSettingsUnsafe, s.real+" cannot be read", err)
	}
	if len(s.body) > maxSettings {
		return nil, fail(CodeSettingsUnsafe, s.real+" is too large", nil)
	}
	return s, nil
}

func (s *settings) same(o *settings) bool {
	return s.real == o.real && s.none == o.none && s.mode == o.mode && bytes.Equal(s.body, o.body)
}

// replace puts body in place of what was read, in one step, or removes the file for nil. What
// another program wrote since is not written over: the file is read again last of all.
func (s *settings) replace(body []byte) error {
	dir := filepath.Dir(s.real)
	tmp := filepath.Join(dir, "."+filepath.Base(s.real)+".lem-tmp")
	if body != nil {
		// Removed, never opened: what a run that was killed left, or a link put there.
		if err := os.Remove(tmp); err != nil && !errors.Is(err, fs.ErrNotExist) {
			return fail(CodeSettingsUnsafe, dir+" cannot be written", err)
		}
		defer os.Remove(tmp)
		if err := s.write(tmp, body); err != nil {
			return fail(CodeSettingsUnsafe, dir+" cannot be written", err)
		}
	}
	if beforeReplace != nil {
		beforeReplace()
	}
	now, err := readSettings(s.path)
	if err != nil {
		return err
	}
	if !s.same(now) {
		return ErrChanged
	}
	if body == nil {
		err = os.Remove(s.real)
	} else {
		err = os.Rename(tmp, s.real)
	}
	if err != nil {
		return fail(CodeSettingsUnsafe, s.real+" cannot be replaced", err)
	}
	if d, err := os.Open(dir); err == nil {
		_ = d.Sync()
		_ = d.Close()
	}
	return nil
}

func (s *settings) write(tmp string, body []byte) error {
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_EXCL|os.O_WRONLY|unix.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	if _, err := f.Write(body); err != nil {
		return err
	}
	if s.gid >= 0 {
		// The mode is the old group's: with another one it would let others read the file.
		if err := f.Chown(-1, s.gid); err != nil {
			return err
		}
	}
	if err := f.Chmod(s.mode); err != nil {
		return err
	}
	return f.Sync()
}

// beforeReplace is a test's chance to write between the two readings.
var beforeReplace func()
