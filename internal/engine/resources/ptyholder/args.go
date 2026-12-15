// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"fmt"
	"strconv"
	"strings"

	"github.com/lem-app/lem/internal/engine/resources/screen"
)

// The engine decides how much the terminals' screens may hold and the holder it starts is told
// on its command line: a holder outlives the engine that started it, and has no other
// configuration.
const (
	flagTerminal = "--terminal-memory="
	flagMachine  = "--machine-memory="
)

// LimitArgs is lim as arguments for the holder, before the socket's path. A zero bound is left
// out, and the holder then keeps its own.
func LimitArgs(lim screen.Limits) []string {
	var args []string
	if lim.Terminal != 0 {
		args = append(args, flagTerminal+strconv.FormatUint(lim.Terminal, 10))
	}
	if lim.Machine != 0 {
		args = append(args, flagMachine+strconv.FormatUint(lim.Machine, 10))
	}
	return args
}

// ParseArgs takes the bounds off the front of the holder's arguments and returns the rest.
// An argument it does not know is an error: a holder that guessed would run with bounds no
// one chose.
func ParseArgs(args []string) (screen.Limits, []string, error) {
	var lim screen.Limits
	for len(args) > 0 && strings.HasPrefix(args[0], "--") {
		var dst *uint64
		var v string
		switch {
		case strings.HasPrefix(args[0], flagTerminal):
			dst, v = &lim.Terminal, strings.TrimPrefix(args[0], flagTerminal)
		case strings.HasPrefix(args[0], flagMachine):
			dst, v = &lim.Machine, strings.TrimPrefix(args[0], flagMachine)
		default:
			return screen.Limits{}, nil, fmt.Errorf("unknown argument %q", args[0])
		}
		n, err := strconv.ParseUint(v, 10, 64)
		if err != nil || n == 0 {
			return screen.Limits{}, nil, fmt.Errorf("%q is not a number of bytes", args[0])
		}
		*dst = n
		args = args[1:]
	}
	return lim, args, nil
}
