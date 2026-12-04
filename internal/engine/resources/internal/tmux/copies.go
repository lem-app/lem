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

package tmux

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

var _ provider.TerminalCopies = (*Provider)(nil)

// Program copy (ADR-0003 §7, the engine's part). tmux keeps set-clipboard
// off, so it drops a pane's OSC 52 (and must: with it on, tmux answers any
// pane's query from what was copied). The engine reads the panes' raw
// output itself, as a tmux control-mode client of the terminal's session,
// and takes only OSC 52 sets from it (package osc52). Measured on 3.2a,
// 3.3a and 3.5a (implementation notes): %output carries a pane's bytes
// verbatim, OSC 52 included, with set-clipboard off; every pane of the
// session's windows, splits and windows made later included, and no pane
// of another session; the client goes within milliseconds of its stdin
// closing (the engine's end, or its crash); it does not change the window
// size; and tmux keeps nothing and answers nothing for it.
//
// The client's argv is fixed but for the exact session name of a validated
// terminal ID; the only commands it is ever sent are refresh-client -A
// '%N:continue' for a pane ID tmux itself named in a %pause.
const (
	// copyFlags: ignore-size, so the client never sizes the window;
	// pause-after=1, so that a pane whose output this client is more than
	// 1 s behind on is paused for it (tmux discards its output for this
	// client, and tells it %pause) rather than buffered without bound
	// (300 s of output, measured at 137 MB for 100 MB printed, without it).
	copyFlags = "ignore-size,pause-after=1"

	// CopyReadRate bounds how fast the engine reads the client, in bytes a
	// second, with CopyReadBurst after a quiet spell. tmux escapes each
	// byte it sends a control client with one printf, on its one thread:
	// reading as fast as tmux writes made a pane printing 100 MB take 3.4
	// times as long (3.3a). At 2 MiB/s, tmux pauses a pane that prints
	// faster for this client, and the same print took 1.25 times as long
	// (1.16 with colours). A copy is at most 137 KB of base64.
	CopyReadRate  = 2 << 20
	CopyReadBurst = 512 << 10

	// ctlLineBuf is the line reader's buffer: a longer %output line is
	// read in pieces, never whole.
	ctlLineBuf = 64 << 10

	// ctlWriteTimeout bounds one command to the client.
	ctlWriteTimeout = 2 * time.Second
)

// copyArgs is the control client's argv after the binary.
func copyArgs(sock, id string) []string {
	return append(ClientArgs(sock), "-C", "attach-session", "-f", copyFlags, "-t", exact(id))
}

// errWrongSession: the client was moved to another session (switch-client
// from a pane): it is ended, so no other terminal's copy reaches this one.
var errWrongSession = errors.New("tmux: copy client left its session")

// WatchCopies implements provider.TerminalCopies: it runs one control
// client on the terminal's session until ctx ends or the client does, and
// calls emit with the pane and the base64 of each OSC 52 set any of the
// session's panes writes (osc52.Scanner's rules). It never starts a server (-N), and holds
// no copy: what emit is not given is gone.
func (p *Provider) WatchCopies(ctx context.Context, id string, emit func(pane string, b64 []byte)) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if !p.CopiesSupported(ctx) {
		return provider.ErrCopiesUnsupported
	}
	cmd := exec.Command(p.cfg.Bin, copyArgs(p.cfg.Sock, id)...)
	cmd.Env = AttachEnv(p.cfg.Env)
	inR, inW, err := os.Pipe()
	if err != nil {
		return err
	}
	outR, outW, err := os.Pipe()
	if err != nil {
		_ = inR.Close()
		_ = inW.Close()
		return err
	}
	cmd.Stdin, cmd.Stdout = inR, outW // stderr: /dev/null
	if err := cmd.Start(); err != nil {
		for _, f := range []*os.File{inR, inW, outR, outW} {
			_ = f.Close()
		}
		return err
	}
	_ = inR.Close()
	_ = outW.Close()
	exited := make(chan struct{})
	go func() { _ = cmd.Wait(); close(exited) }()
	// Closing its stdin ends the client (tmux reads EOF and detaches it,
	// measured within 5 ms); a client that has not gone 2 s later is
	// killed. Either way its stdout ends, which ends the read below.
	var stop sync.Once
	end := func() {
		stop.Do(func() {
			_ = inW.Close()
			go func() {
				select {
				case <-exited:
				case <-time.After(2 * time.Second):
					_ = cmd.Process.Kill()
				}
			}()
		})
	}
	go func() {
		select {
		case <-ctx.Done():
		case <-exited:
		}
		end()
		// The server holds the client's stdout while the client lives;
		// once it has exited nothing more is read.
		<-exited
		_ = outR.Close()
	}()
	cr := newCtlReader(SessionName(id), emit, func(line string) error {
		_ = inW.SetWriteDeadline(time.Now().Add(ctlWriteTimeout))
		_, err := io.WriteString(inW, line+"\n")
		return err
	})
	err = cr.run(&rateReader{r: outR, rate: CopyReadRate, burst: CopyReadBurst})
	end()
	<-exited
	if ctx.Err() != nil {
		return ctx.Err()
	}
	if err == nil || errors.Is(err, io.EOF) || errors.Is(err, os.ErrClosed) {
		return fmt.Errorf("tmux: copy client ended")
	}
	return err
}

