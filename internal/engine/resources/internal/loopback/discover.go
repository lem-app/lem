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

// Lists exactly the ports a dial to 127.0.0.1 or ::1 would find, by the dial guard's tables
// and FindListener. Titles are not read-only: each sends a GET / that can use up a one-client listener.

const (
	MaxDiscovered = 200
	maxNameLen    = 64
	maxProcs      = 8192
	maxFDs        = 1 << 16
)

type Discovered struct {
	Port    uint16
	Addr    netip.Addr
	Foreign bool
	UID     *uint32
	User    string
	// Never a command line, argument, path or environment.
	Process string
	Title   string
}

type DiscoverRequest struct {
	EngineUID     uint32
	ProcRoot      string
	SelfPID       int
	Skip          map[uint16]bool
	Titles        bool
	GuardProcRoot string
}

// An unreadable table fails it, as it fails the guard; a missing name never does.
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
	rows []Socket
}

// Other users' listeners are cut first, so they can never push the owner's own out of the list.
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
	want := map[uint64][]int{}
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
			continue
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

// Nothing else of the process is read.
func readComm(path string) (string, bool) {
	b, err := readSmall(path, maxNameLen+2)
	if err != nil {
		return "", false
	}
	return cleanName(bytes.TrimSuffix(b, []byte("\n")))
}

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

// A lookup can block on network NSS (sssd or LDAP down) with no context to cut it.
var userLookupBudget = time.Second

var lookupUser = user.LookupId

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

// At most one running lookup per UID, so a blocked NSS holds at most one goroutine per UID.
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

func userName(lookup func(string) (*user.User, error), uid uint32) string {
	u, err := lookup(strconv.FormatUint(uint64(uid), 10))
	if err != nil || !printable64(u.Username) {
		return ""
	}
	return u.Username
}
