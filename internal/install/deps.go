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

package install

import (
	"context"
	"errors"
	"time"
)

// UnitStatus is what `systemctl --user show` reports about a unit.
type UnitStatus struct {
	LoadState      string // loaded, not-found, ...
	ActiveState    string // active, activating, inactive, failed, ...
	UnitFileState  string // enabled, disabled, ...
	MainPID        int
	NRestarts      int
	ExecMainCode   int // 1 exited, 2 killed, ... (CLD_*)
	ExecMainStatus int // the exit status when ExecMainCode is 1
}

// Systemd is the user manager and logind, as the installer uses them
// (`systemctl --user`, `systemd-analyze --user verify`, `loginctl`,
// `systemd-run --user`). Production is NewSystemd over a Runner; tests
// use a fake. Go tests never execute systemctl or loginctl (§11.1).
type Systemd interface {
	// IsSystemRunning is the state `systemctl --user is-system-running`
	// prints ("running", "degraded", ...), whatever its exit status.
	IsSystemRunning(ctx context.Context) (string, error)
	// Environment is `systemctl --user show-environment`.
	Environment(ctx context.Context) (map[string]string, error)
	DaemonReload(ctx context.Context) error
	EnableNow(ctx context.Context, unit string) error
	DisableNow(ctx context.Context, unit string) error
	Start(ctx context.Context, unit string) error
	Stop(ctx context.Context, unit string) error
	Restart(ctx context.Context, unit string) error
	ResetFailed(ctx context.Context, unit string) error
	Show(ctx context.Context, unit string) (UnitStatus, error)
	// Verify runs `systemd-analyze --user verify` on the given unit files
	// together, with XDG_RUNTIME_DIR set to runtimeDir, an empty private
	// directory of the installer's (systemd 249 binds its test manager's
	// private socket at $XDG_RUNTIME_DIR/systemd/private, replacing the
	// running user manager's); only errors refuse.
	Verify(ctx context.Context, runtimeDir string, paths []string) error
	// Linger reports logind's Linger for this user.
	Linger(ctx context.Context) (bool, error)
	// SetLinger runs `loginctl enable-linger` or `disable-linger` as the
	// user (never sudo).
	SetLinger(ctx context.Context, on bool) error
	// RunTransient re-runs argv in a transient unit (`systemd-run --user
	// --collect --unit NAME`), so that a command typed in a Lem terminal
	// survives stopping lem-tmux.service (§6.7).
	RunTransient(ctx context.Context, unit string, argv []string) error
}

// Runner runs a command and returns its output and exit status. err is
// non-nil only if the command could not be run at all. Production is in
// cmd/lem, and it refuses to run inside a test binary.
type Runner interface {
	Run(ctx context.Context, argv []string) (stdout, stderr []byte, exit int, err error)
}

// Host is what the installer reads about the machine outside HOME, read
// only: /proc and /etc/os-release. Production is ProcHost.
type Host interface {
	Mountinfo() ([]byte, error)  // /proc/self/mountinfo
	SelfCgroup() ([]byte, error) // /proc/self/cgroup
	Exe(pid int) (string, error) // the target of /proc/<pid>/exe
	OSRelease() ([]byte, error)  // /etc/os-release
}

// Prompter asks the user. In a non-interactive run every question is
// answered "no" (§6.4: a missing flag means no).
type Prompter interface {
	Interactive() bool
	Confirm(question string) (bool, error)
	// ConfirmDefaultYes is Confirm for a question whose recommended answer
	// is yes: an empty answer is yes. Non-interactive, it is still no.
	ConfirmDefaultYes(question string) (bool, error)
	Ask(question string) (string, error)
}

// Clock is time for the health check.
type Clock interface {
	Now() time.Time
	Sleep(ctx context.Context, d time.Duration) error
}

// Enroller runs the `lem enroll` flow unchanged (ADR-0002 §6, ADR-0005 §7).
// It returns ErrEnrollmentNeedsConsent when it cannot run unattended
// (no terminal, and not both --expect-issuer and --expect-account).
type Enroller interface {
	Enroll(ctx context.Context, cpOrigin string) error
}

// ErrEnrollmentNeedsConsent is what an Enroller returns when it cannot
// confirm the approver unattended.
var ErrEnrollmentNeedsConsent = errors.New("enrollment needs a terminal, or both --expect-issuer and --expect-account")

// ErrEnrollmentDeclined is what an Enroller returns when the approving
// account was not accepted on this machine (the person did not type yes,
// or the --expect flags did not match).
var ErrEnrollmentDeclined = errors.New("the approving account was not accepted on this machine")

// RealClock is the wall clock.
type RealClock struct{}

func (RealClock) Now() time.Time { return time.Now() }

func (RealClock) Sleep(ctx context.Context, d time.Duration) error {
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-ctx.Done():
		return ctx.Err()
	case <-t.C:
		return nil
	}
}
