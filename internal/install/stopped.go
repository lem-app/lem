// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package install

import (
	"errors"
	"io/fs"
	"os"
	"path/filepath"
	"syscall"
)

const EngineLabel = "gg.lem.engine"

// A revoked engine on macOS boots its own job out, which looks like the user turning Lem off;
// the marker tells them apart. In Lib, since re-enrolment moves the state directory aside.
const stoppedName = "engine-stopped-itself"

func (l Layout) StoppedItselfFile() string { return filepath.Join(l.Lib(), stoppedName) }

func StoppedItself(l Layout) bool {
	fi, err := os.Lstat(l.StoppedItselfFile())
	return err == nil && fi.Mode().IsRegular()
}

func MarkStoppedItself(l Layout) error {
	f, err := os.OpenFile(l.StoppedItselfFile(), os.O_WRONLY|os.O_CREATE|os.O_TRUNC|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	_, err = f.WriteString("Lem Engine booted its own job out: this machine was removed by its owner\n")
	return errors.Join(err, f.Close())
}

func ClearStoppedItself(l Layout) error {
	if err := os.Remove(l.StoppedItselfFile()); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return err
	}
	return nil
}

// The marker goes first, so a revoked engine that boots itself out again writes a fresh one.
func (s *session) engineStarting() {
	if s.in.Layout.darwin() {
		if err := ClearStoppedItself(s.in.Layout); err != nil {
			s.in.say("note: %v", err)
		}
	}
}
