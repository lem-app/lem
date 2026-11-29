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
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"golang.org/x/sys/unix"
)

// dir is an open directory. Every operation on a name inside it is
// relative to the descriptor and never follows a symlink in that last
// component (ADR-0005 §6.6, §6.8): a symlink planted where the installer
// expects its own file is refused, not followed.
type dir struct {
	f    *os.File
	path string
}

func (d *dir) fd() int { return int(d.f.Fd()) }

func (d *dir) close() { _ = d.f.Close() }

func (d *dir) join(name string) string { return filepath.Join(d.path, name) }

// openDir opens path as a directory. The final component must be a real
// directory, not a symlink; parents may be symlinks the user made (a
// ~/.config kept elsewhere, say).
func openDir(path string) (*dir, error) {
	parent, name := filepath.Split(filepath.Clean(path))
	pf, err := os.Open(parent)
	if err != nil {
		return nil, err
	}
	defer pf.Close()
	fd, err := unix.Openat(int(pf.Fd()), name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, notFollowed(path, err)
	}
	return &dir{f: os.NewFile(uintptr(fd), path), path: filepath.Clean(path)}, nil
}

// sub opens the directory name inside d, refusing a symlink.
func (d *dir) sub(name string) (*dir, error) {
	fd, err := unix.Openat(d.fd(), name, unix.O_RDONLY|unix.O_DIRECTORY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0)
	if err != nil {
		return nil, notFollowed(d.join(name), err)
	}
	return &dir{f: os.NewFile(uintptr(fd), d.join(name)), path: d.join(name)}, nil
}

// notFollowed turns ELOOP/ENOTDIR (a symlink or file where a directory was
// expected) into ErrNotOurs.
func notFollowed(path string, err error) error {
	if errors.Is(err, unix.ELOOP) || errors.Is(err, unix.ENOTDIR) {
		return refuse(ErrNotOurs, fmt.Sprintf("%s is a symlink or not a directory, so the installer will not use it", path),
			"move it aside if you made it, then run the command again")
	}
	return err
}

// lstat stats name without following it; ok is false if it does not exist.
func (d *dir) lstat(name string) (st unix.Stat_t, ok bool, err error) {
	err = unix.Fstatat(d.fd(), name, &st, unix.AT_SYMLINK_NOFOLLOW)
	if errors.Is(err, unix.ENOENT) {
		return st, false, nil
	}
	return st, err == nil, err
}

// readFile reads a regular file without following a symlink, at most max
// bytes. ok is false if it does not exist.
func (d *dir) readFile(name string, max int64) (b []byte, ok bool, err error) {
	fd, err := unix.Openat(d.fd(), name, unix.O_RDONLY|unix.O_NOFOLLOW|unix.O_NONBLOCK|unix.O_CLOEXEC, 0)
	if errors.Is(err, unix.ENOENT) {
		return nil, false, nil
	}
	if err != nil {
		return nil, true, notRegular(d.join(name), err)
	}
	f := os.NewFile(uintptr(fd), d.join(name))
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, true, err
	}
	if !fi.Mode().IsRegular() {
		return nil, true, refuse(ErrNotOurs, d.join(name)+" is not a regular file", "move it aside if you made it")
	}
	b, err = io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, true, err
	}
	if int64(len(b)) > max {
		return nil, true, refuse(ErrNotOurs, fmt.Sprintf("%s is larger than %d bytes", d.join(name), max), "move it aside if you made it")
	}
	return b, true, nil
}

func notRegular(path string, err error) error {
	if errors.Is(err, unix.ELOOP) {
		return refuse(ErrNotOurs, path+" is a symlink, so the installer will not follow it", "move it aside if you made it")
	}
	return err
}

