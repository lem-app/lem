// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	// So that a command typed in a Lem terminal survives stopping the units that hold it.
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
	// As uname -r says it.
	KernelRelease() ([]byte, error)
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

// Enroll adds the machine to an account by the link ceremony: with token, a line's, else by a
// link it shows at the terminal.
type Enroller interface {
	Enroll(ctx context.Context, cpOrigin, token string) error
}

// Without a token the machine shows a link, which needs a terminal.
var ErrEnrollmentNeedsTerminal = errors.New("enrollment shows a link, and there is no terminal to show it on")

// The control plane was asked to remove the machine and did not say whether it did.
var ErrLeaveUnanswered = errors.New("it did not answer")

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
