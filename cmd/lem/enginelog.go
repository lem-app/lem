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

// launchd never rotates a StandardErrorPath, so the engine rotates its own log.
type engineLog struct {
	path     string
	max      int64
	redirect func(*os.File) error
	uid      int
}

const (
	engineLogMax   = 8 << 20
	engineLogEvery = time.Hour
)

func newEngineLog(path string, redirect func(*os.File) error) (*engineLog, error) {
	if !filepath.IsAbs(path) || filepath.Clean(path) != path {
		return nil, fmt.Errorf("log file %q is not a clean absolute path", path)
	}
	return &engineLog{path: path, max: engineLogMax, redirect: redirect, uid: os.Geteuid()}, nil
}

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

// A symlink, a FIFO or another user's file is refused: nothing in the state directory is followed.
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
