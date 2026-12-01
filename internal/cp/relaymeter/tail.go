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

// tailer follows coturn's log file by name across rotation: the rotation
// renames the file to <path>.1 and sends coturn SIGHUP, and coturn opens a
// new file under the name (ns_turn_utils.c:578-591). The tailer keeps the
// old file open, drains it to its end, and only then moves to the new one,
// so no line is lost between the rename and coturn's reopen.
type tailer struct {
	path    string
	f       *os.File
	ino     uint64
	off     int64 // the end of the last whole line returned
	partial []byte
	missing bool // the log file does not exist (the status warns)
	// onEOF, if set (tests), runs at each end of file before the rotation
	// check: where coturn's last write to the old file can land.
	onEOF func()
}

func inode(fi fs.FileInfo) uint64 {
	if st, ok := fi.Sys().(*syscall.Stat_t); ok {
		return st.Ino
	}
	return 0
}

// open resumes at off in the file whose inode is ino: the current file, or
// the one rotated away (<path>.1), drained first. Without either it starts
// at the beginning of the current file.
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

// next calls fn with each whole line now available and the offset just
// after it, following a rotation once the old file is drained. It stops
// early if fn returns false.
func (t *tailer) next(fn func(line string, ino uint64, end int64) bool) error {
	if t.f == nil {
		if err := t.openCurrent(); err != nil {
			if errors.Is(err, fs.ErrNotExist) {
				t.missing = true // nothing is metered: the status warns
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
			// No newline in 1 MiB: not coturn's log. Skip it.
			t.off += int64(len(t.partial))
			t.partial = nil
		}
		if n > 0 && err == nil {
			continue
		}
		if err != nil && !errors.Is(err, io.EOF) {
			return err
		}
		// At the end: rotated away? coturn may still have written its last
		// lines to the old file between our read and the stat, so the old
		// file is read to its end once more after the new one is seen, and
		// only then left (review relay-allowance-1 S-4).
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
