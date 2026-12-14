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

type UnitStatus struct {
	LoadState      string
	ActiveState    string
	UnitFileState  string
	MainPID        int
	NRestarts      int
	ExecMainCode   int // 1 exited, 2 killed, ... (CLD_*)
	ExecMainStatus int
}

type Systemd interface {
	IsSystemRunning(ctx context.Context) (string, error)
	Environment(ctx context.Context) (map[string]string, error)
	DaemonReload(ctx context.Context) error
	EnableNow(ctx context.Context, unit string) error
	DisableNow(ctx context.Context, unit string) error
	Start(ctx context.Context, unit string) error
	Stop(ctx context.Context, unit string) error
	Restart(ctx context.Context, unit string) error
	ResetFailed(ctx context.Context, unit string) error
	Show(ctx context.Context, unit string) (UnitStatus, error)
	// runtimeDir is an empty private directory: systemd 249 binds its test manager's private
	// socket at $XDG_RUNTIME_DIR/systemd/private, replacing the running user manager's.
	Verify(ctx context.Context, runtimeDir string, paths []string) error
	Linger(ctx context.Context) (bool, error)
	// As the user, never sudo.
	SetLinger(ctx context.Context, on bool) error
	// So that a command typed in a Lem terminal survives stopping lem-tmux.service.
	RunTransient(ctx context.Context, unit string, argv []string) error
}

type Runner interface {
	Run(ctx context.Context, argv []string) (stdout, stderr []byte, exit int, err error)
}

type Host interface {
	Mountinfo() ([]byte, error)
	SelfCgroup() ([]byte, error)
	Exe(pid int) (string, error)
	OSRelease() ([]byte, error)
}

// In a non-interactive run every question is answered no.
type Prompter interface {
	Interactive() bool
	Confirm(question string) (bool, error)
	// An empty answer is yes; non-interactive, it is still no.
	ConfirmDefaultYes(question string) (bool, error)
	Ask(question string) (string, error)
}

type Clock interface {
	Now() time.Time
	Sleep(ctx context.Context, d time.Duration) error
}

type Enroller interface {
	Enroll(ctx context.Context, cpOrigin string) error
}

var ErrEnrollmentNeedsConsent = errors.New("enrollment needs a terminal, or both --expect-issuer and --expect-account")

var ErrEnrollmentDeclined = errors.New("the approving account was not accepted on this machine")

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
