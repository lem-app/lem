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
	"crypto/rand"
	"errors"
	"fmt"
	"io"
	"log"
	"os"
	"os/signal"
	"syscall"

	"github.com/lem-app/lem/internal/agent/devstate"
	"github.com/lem-app/lem/internal/agent/hostagent"
	"github.com/lem-app/lem/internal/agent/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func runAgent(stderr io.Writer) int {
	logger := log.New(stderr, "lem: ", log.LstdFlags)
	dir, err := openState()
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
		say(logger, "%v (state directory %s)", hostagent.ErrRevoked, dir.Path())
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
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	pol, err := dir.OpenPolicy()
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	a, err := hostagent.New(hostagent.Config{
		Dir: dir, Key: key, Enrollment: enr, Policy: pol,
		Resources:    newNoResources(),
		AgentVersion: "lem-" + version,
		Logger:       logger,
	})
	if err != nil {
		say(logger, "%v", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	say(logger, "machine %s, control plane %s", enr.MachineID, enr.CPOrigin)
	if err := a.Run(ctx); err != nil {
		say(logger, "%v", err)
		if errors.Is(err, hostagent.ErrRevoked) {
			return exitRevoked
		}
		return 1
	}
	return 0
}

// exitRevoked is lem agent run's status when the machine was removed by
// its owner, so a supervisor can be told not to restart it.
const exitRevoked = 3

// noResources is the resource side until the halves are joined.
//
// INTERIM (integration): the resource side's façade (tmux terminals,
// app routes, state.json, operations) replaces this. It serves nothing:
// an empty inventory, every stream unavailable, every operation failed.
type noResources struct{ stateID string }

func newNoResources() *noResources {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return &noResources{stateID: protocol.EncodeBase64URL(b)}
}

func (r *noResources) Hello() hostagent.HelloInfo { return hostagent.HelloInfo{StateID: r.stateID} }

func (r *noResources) Snapshot() hostagent.Inventory {
	return hostagent.Inventory{StateID: r.stateID}
}

func (r *noResources) Changed() <-chan struct{} { return nil }

func (r *noResources) Exists(protocol.Ref) bool { return false }

func (r *noResources) OpenTerminalStream(protocol.Grant, protocol.Ref, hostagent.AttachMode) (streamtype.StreamHandler, error) {
	return nil, &hostagent.StreamError{Code: "unavailable"}
}

func (r *noResources) OpenAppStream(protocol.Grant, protocol.Ref, hostagent.StreamType) (streamtype.StreamHandler, error) {
	return nil, &hostagent.StreamError{Code: "unavailable"}
}

func (r *noResources) ApplyOperation(_ context.Context, _ protocol.Grant, _ hostagent.Operation, report func(hostagent.OperationUpdate)) {
	report(hostagent.OperationUpdate{State: "failed", Error: &wire.OpError{Code: "unavailable", Message: "unavailable", Retryable: true}})
}

var _ hostagent.Resources = (*noResources)(nil)

func runStatus(stdout, stderr io.Writer) int {
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%v\n", err)
		return 1
	}
	enr, err := dir.LoadEnrollment()
	if errors.Is(err, devstate.ErrNotExist) {
		fmt.Fprintln(stdout, "enrollment: not enrolled (run lem enroll)")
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
		sayTo(stdout, "  REMOVED by its owner: %v\n", hostagent.ErrRevoked)
	}
	st, err := dir.LoadStatus()
	switch {
	case errors.Is(err, devstate.ErrNotExist):
		fmt.Fprintln(stdout, "agent: never run")
		return 0
	case err != nil:
		sayTo(stderr, "status: %v\n", err)
		return 1
	}
	control := st.Control
	if control != devstate.ControlStopped && control != devstate.ControlRevoked && !alive(st.PID) {
		control = "not running (last state " + st.Control + ")"
	}
	sayTo(stdout, "agent: pid %d\n  control channel: %s\n  connections:     %d\n", st.PID, control, st.Connections)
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
