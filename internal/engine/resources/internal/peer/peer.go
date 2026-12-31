// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package peer is the engine's end of a local socket its user's own programs connect to, and what
// the kernel says of the process that did: nothing that process says of itself counts.
package peer

import (
	"errors"
	"net"
	"os"
	"path/filepath"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

var (
	// ErrGone is said of a process that has ended, or whose number is another's by now.
	ErrGone = errors.New("the process that connected has ended")
	// ErrTooNew is not final: a process that connects in the moment it began is taken the next
	// time it tries.
	ErrTooNew = errors.New("the process began as it connected")
)

// Kernel is what the kernel says of processes. Real is the kernel's own word; a test puts
// another in its place, to have a number given to another process.
type Kernel struct {
	Hold   func(*net.UnixConn) (alive func() bool, release func(), err error)
	Status func(pid int) (parent int, start uint64, ok bool)
	Now    func() uint64
}

var Real = Kernel{Hold: hold, Status: status, Now: now}

// Process is one process and no later one of the same number.
type Process struct {
	PID   int
	Start uint64
}

// Line is the process that connected and, as far as Up was called, those above it.
//
// The kernel told a number, and gives it to another process once this one has ended, while the
// socket may live on in other hands. So the process has to be there still when all is answered:
// Same says whether it is, and each above it with it. Where the kernel cannot keep it in hand it
// must have begun before its connection was taken, and its number has to be the same process's all
// along, as those above it always have.
type Line struct {
	k     Kernel
	alive func() bool
	line  []Process
}

// Line takes process pid, at the other end of c, whose connection was taken at at by k.Now.
// release is never nil.
func (k Kernel) Line(c *net.UnixConn, pid int, at uint64) (l *Line, release func(), err error) {
	alive, release, err := k.Hold(c)
	if err != nil {
		return nil, func() {}, ErrGone
	}
	_, start, ok := k.Status(pid)
	if !ok {
		return nil, release, ErrGone
	}
	if alive == nil && start >= at {
		return nil, release, ErrTooNew
	}
	return &Line{k: k, alive: alive, line: []Process{{pid, start}}}, release, nil
}

// Top is the last process Up gave, or the one that connected.
func (l *Line) Top() Process { return l.line[len(l.line)-1] }

// Up adds the process that started Top: false when there is none but the first of the machine.
func (l *Line) Up() bool {
	parent, _, ok := l.k.Status(l.Top().PID)
	if !ok || parent <= 1 {
		return false
	}
	_, start, ok := l.k.Status(parent)
	if !ok {
		return false
	}
	l.line = append(l.line, Process{parent, start})
	return true
}

// Same says whether each process of the line is still the one it was, and still started by the
// next.
func (l *Line) Same() bool {
	for i, p := range l.line {
		parent, start, ok := l.k.Status(p.PID)
		if !ok || start != p.Start || i+1 < len(l.line) && parent != l.line[i+1].PID {
			return false
		}
	}
	return l.alive == nil || l.alive()
}

// User is the effective user the kernel recorded for the other end when it connected, and says so
// after that end has closed too.
func User(c *net.UnixConn) (uid int, err error) { return ask(c, -1, userOf) }

// Of is the user and the process at the other end. macOS knows no process once that end has closed.
func Of(c *net.UnixConn) (uid, pid int, err error) {
	if uid, err = User(c); err != nil {
		return -1, 0, err
	}
	if pid, err = ask(c, 0, processOf); err != nil {
		return -1, 0, err
	}
	return uid, pid, nil
}

func ask(c *net.UnixConn, none int, of func(fd int) (int, error)) (n int, err error) {
	rc, err := c.SyscallConn()
	if err != nil {
		return none, err
	}
	if cerr := rc.Control(func(fd uintptr) { n, err = of(int(fd)) }); cerr != nil {
		return none, cerr
	}
	if err != nil {
		return none, err
	}
	return n, nil
}

// Listen makes the socket, in a directory that is this user's alone, for this user alone. what
// names it in an error.
func Listen(what, sock string) (*net.UnixListener, error) {
	if err := os.Mkdir(filepath.Dir(sock), 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return nil, err
	}
	// Another user who could write in the directory could put a socket of their own there.
	if err := hostuser.CheckSocketDir(what, sock, os.Geteuid(), 0o077); err != nil {
		return nil, err
	}
	if err := os.Remove(sock); err != nil && !errors.Is(err, os.ErrNotExist) {
		return nil, err
	}
	ln, err := net.ListenUnix("unix", &net.UnixAddr{Name: sock, Net: "unix"})
	if err != nil {
		return nil, err
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		_ = ln.Close()
		return nil, err
	}
	return ln, nil
}

// Ours says whether the engine at the other end of c is user me's, by of, and the socket where no
// other user could have put one. It does not keep out the user's own programs, which could do as
// much without it.
func Ours(what string, c *net.UnixConn, sock string, me int, of func(*net.UnixConn) (uid int, err error)) bool {
	fi, err := os.Lstat(sock)
	if err != nil || hostuser.CheckSocketDir(what, sock, me, 0o077) != nil {
		return false
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Uid) != me || fi.Mode()&os.ModeSocket == 0 || fi.Mode().Perm()&0o077 != 0 {
		return false
	}
	uid, err := of(c)
	return err == nil && uid == me
}
