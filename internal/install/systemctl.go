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
	"bufio"
	"bytes"
	"context"
	"fmt"
	"os"
	"strconv"
	"strings"
	"time"

	"golang.org/x/sys/unix"
)

// NewSystemd is the Systemd interface over the real commands, run by r.
// uid names this user to loginctl. Its parsing is tested against canned
// output; the commands themselves run only in the installer harness.
func NewSystemd(r Runner, uid int) Systemd {
	return &cliSystemd{r: r, uid: uid, clocks: realClocks}
}

type cliSystemd struct {
	r   Runner
	uid int
	// clocks returns the wall clock and CLOCK_MONOTONIC together, to turn
	// systemd's monotonic timestamps into wall-clock times.
	clocks func() (time.Time, time.Duration)
}

func realClocks() (time.Time, time.Duration) {
	var ts unix.Timespec
	_ = unix.ClockGettime(unix.CLOCK_MONOTONIC, &ts)
	return time.Now(), time.Duration(ts.Nano())
}

// run runs argv and fails on a non-zero exit status.
func (c *cliSystemd) run(ctx context.Context, argv ...string) ([]byte, error) {
	out, errOut, code, err := c.r.Run(ctx, argv)
	if err != nil {
		return nil, fmt.Errorf("%s: %w", argv[0], err)
	}
	if code != 0 {
		msg := strings.TrimSpace(string(errOut))
		if len(msg) > 400 {
			msg = msg[:400] + "..."
		}
		return out, fmt.Errorf("%s exited %d: %s", strings.Join(argv, " "), code, sanitize(msg))
	}
	return out, nil
}

// sanitize drops control characters from command output put into errors.
func sanitize(s string) string {
	return strings.Map(func(r rune) rune {
		if r < 0x20 && r != '\n' || r == 0x7f {
			return -1
		}
		return r
	}, s)
}

func (c *cliSystemd) IsSystemRunning(ctx context.Context) (string, error) {
	out, _, _, err := c.r.Run(ctx, []string{"systemctl", "--user", "is-system-running"})
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(out)), nil // the state, whatever the exit status
}

func (c *cliSystemd) Environment(ctx context.Context) (map[string]string, error) {
	out, err := c.run(ctx, "systemctl", "--user", "show-environment")
	if err != nil {
		return nil, err
	}
	return parseEnvironment(out), nil
}

// parseEnvironment reads show-environment's NAME=value lines, including
// values systemd quotes as $'...'.
func parseEnvironment(b []byte) map[string]string {
	env := map[string]string{}
	sc := bufio.NewScanner(bytes.NewReader(b))
	sc.Buffer(make([]byte, 64<<10), 1<<20)
	for sc.Scan() {
		k, v, ok := strings.Cut(sc.Text(), "=")
		if !ok || k == "" {
			continue
		}
		if strings.HasPrefix(v, "$'") && strings.HasSuffix(v, "'") && len(v) >= 3 {
			v = unquoteANSIC(v[2 : len(v)-1])
		}
		env[k] = v
	}
	return env
}

func unquoteANSIC(s string) string {
	var b strings.Builder
	for i := 0; i < len(s); i++ {
		if s[i] != '\\' || i+1 == len(s) {
			b.WriteByte(s[i])
			continue
		}
		i++
		switch s[i] {
		case 'n':
			b.WriteByte('\n')
		case 't':
			b.WriteByte('\t')
		case 'x':
			if i+2 < len(s) {
				if n, err := strconv.ParseUint(s[i+1:i+3], 16, 8); err == nil {
					b.WriteByte(byte(n))
					i += 2
					continue
				}
			}
			b.WriteString(`\x`)
		default:
			b.WriteByte(s[i])
		}
	}
	return b.String()
}

func (c *cliSystemd) systemctl(ctx context.Context, args ...string) error {
	_, err := c.run(ctx, append([]string{"systemctl", "--user"}, args...)...)
	return err
}

func (c *cliSystemd) DaemonReload(ctx context.Context) error {
	return c.systemctl(ctx, "daemon-reload")
}

func (c *cliSystemd) EnableNow(ctx context.Context, u string) error {
	return c.systemctl(ctx, "enable", "--now", u)
}

