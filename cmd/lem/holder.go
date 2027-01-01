// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/display"
	"github.com/lem-app/lem/internal/engine/resources/ptyholder"
	"github.com/lem-app/lem/internal/install"
)

// What the engine last knew of the terminal holder, for lem status: display only, written by
// the engine and read leniently. Nothing a terminal showed is in it.
const holderStatusFile = "holder.json"

type holderStatus struct {
	// The engine that wrote it: another engine's word is not this one's.
	PID      int    `json:"pid"`
	Phase    string `json:"phase"`
	Holder   int    `json:"holder_pid,omitempty"`
	Protocol int    `json:"protocol,omitempty"`
	Error    string `json:"error,omitempty"`
	Starts   int    `json:"starts"`
	Since    int64  `json:"since"` // Unix ms, wall clock, display only
	// What this engine would use that the holder answering does not offer: an older one that
	// an update left running. lem update reads it to say the holder wants a restart.
	Lacks []string `json:"lacks,omitempty"`
}

var executable = os.Executable

// Runs the service manager's commands for the holder's start; nil runs them for real. A test
// binary never does: no test may reach the user manager of whoever runs it.
var holderRun func(ctx context.Context, argv []string) ([]byte, int, error)

// The holder is started when the engine starts, not when the first terminal is asked for:
// the engine can then say whether terminals will work before anyone needs one, and a start
// that fails is in the log and in lem status while the person who installed is still there.
// It is a service of its own, so the engine's end, restart or update leaves it and its shells
// running; only the owner's word stops it (terminals.restart).
func newHolderSupervisor(logger *log.Logger, dir *devstate.Dir, l install.Layout, extraArgs []string) *ptyholder.Supervisor {
	// Without its own path the engine can start no holder, and says so in its state like any
	// other start that fails: everything that needs no terminal goes on.
	self, err := executable()
	if err != nil {
		say(logger, "terminal holder: this binary's path is not known, so no holder can be started: %v", err)
		self = ""
	}
	run := holderRun
	if run == nil && testing.Testing() {
		run = func(context.Context, []string) ([]byte, int, error) { return nil, -1, errTestBinary }
	}
	st := &ptyholder.Starter{
		Self: self, Args: append([]string{holderCommand}, extraArgs...),
		Socket: l.HolderSock(), LogFile: l.HolderLog(), Run: run,
	}
	return ptyholder.NewSupervisor(ptyholder.SupervisorConfig{
		Starter: st,
		Logf:    func(format string, args ...any) { say(logger, format, args...) },
		OnState: func(s ptyholder.State) {
			hs := holderStatus{
				PID: os.Getpid(), Phase: string(s.Phase), Holder: s.Info.PID, Protocol: s.Info.V,
				Error: display.Line(s.Err), Starts: s.Starts, Since: s.Since.UnixMilli(),
			}
			if s.Phase == ptyholder.PhaseAnswers {
				hs.Lacks = s.Info.Lacks()
			}
			b, err := json.Marshal(hs)
			if err == nil {
				err = dir.WriteFile(holderStatusFile, b)
			}
			if err != nil {
				say(logger, "terminal holder: status: %v", err)
			}
		},
	})
}

// Whether pid is the engine that wrote the state directory's status: the PID alone could by
// now be any process's, so it must also be the one the engine's own status names and be
// running this program.
func isEngine(dir *devstate.Dir, pid int) bool {
	st, err := dir.LoadStatus()
	if err != nil || pid <= 0 || st.PID != pid || !alive(pid) {
		return false
	}
	exe, err := newHost().Exe(pid)
	self, serr := executable()
	// A binary that an update has since removed is still named, with a mark after the name.
	return err == nil && serr == nil && strings.HasPrefix(filepath.Base(exe), filepath.Base(self))
}

// noRuntimeDir says why this shell cannot look for a socket, which may well be there.
func noRuntimeDir(what string) string {
	return "XDG_RUNTIME_DIR is not set here, and " + what + " is under it"
}

// What lem status says of the holder: whether one answers now, asked of the socket itself, and
// when none does, what the running engine last made of it and what the person can do.
func holderReport(dir *devstate.Dir, l install.Layout) []string {
	sock := l.HolderSock()
	if sock == "" {
		// The engine's own session may well have one: this shell cannot look where it is.
		return []string{"terminal holder: cannot tell from this shell: " + noRuntimeDir("the holder's socket")}
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Second)
	defer cancel()
	info, err := (&ptyholder.Client{Socket: sock}).Hello(ctx)
	var ve *ptyholder.VersionError
	switch {
	case err == nil:
		line := fmt.Sprintf("terminal holder: answers, pid %d", info.PID)
		if !info.Emulator {
			line += ", and has no terminal emulator: it makes no terminals"
		}
		if len(info.Lacks()) == 0 {
			return []string{line}
		}
		return []string{line, "  It is older than this version of Lem. Stopping it closes the terminals open on this machine, and Lem Engine then starts the new one by itself: " + l.HolderStopCommand()}
	case errors.As(err, &ve):
		return []string{
			fmt.Sprintf("terminal holder: from another version of Lem (it speaks protocol %d, this lem %d)", ve.Holder, ptyholder.Version),
			"  Its terminals keep running, and this version cannot show them or make new ones while it runs.",
			"  Lem never ends it by itself. Finish what runs in those terminals, then end it: " + l.HolderStopCommand(),
			"  Lem Engine starts this version's holder within a few seconds of that.",
		}
	}
	// A socket that is there and silent is a holder that runs and does not answer: stopped,
	// or too busy. Its terminals may well be alive, so it is not called gone.
	lines := []string{"terminal holder: not running"}
	if strings.Contains(err.Error(), "i/o timeout") || strings.Contains(err.Error(), "deadline exceeded") {
		lines = []string{"terminal holder: running, and it did not answer within a few seconds; Lem Engine keeps asking and never replaces it"}
	}
	b, rerr := dir.ReadFile(holderStatusFile, 16<<10)
	var hs holderStatus
	if rerr != nil || json.Unmarshal(b, &hs) != nil || !isEngine(dir, hs.PID) {
		return append(lines, "  Lem Engine starts it when the engine runs; the engine is not running, or has not tried yet.")
	}
	if hs.Phase == string(ptyholder.PhaseAnswers) {
		// The engine's word is older than this look.
		return append(lines, fmt.Sprintf("  Lem Engine last found it answering (pid %d) and looks again every few seconds.", hs.Holder))
	}
	if hs.Error != "" {
		lines = append(lines, "  Lem Engine's last look: "+hs.Error)
	}
	return append(lines, fmt.Sprintf("  Lem Engine asked for it %d time(s) and keeps trying, at most every five minutes; terminals cannot be made until it answers.", hs.Starts))
}
