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
	"net/http"
	"net/netip"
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
// The bounds below are the controls; each is tested in discover_test.go.
//
//   - Only the engine's user's own listeners: another user's is never
//     connected to before the owner approves it, as app.create requires.
//   - Every dial goes through the dial guard (Guard.Dialer), pinned to the
//     engine's UID and re-checked at dial time: no second dialer.
//   - One plain-HTTP GET / per port with a fixed header set (requestFor):
//     no cookie, credential, body, other method or path. No TLS: the app
//     upstream is plain HTTP only (§4.2), so a TLS port gives no title.
//   - No redirect is followed: only a 2xx answer gives a title.
//   - Bounds: TitleTimeout per port, connect and answer together; at most
//     TitleReadMax bytes read; TitleConcurrency ports at once; and the
//     whole fetch ends at TitleDeadline, after which entries have none.
//   - The title is untrusted: the first <title> only, entities decoded,
//     control, bidi and invisible characters removed (the wire text
//     format), whitespace collapsed, at most TitleMaxRunes characters and
//     TitleMaxBytes bytes. The dashboard renders it as text.
//   - Any failure is no title, never a failed scan.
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

// requestFor is the one request a title fetch sends: fixed, built here,
// never from anything a page or the listener chose.
func requestFor(ap netip.AddrPort) []byte {
	return []byte("GET / HTTP/1.1\r\nHost: " + ap.String() + "\r\nUser-Agent: " + TitleClient +
		"\r\nAccept: text/html\r\nConnection: close\r\n\r\n")
}

// fetchTitles fills titles[i] for each own (not Foreign) entry, at most
// TitleConcurrency at once, until ctx or TitleDeadline ends. guardRoot is
// the guard's proc root (the tables it re-reads at dial time).
func fetchTitles(ctx context.Context, ds []Discovered, uid uint32, guardRoot string) []string {
	titles := make([]string, len(ds))
	ctx, cancel := context.WithTimeout(ctx, TitleDeadline)
	defer cancel()
	sem := make(chan struct{}, TitleConcurrency)
	var wg sync.WaitGroup
	var mu sync.Mutex
	for i, d := range ds {
		if d.Foreign {
			continue // never connected to before the owner approves it
		}
		select {
		case sem <- struct{}{}:
		case <-ctx.Done():
		}
		if ctx.Err() != nil {
			break
		}
		wg.Add(1)
		go func(i int, ap netip.AddrPort) {
			defer wg.Done()
			defer func() { <-sem }()
			t := fetchTitle(ctx, Guard{Target: ap, Pin: resource.ListenerPin{UID: uid}, ProcRoot: guardRoot})
			mu.Lock()
			titles[i] = t
			mu.Unlock()
		}(i, netip.AddrPortFrom(d.Addr, d.Port))
	}
	wg.Wait()
	mu.Lock()
	defer mu.Unlock()
	return append([]string(nil), titles...)
}

// fetchTitle is one guarded GET / to g.Target: its page title, or "".
func fetchTitle(ctx context.Context, g Guard) string {
	ctx, cancel := context.WithTimeout(ctx, TitleTimeout)
	defer cancel()
	c, err := g.Dialer(TitleTimeout).DialContext(ctx, "tcp", g.Target.String())
	if err != nil {
		return ""
	}
	defer c.Close()
	deadline, _ := ctx.Deadline()
	_ = c.SetDeadline(deadline)
	// The deadline alone may not end a read the context's end must cut.
	stop := context.AfterFunc(ctx, func() { _ = c.SetDeadline(time.Unix(1, 0)) })
	defer stop()
	if _, err := c.Write(requestFor(g.Target)); err != nil {
		return ""
	}
	r := bufio.NewReader(io.LimitReader(c, TitleReadMax))
	resp, err := http.ReadResponse(r, nil)
	if err != nil {
		return ""
	}
	defer resp.Body.Close()
	if resp.StatusCode < 200 || resp.StatusCode > 299 {
		return "" // a redirect, or an error: never followed
	}
	body, _ := io.ReadAll(resp.Body) // bounded by the LimitReader
	return pageTitle(body)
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

// CleanTitle makes untrusted title text plain: entities decoded, every
// whitespace run one space, the characters the wire text format refuses
// removed (controls, bidi controls, invisible characters), invalid UTF-8
// dropped, and at most TitleMaxRunes characters and TitleMaxBytes bytes.
func CleanTitle(s string) string {
	s = html.UnescapeString(strings.ToValidUTF8(s, ""))
	s = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) {
			return ' '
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
