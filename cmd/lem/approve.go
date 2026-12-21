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
	"syscall"

	"github.com/lem-app/lem/internal/engine/approve"
	"github.com/lem-app/lem/internal/engine/devstate"
)

const approveUsage = "usage: lem approve [--replace] [--expect-key KEY] <the token the browser shows>"

func runApprove(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	fs := flag.NewFlagSet("approve", flag.ContinueOnError)
	fs.SetOutput(stderr)
	replace := fs.Bool("replace", false, "for when every approved browser is lost: drop them all and admit only the token's (asks at the terminal)")
	expect := fs.String("expect-key", "", "approve only the browser with this whole key name (base64url), for a script that knows which browser it means")
	if err := fs.Parse(args); err != nil {
		return 2
	}
	if fs.NArg() != 1 || (*replace && *expect != "") {
		fmt.Fprintln(stderr, approveUsage)
		return 2
	}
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
	hostname, _ := hints()
	res, err := approve.Run(ctx, approve.Config{
		Dir: dir, Token: fs.Arg(0), Replace: *replace, ExpectKey: *expect, Hostname: hostname,
		In: con.in, Out: con.out, Interactive: con.interactive, Flush: con.flush,
	})
	switch {
	case errors.Is(err, approve.ErrNeedTTY):
		sayTo(stderr, "lem %v\n", err)
		return 2
	case errors.Is(err, approve.ErrUnknown):
		fmt.Fprintln(stderr, "lem approve: nothing was changed.")
		return 1
	case err != nil:
		sayTo(stderr, "lem %v\n", err)
		return 1
	case res.Already:
		return 0
	case res.Replaced:
		sayTo(stdout, "Done. This machine now admits only %s (%s).\n", res.Name, res.Fingerprint)
	default:
		sayTo(stdout, "Approved %s (%s). It can open this machine now.\n", res.Name, res.Fingerprint)
	}
	return 0
}

// One line for lem status: who this machine admits, or how to approve the first browser.
func approvedLine(dir *devstate.Dir, machineID string) string {
	t, err := dir.LoadTrust()
	switch {
	case errors.Is(err, devstate.ErrNotExist) || (err == nil && t.MachineID != machineID):
		return "none (open Lem in your browser, choose Link this machine, and run the lem approve line it shows in a terminal here)"
	case err != nil:
		return fmt.Sprintf("unusable, so nobody is admitted: %v", err)
	}
	h, err := t.Head()
	if err != nil {
		return fmt.Sprintf("unusable, so nobody is admitted: %v", err)
	}
	s := ""
	for i, m := range h.Members {
		if i > 0 {
			s += ", "
		}
		name := t.Name(m.ID())
		if name == "" {
			name = "a browser"
		}
		s += fmt.Sprintf("%s (%s)", name, m.ID().Fingerprint())
	}
	if n := len(t.Replaced); n > 0 {
		s += fmt.Sprintf(" (replaced %d time(s) with lem approve --replace)", n)
	}
	if n := len(t.Forks); n > 0 {
		s += fmt.Sprintf("; ROSTER FORK: an approved browser signed under another list of browsers %d time(s). One of your browsers added a browser the others do not know of; this machine refuses that browser and the ones it added", n)
	}
	return s
}
