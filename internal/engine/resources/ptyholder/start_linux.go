// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"fmt"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

const defaultName = "lem-pty-holder"

// A transient unit of the user manager: its own control group, started by the manager and not
// by the engine, gone from the manager when the holder ends.
func (s *Starter) start(ctx context.Context) error {
	if err := hostuser.SystemdUserRunning(); err != nil {
		return fmt.Errorf("systemd --user is not running: %w", err)
	}
	out, code, err := s.run(ctx, systemdRunArgv(s.name(), s.command())...)
	if err != nil {
		return err
	}
	if code != 0 {
		if bytes.Contains(out, []byte("already loaded")) || bytes.Contains(out, []byte("already exists")) {
			return errStarting
		}
		return fmt.Errorf("systemd-run: exit %d: %s", code, bytes.TrimSpace(out))
	}
	return nil
}
