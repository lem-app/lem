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
	"fmt"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// NewLaunchd is the Systemd interface over launchctl (ADR-0008 §6.1), for
// macOS: the two LaunchAgents in the gui/<uid> domain, their plists in
// unitDir (~/Library/LaunchAgents), every command run by r. Unit names are
// the plists' file names; a job's label is the name without ".plist".
// Its parsing and its exit-status mapping are tested against canned
// output; launchctl itself runs only on the macOS CI job.
//
// The exit statuses are part of the mapping, and anything else fails
// closed (ADR-0008 §14.2 (n), measured on macOS 15 and 26):
//
//	print gui/<uid>          0 a GUI login domain; 125 none (no GUI login)
//	print gui/<uid>/<label>  0 loaded; 113 not loaded
//	bootstrap                0 done; 5 already loaded (or not yet gone)
//	bootout                  0 asked to stop (asynchronous); 3 not loaded
//
// launchd has no linger, no reset-failed, no restart counter and no daemon
// reload: Linger is false, ResetFailed and DaemonReload do nothing, Show's
// NRestarts is always 0. bootout does not wait for the job to exit, so
// Stop polls print until it exits 113.
func NewLaunchd(r Runner, uid int, unitDir string, c Clock) Systemd {
	return &launchd{r: r, uid: uid, unitDir: unitDir, clock: c}
}

type launchd struct {
	r       Runner
	uid     int
	unitDir string
	clock   Clock
}

// The measured exit statuses of launchctl (ADR-0008 §6.1).
const (
	lcNotRunning   = 3   // bootout: no such process (not loaded)
	lcIOError      = 5   // bootstrap: input/output error (already loaded)
	lcNoService    = 113 // print, kickstart: could not find service
	lcNoGUIDomain  = 125 // print gui/<uid>: domain does not support specified action
	stopTimeout    = 20 * time.Second
	stopPoll       = 100 * time.Millisecond
	launchdPATH    = "/usr/bin:/bin:/usr/sbin:/sbin"
	launchctlPath  = "/bin/launchctl"
	plutilPath     = "/usr/bin/plutil"
	idPath         = "/usr/bin/id"
	listHeader     = "PID\tStatus\tLabel"
	launchdRunning = "running"
)

// stopTimeout: launchd sends SIGTERM, then SIGKILL after the job's
// ExitTimeOut (5 s by default, which neither plist changes); the poll
// waits that out with a margin.

var labelRE = regexp.MustCompile(`^gg\.lem\.[a-z]+$`)

func (l *launchd) label(unit string) (string, error) {
	lb, ok := strings.CutSuffix(unit, ".plist")
	if !ok || !labelRE.MatchString(lb) {
		return "", fmt.Errorf("launchd: %q is not a Lem LaunchAgent", unit)
	}
	return lb, nil
}

func (l *launchd) domain() string { return "gui/" + strconv.Itoa(l.uid) }

func (l *launchd) target(label string) string { return l.domain() + "/" + label }

// launchctl runs launchctl and returns its exit status; err only if it
// could not run.
func (l *launchd) launchctl(ctx context.Context, args ...string) (stdout, stderr []byte, code int, err error) {
	argv := append([]string{launchctlPath}, args...)
	out, errOut, code, err := l.r.Run(ctx, argv)
	if err != nil {
		return nil, nil, -1, fmt.Errorf("%s: %w", launchctlPath, err)
	}
	return out, errOut, code, nil
}

func lcErr(args []string, code int, errOut []byte) error {
	msg := strings.TrimSpace(string(errOut))
	if len(msg) > 400 {
		msg = msg[:400] + "..."
	}
	return fmt.Errorf("launchctl %s exited %d: %s", strings.Join(args, " "), code, sanitize(msg))
}

