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

package main

import (
	"context"
	"errors"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
	"time"
)

// engineLog is the engine's own log file where no journal keeps one: on
// darwin the engine plist names it in LEM_LOG_FILE (enginelog_darwin.go),
// because launchd never rotates a StandardErrorPath (ADR-0008 §6.2). The
// file becomes fds 1 and 2 (redirect), so a Go panic lands there too. It
// is renamed to <path>.1, replacing the previous one, once it is past max:
// checked at start and hourly. This file is the platform-free part, which
// the Linux lanes test.
type engineLog struct {
	path     string
	max      int64
	redirect func(*os.File) error
	uid      int // the file's required owner: this process's euid
}

const (
	engineLogMax   = 8 << 20 // 8 MiB
	engineLogEvery = time.Hour
)

func newEngineLog(path string, redirect func(*os.File) error) (*engineLog, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, fmt.Errorf("log file %q is not a clean absolute path", path)
	}
	return &engineLog{path: path, max: engineLogMax, redirect: redirect, uid: os.Geteuid()}, nil
}

// check rotates the file when it is past max, and opens it when start is
// set, when it was rotated, or when it is gone (someone removed it).
// Otherwise the open file is kept. Only a regular file is rotated.
func (l *engineLog) check(start bool) error {
	fi, err := os.Lstat(l.path)
	switch {
	case err == nil && fi.Mode().IsRegular() && fi.Size() > l.max:
		if err := os.Rename(l.path, l.path+".1"); err != nil {
			return err
		}
	case err == nil && !start:
		return nil
	case err != nil && !errors.Is(err, fs.ErrNotExist):
		return err
	}
	return l.open()
}

// open opens the file for appending, mode 0600, and hands it to redirect.
// A symlink, a FIFO or another user's file is refused: the path is in the
// user's own state directory, but nothing there is followed.
func (l *engineLog) open() error {
	f, err := os.OpenFile(l.path, os.O_WRONLY|os.O_APPEND|os.O_CREATE|syscall.O_NOFOLLOW|syscall.O_NONBLOCK, 0o600)
	if err != nil {
		return err
	}
	defer f.Close()
	fi, err := f.Stat()
	if err != nil {
		return err
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	if !fi.Mode().IsRegular() || !ok || int(st.Uid) != l.uid {
		return fmt.Errorf("log file %s is not a regular file of this user", l.path)
	}
	if fi.Mode().Perm() != 0o600 {
		if err := f.Chmod(0o600); err != nil {
			return err
		}
	}
	return l.redirect(f)
}

// run checks the file every interval until ctx ends; report gets each
// failure (it writes to the log, which is still the previous file).
func (l *engineLog) run(ctx context.Context, every time.Duration, report func(error)) {
	t := time.NewTicker(every)
	defer t.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-t.C:
			if err := l.check(false); err != nil {
				report(err)
			}
		}
	}
}
