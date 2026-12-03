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

// Package devstate is the engine's identity half of the state directory
// (ADR-0002 §3, ADR-0004 §8): the directory itself, the durable write
// sequence, the Ed25519 device key (identity.key), the enrollment record
// (enrollment.json), the persisted policy state and the status file that
// `lem status` reads.
//
// The directory is $XDG_STATE_HOME/lem (default ~/.local/state/lem), mode
// 0700, owned by the engine's UID. The engine never runs as root and never
// touches ~/.lem.
package devstate

import (
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"syscall"
)

// ErrRoot is returned when the engine is run as root (ADR-0004 §8).
var ErrRoot = errors.New("devstate: the engine refuses to run as root")

// DefaultPath returns $XDG_STATE_HOME/lem, or ~/.local/state/lem when
// XDG_STATE_HOME is unset or not absolute (the XDG rule: relative values
// are ignored).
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

// Dir is an opened, checked state directory.
type Dir struct {
	path string
	// syncDir fsyncs the directory after a rename. A field so that a test
	// can observe that it ran; production always uses fsyncDir.
	syncDir func(path string) error
}

// Open creates the directory (0700) if it does not exist and checks it:
// a real directory (not a symlink), owned by the effective UID, with no
// group or other permission bits. The effective UID must not be 0.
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

// Path is the directory's path.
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

// WriteFile replaces name with data by the ADR-0004 §8 sequence:
// open name.tmp with O_CREAT|O_TRUNC|O_WRONLY|O_NOFOLLOW and mode 0600,
// fchmod 0600 (the temporary file may have existed with another mode),
// write, fsync, rename over name, then fsync the directory. Only when it
// returns nil is the new content durable.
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

// ErrNotExist reports a state file that is absent.
var ErrNotExist = os.ErrNotExist

// ReadFile reads name, refusing a symlink, anything but a regular file
// owned by the engine's UID, a file with group or other permission bits
// (it may hold key material), and more than max bytes.
func (d *Dir) ReadFile(name string, max int64) ([]byte, error) {
	path := d.file(name)
	// O_NONBLOCK: a FIFO planted in the directory opens at once and is
	// refused below, instead of blocking the engine's start.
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

// Remove deletes name if it exists.
func (d *Dir) Remove(name string) error {
	if err := os.Remove(d.file(name)); err != nil && !errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("devstate: %w", err)
	}
	return nil
}
