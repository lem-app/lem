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

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/host"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/install"
)

// runEngine is `lem engine run`. The start-up order is fixed (ADR-0004 §8,
// §11; the resources package doc): the state directory is checked (T36),
// the identity is loaded, state.json is opened, the resource side is built
// (restart reconciliation runs here), and only then is the permit
// verifier made, over state.json as its policy state, the resource side's
// ResourceExists and its Replay hook, and the control channel run.
func runEngine(stderr io.Writer) int {
	// On darwin, the engine's own log file first (ADR-0008 §6.2); elsewhere
	// nothing.
	defer startEngineLog(stderr)()
	logger := log.New(stderr, "lem: ", log.LstdFlags)
	// pion's turns: client trusts the system pool only: the private CA
	// joins it before anything loads it (ADR-0006 §3.6).
	what, err := tlstrust.ExportToSystemPool()
	if err != nil {
		say(logger, "%s: %v", tlstrust.CAFileEnv, err)
		return 1
	}
	logger.Printf("tls: system pool for relay clients: %s", what)
	path, err := devstate.DefaultPath()
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	// T36: refuse root and a directory that is not ours, and fix its mode,
	// before anything in it is read.
	if err := state.CheckDir(path, os.Geteuid()); err != nil {
		say(logger, "%v", err)
		return 1
	}
	dir, err := devstate.Open(path)
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	// A machine its owner removed stays stopped: a supervisor restarting
	// it must not authenticate into 4010 again (RestartPreventExitStatus=3).
	if revoked, err := dir.Revoked(); err != nil {
		say(logger, "%v", err)
		return 1
	} else if revoked {
		say(logger, "%v (state directory %s)", host.ErrRevoked, dir.Path())
		return exitRevoked
	}
	key, err := dir.LoadKey()
	if err != nil {
		say(logger, "identity.key: %v", err)
		return 1
	}
	enr, err := dir.LoadEnrollment()
	if errors.Is(err, devstate.ErrNotExist) {
		say(logger, "this machine is not enrolled: run lem enroll first")
		return 1
	}
	if errors.Is(err, devstate.ErrNewerSchema) {
		// ADR-0005 §8.3: nothing was written; status 4 is in the unit's
		// RestartPreventExitStatus, so this does not crash-loop.
		say(logger, "%v", err)
		return exitNewerState
	}
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	// Enrolled, so key material is present: a missing or corrupt
	// state.json is state loss (ADR-0004 §8).
	store, opened, err := state.Open(path, true, time.Now())
	if err != nil {
		say(logger, "state: %v", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// The resource side needs CP time (operation grants expire in it),
	// which the verifier keeps; the verifier needs the resource side.
	var engine atomic.Pointer[host.Engine]
	journal := state.OpenJournal(path)
	defer journal.Close()
	m, err := resources.New(ctx, resources.Config{
		MachineID: enr.MachineID,
		Owner:     enr.Principal(),
		CPNow: func() (time.Time, bool) {
			if a := engine.Load(); a != nil {
				return a.CPNow()
			}
			return time.Time{}, false
		},
		AppSharing: func() bool {
			if a := engine.Load(); a != nil {
				return a.AppSharing()
			}
			return false
		},
		Store: store, Opened: opened, Journal: journal,
		EngineUID: uint32(os.Getuid()),
		TmuxBin:   os.Getenv("LEM_TMUX_BIN"), // "" means the tmux on PATH
	})
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	defer m.Close()
	a, err := host.New(host.Config{
		Dir: dir, Key: key, Enrollment: enr,
		Policy:        store,
		Resources:     host.FromManager(m),
		EngineVersion: "lem-" + version,
		Logger:        logger,
	})
	if err != nil {
		say(logger, "%v", err)
		if errors.Is(err, host.ErrRevoked) {
			return exitRevoked
		}
		return 1
	}
	engine.Store(a)
	go m.Run(ctx)
	say(logger, "machine %s, control plane %s", enr.MachineID, enr.CPOrigin)
	if err := a.Run(ctx); err != nil {
		say(logger, "%v", err)
		if errors.Is(err, host.ErrRevoked) {
			return exitRevoked
		}
		return 1
	}
	return 0
}

// exitRevoked is lem engine run's status when the machine was removed by
// its owner, so a supervisor can be told not to restart it.
const exitRevoked = 3

// stopRevokedJob runs after lem engine run decided on exit status 3
// (owner's checks 2026-12-01, F9; ADR-0008 §12 Q4). launchd has no
// RestartPreventExitStatus: KeepAlive respawned a revoked engine every 30 s,
// each run logging, without end. Started by launchd as gg.lem.engine (its
// XPC_SERVICE_NAME), the engine boots its own job out (selfBootout), after
// recording in Lib that it stopped itself, so that lem enroll, install and
// update start it again while a job the user turned off in Login Items
// stays off (install.StoppedItself). It does so only with the revoked
// record on disk: without it the health check could not tell a revocation
// from a crash, and launchd's respawning is the safe default. Run by hand,
// or under systemd (selfBootout nil, RestartPreventExitStatus=3), it does
// nothing.
func stopRevokedJob(stderr io.Writer) {
	if selfBootout == nil || os.Getenv("XPC_SERVICE_NAME") != install.EngineLabel {
		return
	}
	keep := func(why string, err error) {
		sayTo(stderr, "lem: %s is not booted out, launchd keeps restarting it: %s: %v\n", install.EngineLabel, why, err)
	}
	dir, err := openState()
	if err != nil {
		keep("the state directory", err)
		return
	}
	if revoked, err := dir.Revoked(); err != nil || !revoked {
		keep("no revoked record on disk", err)
		return
	}
	l := layoutFrom(environment())
	if err := install.MarkStoppedItself(l); err != nil {
		keep("recording that it stopped itself", err)
		return
	}
	if err := selfBootout(install.EngineLabel, stderr); err != nil {
		_ = install.ClearStoppedItself(l) // still loaded
		keep("bootout", err)
	}
}

// exitNewerState is lem engine run's status when a newer engine wrote
// enrollment.json (ADR-0005 §8.3); the unit does not restart it.
const exitNewerState = 4

func runStatus(stdout, stderr io.Writer) int {
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%v\n", err)
		return 1
	}
	// The installation, read only (ADR-0005 §6.7: status only reports an
	// interrupted update, it never runs the pending health check).
	pid := 0
	if st, err := dir.LoadStatus(); err == nil {
		pid = st.PID
	}
	layout := layoutFrom(environment())
	for _, l := range install.Report(layout, newHost(), pid) {
		sayTo(stdout, "%s\n", l)
	}
	for _, l := range platformStatus(layout) {
		sayTo(stdout, "%s\n", l)
	}
	enr, err := dir.LoadEnrollment()
	if errors.Is(err, devstate.ErrNotExist) {
		fmt.Fprintln(stdout, "enrollment: not enrolled (run lem enroll)")
		return 1
	}
	if errors.Is(err, devstate.ErrNewerSchema) {
		sayTo(stdout, "enrollment: %v\n", err)
		return 1
	}
	if err != nil {
		sayTo(stderr, "enrollment: %v\n", err)
		return 1
	}
	sayTo(stdout, "enrollment: enrolled\n  machine:        %s\n  control plane:  %s\n  owner:          %s (tenant %s)\n  key version:    %d\n",
		enr.MachineID, enr.CPOrigin, enr.Owner.Sub, enr.Owner.Ten, enr.KeyVersion)
	if key, err := dir.LoadKey(); err != nil {
		sayTo(stdout, "  key:            unusable: %v\n", err)
	} else {
		sayTo(stdout, "  key:            %s\n", key.Fingerprint())
	}
	if revoked, _ := dir.Revoked(); revoked {
		sayTo(stdout, "  REMOVED by its owner: %v\n", host.ErrRevoked)
	}
	st, err := dir.LoadStatus()
	switch {
	case errors.Is(err, devstate.ErrNotExist):
		fmt.Fprintln(stdout, "engine: never run")
		return 0
	case err != nil:
		sayTo(stderr, "status: %v\n", err)
		return 1
	}
	control := st.Control
	running := alive(st.PID)
	if control != devstate.ControlStopped && control != devstate.ControlRevoked && !running {
		control = "not running (last state " + st.Control + ")"
	}
	// status.json keeps the last engine's PID after it is gone (unloaded,
	// stopped, revoked): say so rather than show it as the engine (F10).
	engineLine := fmt.Sprintf("pid %d", st.PID)
	if !running {
		engineLine = fmt.Sprintf("not running (pid %d was the last run's)", st.PID)
	}
	sayTo(stdout, "engine: %s\n  control channel: %s\n  connections:     %d\n", engineLine, control, st.Connections)
	if st.LastError != "" {
		sayTo(stdout, "  last error:      %s\n", st.LastError)
	}
	return 0
}

// alive reports whether a process with this PID exists.
func alive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}
