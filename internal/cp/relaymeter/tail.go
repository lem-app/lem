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

package relaymeter

import (
	"bytes"
	"errors"
	"io"
	"io/fs"
	"log/slog"
	"os"
	"syscall"
)

// Rotation renames the file to <path>.1 and SIGHUPs coturn, which reopens the name;
// the old file is drained to its end first so no line is lost.
type tailer struct {
	path    string
	f       *os.File
	ino     uint64
	off     int64
	partial []byte
	missing bool
	onEOF   func()
}

func inode(fi fs.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return st.Ino
	}
	return 0
}

func (t *tailer) open(ino uint64, off int64) error {
	if ino != 0 {
		for _, p := range []string{t.path, t.path + ".1"} {
			fi, err := os.Stat(p)
			if err != nil || inode(fi) != ino || fi.Size() < off {
				continue
			}
			f, err := os.Open(p)
			if err != nil {
				return err
			}
			if _, err := f.Seek(off, io.SeekStart); err != nil {
				f.Close()
				return err
			}
			t.f, t.ino, t.off = f, ino, off
			return nil
		}
		slog.Warn("relaymeter: the log file the state names is gone; reading the current one from its start")
	}
	return t.openCurrent()
}

func (t *tailer) openCurrent() error {
	f, err := os.Open(t.path)
	if err != nil {
		return err
	}
	fi, err := f.Stat()
	if err != nil {
		f.Close()
		return err
	}
	if t.f != nil {
		t.f.Close()
	}
	t.f, t.ino, t.off, t.partial = f, inode(fi), 0, nil
	return nil
}

func (t *tailer) next(fn func(line string, ino uint64, end int64) bool) error {
	if t.f == nil {
		if err := t.openCurrent(); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				t.missing = true
				return nil
			}
			return err
		}
	}
	if _, err := os.Stat(t.path); err != nil {
		t.missing = errors.Is(err, fs.ErrNotExist)
	} else {
		t.missing = false
	}
	drained := false
	buf := make([]byte, 64<<10)
	for {
		n, err := t.f.Read(buf)
		t.partial = append(t.partial, buf[:n]...)
		for {
			i := bytes.IndexByte(t.partial, '\n')
			if i < 0 {
				break
			}
			line := string(t.partial[:i])
			t.partial = t.partial[i+1:]
			t.off += int64(i + 1)
			if !fn(line, t.ino, t.off) {
				return nil
			}
		}
		if len(t.partial) > 1<<20 {
			t.off += int64(len(t.partial))
			t.partial = nil
		}
		if n > 0 && err == nil {
			continue
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		// coturn may still have written its last lines to the old file between our read
		// and the stat, so the old file is read to its end once more.
		if t.onEOF != nil {
			t.onEOF()
		}
		fi, serr := os.Stat(t.path)
		if serr != nil || inode(fi) == t.ino {
			drained = false
			return nil
		}
		if !drained {
			drained = true
			continue
		}
		drained = false
		if err := t.openCurrent(); err != nil {
			return err
		}
	}
}

func (t *tailer) close() {
	if t.f != nil {
		t.f.Close()
		t.f = nil
	}
}