// writeAtomic replaces name with data: write name.lem-tmp (created without
// following a symlink, exclusively, after any leftover is unlinked;
// fchmod), fsync, rename over name, fsync
// the directory. The temporary name is fixed so that an interrupted run's
// leftover is a computable path (§6.7, §6.8).
func (d *dir) writeAtomic(name string, data []byte, mode os.FileMode) error {
	tmp := tmpName(name)
	// A leftover under the temporary name is unlinked, never opened: if it
	// were a hard link, truncating it would overwrite its other name's
	// content. The new file is then created exclusively.
	if err := unix.Unlinkat(d.fd(), tmp, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return fmt.Errorf("install: remove %s: %w", d.join(tmp), err)
	}
	fd, err := unix.Openat(d.fd(), tmp, unix.O_CREAT|unix.O_EXCL|unix.O_WRONLY|unix.O_NOFOLLOW|unix.O_CLOEXEC, 0o600)
	if err != nil {
		return notRegular(d.join(tmp), err)
	}
	f := os.NewFile(uintptr(fd), d.join(tmp))
	if err := writeAll(f, data, mode); err != nil {
		_ = unix.Unlinkat(d.fd(), tmp, 0)
		return err
	}
	if err := unix.Renameat(d.fd(), tmp, d.fd(), name); err != nil {
		return fmt.Errorf("install: rename %s: %w", d.join(name), err)
	}
	return d.sync()
}

func writeAll(f *os.File, data []byte, mode os.FileMode) error {
	defer f.Close()
	if err := f.Chmod(mode); err != nil {
		return err
	}
	if _, err := f.Write(data); err != nil {
		return err
	}
	return f.Sync()
}

// tmpName is the fixed temporary name for name.
func tmpName(name string) string { return name + ".lem-tmp" }

func (d *dir) sync() error { return d.f.Sync() }

// symlink makes name a symlink to target atomically (a new link under the
// temporary name, renamed over name).
func (d *dir) symlink(name, target string) error {
	tmp := tmpName(name)
	if err := unix.Unlinkat(d.fd(), tmp, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return err
	}
	if err := unix.Symlinkat(target, d.fd(), tmp); err != nil {
		return fmt.Errorf("install: symlink %s: %w", d.join(name), err)
	}
	if err := unix.Renameat(d.fd(), tmp, d.fd(), name); err != nil {
		return fmt.Errorf("install: rename %s: %w", d.join(name), err)
	}
	return d.sync()
}

// readlink reads name if it is a symlink; ok is false if name does not
// exist, and an error says it exists but is not a symlink.
func (d *dir) readlink(name string) (target string, ok bool, err error) {
	st, ok, err := d.lstat(name)
	if !ok || err != nil {
		return "", ok, err
	}
	if st.Mode&unix.S_IFMT != unix.S_IFLNK {
		return "", true, refuse(ErrNotOurs, d.join(name)+" is not a symlink", "move it aside if you made it")
	}
	buf := make([]byte, 4096)
	n, err := unix.Readlinkat(d.fd(), name, buf)
	if err != nil {
		return "", true, err
	}
	return string(buf[:n]), true, nil
}

func (d *dir) mkdir(name string) error {
	return unix.Mkdirat(d.fd(), name, 0o700)
}

func (d *dir) unlink(name string) error {
	if err := unix.Unlinkat(d.fd(), name, 0); err != nil && !errors.Is(err, unix.ENOENT) {
		return fmt.Errorf("install: remove %s: %w", d.join(name), err)
	}
	return nil
}

// rmdir removes the empty directory name; a non-empty one stays (false).
func (d *dir) rmdir(name string) (bool, error) {
	err := unix.Unlinkat(d.fd(), name, unix.AT_REMOVEDIR)
	switch {
	case err == nil:
		return true, nil
	case errors.Is(err, unix.ENOENT):
		return false, nil
	case errors.Is(err, unix.ENOTEMPTY), errors.Is(err, unix.EEXIST):
		return false, nil
	}
	return false, fmt.Errorf("install: rmdir %s: %w", d.join(name), err)
}

// names lists the directory's entries.
func (d *dir) names() ([]string, error) {
	nfd, err := unix.Dup(d.fd())
	if err != nil {
		return nil, err
	}
	unix.CloseOnExec(nfd)
	f := os.NewFile(uintptr(nfd), d.path)
	defer f.Close()
	if _, err := f.Seek(0, io.SeekStart); err != nil {
		return nil, err
	}
	return f.Readdirnames(-1)
}

// isUnder reports whether p is inside (or equal to) root, both clean.
func isUnder(p, root string) bool {
	p, root = filepath.Clean(p), filepath.Clean(root)
	if root == "/" {
		return filepath.IsAbs(p)
	}
	return p == root || strings.HasPrefix(p, root+string(filepath.Separator))
}
