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

package loopback

import (
	"bytes"
	"context"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"slices"
	"strconv"
	"strings"
	"sync"
	"time"
)

// app.discover (ADR-0004 §4.4): which ports could the owner connect as an
// app now. It reads the same listener tables as the dial guard
// (ReadTables: /proc/net/tcp and tcp6, or darwin's pcblist_n) and applies
// the same row-matching rule (FindListener), so a port is listed exactly
// when a dial to 127.0.0.1 or ::1 would find a listener row: loopback and
// wildcard binds, never one bound only to another address. It keeps
// nothing between calls. Listing reads tables only. Titles do not: they
// send one guarded HTTP GET / to each of the engine's user's own
// listeners not on title.go's skip list, never to another user's, each
// time the owner asks, and a listener that serves one client only can be
// used up by it (title.go). Listing grants nothing: connecting one is
// app.create, with every check of §4.2.

// Discovery limits.
const (
	// MaxDiscovered is the most ports one answer lists (the schema's
	// app_discovery cap); more are cut, the engine user's own listeners
	// kept first and then the lowest ports, and the answer says so.
	MaxDiscovered = 200
	// maxNameLen bounds a process or user name.
	maxNameLen = 64
	// maxProcs and maxFDs bound the process-name scan on Linux: at most
	// this many processes' fd tables, and this many fd links over all of
	// them. Past either, the remaining ports get no name.
	maxProcs = 8192
	maxFDs   = 1 << 16
)

// Discovered is one port app.discover lists.
type Discovered struct {
	Port uint16
	// Addr is the address app.create would pin: by §3.3's precedence (the
	// first of 127.0.0.1 and ::1 whose listener is the engine's UID, else
	// the first with a listener), with a listener row standing in for
	// "answers a connect": the address is chosen before any title fetch.
	Addr netip.Addr
	// Foreign: the listener is not the engine's user's (another UID, or
	// several UIDs at once). app.create would ask the owner to approve it.
	Foreign bool
	// UID and User name the one other user; nil and "" for the engine's
	// own listener and when several users listen (ambiguous).
	UID  *uint32
	User string
	// Process is a process name (Linux: comm; darwin: p_comm), only for
	// the engine's user's own listener and only when it could be read
	// cheaply; never a command line, argument, path or environment.
	Process string
	// Title is the page title the listener's GET / answered (title.go),
	// made plain; only for the engine's user's own listeners.
	Title string
}

// DiscoverRequest is what Discover needs from the engine.
type DiscoverRequest struct {
	EngineUID uint32
	ProcRoot  string // "/proc" when empty (on darwin: pcblist_n)
	// SelfPID is the engine's own process: its sockets are left out.
	SelfPID int
	// Skip is the ports already apps on this machine: left out.
	Skip map[uint16]bool
	// Titles asks each own listener for its page title (title.go).
	Titles bool
	// GuardProcRoot is the tables the dial guard re-reads at each title
	// fetch's dial: ProcRoot when empty. Only tests set another, to change
	// the tables between the scan and the dial.
	GuardProcRoot string
}

// Discover lists the ports. A table that cannot be read or does not
// parse fails it, as it fails the guard; a process or user name that
// cannot be had is left out and never fails it. truncated reports ports
// past MaxDiscovered.
func Discover(ctx context.Context, req DiscoverRequest) (out []Discovered, truncated bool, err error) {
	root := req.ProcRoot
	if root == "" {
		root = "/proc"
	}
	t, err := ReadTables(root)
	if err != nil {
		return nil, false, err
	}
	out, rows, truncated := discover(t, req, root)
	if req.Titles {
		guardRoot := req.GuardProcRoot
		if guardRoot == "" {
			guardRoot = root
		}
		for i, title := range newTitleFetch(req.EngineUID, guardRoot).titles(ctx, out, rows) {
			out[i].Title = title
		}
	}
	return out, truncated, nil
}

type portChoice struct {
	d    Discovered
	rows []Socket // the winning level's rows for d.Addr
}

