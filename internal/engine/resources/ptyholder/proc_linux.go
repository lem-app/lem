// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"bytes"
	"os"
	"strconv"
)

// proc names one process for as long as it lives: a process ID alone is given to another
// process later.
type proc struct {
	pid   int
	start uint64
}

// sessionProcs lists the processes of session sid that still run, from /proc; false when
// /proc cannot be read.
func sessionProcs(sid int) ([]proc, bool) {
	ents, err := os.ReadDir("/proc")
	if err != nil {
		return nil, false
	}
	var out []proc
	for _, e := range ents {
		pid, err := strconv.Atoi(e.Name())
		if err != nil {
			continue
		}
		b, err := os.ReadFile("/proc/" + e.Name() + "/stat")
		if err != nil {
			continue
		}
		if p, session, ok := parseStat(b); ok && session == sid {
			p.pid = pid
			out = append(out, p)
		}
	}
	return out, true
}

// parseStat reads the session and the start time from a /proc/PID/stat line; not ok for a
// zombie, which is in no position to do anything. The command's name may hold spaces and
// parentheses, so the fields are counted from the last ")".
func parseStat(b []byte) (p proc, session int, ok bool) {
	i := bytes.LastIndexByte(b, ')')
	if i < 0 {
		return proc{}, 0, false
	}
	f := bytes.Fields(b[i+1:])
	// f[0] is the state, f[3] the session, f[19] the start time.
	if len(f) < 20 || string(f[0]) == "Z" {
		return proc{}, 0, false
	}
	session, err1 := strconv.Atoi(string(f[3]))
	start, err2 := strconv.ParseUint(string(f[19]), 10, 64)
	if err1 != nil || err2 != nil {
		return proc{}, 0, false
	}
	return proc{start: start}, session, true
}
