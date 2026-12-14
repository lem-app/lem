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

package devstate

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

var ErrRoot = errors.New("devstate: the engine refuses to run as root")

// A relative XDG_STATE_HOME is ignored, per the XDG rule.
func DefaultPath() (string, error) {
	if x := os.Getenv("XDG_STATE_HOME"); x != "" && filepath.IsAbs(x) {
		return filepath.Join(x, "lem"), nil
	}
	home, err := os.UserHomeDir()
	if err != nil {
		return "", fmt.Errorf("devstate: no home directory: %w", err)
	}
	return filepath.Join(home, ".local", "state", "lem"), nil
}

type Dir struct {
	path string
	// A field only so a test can see it ran.
	syncDir func(path string) error
}

func Open(path string) (*Dir, error) {
	if os.Geteuid() == 0 {
		return nil, ErrRoot
	}
	if !filepath.IsAbs(path) {
		return nil, fmt.Errorf("devstate: %s: not an absolute path", path)
	}
	if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	if err := os.Mkdir(path, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	fi, err := os.Lstat(path)
	if err != nil {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	if !fi.IsDir() {
		return nil, fmt.Errorf("devstate: %s: not a directory", path)
	}
	if err := checkOwner(path, fi); err != nil {
		return nil, err
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("devstate: %s: mode %04o, want 0700", path, fi.Mode().Perm())
	}
	return &Dir{path: path, syncDir: fsyncDir}, nil
}

func (d *Dir) Path() string { return d.path }

func (d *Dir) file(name string) string { return filepath.Join(d.path, name) }

func checkOwner(path string, fi os.FileInfo) error {
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !ok {
		return fmt.Errorf("devstate: %s: cannot read the owner", path)
	}
	if int(st.Uid) != os.Geteuid() {
		return fmt.Errorf("devstate: %s: owned by uid %d, not %d", path, st.Uid, os.Geteuid())
	}
	return nil
}

// fchmod because name.tmp may already exist with another mode.
func (d *Dir) WriteFile(name string, data []byte) error {
	tmp := d.file(name + ".tmp")
	f, err := os.OpenFile(tmp, os.O_CREATE|os.O_TRUNC|os.O_WRONLY|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	if err := f.Chmod(0o600); err != nil {
		_ = f.Close()
		return fmt.Errorf("devstate: %w", err)
	}
	if _, err := f.Write(data); err != nil {
		_ = f.Close()
		return fmt.Errorf("devstate: %w", err)
	}
	if err := f.Sync(); err != nil {
		_ = f.Close()
		return fmt.Errorf("devstate: %w", err)
	}
	if err := f.Close(); err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	if err := os.Rename(tmp, d.file(name)); err != nil {
		return fmt.Errorf("devstate: %w", err)
	}
	if err := d.syncDir(d.path); err != nil {
		return fmt.Errorf("devstate: fsync %s: %w", d.path, err)
	}
	return nil
}

func fsyncDir(path string) error {
	f, err := os.Open(path)
	if err != nil {
		return err
	}
	defer f.Close()
	return f.Sync()
}

var ErrNotExist = os.ErrNotExist

func (d *Dir) ReadFile(name string, max int64) ([]byte, error) {
	path := d.file(name)
	// O_NONBLOCK: a planted FIFO must not block the engine's start; it is refused below.
	f, err := os.OpenFile(path, os.O_RDONLY|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	if !fi.Mode().IsRegular() {
		return nil, fmt.Errorf("devstate: %s: not a regular file", path)
	}
	if err := checkOwner(path, fi); err != nil {
		return nil, err
	}
	if fi.Mode().Perm()&0o077 != 0 {
		return nil, fmt.Errorf("devstate: %s: mode %04o, want 0600", path, fi.Mode().Perm())
	}
	b, err := io.ReadAll(io.LimitReader(f, max+1))
	if err != nil {
		return nil, fmt.Errorf("devstate: %w", err)
	}
	if int64(len(b)) > max {
		return nil, fmt.Errorf("devstate: %s: larger than %d bytes", path, max)
	}
	return b, nil
}

func (d *Dir) Remove(name string) error {
	if err := os.Remove(d.file(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("devstate: %w", err)
	}
	return nil
}