// discover lists the ports of t: the engine user's own listeners first,
// then other users', each by port. Past MaxDiscovered, other users' are
// cut first, so another local user's listeners can never push the owner's
// own out of the list. rows[i] is out[i]'s listener rows.
func discover(t Tables, req DiscoverRequest, root string) (out []Discovered, rows [][]Socket, truncated bool) {
	seen := map[uint16]bool{}
	var ports []uint16
	for _, rows := range [][]Socket{t.TCP, t.TCP6} {
		for _, s := range rows {
			if s.State == stListen && !seen[s.Port] {
				seen[s.Port] = true
				ports = append(ports, s.Port)
			}
		}
	}
	slices.Sort(ports)
	self := selfSockets(t, root, req.SelfPID)
	var own, foreign []portChoice
	for _, p := range ports {
		if req.Skip[p] {
			continue
		}
		c, ok := choosePort(t, p, req.EngineUID)
		if !ok || slices.ContainsFunc(c.rows, self) {
			continue
		}
		if c.d.Foreign {
			foreign = append(foreign, c)
		} else {
			own = append(own, c)
		}
	}
	truncated = len(own)+len(foreign) > MaxDiscovered
	cs := own[:min(len(own), MaxDiscovered)]
	cs = append(cs, foreign[:min(len(foreign), MaxDiscovered-len(cs))]...)
	names := processNames(t, root, req, cs)
	users := newUserNames()
	out = make([]Discovered, 0, len(cs))
	rows = make([][]Socket, 0, len(cs))
	for i, c := range cs {
		d := c.d
		if d.UID != nil {
			d.User = users.name(*d.UID)
		}
		d.Process = names[i]
		out = append(out, d)
		rows = append(rows, c.rows)
	}
	return out, rows, truncated
}

var (
	loop4 = netip.MustParseAddr("127.0.0.1")
	loop6 = netip.MustParseAddr("::1")
)

// choosePort applies app.create's address precedence (§3.3) to port p
// without connecting: false when neither loopback address has a listener
// row, so the engine could not serve the port (bound only to another
// address, or not listening).
func choosePort(t Tables, p uint16, uid uint32) (portChoice, bool) {
	l4, r4 := findListener(t, netip.AddrPortFrom(loop4, p))
	l6, r6 := findListener(t, netip.AddrPortFrom(loop6, p))
	own := func(l Listener) bool { return l.Found && !l.Ambiguous && l.UID == uid }
	var l Listener
	var c portChoice
	switch {
	case own(l4):
		l, c.d.Addr, c.rows = l4, loop4, r4
	case own(l6):
		l, c.d.Addr, c.rows = l6, loop6, r6
	case l4.Found:
		l, c.d.Addr, c.rows = l4, loop4, r4
	case l6.Found:
		l, c.d.Addr, c.rows = l6, loop6, r6
	default:
		return portChoice{}, false
	}
	c.d.Port = p
	c.d.Foreign = !own(l)
	if c.d.Foreign && !l.Ambiguous {
		u := l.UID
		c.d.UID = &u
	}
	return c, true
}

// selfSockets reports whether a row is one of the engine's own sockets:
// on darwin by so_last_pid or so_e_pid, elsewhere by the inodes in
// <root>/<self>/fd.
func selfSockets(t Tables, root string, self int) func(Socket) bool {
	if self <= 0 {
		return func(Socket) bool { return false }
	}
	if t.Darwin {
		return func(s Socket) bool { return int(s.PID) == self || int(s.EPID) == self }
	}
	inodes := map[uint64]bool{}
	budget := maxFDs
	socketInodes(filepath.Join(root, strconv.Itoa(self), "fd"), &budget, func(ino uint64) bool {
		inodes[ino] = true
		return true
	})
	return func(s Socket) bool { return s.Inode != 0 && inodes[s.Inode] }
}

// processNames returns a name for each of cs that is the engine's user's
// own listener, where one can be had ("" otherwise).
func processNames(t Tables, root string, req DiscoverRequest, cs []portChoice) []string {
	names := make([]string, len(cs))
	if t.Darwin {
		for i, c := range cs {
			if c.d.Foreign {
				continue
			}
			for _, s := range c.rows {
				pid := s.PID
				if pid <= 0 {
					pid = s.EPID
				}
				if n, ok := processName(pid, req.EngineUID); ok {
					names[i] = n
					break
				}
			}
		}
		return names
	}
	want := map[uint64][]int{} // inode -> indexes into cs
	for i, c := range cs {
		if c.d.Foreign {
			continue
		}
		for _, s := range c.rows {
			if s.Inode != 0 && s.UID == req.EngineUID {
				want[s.Inode] = append(want[s.Inode], i)
			}
		}
	}
	if len(want) == 0 {
		return names
	}
	ents, err := os.ReadDir(root)
	if err != nil {
		return names
	}
	procs, budget := 0, maxFDs
	for _, e := range ents {
		if len(want) == 0 || procs >= maxProcs || budget <= 0 {
			break
		}
		pid, err := strconv.Atoi(e.Name())
		if err != nil || pid <= 0 || pid == req.SelfPID {
			continue
		}
		dir := filepath.Join(root, e.Name())
		if euid, ok := processUID(dir); !ok || euid != req.EngineUID {
			continue // only the engine's user's own processes
		}
		procs++
		var hits []uint64
		socketInodes(filepath.Join(dir, "fd"), &budget, func(ino uint64) bool {
			if _, ok := want[ino]; ok {
				hits = append(hits, ino)
			}
			return len(hits) < len(want)
		})
		if len(hits) == 0 {
			continue
		}
		name, ok := readComm(filepath.Join(dir, "comm"))
		for _, ino := range hits {
			if ok {
				for _, i := range want[ino] {
					if names[i] == "" {
						names[i] = name
					}
				}
			}
			delete(want, ino)
		}
	}
	return names
}

