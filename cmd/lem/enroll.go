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
	"path/filepath"
	"regexp"
	"runtime"
	"strings"
	"syscall"

	"golang.org/x/term"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/install"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func runEnroll(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("enroll", flag.ContinueOnError)
	fs.SetOutput(stderr)
	cp := fs.String("cp", "", "the control plane's origin, e.g. https://lem.example (default: the hosted service, "+enroll.DefaultCPOrigin+")")
	issuer := fs.String("expect-issuer", "", "unattended: the approver's identity provider, exactly")
	account := fs.String("expect-account", "", "unattended: the approver's verified email")
	tenant := fs.String("expect-tenant", "", "unattended, optional: the tenant ID the machine must join")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 0 {
		fmt.Fprintln(stderr, "usage: lem enroll [--cp https://lem.example] [--expect-issuer URL --expect-account EMAIL [--expect-tenant ID]]")
		return 2
	}
	origin, line, err := enrollOrigin(*cp)
	if err != nil {
		sayTo(stderr, "lem enroll: %v\n", err)
		return 2
	}
	sayTo(stdout, "%s\n", line)
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%v\n", err)
		return 1
	}
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()
	con := openConsole(stdin, stdout, ttyOpener)
	con.interruptOn(ctx)
	defer con.close()
	_, err = enroll.Run(ctx, con.enrollConfig(origin, dir, *issuer, *account, *tenant))
	switch {
	case errors.Is(err, enroll.ErrNeedExpect):
		fmt.Fprintln(stderr, "lem enroll: no terminal to confirm the approver on: run it in a terminal, or pass both --expect-issuer and --expect-account")
		return 2
	case errors.Is(err, enroll.ErrDeclined):
		fmt.Fprintln(stderr, "lem enroll: nothing was enrolled: the account that approved this machine's code was not accepted here.")
		fmt.Fprintln(stderr, "  If you did not approve the code yourself, someone else saw it: do not try again until you know who.")
		return 1
	case err != nil:
		sayTo(stderr, "lem enroll: %v\n", err)
		return 1
	}
	sayTo(stdout, "%s\n", afterEnroll(layoutFrom(environment())))
	return 0
}

// startEngineJob starts the engine's job (macOS: bootstraps its placed
// plist). Tests replace it.
var startEngineJob = func(l install.Layout) error {
	return newSupervisor(execRunner{}, l).Start(context.Background(), install.EngineLabel+".plist")
}

// afterEnroll is what lem enroll does and says once enrolled. On macOS a
// job the revoked engine booted out itself (install.StoppedItself) is
// started again, as KeepAlive's respawn picked up a new enrollment before the
// engine booted itself out; a job the user turned off in Login Items (plist placed, not loaded,
// no marker) is left alone. Otherwise it prints what to run next.
func afterEnroll(l install.Layout) string {
	plist := filepath.Join(l.UnitDir(), install.EngineLabel+".plist")
	if fi, err := os.Stat(plist); err == nil && fi.Mode().IsRegular() && install.StoppedItself(l) {
		_ = install.ClearStoppedItself(l)
		if err := startEngineJob(l); err != nil {
			_ = install.MarkStoppedItself(l) // lem install or update starts it
			return fmt.Sprintf("Starting Lem Engine failed (%v). Lem may be turned off in System Settings > General > Login Items & Extensions: turn \"lem\" on there. Otherwise start it: launchctl bootstrap gui/%d %s", err, os.Getuid(), plist)
		}
		return "Started Lem Engine (" + install.EngineLabel + "): it had stopped itself when this machine was removed."
	}
	return afterEnrollHint(l)
}

// afterEnrollHint is what to run next, verbatim: on a machine lem install
// set up (its engine unit is in place), start that unit; otherwise install
// Lem, which finds the enrollment and starts the engine.
func afterEnrollHint(l install.Layout) string {
	if h, ok := darwinStartHint(l); ok {
		return h
	}
	if fi, err := os.Stat(filepath.Join(l.UnitDir(), "lem-engine.service")); err == nil && fi.Mode().IsRegular() {
		return "Start Lem Engine: systemctl --user enable --now lem-engine.service"
	}
	return "Install Lem Engine (it keeps this enrollment): curl -fsSL https://lem.gg/install.sh | sh"
}

// ttyOpener opens the controlling terminal for openConsole; tests replace
// it with a pseudo-terminal or a failure.
var ttyOpener = openControllingTTY

// enrollConfig is one enrollment asked on this console:
// interactive only with a person at a terminal, answers read only from it,
// typed-ahead input on it discarded before the question.
func (c *console) enrollConfig(origin string, dir *devstate.Dir, issuer, account, tenant string) enroll.Config {
	return enroll.Config{
		CPOrigin:      origin,
		Dir:           dir,
		Hints:         hints(),
		In:            c.in,
		Out:           c.out,
		Interactive:   c.interactive,
		Flush:         c.flush,
		ExpectIssuer:  issuer,
		ExpectAccount: account,
		ExpectTenant:  tenant,
	}
}

// enrollOrigin is the control plane lem enroll uses: --cp (an https
// origin; one trailing slash is dropped), or without it the hosted service
// (enroll.DefaultCPOrigin), and the one line that says which before
// anything is done.
func enrollOrigin(cp string) (origin, line string, err error) {
	if cp == "" {
		return enroll.DefaultCPOrigin, "Enrolling this machine to " + enroll.DefaultCPOrigin +
			", the hosted service (the default: for your own control plane, stop and pass --cp https://<yours>).", nil
	}
	if cp, err = cpFlag(cp); err != nil {
		return "", "", err
	}
	return cp, "Enrolling this machine to " + cp + ".", nil
}

// cpFlag checks an explicit --cp: an https origin such as
// https://lem.example (one trailing slash is dropped).
func cpFlag(cp string) (string, error) {
	cp = strings.TrimSuffix(cp, "/")
	if err := protocol.ValidateOrigin(cp); err != nil {
		return "", fmt.Errorf("--cp must be an https origin such as https://lem.example: %w", err)
	}
	return cp, nil
}

var osHint = regexp.MustCompile(`^[a-z0-9_.-]{1,32}$`)

// hints describe the machine on the approval page (display only).
func hints() wire.Hints {
	h := wire.Hints{EngineVersion: version}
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
