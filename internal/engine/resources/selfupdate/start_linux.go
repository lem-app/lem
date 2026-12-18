// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package selfupdate

import (
	"bytes"
	"context"
	"os"
	"path/filepath"

	"github.com/lem-app/lem/internal/engine/resources/resource"
)

// A transient unit of the user manager, gone from it once the update ends; its output stays
// in the journal (journalctl --user -u lem-update).
func (s *Starter) start(ctx context.Context, version string) error {
	if rt := os.Getenv("XDG_RUNTIME_DIR"); rt == "" {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", "XDG_RUNTIME_DIR is not set")
	} else if fi, err := os.Stat(filepath.Join(rt, "systemd", "private")); err != nil || fi.Mode()&os.ModeSocket == 0 {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", "no user manager socket")
	}
	out, code, err := s.run(ctx, systemdRunArgv(s.Env, s.command(version))...)
	if err != nil {
		return resource.Errorf(resource.ErrUnavailable, "The update could not be started on this machine.", err.Error())
	}
	if code != 0 {
		if bytes.Contains(out, []byte("already loaded")) || bytes.Contains(out, []byte("already exists")) {
			return errRunning
		}
		return failed("systemd-run", out, code)
	}
	return nil
}
