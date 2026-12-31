// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/lem-app/lem/internal/engine/push"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/install"
)

var geteuid = os.Geteuid

// The start-up order matters: state directory checked, identity loaded, state.json
// opened, resource side built (restart reconciliation), and only then the permit verifier.
func runEngine(stderr io.Writer) int {
	defer startEngineLog(stderr)()
	log.SetOutput(withoutUnasked{log.Writer()})
	logger := log.New(stderr, "lem: ", log.LstdFlags)
	// pion's turns: client trusts only the system pool: the private CA must join it
	// before anything loads that pool.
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
	// Refuse root and a foreign directory, and fix its mode, before anything in it is read.
	if err := state.CheckDir(path, geteuid()); err != nil {
		say(logger, "%v", err)
		return 1
	}
	dir, err := devstate.Open(path)
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	// A removed machine stays stopped: a supervisor restarting it must not authenticate
	// into 4010 again (RestartPreventExitStatus=3).
	if revoked, err := dir.Revoked(); err != nil {
		say(logger, "%v", err)
		return 1
	} else if revoked {
		say(logger, "%v (state directory %s). %s", host.ErrRevoked, dir.Path(), reconnectHow(""))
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
		// Status 4 is in the unit's RestartPreventExitStatus, so this does not crash-loop.
		say(logger, "%v", err)
		return exitNewerState
	}
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	// Enrolled, so key material is present: a missing or corrupt state.json is state loss.
	store, opened, err := state.Open(path, true, time.Now())
	if err != nil {
		say(logger, "state: %v", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	// The resource side needs CP time, which the verifier keeps; the verifier needs the resource side.
	var engine atomic.Pointer[host.Engine]
	journal := state.OpenJournal(path)
	defer journal.Close()
	// The engine sends its owner's push notifications itself, to browsers the owner's page
	// gave it inside its own connection: the control plane has no part in it.
	pushes := push.Open(push.Options{Files: dir, Origin: enr.CPOrigin, Logf: logger.Printf})
	placeOpener(logger) // before the holder starts, whose shells are told of it
	m, closeResources, err := openResources(ctx, logger, dir, resources.Config{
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
		AgentView: func() bool {
			a := engine.Load()
			return a != nil && a.AgentView()
		},
		Attention: pushes.Attention,
		Push:      pushes,
		Store:     store, Opened: opened, Journal: journal,
		EngineUID:     uint32(os.Getuid()),
		EngineVersion: runningVersion,
		Update:        newUpdateStarter(),
		AgentSetup:    agentsHere(environment()),
	})
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	defer closeResources()
	a, err := host.New(host.Config{
		Dir: dir, Key: key, Enrollment: enr,
		Policy:        store,
		Resources:     host.FromManager(m),
		EngineVersion: engineVersion(),
		LockChanged:   pushes.LockChanged,
		ConnectSocket: layoutFrom(environment()).ConnectSock(),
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
	defer startAgentPlugins(logger, agentsHere(environment()))()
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

// The unit's RestartPreventExitStatus names this status.
const exitRevoked = 3

// launchd has no RestartPreventExitStatus: KeepAlive would respawn a revoked engine forever,
// so the engine boots its own job out, only with the revoked record on disk (without it a
// revocation cannot be told from a crash, and respawning is the safe default).
// What the engine tells the control plane it runs; empty leaves host's own name for a build
// without a release version.
func engineVersion() string {
	if v := releaseVersion(); v != "" {
		return "lem-" + v
	}
	return ""
}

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
		_ = install.ClearStoppedItself(l)
		keep("bootout", err)
	}
}

// The unit does not restart on this status.
const exitNewerState = 4

func runStatus(stdout, stderr io.Writer) int {
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%v\n", err)
		return 1
	}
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
	for _, l := range holderReport(dir, layout) {
		sayTo(stdout, "%s\n", l)
	}
	for _, a := range agentsHere(environment()).All() {
		if st, err := a.Look(); err == nil && a.Here() {
			sayTo(stdout, "%s\n", pluginLine(a, st))
		}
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
		sayTo(stdout, "  REMOVED by its owner. %s\n", reconnectHow(""))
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
	// status.json keeps the last engine's PID after it is gone: say so rather than show it as the engine.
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

func alive(pid int) bool {
	if pid <= 0 {
		return false
	}
	err := syscall.Kill(pid, 0)
	return err == nil || errors.Is(err, syscall.EPERM)
}

// What the terminals' screens may hold, one terminal's and all together: the holder is told
// on its command line, before the socket's path.
func holderArgs() []string {
	return resources.HolderArgs(screen.Limits{Terminal: 16 << 20, Machine: 512 << 20})
}

// openResources is the machine's resource side with this user's terminal holder under it,
// started, watched and bounded by this engine until ctx ends or closing is called. Closing
// waits for the watch to end before the resource side closes: the watch writes the holder's
// status into the state directory, and a write still under way when the engine has let go of
// that directory leaves a temporary file behind.
func openResources(ctx context.Context, logger *log.Logger, dir *devstate.Dir, cfg resources.Config) (m *resources.Manager, closing func(), err error) {
	holder := newHolderSupervisor(logger, dir, layoutFrom(environment()), holderArgs())
	cfg.Holder = holder
	cfg.AgentSocket = layoutFrom(environment()).AgentSock()
	cfg.OpenSocket = layoutFrom(environment()).OpenSock()
	m, err = resources.New(ctx, cfg)
	if err != nil {
		return nil, nil, err
	}
	// Only now: the resource side is to hear of every run of the holder, the first included.
	hctx, stop := context.WithCancel(ctx)
	watched := make(chan struct{})
	go func() {
		defer close(watched)
		holder.Run(hctx)
	}()
	return m, func() {
		stop()
		<-watched
		m.Close()
	}, nil
}