func (c *cliSystemd) DisableNow(ctx context.Context, u string) error {
	return c.systemctl(ctx, "disable", "--now", u)
}

func (c *cliSystemd) Start(ctx context.Context, u string) error {
	return c.systemctl(ctx, "start", u)
}

func (c *cliSystemd) Stop(ctx context.Context, u string) error {
	return c.systemctl(ctx, "stop", u)
}

func (c *cliSystemd) Restart(ctx context.Context, u string) error {
	return c.systemctl(ctx, "restart", u)
}

func (c *cliSystemd) ResetFailed(ctx context.Context, u string) error {
	return c.systemctl(ctx, "reset-failed", u)
}

var showProps = "LoadState,ActiveState,UnitFileState,MainPID,NRestarts,ExecMainStartTimestampMonotonic,ExecMainCode,ExecMainStatus"

func (c *cliSystemd) Show(ctx context.Context, u string) (UnitStatus, error) {
	out, err := c.run(ctx, "systemctl", "--user", "show", u, "--property="+showProps)
	if err != nil {
		return UnitStatus{}, err
	}
	return parseShow(out, c.clocks)
}

func parseShow(b []byte, clocks func() (time.Time, time.Duration)) (UnitStatus, error) {
	var u UnitStatus
	num := func(v string) int {
		n, _ := strconv.Atoi(v)
		return n
	}
	for _, l := range strings.Split(string(b), "\n") {
		k, v, ok := strings.Cut(strings.TrimSpace(l), "=")
		if !ok {
			continue
		}
		switch k {
		case "LoadState":
			u.LoadState = v
		case "ActiveState":
			u.ActiveState = v
		case "UnitFileState":
			u.UnitFileState = v
		case "MainPID":
			u.MainPID = num(v)
		case "NRestarts":
			u.NRestarts = num(v)
		case "ExecMainCode":
			u.ExecMainCode = num(v)
		case "ExecMainStatus":
			u.ExecMainStatus = num(v)
		case "ExecMainStartTimestampMonotonic":
			us, err := strconv.ParseInt(v, 10, 64)
			if err == nil && us > 0 {
				wall, mono := clocks()
				u.ExecMainStart = wall.Add(time.Duration(us)*time.Microsecond - mono)
			}
		}
	}
	if u.ActiveState == "" {
		return u, fmt.Errorf("systemctl --user show printed no ActiveState")
	}
	return u, nil
}

func (c *cliSystemd) Verify(ctx context.Context, paths []string) error {
	_, err := c.run(ctx, append([]string{"systemd-analyze", "--user", "verify"}, paths...)...)
	return err
}

func (c *cliSystemd) Linger(ctx context.Context) (bool, error) {
	out, err := c.run(ctx, "loginctl", "show-user", strconv.Itoa(c.uid), "--property=Linger", "--value")
	if err != nil {
		return false, err
	}
	return strings.TrimSpace(string(out)) == "yes", nil
}

func (c *cliSystemd) SetLinger(ctx context.Context, on bool) error {
	cmd := "disable-linger"
	if on {
		cmd = "enable-linger"
	}
	_, err := c.run(ctx, "loginctl", cmd)
	return err
}

func (c *cliSystemd) RunTransient(ctx context.Context, unit string, argv []string) error {
	_, err := c.run(ctx, append([]string{"systemd-run", "--user", "--collect", "--quiet", "--unit=" + unit, "--"}, argv...)...)
	return err
}

// ProcHost is Host over the real /proc and /etc/os-release.
type ProcHost struct{}

func (ProcHost) Mountinfo() ([]byte, error) {
	return os.ReadFile("/proc/self/mountinfo")
}

func (ProcHost) SelfCgroup() ([]byte, error) {
	return os.ReadFile("/proc/self/cgroup")
}

func (ProcHost) Exe(pid int) (string, error) {
	return os.Readlink(fmt.Sprintf("/proc/%d/exe", pid))
}

func (ProcHost) OSRelease() ([]byte, error) {
	b, err := os.ReadFile("/etc/os-release")
	if err != nil {
		return os.ReadFile("/usr/lib/os-release")
	}
	return b, nil
}
