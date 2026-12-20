// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	layout := layoutFrom(environment())
	kept := ""
	if *cp == "" {
		var err error
		if kept, err = install.ReconnectTo(layout); err != nil {
			printRefusal(stderr, "lem enroll: ", err)
			return 1
		}
	}
	origin, line, err := enrollOrigin(*cp, kept)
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
	case errors.Is(err, enroll.ErrRevokedState):
		sayTo(stderr, "lem enroll: this machine was removed by its owner. %s\n", reconnectHow(*cp))
		return 1
	case errors.Is(err, enroll.ErrDeclined):
		fmt.Fprintln(stderr, "lem enroll: nothing was enrolled: the account that approved this machine's code was not accepted here.")
		fmt.Fprintln(stderr, "  If you did not approve the code yourself, someone else saw it: do not try again until you know who.")
		return 1
	case err != nil:
		sayTo(stderr, "lem enroll: %v\n", err)
		return 1
	}
	if err := install.ForgetReconnect(layout); err != nil {
		sayTo(stderr, "lem enroll: note: %v\n", err)
	}
	sayTo(stdout, "%s\n", afterEnroll(layout))
	return 0
}

var startEngineJob = func(l install.Layout) error {
	return newSupervisor(execRunner{}, l).Start(context.Background(), install.EngineLabel+".plist")
}

// On macOS a job the revoked engine booted out itself is started again; one the user
// turned off in Login Items (plist placed, not loaded, no marker) is left alone.
func afterEnroll(l install.Layout) string {
	plist := filepath.Join(l.UnitDir(), install.EngineLabel+".plist")
	if fi, err := os.Stat(plist); err == nil && fi.Mode().IsRegular() && install.StoppedItself(l) {
		_ = install.ClearStoppedItself(l)
		if err := startEngineJob(l); err != nil {
			_ = install.MarkStoppedItself(l)
			return fmt.Sprintf("Starting Lem Engine failed (%v). Lem may be turned off in System Settings > General > Login Items & Extensions: turn \"lem\" on there. Otherwise start it: launchctl bootstrap gui/%d %s", err, os.Getuid(), plist)
		}
		return "Started Lem Engine (" + install.EngineLabel + "): it had stopped itself when this machine was removed."
	}
	return afterEnrollHint(l)
}

func afterEnrollHint(l install.Layout) string {
	if h, ok := darwinStartHint(l); ok {
		return h
	}
	if fi, err := os.Stat(filepath.Join(l.UnitDir(), "lem-engine.service")); err == nil && fi.Mode().IsRegular() {
		return "Start Lem Engine: systemctl --user enable --now lem-engine.service"
	}
	return "Install Lem Engine (it keeps this enrollment): curl -fsSL https://lem.gg/install.sh | sh"
}

var ttyOpener = openControllingTTY

// Answers come only from the controlling terminal, and typed-ahead input is discarded
// before the question.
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

// On one line: it goes to a log and to lem status too.
func reconnectHow(cp string) string {
	return "To connect it again as a new machine, run this in a terminal and answer yes: " + install.InstallLine(runningVersion(), cp, "")
}

// kept is the control plane of a machine being connected again, for when cp names none.
func enrollOrigin(cp, kept string) (origin, line string, err error) {
	if cp == "" && kept != "" {
		if kept, err = cpFlag(kept); err != nil {
			return "", "", fmt.Errorf("the control plane kept from before this machine was removed is unusable, name one: %w", err)
		}
		return kept, "Enrolling this machine to " + kept + ", kept from before it was removed (for another control plane, stop and pass --cp https://<yours>).", nil
	}
	if cp == "" {
		return enroll.DefaultCPOrigin, "Enrolling this machine to " + enroll.DefaultCPOrigin +
			", the hosted service (the default: for your own control plane, stop and pass --cp https://<yours>).", nil
	}
	if cp, err = cpFlag(cp); err != nil {
		return "", "", err
	}
	return cp, "Enrolling this machine to " + cp + ".", nil
}

func cpFlag(cp string) (string, error) {
	cp = strings.TrimSuffix(cp, "/")
	if err := protocol.ValidateOrigin(cp); err != nil {
		return "", fmt.Errorf("--cp must be an https origin such as https://lem.example: %w", err)
	}
	return cp, nil
}

var osHint = regexp.MustCompile(`^[a-z0-9_.-]{1,32}$`)

func hints() wire.Hints {
	h := wire.Hints{EngineVersion: "dev"}
	if v := releaseVersion(); v != "" {
		h.EngineVersion = v
	}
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
