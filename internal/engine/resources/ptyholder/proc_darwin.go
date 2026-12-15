// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"os"

	"golang.org/x/sys/unix"
)

// proc names one process for as long as it lives: a process ID alone is given to another
// process later.
type proc struct {
	pid   int
	start uint64
}

// A process that has exited and is not yet waited for.
const procZombie = 5

// sessionProcs lists the user's processes of session sid that still run; false when the
// kernel's process table cannot be read. The table does not name a process's session, so each
// of the user's processes is asked for its own.
func sessionProcs(sid int) ([]proc, bool) {
	all, err := unix.SysctlKinfoProcSlice("kern.proc.all")
	if err != nil {
		return nil, false
	}
	uid := uint32(os.Geteuid())
	var out []proc
	for i := range all {
		k := &all[i]
		pid := int(k.Proc.P_pid)
		if pid <= 1 || k.Eproc.Ucred.Uid != uid || k.Proc.P_stat == procZombie {
			continue
		}
		if s, err := unix.Getsid(pid); err != nil || s != sid {
			continue
		}
		st := k.Proc.P_starttime
		out = append(out, proc{pid: pid, start: uint64(st.Sec)*1_000_000 + uint64(st.Usec)})
	}
	return out, true
}
