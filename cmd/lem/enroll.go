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
	"flag"
	"fmt"
	"io"
	"os"
	"os/signal"
	"regexp"
	"runtime"
	"syscall"

	"golang.org/x/term"

	"github.com/lem-app/lem/internal/agent/devstate"
	"github.com/lem-app/lem/internal/agent/enroll"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func runEnroll(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cp := fs.String("cp", "", "the control plane's origin, e.g. https://lem.example (required)")
	issuer := fs.String("expect-issuer", "", "unattended: the approver's identity provider, exactly")
	account := fs.String("expect-account", "", "unattended: the approver's verified email")
	tenant := fs.String("expect-tenant", "", "unattended, optional: the tenant ID the machine must join")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if *cp == "" || fs.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: lem enroll --cp https://lem.example [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]")
		return 2
	}
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	_, err = enroll.Run(ctx, enroll.Config{
		CPOrigin:    *cp,
		Dir:         dir,
		Hints:       hints(),
		In:          stdin,
		Out:         stdout,
		Interactive: isTerminal(stdin) && isTerminal(stdout),
		Flush: func() {
			if f, ok := stdin.(*os.File); ok && isTerminal(f) {
				flushInput(f)
			}
		},
		ExpectIssuer:  *issuer,
		ExpectAccount: *account,
		ExpectTenant:  *tenant,
	})
	switch {
	case errors.Is(err, enroll.ErrNeedExpect):
		fmt.Fprintln(stderr, "lem enroll: not run from a terminal: pass both --expect-issuer and --expect-account")
		return 2
	case err != nil:
		sayTo(stderr, "lem enroll: %v\n", err)
		return 1
	}
	sayTo(stdout, "Start the agent: run lem install again to finish the installation, or systemctl --user enable --now lem-agent.service\n")
	return 0
}

var osHint = regexp.MustCompile(`^[a-z0-9_.-]{1,32}$`)

// hints describe the machine on the approval page (display only).
func hints() wire.Hints {
	h := wire.Hints{AgentVersion: version}
	if name, err := os.Hostname(); err == nil {
		h.Hostname = wire.SanitizeText(name, 64)
	}
	if osHint.MatchString(runtime.GOOS) {
		h.OS = runtime.GOOS
	}
	return h
}

func isTerminal(f any) bool {
	file, ok := f.(*os.File)
	return ok && term.IsTerminal(int(file.Fd()))
}

func openState() (*devstate.Dir, error) {
	path, err := devstate.DefaultPath()
	if err != nil {
		return nil, err
	}
	return devstate.Open(path)
}
