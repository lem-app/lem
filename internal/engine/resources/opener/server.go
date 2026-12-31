// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Package opener takes a program's wish to have a web page opened from a helper the program runs
// (Ask) to the engine (Serve), which finds the terminal it runs in and has a page of the owner's
// ask them. The address goes nowhere else: no log and no error has it.
package opener

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"net"
	"net/url"
	"os"
	"regexp"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	// Asks at once, whatever each comes to.
	maxAsks = 16
	// How far up a helper's processes a terminal is looked for: npm's "open" starts its program
	// in a session of its own.
	maxAbove = 64
	// The longest line: an address whose every character is escaped, and its frame.
	maxLine = 2*wire.MaxOpenAddress + 64
	// What the helper waits in all, and so what the engine gives one ask.
	wait = wire.OpenWaitSecs * time.Second
)

// What a helper is told.
const (
	shown = "shown"
	no    = "no"
	// It connected in the moment it began: to be tried again at once.
	again = "again"
)

type request struct {
	V   int    `json:"v"`
	URL string `json:"url"`
}

type reply struct {
	State string `json:"state"`
}

// Config is what the socket's end needs.
type Config struct {
	Socket string
	// Terminal says which terminal process pid runs in, by the kernel's word and the terminals'
	// holder's: "" for none.
	Terminal func(ctx context.Context, pid int) (string, error)
	// Ask has a page ask its person about address, which a program in terminal wants opened, and
	// says whether it does. back is where a sign-in that ends on the machine returns to, nil for
	// any other address.
	Ask  func(ctx context.Context, terminal, address string, back Back) bool
	Logf func(format string, args ...any)

	// For tests: the only user whose connections are taken, the engine's own if nil, and what the
	// kernel says of processes.
	uid    *int
	kernel *peer.Kernel
}

// Serve takes asks on the socket until ctx ends.
func Serve(ctx context.Context, cfg Config) error {
	ln, err := peer.Listen("open socket", cfg.Socket)
	if err != nil {
		return err
	}
	uid := os.Geteuid()
	if cfg.uid != nil {
		uid = *cfg.uid
	}
	if cfg.kernel == nil {
		cfg.kernel = &peer.Real
	}
	defer context.AfterFunc(ctx, func() { _ = ln.Close() })()
	defer ln.Close()
	places := make(chan struct{}, maxAsks)
	defer func() {
		for range maxAsks {
			places <- struct{}{}
		}
	}()
	for {
		c, err := ln.AcceptUnix()
		if err != nil {
			if ctx.Err() != nil {
				return nil
			}
			if errors.Is(err, net.ErrClosed) {
				return err
			}
			select {
			case <-ctx.Done():
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		at := cfg.kernel.Now()
		select {
		case places <- struct{}{}:
			go func() {
				defer func() { <-places }()
				cfg.serve(ctx, c, uid, at)
			}()
		default:
			_ = c.Close()
		}
	}
}

func (cfg Config) serve(ctx context.Context, c *net.UnixConn, want int, at uint64) {
	defer c.Close()
	ctx, cancel := context.WithTimeout(ctx, wait)
	defer cancel()
	defer context.AfterFunc(ctx, func() { _ = c.SetReadDeadline(time.Now()) })()
	// The directory's mode is checked once, at start; the kernel's word on who connected is
	// asked every time.
	uid, pid, err := peer.Of(c)
	if err != nil || uid != want {
		cfg.Logf("open: refused a connection: peer uid %d, error %v", uid, err)
		return
	}
	in := bufio.NewScanner(c)
	in.Buffer(nil, maxLine)
	if !in.Scan() {
		return
	}
	state := no
	if address, to, ok := parse(in.Bytes()); ok {
		term, back, err := cfg.terminalOf(ctx, c, pid, at, to)
		switch {
		case errors.Is(err, peer.ErrTooNew):
			state = again
		case err == nil && term != "" && cfg.Ask(ctx, term, address, back):
			state = shown
		}
	}
	_ = c.SetWriteDeadline(time.Now().Add(time.Second))
	_ = json.NewEncoder(c).Encode(reply{state})
}

// parse gives, of a sign-in that ends on the machine, where it returns to.
func parse(line []byte) (address string, to *wire.OpenReturn, ok bool) {
	m, err := protocol.ParseStrictObject(line)
	if err != nil || len(m) != 2 || string(m["v"]) != "1" || json.Unmarshal(m["url"], &address) != nil {
		return "", nil, false
	}
	if r, is := wire.OpenReturnOf(address); is {
		return address, &r, true
	}
	return address, nil, wire.OpenAddress(address) && !returnsHere(address)
}

// terminalOf is the terminal that process pid, at the other end of c, runs in, or else the nearest
// process above it that runs in one; "" for none. With to, also the first process from it up, no
// further than that terminal goes, that listens there: without one there is no terminal either.
func (cfg Config) terminalOf(ctx context.Context, c *net.UnixConn, pid int, at uint64, to *wire.OpenReturn) (term string, back Back, err error) {
	line, release, err := cfg.kernel.Line(c, pid, at)
	defer release()
	if err != nil {
		return "", nil, err
	}
	for range maxAbove {
		on, err := cfg.Terminal(ctx, line.Top().PID)
		if err != nil {
			return "", nil, err
		}
		if term != "" && on != term {
			break
		}
		term = on
		if to != nil && back == nil {
			if r := returnTo(cfg.kernel, line.Top(), *to); r != nil {
				back = r
			}
		}
		if term != "" && (to == nil || back != nil) {
			if !line.Same() {
				return "", nil, peer.ErrGone
			}
			return term, back, nil
		}
		if !line.Up() {
			break
		}
	}
	return "", nil, nil
}

var onLoopback = regexp.MustCompile(`(?i)https?://(localhost|[^/?#&@\s]+\.localhost|127(\.\d{1,3}){3}|\[::1\]|0\.0\.0\.0)\.?([:/?#&]|$)`)

// returnsHere says whether a sign-in at address would end on an address of the machine's own,
// which on the person's device is nothing. One that is not a wire.OpenReturn is refused: its program
// goes on in the way it has for a machine without a browser. It is a help and guards nothing: an address made to pass is no worse
// than any other.
func returnsHere(address string) bool {
	parts := strings.FieldsFunc(address, func(r rune) bool { return r == '?' || r == '&' || r == '#' })
	for _, p := range parts[1:] {
		// A sign-in may carry the address of the next within its own.
		for range 4 {
			if onLoopback.MatchString(p) {
				return true
			}
			d, err := url.QueryUnescape(p)
			if err != nil || d == p {
				break
			}
			p = d
		}
	}
	return false
}