// socketInodes calls f with the inode of each "socket:[N]" link in an fd
// directory, while f returns true and the budget of links lasts.
func socketInodes(dir string, budget *int, f func(uint64) bool) {
	ents, err := os.ReadDir(dir)
	if err != nil {
		return
	}
	for _, e := range ents {
		if *budget <= 0 {
			return
		}
		*budget--
		l, err := os.Readlink(filepath.Join(dir, e.Name()))
		if err != nil || !strings.HasPrefix(l, "socket:[") || !strings.HasSuffix(l, "]") {
			continue
		}
		ino, err := strconv.ParseUint(l[len("socket:["):len(l)-1], 10, 64)
		if err != nil || ino == 0 {
			continue
		}
		if !f(ino) {
			return
		}
	}
}

// processUID is the effective UID on the Uid: line of <dir>/status.
func processUID(dir string) (uint32, bool) {
	b, err := readSmall(filepath.Join(dir, "status"), 8192)
	if err != nil {
		return 0, false
	}
	for _, line := range strings.Split(string(b), "\n") {
		rest, ok := strings.CutPrefix(line, "Uid:")
		if !ok {
			continue
		}
		f := strings.Fields(rest)
		if len(f) < 2 {
			return 0, false
		}
		n, err := strconv.ParseUint(f[1], 10, 32)
		return uint32(n), err == nil
	}
	return 0, false
}

// readComm reads a process's comm: its name, at most 16 bytes in the
// kernel (TASK_COMM_LEN). Nothing else of the process is read.
func readComm(path string) (string, bool) {
	b, err := readSmall(path, maxNameLen+2)
	if err != nil {
		return "", false
	}
	return cleanName(bytes.TrimSuffix(b, []byte("\n")))
}

// readSmall reads at most limit bytes of a file.
func readSmall(path string, limit int) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	b := make([]byte, limit)
	n, err := f.Read(b)
	if n == 0 && err != nil {
		return nil, err
	}
	return b[:n], nil
}

// cleanName accepts a name of 1 to 64 printable ASCII bytes (space
// included); anything else is no name, never an error.
func cleanName(b []byte) (string, bool) {
	if len(b) == 0 || len(b) > maxNameLen {
		return "", false
	}
	for _, c := range b {
		if c < 0x20 || c > 0x7e {
			return "", false
		}
	}
	return string(b), true
}

// userLookupBudget bounds one scan's user-name lookups together: a lookup
// can block on network NSS (sssd or LDAP down), with no context to cut
// it. Past the budget, another user's entry has its UID and no name, and
// the dashboard shows the bare UID.
var userLookupBudget = time.Second

// lookupUser is user.LookupId; tests replace it.
var lookupUser = user.LookupId

// userNames is one scan's user names, each UID looked up at most once.
type userNames struct {
	deadline time.Time
	names    map[uint32]string
}

func newUserNames() *userNames {
	return &userNames{deadline: time.Now().Add(userLookupBudget), names: map[uint32]string{}}
}

func (u *userNames) name(uid uint32) string {
	if n, ok := u.names[uid]; ok {
		return n
	}
	n := ""
	if wait := time.Until(u.deadline); wait > 0 {
		l := startLookup(uid)
		t := time.NewTimer(wait)
		select {
		case <-l.done:
			n = l.name
		case <-t.C:
		}
		t.Stop()
	}
	u.names[uid] = n
	return n
}

// lookups is the user-name lookups still running, one per UID at most: a
// scan that finds one running waits on it instead of starting another, so
// a blocked NSS holds at most one goroutine per UID.
var lookups = struct {
	sync.Mutex
	m map[uint32]*lookup
}{m: map[uint32]*lookup{}}

type lookup struct {
	done chan struct{}
	name string // set before done closes
}

func startLookup(uid uint32) *lookup {
	lookups.Lock()
	defer lookups.Unlock()
	if l := lookups.m[uid]; l != nil {
		return l
	}
	l := &lookup{done: make(chan struct{})}
	lookups.m[uid] = l
	fn := lookupUser
	go func() {
		l.name = userName(fn, uid)
		lookups.Lock()
		delete(lookups.m, uid)
		lookups.Unlock()
		close(l.done)
	}()
	return l
}

// userName is a UID's user name when it is a printable64, else "".
func userName(lookup func(string) (*user.User, error), uid uint32) string {
	u, err := lookup(strconv.FormatUint(uint64(uid), 10))
	if err != nil || !printable64(u.Username) {
		return ""
	}
	return u.Username
}
