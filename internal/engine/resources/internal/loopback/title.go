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
	"bufio"
	"bytes"
	"context"
	"html"
	"io"
	"net"
	"net/http"
	"net/netip"
	"slices"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Not read-only: one GET / per own listener can use up a one-client listener. Only own listeners,
// through the dial guard, one fixed request, no redirects, bounded. The title is untrusted.
const (
	TitleTimeout     = 1500 * time.Millisecond
	TitleReadMax     = 64 << 10
	TitleConcurrency = 8
	TitleDeadline    = 5 * time.Second
	TitleMaxRunes    = 80
	TitleMaxBytes    = 120
	TitleClient      = "lem-engine-discovery"
)

// A courtesy, not a control.
var titleSkipList = []titleSkip{
	{port: 22, why: "SSH"},
	{port: 25, why: "SMTP"},
	{port: 53, why: "DNS"},
	{port: 110, why: "POP3"},
	{port: 143, why: "IMAP"},
	{port: 465, why: "SMTP submission over TLS"},
	{port: 587, why: "SMTP submission"},
	{port: 993, why: "IMAP over TLS"},
	{port: 995, why: "POP3 over TLS"},
	{port: 2375, why: "Docker API"},
	{port: 2376, why: "Docker API over TLS"},
	{port: 3306, why: "MySQL, MariaDB"},
	{port: 5432, why: "PostgreSQL"},
	{port: 5678, why: "debugpy's default: waits for one client"},
	{port: 6379, why: "Redis: logs an HTTP request as an attack"},
	{port: 9229, why: "Node.js inspector"},
	{port: 9230, why: "Node.js inspector, second process"},
	{port: 11211, why: "memcached"},
	{port: 27017, why: "MongoDB"},
	{process: "sshd", why: "SSH"},
	{process: "redis-server", why: "Redis"},
	{process: "postgres", why: "PostgreSQL"},
	{process: "mysqld", why: "MySQL"},
	{process: "mariadbd", why: "MariaDB"},
	{process: "mongod", why: "MongoDB"},
	{process: "memcached", why: "memcached"},
	{process: "nc", why: "netcat: serves one client"},
	{process: "nc.openbsd", why: "netcat: serves one client"},
	{process: "nc.traditional", why: "netcat: serves one client"},
	{process: "ncat", why: "ncat: serves one client"},
	{process: "netcat", why: "netcat: serves one client"},
	{process: "socat", why: "socat: may serve one client"},
	{process: "debugpy", why: "Python debugger: waits for one client"},
	{process: "dlv", why: "Go debugger: waits for one client"},
	{process: "gdbserver", why: "gdb server: waits for one client"},
	{process: "gopls", why: "Go language server"},
	{process: "rust-analyzer", why: "Rust language server"},
	{process: "clangd", why: "C/C++ language server"},
}

type titleSkip struct {
	port    uint16
	process string
	why     string
}

func skipTitle(d Discovered) bool {
	return slices.ContainsFunc(titleSkipList, func(e titleSkip) bool {
		return (e.port != 0 && e.port == d.Port) || (e.process != "" && e.process == d.Process)
	})
}

type titleLimits struct {
	timeout     time.Duration
	deadline    time.Duration
	concurrency int
	readMax     int64
}

var defaultTitleLimits = titleLimits{TitleTimeout, TitleDeadline, TitleConcurrency, TitleReadMax}

type titleFetch struct {
	lim       titleLimits
	uid       uint32
	guardRoot string
	dial      func(ctx context.Context, ap netip.AddrPort) (net.Conn, error)
}

func newTitleFetch(uid uint32, guardRoot string) titleFetch {
	f := titleFetch{lim: defaultTitleLimits, uid: uid, guardRoot: guardRoot}
	f.dial = f.guardDial
	return f
}

func (f titleFetch) guardDial(ctx context.Context, ap netip.AddrPort) (net.Conn, error) {
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: f.uid}, ProcRoot: f.guardRoot}
	return g.Dialer(f.lim.timeout).DialContext(ctx, "tcp", ap.String())
}