// rateReader reads at most rate bytes a second (a token bucket of burst).
type rateReader struct {
	r      io.Reader
	rate   int
	burst  int
	tokens float64
	last   time.Time
}

func (rr *rateReader) refill() {
	now := time.Now()
	if rr.last.IsZero() {
		rr.tokens = float64(rr.burst)
	} else {
		rr.tokens = min(float64(rr.burst), rr.tokens+now.Sub(rr.last).Seconds()*float64(rr.rate))
	}
	rr.last = now
}

func (rr *rateReader) Read(p []byte) (int, error) {
	if len(p) == 0 {
		return 0, nil
	}
	for rr.refill(); rr.tokens < 1; rr.refill() {
		wait := time.Duration((1 - rr.tokens) / float64(rr.rate) * float64(time.Second))
		time.Sleep(max(wait, time.Millisecond))
	}
	n := min(len(p), int(rr.tokens), 32<<10)
	n, err := rr.r.Read(p[:n])
	rr.tokens -= float64(n)
	return n, err
}

// ctlReader parses the client's output: %output and %extended-output
// lines (the pane's bytes, octal-escaped below 0x20 and for '\'), read in
// pieces, into one osc52.Extractor; %pause, %session-changed, and the
// %begin/%end blocks of command replies. Nothing it reads is logged or
// kept beyond the Extractor's bounded state.
type ctlReader struct {
	session  string
	emit     func(pane string, b64 []byte)
	send     func(string) error
	emitHere func(b64 []byte) // emit for the pane being read

	x       *osc52.Extractor
	ready   bool // a %session-changed has named this session
	inBlock bool // between %begin and %end or %error

	mid  bool   // inside a line already partly read
	pane string // the pane whose data the rest of this line is, or ""
	oct  int    // octal digits pending (0: none; 1..3 after a '\')
	ov   byte
	out  []byte
}

func newCtlReader(session string, emit func(pane string, b64 []byte), send func(string) error) *ctlReader {
	cr := &ctlReader{session: session, emit: emit, send: send, x: osc52.NewExtractor(), out: make([]byte, 0, ctlLineBuf)}
	cr.emitHere = func(b64 []byte) { cr.emit(cr.pane, b64) }
	return cr
}

func (cr *ctlReader) run(r io.Reader) error {
	br := bufio.NewReaderSize(r, ctlLineBuf)
	for {
		b, err := br.ReadSlice('\n')
		if len(b) > 0 {
			if perr := cr.piece(b, err == nil); perr != nil {
				return perr
			}
		}
		if err != nil && err != bufio.ErrBufferFull {
			return err
		}
	}
}

// paneID parses "%<digits>" at the start of b, returning it and the rest.
func paneID(b []byte) (string, []byte, bool) {
	if len(b) < 2 || b[0] != '%' {
		return "", nil, false
	}
	i := 1
	for i < len(b) && i <= 10 && b[i] >= '0' && b[i] <= '9' {
		i++
	}
	if i == 1 || (i < len(b) && b[i] != ' ' && b[i] != '\n') {
		return "", nil, false
	}
	return string(b[:i]), b[i:], true
}

// piece handles one slice of a line; end says the slice ends the line.
func (cr *ctlReader) piece(b []byte, end bool) error {
	if end {
		b = b[:len(b)-1]
	}
	if cr.mid {
		if cr.pane != "" {
			cr.data(b)
		}
	} else if err := cr.lineStart(b, end); err != nil {
		return err
	}
	cr.mid = !end
	if end {
		cr.pane, cr.oct = "", 0
	}
	return nil
}

