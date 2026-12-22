// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"syscall"
	"time"
)

// What Claude Code calls its live sessions is in no event a plugin gets, so it is asked:
// `claude agents --json` is its documented list. It runs in a fifth of a second, needs no sign-in,
// starts no session, hook or service and, told to keep to essential traffic, opens no connection.

const maxNames = 1 << 20

// How long it may take. A test has it shorter.
var namesWithin = 10 * time.Second

var (
	errNoProgram = errors.New("no Claude Code whose version can be told")
	errNames     = errors.New("its list of sessions is not understood")
	errTooMuch   = errors.New("its list of sessions is too long")
)

// Names is what Claude Code calls each of its live sessions, by the session's id. Both are its
// output as it came: nothing in it is checked but that it is such a list. An error has nothing of
// the output in it.
func (s *Setup) Names(ctx context.Context) (map[string]string, error) {
	program := newest(s.Programs, os.Geteuid())
	if program == "" || !filepath.IsAbs(s.Home) {
		return nil, errNoProgram
	}
	ctx, cancel := context.WithTimeout(ctx, namesWithin)
	defer cancel()
	cmd := exec.CommandContext(ctx, program, "agents", "--json")
	// Nothing of the engine's own environment, and no folder whose settings Claude would read.
	cmd.Dir = "/"
	cmd.Env = []string{"HOME=" + s.Home, "PATH=/usr/bin:/bin", "CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC=1", "DISABLE_AUTOUPDATER=1"}
	// Only where it is another: named, even the usual one has Claude keep its state inside it.
	if s.ConfigDir != filepath.Join(s.Home, ".claude") {
		cmd.Env = append(cmd.Env, "CLAUDE_CONFIG_DIR="+s.ConfigDir)
	}
	out := &capped{}
	cmd.Stdout = out
	// A group of its own, so that what it may have started ends with it.
	cmd.SysProcAttr = &syscall.SysProcAttr{Setpgid: true}
	cmd.Cancel = func() error { return syscall.Kill(-cmd.Process.Pid, syscall.SIGKILL) }
	cmd.WaitDelay = time.Second
	err := cmd.Run()
	if out.over {
		return nil, errTooMuch
	}
	if ctx.Err() != nil {
		return nil, ctx.Err()
	}
	var exit *exec.ExitError
	if errors.As(err, &exit) {
		return nil, fmt.Errorf("it ended with code %d", exit.ExitCode())
	}
	if err != nil {
		return nil, errors.New("it could not be run")
	}
	var list []struct {
		ID   string `json:"sessionId"`
		Name string `json:"name"`
	}
	if json.Unmarshal(out.b.Bytes(), &list) != nil {
		return nil, errNames
	}
	names := map[string]string{}
	for _, l := range list {
		if l.ID != "" && l.Name != "" {
			names[l.ID] = l.Name
		}
	}
	return names, nil
}

type capped struct {
	b    bytes.Buffer
	over bool
}

func (c *capped) Write(p []byte) (int, error) {
	if c.over = c.over || c.b.Len()+len(p) > maxNames; c.over {
		return 0, errTooMuch
	}
	return c.b.Write(p)
}

// newest is the newest Claude Code of programs by its own path, "" for none. Only one whose
// version can be told is Claude Code for certain: anything else by that name, a script of the
// user's say, may do anything when it is run. Nor is one run that is neither
// user's nor root's, or that anyone may write.
func newest(programs []string, user int) string {
	best, version := "", minClaude
	for _, p := range programs {
		real, err := filepath.EvalSymlinks(p)
		if err != nil {
			continue
		}
		fi, err := os.Lstat(real)
		if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 || fi.Mode().Perm()&0o002 != 0 {
			continue
		}
		if st, ok := fi.Sys().(*syscall.Stat_t); !ok || st.Uid != 0 && int(st.Uid) != user {
			continue
		}
		if v := versionOf(real); v != "" && !less(v, version) {
			best, version = real, v
		}
	}
	return best
}