// Fixed, never built from anything a page or the listener chose.
func requestFor(ap netip.AddrPort) []byte {
	return []byte("GET / HTTP/1.1\r\nHost: " + ap.String() + "\r\nUser-Agent: " + TitleClient +
		"\r\nAccept: text/html\r\nConnection: close\r\n\r\n")
}

func (f titleFetch) titles(ctx context.Context, ds []Discovered, rows [][]Socket) []string {
	titles := make([]string, len(ds))
	ctx, cancel := context.WithTimeout(ctx, f.lim.deadline)
	defer cancel()
	sem := make(chan struct{}, f.lim.concurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	for i, d := range ds {
		if d.Foreign {
			continue // never connected to before the owner approves it
		}
		if skipTitle(d) {
			continue
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(i int, ap netip.AddrPort, rows []Socket) {
			defer wg.Done()
			defer func() { <-sem }()
			t := f.fetch(ctx, ap, rows)
			mu.Lock()
			titles[i] = t
			mu.Unlock()
		}(i, netip.AddrPortFrom(d.Addr, d.Port), rows[i])
	}
	wg.Wait()
	mu.Lock()
	defer mu.Unlock()
	return append([]string(nil), titles...)
}

func (f titleFetch) fetch(ctx context.Context, ap netip.AddrPort, rows []Socket) string {
	ctx, cancel := context.WithTimeout(ctx, f.lim.timeout)
	defer cancel()
	c, err := f.dial(ctx, ap)
	if err != nil {
		return ""
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	_ = c.SetDeadline(deadline)
	// The deadline alone may not end a read the context's end must cut.
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	if _, err := c.Write(requestFor(ap)); err != nil {
		return ""
	}
	r := bufio.NewReader(io.LimitReader(c, f.lim.readMax))
	resp, err := http.ReadResponse(r, nil)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return "" // a redirect is never followed
	}
	body, _ := io.ReadAll(resp.Body)
	t := pageTitle(body)
	if t == "" || !f.stillOwn(ap, rows) {
		return ""
	}
	return t
}

// A listener that changed hands during the fetch must not pass its title off as the owner's.
func (f titleFetch) stillOwn(ap netip.AddrPort, scanned []Socket) bool {
	root := f.guardRoot
	if root == "" {
		root = "/proc"
	}
	t, err := ReadTables(root)
	if err != nil {
		return false
	}
	l, now := findListener(t, ap)
	if !l.Found || l.Ambiguous || l.UID != f.uid {
		return false
	}
	var inodes []uint64
	for _, s := range scanned {
		if s.Inode != 0 {
			inodes = append(inodes, s.Inode)
		}
	}
	if len(inodes) == 0 {
		return true
	}
	return slices.ContainsFunc(now, func(s Socket) bool { return slices.Contains(inodes, s.Inode) })
}

func pageTitle(body []byte) string {
	lower := bytes.ToLower(body)
	i := bytes.Index(lower, []byte("<title"))
	if i < 0 {
		return ""
	}
	gt := bytes.IndexByte(lower[i:], '>')
	if gt < 0 {
		return ""
	}
	start := i + gt + 1
	end := bytes.Index(lower[start:], []byte("</title"))
	if end < 0 {
		return ""
	}
	return CleanTitle(string(body[start : start+end]))
}

func blankRune(r rune) bool {
	return r == 0x2800 || unicode.Is(unicode.Cf, r) ||
		unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r) || unicode.Is(unicode.Variation_Selector, r)
}

func CleanTitle(s string) string {
	s = html.UnescapeString(strings.ToValidUTF8(s, ""))
	s = strings.Map(func(r rune) rune {
		switch {
		case unicode.IsSpace(r):
			return ' '
		case blankRune(r):
			return -1
		}
		return r
	}, s)
	s = strings.Join(strings.Fields(wire.SanitizeText(s, 4096)), " ")
	var b strings.Builder
	n := 0
	for _, r := range s {
		if n == TitleMaxRunes || b.Len()+utf8.RuneLen(r) > TitleMaxBytes {
			break
		}
		b.WriteRune(r)
		n++
	}
	return strings.TrimSpace(b.String())
}
