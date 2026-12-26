// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"context"
	"fmt"
	"os"
	"path/filepath"
	"strconv"
	"time"
)

const (
	defaultName   = LaunchdLabel
	launchctlPath = "/bin/launchctl"
	// launchctl's exit status for the bootstrap of a job that is loaded, or not yet gone.
	lcLoaded = 5
)

// A launchd job of the user's own login domain, the domain the engine's job is in: launchd
// starts it, so it is in no process group or job of the engine's and stays when the engine's
// job is restarted or booted out. launchd has no job without a description on disk; the file
// is the holder directory's, and nothing loads it at login.
func (s *Starter) start(ctx context.Context) error {
	domain := "gui/" + strconv.Itoa(os.Getuid())
	target := domain + "/" + s.name()
	out, code, err := s.run(ctx, launchctlPath, "list")
	if err != nil {
		return err
	}
	if code != 0 {
		return fmt.Errorf("launchctl list: exit %d: %s", code, bytes.TrimSpace(out))
	}
	if loaded, running := launchdRow(out, s.name()); running {
		return errStarting
	} else if loaded {
		// Loaded and not running: a holder that ended. Its description may name a binary
		// that an update has since replaced, so the job is taken out and loaded again.
		if _, _, err := s.run(ctx, launchctlPath, "bootout", target); err != nil {
			return err
		}
	}
	dir := filepath.Dir(s.Socket)
	if err := os.Mkdir(dir, 0o700); err != nil && !os.IsExist(err) {
		return err
	}
	if err := checkDir(s.Socket, os.Geteuid()); err != nil {
		return err
	}
	plist := filepath.Join(dir, s.name()+".plist")
	tmp := plist + ".new"
	if err := os.WriteFile(tmp, launchdPlist(s.name(), s.command(), s.LogFile), 0o600); err != nil {
		return err
	}
	if err := os.Rename(tmp, plist); err != nil {
		return err
	}
	// bootout returns before the job is gone; until then bootstrap answers that it is loaded.
	deadline := time.Now().Add(10 * time.Second)
	for {
		out, code, err = s.run(ctx, launchctlPath, "bootstrap", domain, plist)
		if err != nil {
			return err
		}
		if code == 0 {
			return nil
		}
		if code != lcLoaded || time.Now().After(deadline) || ctx.Err() != nil {
			return fmt.Errorf("launchctl bootstrap %s: exit %d: %s", domain, code, bytes.TrimSpace(out))
		}
		time.Sleep(200 * time.Millisecond)
	}
}

func (s *Starter) checkPlatform() error { return nil }

// bootout returns before the job is gone, and a holder that still ends its shells keeps the next
// from its lock.
func (s *Starter) stop(ctx context.Context) error {
	out, code, err := s.run(ctx, launchctlPath, "bootout", "gui/"+strconv.Itoa(os.Getuid())+"/"+s.name())
	if err != nil {
		return err
	}
	bootout := fmt.Errorf("launchctl bootout: exit %d: %s", code, bytes.TrimSpace(out))
	deadline := time.Now().Add(10 * time.Second)
	for {
		out, code, err := s.run(ctx, launchctlPath, "list")
		if err != nil {
			return err
		}
		if loaded, _ := launchdRow(out, s.name()); code == 0 && !loaded {
			return nil
		}
		if time.Now().After(deadline) || ctx.Err() != nil {
			return fmt.Errorf("the job is still loaded after %w", bootout)
		}
		time.Sleep(200 * time.Millisecond)
	}
}
