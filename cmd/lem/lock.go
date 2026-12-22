// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"bufio"
	"encoding/hex"
	"errors"
	"io"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
)

// A lock is read against the account this machine is enrolled to: one made for another is none.
func lockHere(stderr io.Writer, cmd string) (*devstate.Dir, gate.Status, error, bool) {
	dir, err := openState()
	if err != nil {
		sayTo(stderr, "%s: %v\n", cmd, err)
		return nil, gate.Status{}, nil, false
	}
	enr, err := dir.LoadEnrollment()
	if errors.Is(err, devstate.ErrNotExist) {
		sayTo(stderr, "%s: this machine is not in Lem (run lem enroll)\n", cmd)
		return nil, gate.Status{}, nil, false
	}
	if err != nil {
		sayTo(stderr, "%s: %v\n", cmd, err)
		return nil, gate.Status{}, nil, false
	}
	st, broken := gate.Inspect(dir, enr.Owner.Sub)
	return dir, st, broken, true
}

func runLockStatus(stdout, stderr io.Writer) int {
	dir, st, broken, ok := lockHere(stderr, "lem lock status")
	if !ok {
		return 1
	}
	code := 0
	switch {
	case broken != nil:
		sayTo(stdout, "lock: cannot be read, so nobody is let in to this machine\n  %s: %v\n  To take Lock off this machine, run: lem unlock\n", gate.File, broken)
		code = 1
	case st.Joining:
		sayTo(stdout, "lock: on, and nobody is let in until a browser of yours with a passkey opens this machine once\n  To take Lock off this machine, run: lem unlock\n")
	case st.Trust == nil && st.Ended:
		sayTo(stdout, "lock: off, taken off at this machine\n  %s\n", backUnderLock)
	case st.Trust == nil:
		sayTo(stdout, "lock: off\n")
	default:
		on := "off (it was on)"
		if st.On {
			on = "on"
		}
		sayTo(stdout, "lock: %s\n  lock:           %s\n  state:          %s (number %d, epoch %s)\n", on,
			lock.ShortHash(st.Trust.LockID), lock.ShortHash(st.Head), st.Trust.Seq, hex.EncodeToString(st.Trust.Epoch[:8]))
		sayTo(stdout, "  turned on:      %s by this machine's clock, with passkey %s\n", st.Since.Format("2006-01-02 15:04 MST"), st.By)
		for _, p := range st.Trust.Passkeys {
			sayTo(stdout, "  passkey:        %s\n", passkeyLine(p))
		}
		if st.On {
			sayTo(stdout, "  Not your doing? Take Lock off this machine: lem unlock\n")
		}
	}
	// What the dashboard shows for this machine: the same check, so a person can compare them.
	if key, err := dir.LoadKey(); err != nil {
		sayTo(stdout, "  machine key:    unusable: %v\n", err)
	} else {
		pub := key.Public()
		if fp, err := protocol.HumanFingerprint(pub[:]); err == nil {
			sayTo(stdout, "  machine key:    %s\n", fp)
		}
	}
	return code
}

func passkeyLine(p lock.Passkey) string {
	where := "on one device"
	if p.Syncable {
		where = "can sync between devices"
	}
	return p.Name() + ", added " + time.Unix(int64(p.AddedAt), 0).UTC().Format("2006-01-02") + ", " + where
}

const backUnderLock = "To put this machine back under the same Lock, remove it from your account and add it again from a browser that has Lock. If you have lost all your passkeys, run lem unlock on every machine, then turn Lock on again in Settings."

// lockedHere is for the installer, which is about to set this machine's lock aside: a lock it cannot
// read counts as one.
func lockedHere() bool {
	dir, err := openState()
	if err != nil {
		return true
	}
	account := ""
	if enr, err := dir.LoadEnrollment(); err == nil {
		account = enr.Owner.Sub
	}
	st, err := gate.Inspect(dir, account)
	return err != nil || st.On || st.Joining
}

// Lock comes off without a passkey only from this machine, by its own user, who says so in a
// terminal. That keeps out the control plane and a page, and a script or pipe that runs this by
// mistake. It proves no person: a program of the same user can open a terminal of its own, and it
// can write the lock's files as well.
func runUnlock(stdin io.Reader, stdout, stderr io.Writer) int {
	dir, st, broken, ok := lockHere(stderr, "lem unlock")
	if !ok {
		return 1
	}
	if broken == nil && !st.On {
		sayTo(stdout, "Lock is not on for this machine. Nothing changed.\n")
		return 0
	}
	con := openConsole(stdin, stdout, nil)
	defer con.close()
	if !con.interactive {
		sayTo(stderr, "lem unlock: it asks before it takes Lock off, and there is no terminal here to ask on: run it in a terminal on this machine. Nothing changed.\n")
		return 1
	}
	if broken != nil {
		sayTo(con.out, "This machine's lock cannot be read (%v), so nobody is let in.\n", broken)
	}
	sayTo(con.out, "Taking Lock off lets in any browser signed in to your account, with no passkey. Your other machines keep Lock on.\n%s\n", backUnderLock)
	p := &termPrompter{in: bufio.NewReader(con.in), out: con.out, interactive: true, flush: con.flush}
	yes, err := p.Confirm("Take Lock off this machine?")
	if err != nil || !yes {
		sayTo(stdout, "Nothing changed.\n")
		return 1
	}
	if err := gate.Forget(dir); err != nil {
		sayTo(stderr, "lem unlock: %v\n", err)
		return 1
	}
	sayTo(stdout, "Lock is off for this machine.\n")
	return 0
}
