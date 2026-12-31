// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"context"
	"errors"
	"fmt"
	"io"
	"slices"
	"strings"
	"text/tabwriter"

	"github.com/lem-app/lem/internal/engine/host"
	"github.com/lem-app/lem/internal/engine/resources/connector"
)

var offersMachines = host.OffersMachines

const connectUsage = `usage:
  lem connect SERVICE MACHINE   connect to a service on another of your machines: its input is what
                                you type or pipe in, and its output comes back
  lem connect SERVICE           the same, where only one machine has a service of that name
  lem connect                   the services this machine has access to
`

func runConnect(args []string, stdin io.Reader, stdout, stderr io.Writer) int {
	if !offersMachines() {
		sayTo(stderr, "lem connect: this release of Lem cannot connect your machines to each other yet\n")
		return 1
	}
	if len(args) > 2 || slices.ContainsFunc(args, func(a string) bool { return a == "" || strings.HasPrefix(a, "-") }) {
		fmt.Fprint(stderr, connectUsage)
		return 2
	}
	sock := layoutFrom(environment()).ConnectSock()
	if sock == "" {
		sayTo(stderr, "lem connect: %s\n", noRuntimeDir("the engine's socket"))
		return 1
	}
	service, machine := "", ""
	var err error
	switch len(args) {
	case 0:
		err = listServices(sock, stdout)
	case 2:
		machine = args[1]
		fallthrough
	default:
		service = args[0]
		err = connector.Connect(context.Background(), sock, service, machine, stdin, isTerminal(stdin), stdout)
	}
	if err != nil {
		sayTo(stderr, "lem connect: %s\n", connectError(err, service, machine))
		return 1
	}
	return 0
}

func listServices(sock string, stdout io.Writer) error {
	rows, err := connector.List(context.Background(), sock)
	if err != nil {
		return err
	}
	return printServices(stdout, rows)
}

func printServices(stdout io.Writer, rows []connector.Row) error {
	if len(rows) == 0 {
		sayTo(stdout, "This machine has no access to services on your other machines.\n")
		return nil
	}
	states := map[connector.State]string{connector.StateIdle: "idle", connector.StateConnected: "connected",
		connector.StateChanged: "machine changed", connector.StateEnded: "ended"}
	w := tabwriter.NewWriter(stdout, 0, 0, 2, ' ', 0)
	for _, r := range rows {
		state := states[r.State]
		if r.NoSocket {
			state += ", no socket: its path would be too long"
		}
		sayTo(w, "%s\t%s\t%s\n", r.Service, r.Machine, state)
	}
	return w.Flush()
}

func connectError(err error, service, machine string) string {
	switch {
	case errors.Is(err, connector.ErrNoEngine):
		return "the engine is not running"
	case errors.Is(err, connector.ErrNotOurs):
		return "what answers is not your engine, so nothing was sent to it"
	}
	var no *connector.Refusal
	if !errors.As(err, &no) {
		return err.Error()
	}
	what, there := service, "the other machine"
	if machine != "" {
		what, there = service+" on "+machine, machine
	}
	var why string
	switch no.Code {
	case connector.Unknown:
		why = "this machine has no access to " + what
	case connector.Several:
		return service + " is on more than one machine (" + strings.Join(no.Machines, ", ") + "): name one, as in lem connect " +
			service + " " + strings.Join(no.Machines[:min(1, len(no.Machines))], "")
	case connector.Ended:
		why = "access to " + what + " has ended"
	case connector.Offline:
		why = "this machine is not connected to Lem now"
	case connector.Off:
		why = there + " is not connected to Lem now"
	case connector.Held:
		why = "this machine connected from an older copy: confirm in the dashboard that it was you"
	case connector.Limited:
		why = "too many attempts, try again in a few minutes"
	case connector.Changed:
		why = there + " is not the machine it was when access was given, so nothing was sent to it"
	case connector.NoPath:
		why = there + " could not be reached"
	case connector.Refused:
		why = there + " did not let this machine in"
	case connector.Busy:
		why = there + " is too busy"
	case connector.Silent:
		why = what + " is not running"
	case connector.Foreign:
		why = "another user's program answers as " + what
	default:
		why = "the connection to " + what + " failed"
	}
	if no.Cut {
		return "cut off before the end: " + why
	}
	return why
}