// IsSystemRunning is "running" when the gui/<uid> domain exists (the user
// is logged in to the GUI, whatever session this runs in), else
// "offline". The output is discarded: it is not API.
func (l *launchd) IsSystemRunning(ctx context.Context) (string, error) {
	_, _, code, err := l.launchctl(ctx, "print", l.domain())
	if err != nil {
		return "", err
	}
	if code == 0 {
		return launchdRunning, nil
	}
	return "offline", nil
}

// Environment is what a LaunchAgent sees of HOME and the XDG variables:
// HOME from the account (id -P, as the engine reads it), each XDG_* from
// `launchctl getenv` (launchd sets none by default), and launchd's PATH.
func (l *launchd) Environment(ctx context.Context) (map[string]string, error) {
	out, errOut, code, err := l.r.Run(ctx, []string{idPath, "-P", strconv.Itoa(l.uid)})
	if err != nil {
		return nil, fmt.Errorf("%s: %w", idPath, err)
	}
	if code != 0 {
		return nil, fmt.Errorf("id -P %d exited %d: %s", l.uid, code, sanitize(strings.TrimSpace(string(errOut))))
	}
	home, err := masterPasswdHome(out, l.uid)
	if err != nil {
		return nil, err
	}
	env := map[string]string{"HOME": home, "PATH": launchdPATH}
	for _, k := range []string{"XDG_CONFIG_HOME", "XDG_STATE_HOME", "XDG_DATA_HOME", "XDG_CACHE_HOME", "XDG_RUNTIME_DIR", "PATH"} {
		out, _, code, err := l.launchctl(ctx, "getenv", k)
		if err != nil {
			return nil, err
		}
		if v := strings.TrimRight(string(out), "\n"); code == 0 && v != "" {
			env[k] = v
		}
	}
	return env, nil
}

// masterPasswdHome is the home of `id -P <uid>`'s single line, a
// master.passwd entry of ten fields: name, password, uid, gid, class,
// change, expire, gecos, home, shell.
func masterPasswdHome(b []byte, uid int) (string, error) {
	line := strings.TrimRight(string(b), "\n")
	f := strings.Split(line, ":")
	if strings.Contains(line, "\n") || len(f) != 10 || f[2] != strconv.Itoa(uid) || !filepath.IsAbs(f[8]) {
		return "", fmt.Errorf("id -P %d printed no master.passwd line for this user: %q", uid, sanitize(line))
	}
	return filepath.Clean(f[8]), nil
}

func (l *launchd) DaemonReload(context.Context) error { return nil }

// loaded is the exit status of `launchctl print gui/<uid>/<label>`: 0
// loaded, 113 not; anything else is an error.
func (l *launchd) loaded(ctx context.Context, label string) (bool, error) {
	_, errOut, code, err := l.launchctl(ctx, "print", l.target(label))
	switch {
	case err != nil:
		return false, err
	case code == 0:
		return true, nil
	case code == lcNoService:
		return false, nil
	}
	return false, lcErr([]string{"print", l.target(label)}, code, errOut)
}

func (l *launchd) bootstrap(ctx context.Context, label, unit string) error {
	args := []string{"bootstrap", l.domain(), filepath.Join(l.unitDir, unit)}
	_, errOut, code, err := l.launchctl(ctx, args...)
	if err != nil {
		return err
	}
	if code != 0 {
		err := lcErr(args, code, errOut)
		if code == lcIOError {
			err = fmt.Errorf("%w (exit 5: %s is loaded, or not gone yet)", err, label)
		}
		if l.disabled(ctx, label) {
			err = fmt.Errorf("%w; %s is turned off for this user (System Settings > General > Login Items, or launchctl disable): turn it on there, or run launchctl enable %s, then run lem install again", err, label, l.target(label))
		}
		return err
	}
	return nil
}

