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

// app.discover's page titles (ADR-0004 §4.4, the owner's decision of
// 2026-12-06): so the owner can tell the entries apart, the engine asks
// each of its own user's listeners for its page title, once per request.
// This is not read-only: each request sends one HTTP GET to each such
// listener, and a listener that serves one client only (nc -l, a debugger
// waiting for its client) can be used up by it. The bounds below are the
// controls; each is tested in discover_test.go.
//
//   - Only the engine's user's own listeners: another user's is never
//     connected to before the owner approves it, as app.create requires.
//     Two controls hold this: the scan's Foreign skip and the guard's pin.
//   - Every dial goes through the dial guard (Guard.Dialer), pinned to the
//     engine's UID and re-checked at dial time: no second dialer.
//   - One plain-HTTP GET / per port with a fixed header set (requestFor):
//     no cookie, credential, body, other method or path. No TLS: the app
//     upstream is plain HTTP only (§4.2), so a TLS port gives no title.
//   - No redirect is followed: only a 2xx answer gives a title.
//   - Bounds: TitleTimeout per port, connect and answer together; at most
//     TitleReadMax bytes read; TitleConcurrency ports at once; and the
//     whole fetch ends at TitleDeadline, after which entries have none.
//   - After the answer is read, the port's listener row is read again: a
//     title is kept only if the row is still the engine user's and the
//     same socket, so a listener that changed hands during the fetch
//     cannot pass its title off as the owner's.
//   - The title is untrusted: the first <title> only, entities decoded,
//     control, bidi, format and blank filler characters removed,
//     whitespace collapsed, at most TitleMaxRunes characters and
//     TitleMaxBytes bytes; empty after that is no title. The dashboard
//     renders it as text.
//   - Any failure is no title, never a failed scan.
//
// The skip list (titleSkipList) is a courtesy, not a control: well-known
// ports and process names that are not web pages or serve one client are
// listed without a title and never sent the request.
const (
	TitleTimeout     = 1500 * time.Millisecond
	TitleReadMax     = 64 << 10
	TitleConcurrency = 8
	TitleDeadline    = 5 * time.Second
	TitleMaxRunes    = 80
	TitleMaxBytes    = 120
	// TitleClient is the fixed User-Agent header of a title request.
	TitleClient = "lem-engine-discovery"
)

// titleSkipList is the one table of listeners that are listed but never
// asked for a title: each entry names a port or a process name (Linux
// comm, darwin p_comm, exact). A courtesy, not a control: it spares
// services that log or misread an HTTP request and listeners that serve
// one client only. A name is matched only when the scan could read it,
// and a service on another port under another name is asked as usual.
// Language servers run under an interpreter (node, python, java) are not
// named reliably by their process name and are not listed.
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

// titleSkip is one titleSkipList entry: a port or a process name.
type titleSkip struct {
	port    uint16
	process string
	why     string
}

// skipTitle reports whether d is on titleSkipList.
func skipTitle(d Discovered) bool {
	return slices.ContainsFunc(titleSkipList, func(e titleSkip) bool {
		return (e.port != 0 && e.port == d.Port) || (e.process != "" && e.process == d.Process)
	})
}

// titleLimits are the fetch's bounds: the constants above in the engine;
// tests shrink them to time them.
type titleLimits struct {
	timeout     time.Duration
	deadline    time.Duration
	concurrency int
	readMax     int64
}

var defaultTitleLimits = titleLimits{TitleTimeout, TitleDeadline, TitleConcurrency, TitleReadMax}

// titleFetch is one scan's title fetch.
type titleFetch struct {
	lim titleLimits
	uid uint32
	// guardRoot is the tables the guard and the after-read check read.
	guardRoot string
	// dial connects to one target: the guard's dialer (guardDial) in the
	// engine; tests count or record dials through it.
	dial func(ctx context.Context, ap netip.AddrPort) (net.Conn, error)
}

func newTitleFetch(uid uint32, guardRoot string) titleFetch {
	f := titleFetch{lim: defaultTitleLimits, uid: uid, guardRoot: guardRoot}
	f.dial = f.guardDial
	return f
}

// guardDial dials through the dial guard, pinned to the engine's UID.
func (f titleFetch) guardDial(ctx context.Context, ap netip.AddrPort) (net.Conn, error) {
	g := Guard{Target: ap, Pin: resource.ListenerPin{UID: f.uid}, ProcRoot: f.guardRoot}
	return g.Dialer(f.lim.timeout).DialContext(ctx, "tcp", ap.String())
}

// requestFor is the one request a title fetch sends: fixed, built here,
// never from anything a page or the listener chose.
func requestFor(ap netip.AddrPort) []byte {
	return []byte("GET / HTTP/1.1\r\nHost: " + ap.String() + "\r\nUser-Agent: " + TitleClient +
		"\r\nAccept: text/html\r\nConnection: close\r\n\r\n")
}

// titles returns a title for each own (not Foreign) entry of ds that is
// not on the skip list, at most lim.concurrency at once, until ctx or
// lim.deadline ends. rows[i] is ds[i]'s listener rows at the scan.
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

// fetch is one GET / to ap: its page title, or "".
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
		return "" // a redirect, or an error: never followed
	}
	body, _ := io.ReadAll(resp.Body) // bounded by the LimitReader
	t := pageTitle(body)
	if t == "" || !f.stillOwn(ap, rows) {
		return ""
	}
	return t
}

// stillOwn reads the port's listener rows again after the answer: the
// title is the owner's only if the listener is still the engine user's
// alone and, where the scan saw socket inodes (Linux), one of the same
// sockets. A table that cannot be read is no title.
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
		return true // darwin: no inode; the owner check above stands
	}
	return slices.ContainsFunc(now, func(s Socket) bool { return slices.Contains(inodes, s.Inode) })
}

// pageTitle is the first <title> element's text, made inert.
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

// blankRune reports a character that renders as nothing, or as blank,
// beyond the wire text format's refusals: every format character (Cf),
// the default-ignorable fillers (U+034F, U+115F, U+1160, U+17B4, U+17B5,
// U+3164, U+FFA0 and the rest of Other_Default_Ignorable_Code_Point),
// variation selectors, and U+2800 BRAILLE PATTERN BLANK.
func blankRune(r rune) bool {
	return r == 0x2800 || unicode.Is(unicode.Cf, r) ||
		unicode.Is(unicode.Other_Default_Ignorable_Code_Point, r) || unicode.Is(unicode.Variation_Selector, r)
}

// CleanTitle makes untrusted title text plain: entities decoded, every
// whitespace run one space, the characters the wire text format refuses
// removed (controls, bidi controls, invisible characters), format and
// blank filler characters removed (blankRune), invalid UTF-8 dropped, and
// at most TitleMaxRunes characters and TitleMaxBytes bytes. A title that
// is empty after this is no title ("").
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