func (cr *ctlReader) lineStart(b []byte, whole bool) error {
	cr.pane, cr.oct = "", 0
	switch {
	case bytes.HasPrefix(b, []byte("%output ")):
		if id, rest, ok := paneID(b[len("%output "):]); ok && cr.ready && !cr.inBlock && len(rest) > 0 {
			cr.pane = id
			cr.data(rest[1:])
		}
	case bytes.HasPrefix(b, []byte("%extended-output ")):
		id, rest, ok := paneID(b[len("%extended-output "):])
		if !ok || !cr.ready || cr.inBlock {
			return nil
		}
		if i := bytes.Index(rest, []byte(" : ")); i >= 0 {
			cr.pane = id
			cr.data(rest[i+3:])
		}
	case !whole:
		// Any other line is short; a long one is not ours to read.
	case bytes.HasPrefix(b, []byte("%begin ")):
		cr.inBlock = true
	case bytes.HasPrefix(b, []byte("%end ")), bytes.HasPrefix(b, []byte("%error ")):
		cr.inBlock = false
	case cr.inBlock:
	case bytes.HasPrefix(b, []byte("%session-changed ")):
		// %session-changed $<id> <name>
		f := bytes.SplitN(b, []byte(" "), 3)
		if len(f) != 3 || string(f[2]) != cr.session {
			return errWrongSession
		}
		cr.ready = true
	case bytes.HasPrefix(b, []byte("%pause ")):
		// The client fell 1 s behind on this pane: tmux discarded what
		// it had not sent, so any set in progress is cut. Continue the
		// pane from now.
		id, rest, ok := paneID(b[len("%pause "):])
		if !ok || len(rest) != 0 {
			return nil
		}
		cr.x.Reset(id)
		return cr.send("refresh-client -A '" + id + ":continue'")
	}
	return nil
}

// data unescapes a piece of a pane's output and scans it.
func (cr *ctlReader) data(b []byte) {
	out := cr.out[:0]
	for _, c := range b {
		switch {
		case cr.oct > 0:
			if c < '0' || c > '7' {
				// Not tmux's escape: take it as it came.
				cr.oct = 0
				out = append(out, c)
				continue
			}
			cr.ov = cr.ov<<3 | (c - '0')
			if cr.oct++; cr.oct == 4 {
				out = append(out, cr.ov)
				cr.oct = 0
			}
		case c == '\\':
			cr.oct, cr.ov = 1, 0
		default:
			out = append(out, c)
		}
		if len(out) == cap(out) {
			cr.x.Feed(cr.pane, out, cr.emitHere)
			out = out[:0]
		}
	}
	if len(out) > 0 {
		cr.x.Feed(cr.pane, out, cr.emitHere)
	}
	cr.out = out[:0]
}

// CopiesSupported implements provider.TerminalCopies: false on a tmux
// older than 3.2, whose control mode has no pause-after (without it tmux
// holds up to 300 s of a pane's output for the client). The version is
// read once per process, as Capabilities reads it (a failure is not kept).
// A version it cannot read (a build from source) is tried: a client that
// fails is retried with backoff, as any failure.
func (p *Provider) CopiesSupported(ctx context.Context) bool {
	p.mu.Lock()
	v := p.version
	p.mu.Unlock()
	if v == "" {
		var err error
		if v, err = p.cfg.Runner.Version(ctx); err != nil {
			return false
		}
		p.mu.Lock()
		p.version = v
		p.mu.Unlock()
	}
	return copiesVersionOK(v)
}

func copiesVersionOK(v string) bool {
	m := versionRe.FindStringSubmatch(v)
	if m == nil {
		return true
	}
	major, _ := strconv.Atoi(m[1])
	minor, _ := strconv.Atoi(m[2])
	return major > 3 || major == 3 && minor >= 2
}

// visibleFormat is list-panes' line for each pane of the current window.
const visibleFormat = "#{pane_id} #{pane_active} #{window_zoomed_flag}"

// PaneVisible implements provider.TerminalCopies: one list-panes of the
// session's current window (the exact session, then ":"), with a fixed
// argv; pane is visible if it is listed there and no other pane of the
// window is zoomed. A pane ID not in tmux's form is refused.
func (p *Provider) PaneVisible(ctx context.Context, id, pane string) (bool, error) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return false, resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if got, rest, ok := paneID([]byte(pane)); !ok || got != pane || len(rest) != 0 {
		return false, resource.Errorf(resource.ErrInvalidArgument, "bad pane id", "")
	}
	out, err := p.cfg.Runner.Run(ctx, visibleArgs(id)...)
	if err != nil {
		return false, err
	}
	return paneVisible(out, pane), nil
}

func visibleArgs(id string) []string {
	return []string{"list-panes", "-t", exact(id) + ":", "-F", visibleFormat}
}

func paneVisible(out, pane string) bool {
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) == 3 && f[0] == pane {
			return f[2] == "0" || f[1] == "1"
		}
	}
	return false
}