// disabled reports whether `launchctl print-disabled gui/<uid>` lists the
// label as disabled (review macos-phase2-1, N4): an engine turned off in
// Login Items is not bootstrapped, and the failure should say why. Read
// only, and only to word an error: an unreadable or unknown answer is "not
// disabled". The output is not API; the lines read are
// `"<label>" => disabled` (macOS 13 and later) or `=> true` (before).
func (l *launchd) disabled(ctx context.Context, label string) bool {
	out, _, code, err := l.launchctl(ctx, "print-disabled", l.domain())
	if err != nil || code != 0 {
		return false
	}
	for _, ln := range strings.Split(string(out), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(ln), "=>")
		if ok && strings.TrimSpace(k) == `"`+label+`"` {
			v = strings.TrimSpace(v)
			return v == "disabled" || v == "true"
		}
	}
	return false
}

// EnableNow bootstraps the job unless it is loaded; a loaded job is left
// alone (bootstrapping it again fails, and restarting gg.lem.tmux would end
// every terminal). Presence of the plist is "enabled": launchctl enable
// and disable write launchd's override database outside HOME and are not
// used.
func (l *launchd) EnableNow(ctx context.Context, u string) error {
	label, err := l.label(u)
	if err != nil {
		return err
	}
	on, err := l.loaded(ctx, label)
	if err != nil || on {
		return err
	}
	return l.bootstrap(ctx, label, u)
}

// DisableNow stops the job and waits until it is gone; the caller removes
// the plist.
func (l *launchd) DisableNow(ctx context.Context, u string) error { return l.Stop(ctx, u) }

// Start bootstraps a job that is not loaded, or kickstarts a loaded one.
func (l *launchd) Start(ctx context.Context, u string) error {
	label, err := l.label(u)
	if err != nil {
		return err
	}
	on, err := l.loaded(ctx, label)
	if err != nil {
		return err
	}
	if !on {
		return l.bootstrap(ctx, label, u)
	}
	args := []string{"kickstart", l.target(label)}
	_, errOut, code, err := l.launchctl(ctx, args...)
	if err != nil {
		return err
	}
	if code != 0 {
		return lcErr(args, code, errOut)
	}
	return nil
}

// Stop boots the job out and polls until launchd no longer has it: bootout
// returns at once, while the process may run on until its ExitTimeOut.
func (l *launchd) Stop(ctx context.Context, u string) error {
	label, err := l.label(u)
	if err != nil {
		return err
	}
	args := []string{"bootout", l.target(label)}
	_, errOut, code, err := l.launchctl(ctx, args...)
	switch {
	case err != nil:
		return err
	case code == lcNotRunning:
		return nil // not loaded
	case code != 0:
		return lcErr(args, code, errOut)
	}
	deadline := l.clock.Now().Add(stopTimeout)
	for {
		on, err := l.loaded(ctx, label)
		if err != nil {
			return err
		}
		if !on {
			return nil
		}
		if !l.clock.Now().Before(deadline) {
			return fmt.Errorf("launchd: %s is still loaded %s after bootout", label, stopTimeout)
		}
		if err := l.clock.Sleep(ctx, stopPoll); err != nil {
			return err
		}
	}
}

// Restart is Stop, then bootstrap: it always re-reads the plist (an
// update changes the engine's), which kickstart -k would not.
func (l *launchd) Restart(ctx context.Context, u string) error {
	label, err := l.label(u)
	if err != nil {
		return err
	}
	if err := l.Stop(ctx, u); err != nil {
		return err
	}
	return l.bootstrap(ctx, label, u)
}

// ResetFailed does nothing: launchd never gives up on a job.
func (l *launchd) ResetFailed(context.Context, string) error { return nil }

// Show reads the job's row of `launchctl list` (PID, last exit status,
// label). A PID is "active"; no PID with last status 0 is "inactive" (an
// exit 0 is not respawned); no PID otherwise is "activating" (throttled
// before a respawn, or exited); no row is "inactive" and not loaded.
func (l *launchd) Show(ctx context.Context, u string) (UnitStatus, error) {
	label, err := l.label(u)
	if err != nil {
		return UnitStatus{}, err
	}
	out, errOut, code, err := l.launchctl(ctx, "list")
	if err != nil {
		return UnitStatus{}, err
	}
	if code != 0 {
		return UnitStatus{}, lcErr([]string{"list"}, code, errOut)
	}
	return parseLaunchctlList(out, label)
}

