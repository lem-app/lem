// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"fmt"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

const defaultName = SystemdUnit

// A transient unit of the user manager: its own control group, started by the manager and not
// by the engine, gone from the manager when the holder ends.
func (s *Starter) start(ctx context.Context) error {
	out, code, err := s.run(ctx, systemdRunArgv(s.name(), s.command(), true)...)
	if err == nil && code != 0 && bytes.Contains(out, []byte("OOMPolicy")) {
		out, code, err = s.run(ctx, systemdRunArgv(s.name(), s.command(), false)...)
	}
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

func (s *Starter) checkPlatform() error {
	if err := hostuser.SystemdUserRunning(); err != nil {
		return fmt.Errorf("systemd --user is not running: %w", err)
	}
	return checkCommand(s.command())
}

func (s *Starter) stop(ctx context.Context) error {
	out, code, err := s.run(ctx, "systemctl", "--user", "stop", s.name()+".service")
	if err == nil && code != 0 {
		err = fmt.Errorf("systemctl stop: exit %d: %s", code, bytes.TrimSpace(out))
	}
	return err
}