var errListFormat = errors.New("launchctl list printed something other than its table")

// parseLaunchctlList finds label's row in the table form of `launchctl
// list`: the header "PID\tStatus\tLabel", then rows of a PID or "-", a
// signed exit status (negative: the signal), and the label. Anything else
// fails closed (the format is not API).
func parseLaunchctlList(b []byte, label string) (UnitStatus, error) {
	lines := strings.Split(strings.TrimRight(string(b), "\n"), "\n")
	if len(lines) == 0 || lines[0] != listHeader {
		return UnitStatus{}, fmt.Errorf("%w: header %q", errListFormat, sanitize(lines[0]))
	}
	st := UnitStatus{LoadState: "not-found", ActiveState: "inactive", UnitFileState: "disabled"}
	found := false
	for _, ln := range lines[1:] {
		f := strings.Split(ln, "\t")
		if len(f) != 3 {
			return UnitStatus{}, fmt.Errorf("%w: row %q", errListFormat, sanitize(ln))
		}
		pid := 0
		if f[0] != "-" {
			n, err := strconv.Atoi(f[0])
			if err != nil || n <= 0 {
				return UnitStatus{}, fmt.Errorf("%w: PID %q", errListFormat, sanitize(f[0]))
			}
			pid = n
		}
		status, err := strconv.Atoi(f[1])
		if err != nil {
			return UnitStatus{}, fmt.Errorf("%w: status %q", errListFormat, sanitize(f[1]))
		}
		if f[2] != label {
			continue
		}
		if found {
			return UnitStatus{}, fmt.Errorf("%w: %s listed twice", errListFormat, label)
		}
		found = true
		st = UnitStatus{LoadState: "loaded", UnitFileState: "enabled", MainPID: pid}
		switch {
		case pid > 0:
			st.ActiveState = "active"
		case status == 0:
			st.ActiveState = "inactive"
		default:
			st.ActiveState = "activating"
		}
		if status < 0 {
			st.ExecMainCode, st.ExecMainStatus = 2, -status // killed by a signal (CLD_KILLED)
		} else {
			st.ExecMainCode, st.ExecMainStatus = 1, status // exited (CLD_EXITED)
		}
	}
	return st, nil
}

// Verify runs plutil -lint on the rendered plists; runtimeDir is unused
// (there is no launchd verifier with a runtime directory). The Go check of
// each plist (checkPlist) runs after it.
func (l *launchd) Verify(ctx context.Context, _ string, paths []string) error {
	argv := append([]string{plutilPath, "-lint"}, paths...)
	_, errOut, code, err := l.r.Run(ctx, argv)
	if err != nil {
		return fmt.Errorf("%s: %w", plutilPath, err)
	}
	if code != 0 {
		return fmt.Errorf("plutil -lint exited %d: %s", code, sanitize(strings.TrimSpace(string(errOut))))
	}
	return nil
}

// Linger is false: macOS has no per-user linger (ADR-0008 §6.3).
func (l *launchd) Linger(context.Context) (bool, error) { return false, nil }

func (l *launchd) SetLinger(context.Context, bool) error {
	return fmt.Errorf("launchd: linger: %w (Lem runs while you are logged in, ADR-0008 §6.3)", ErrNotOnMacOS)
}

// errNoTransient: launchd has no transient job. The re-run outside the
// terminal server is a process of its own session (setsid) with its output
// in a log file (ADR-0008 §6.1), which cmd/lem's darwin supervisor starts:
// nothing below main executes a command.
var errNoTransient = errors.New("launchd: no transient jobs; the detached re-run is cmd/lem's")

func (l *launchd) RunTransient(context.Context, string, []string) error { return errNoTransient }
