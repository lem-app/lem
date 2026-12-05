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
	"context"
	"crypto/rand"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/osc52"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

var _ provider.TerminalCopies = (*Provider)(nil)

// Program copy (ADR-0003 §7, the engine's part). tmux keeps set-clipboard
// off, so it drops a pane's OSC 52 (and must: with it on, tmux answers any
// pane's query from what was copied). The engine reads the panes' raw
// output itself and takes only OSC 52 sets from it (package osc52).
//
// It reads them through tmux's pipe-pane, never as a control-mode client:
// tmux 3.2 to 3.6 crash on control clients three ways (a client that
// leaves holding output, "not enough data"; a notification to a client
// still identifying, tmux issue 4980; a client that leaves while
// identifying, control_stop), each taking every session with it. A pipe
// is no client: opening and closing one sends no notification, and tmux
// writes the pane's bytes to it as they are, with set-clipboard off
// (measured on 3.2a, 3.3a, 3.4, 3.5a, 3.6a, 3.7a and 3.8: the
// implementation notes).
//
// Each pipe's command is fixed but for the path of a FIFO the engine made
// in its own directory (copyDir), `exec cat >FIFO`; tmux expands formats
// in it, so nothing else goes in, and the path is checked to hold no
// character that the shell or tmux would read. A process of the user's
// can write that FIFO, any pane's, as well as it can write any pane's
// terminal (the PTY is the user's, and tmux reads it as that pane's
// output): what the engine reads there is no more trusted than a pane's
// output, and it takes only OSC 52 sets from it, under the same checks.
//
// The pipes are open only for CopyInputWindow after a user's input (and
// from the watch's start), as the frame takes a copy only then: tmux holds
// what a pipe's reader has not read, without bound, so the engine reads
// them only while it wants them and closes them after. An input that
// opens the window waits (copyOpenWait at most) for the pipes to be open
// before it goes on to the terminal: tmux takes a pane's output for a pipe
// from the moment the pipe-pane command returns, so a set the program
// writes on that input is read. The engine opens a pipe only on a pane
// that has none (a user's own pipe is never replaced) and closes only its
// own: each carries its token in the pane option @lem-copy, set in the same
// tmux command that opens it, and checked in the one that closes it.
const (
	// CopyInputWindow is how long after a user's input the watch reads
	// the panes' output: the frame's 3 s, and a second for the input's and
	// the copy's ways over the network (a copy later than the frame's
	// window is dropped there).
	CopyInputWindow = 4 * time.Second

	// copyOpenWait bounds how long an input waits for the pipes to open
	// before it goes on to the terminal (an open is one tmux command,
	// about 3 ms).
	copyOpenWait = 300 * time.Millisecond

	// copyRefresh: while the window is open, the panes are listed again
	// (for a split, a new window: an input may have made one) this long
	// after an input, once for all the inputs meanwhile: four tmux
	// commands a second at most while a user types.
	copyRefresh = 250 * time.Millisecond

	// copyPanes bounds the pipes one watch keeps open.
	copyPanes = 64

	// copyCmdWait bounds one tmux command of the watch.
	copyCmdWait = 2 * time.Second

	// copyEndWait bounds how long an ended watch waits for its readers;
	// then it closes their FIFOs itself (a pipe's cat then dies at its
	// next write, and tmux closes the pipe).
	copyEndWait = 2 * time.Second

	// copyMarker is the pane option that carries the engine's token for
	// the pipe it opened on the pane.
	copyMarker = "@lem-copy"
)

// copyTokenRe is a pipe's token: also its FIFO's name.
var copyTokenRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

// copyPathRe is what a FIFO's path may hold: nothing the shell (word
// splitting, globbing, quoting, expansion) or tmux (formats, #) reads.
var copyPathRe = regexp.MustCompile(`^/[A-Za-z0-9/._-]+$`)

// copyCommand is a pipe's command: fixed but for the FIFO's path.
func copyCommand(fifo string) string { return "exec cat >" + fifo }

// copyOpenArgs is the tmux command that opens the pipe of token on pane,
// unless the pane has a pipe already: one command, so nothing comes
// between the check and the open. It prints the token if it opened it.
func copyOpenArgs(pane, fifo, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{?pane_pipe,,1}",
		"pipe-pane -O -t " + pane + " '" + copyCommand(fifo) + "' ; set-option -p -t " + pane + " " + copyMarker + " " + token +
			" ; display-message -p -t " + pane + " '#{" + copyMarker + "}'"}
}

// copyCloseArgs closes pane's pipe if it is still the one of token.
func copyCloseArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{==:#{" + copyMarker + "}," + token + "}",
		"pipe-pane -t " + pane + " ; set-option -p -u -t " + pane + " " + copyMarker}
}

// copyUnmarkArgs takes the token off pane if it is still there (the pipe
// is gone: closed or replaced by someone else).
func copyUnmarkArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{==:#{" + copyMarker + "}," + token + "}",
		"set-option -p -u -t " + pane + " " + copyMarker}
}

// copyListFormat is list-panes' line for each pane of the session.
const copyListFormat = "#{pane_id} #{pane_pipe} #{" + copyMarker + "}"

// copyDir is the directory of the watches' FIFOs, beside the tmux socket
// (on Linux in $XDG_RUNTIME_DIR, the user's own 0700 tmpfs): made 0700,
// and refused unless it is a real directory of the engine's user that no
// one else can enter. The first call in a process empties it: what is
// there is an earlier engine's.
func (p *Provider) copyDir() (string, error) {
	p.copyDirOnce.Do(func() {
		dir := filepath.Join(filepath.Dir(p.cfg.Sock), "lem-copy")
		if !copyPathRe.MatchString(dir) || filepath.Clean(dir) != dir {
			p.copyDirErr = fmt.Errorf("tmux: copy directory %q has characters a pipe's command cannot hold", dir)
			return
		}
		if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			p.copyDirErr = fmt.Errorf("tmux: copy directory: %w", err)
			return
		}
		fi, err := os.Lstat(dir)
		if err != nil {
			p.copyDirErr = fmt.Errorf("tmux: copy directory: %w", err)
			return
		}
		st, ok := fi.Sys().(*syscall.Stat_t)
		switch {
		case !fi.IsDir():
			p.copyDirErr = fmt.Errorf("tmux: copy directory %s is not a directory", dir)
			return
		case !ok || int(st.Uid) != os.Getuid():
			p.copyDirErr = fmt.Errorf("tmux: copy directory %s is not the engine user's", dir)
			return
		case fi.Mode().Perm() != 0o700:
			if err := os.Chmod(dir, 0o700); err != nil {
				p.copyDirErr = fmt.Errorf("tmux: copy directory: %w", err)
				return
			}
		}
		if ents, err := os.ReadDir(dir); err == nil {
			for _, e := range ents {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
		p.copyDirPath = dir
	})
	return p.copyDirPath, p.copyDirErr
}

// WatchCopies implements provider.TerminalCopies: until ctx ends, it reads
// the panes of the terminal's session through pipes (from its start, and
// from each input given to started's CopyInput, for CopyInputWindow), and
// calls emit with the pane and the base64 of each OSC 52 set they write
// (osc52's rules). It holds no copy: what emit is not given is gone. It
// returns ctx's error, or the error that ended it (the session gone).
func (p *Provider) WatchCopies(ctx context.Context, id string, started func(provider.CopyInput), emit func(pane string, b64 []byte)) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if !p.CopiesSupported(ctx) {
		return provider.ErrCopiesUnsupported
	}
	dir, err := p.copyDir()
	if err != nil {
		return fmt.Errorf("%w: %v", provider.ErrCopiesUnsupported, err)
	}
	window := p.cfg.CopyInputWindow
	if window <= 0 {
		window = CopyInputWindow
	}
	w := &pipeWatch{p: p, id: id, dir: dir, emit: emit, window: window,
		pipes: map[string]*copyPipe{}, failed: make(chan struct{})}
	w.timer = time.AfterFunc(time.Hour, w.tick)
	w.Input() // open from the start: an attachment has just come
	if started != nil {
		started(w)
	}
	select {
	case <-ctx.Done():
	case <-w.failed:
	}
	w.stop()
	if ctx.Err() != nil {
		return ctx.Err()
	}
	return w.failure()
}

// pipeWatch is one terminal's watch: its pipes, and the window they are
// open for. mu guards the state; op orders its tmux commands, so that an
// open and a close of the same window never cross.
type pipeWatch struct {
	p      *Provider
	id     string
	dir    string
	emit   func(pane string, b64 []byte)
	emitMu sync.Mutex
	window time.Duration

	op sync.Mutex

	mu      sync.Mutex
	open    bool
	until   time.Time
	timer   *time.Timer
	relist  bool                 // a list of the panes is due
	pipes   map[string]*copyPipe // the engine's open pipes, by pane
	stopped bool
	err     error
	failed  chan struct{}
	readers sync.WaitGroup
}

var _ provider.CopyInput = (*pipeWatch)(nil)

// copyPipe is one pipe the engine opened (or tried to): its FIFO, read by
// read until the pipe's cat closes it.
type copyPipe struct {
	pane  string
	token string
	fifo  string
	done  chan struct{} // read has returned

	mu sync.Mutex
	f  *os.File // the open FIFO, once a writer came
}

// Input implements provider.CopyInput: the window is open for its length
// from now. Opening it, Input opens the pipes and waits, copyOpenWait at
// most, for them; while it is open, the panes are listed again copyRefresh
// after it (once for the inputs meanwhile), for a pane it made.
func (w *pipeWatch) Input() {
	w.mu.Lock()
	if w.stopped {
		w.mu.Unlock()
		return
	}
	w.until = time.Now().Add(w.window)
	opening := !w.open
	if opening {
		w.open = true
		w.timer.Reset(w.window)
	}
	if !w.relist {
		w.relist = true
		time.AfterFunc(copyRefresh, func() {
			w.mu.Lock()
			w.relist = false
			w.mu.Unlock()
			w.sync()
		})
	}
	w.mu.Unlock()
	if !opening {
		return
	}
	synced := make(chan struct{})
	go func() {
		defer close(synced)
		w.sync()
	}()
	t := time.NewTimer(copyOpenWait)
	defer t.Stop()
	select {
	case <-synced:
	case <-t.C:
	}
}

// run runs one tmux command of the watch.
func (w *pipeWatch) run(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), copyCmdWait)
	defer cancel()
	return w.p.cfg.Runner.Run(ctx, args...)
}

// sync opens a pipe on each pane of the session that has none, while the
// window is open. A pane with a pipe that carries a token not one of this
// watch's has an earlier watch's (or a dead engine's) pipe: it is closed
// first. A pane with a pipe and no token has the user's: it is left be,
// and no copy is read from it.
func (w *pipeWatch) sync() {
	w.op.Lock()
	defer w.op.Unlock()
	w.mu.Lock()
	open := w.open && !w.stopped
	w.mu.Unlock()
	if !open {
		return
	}
	out, err := w.run("list-panes", "-s", "-t", exact(w.id), "-F", copyListFormat)
	if err != nil {
		// The session (or the server) is gone, or tmux does not answer:
		// the watch ends, and the engine starts another later.
		w.fail(fmt.Errorf("tmux: copy watch: list-panes: %w", err))
		return
	}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) < 2 {
			continue
		}
		pane := f[0]
		if got, rest, ok := paneID([]byte(pane)); !ok || got != pane || len(rest) != 0 {
			continue
		}
		token := ""
		if len(f) == 3 && copyTokenRe.MatchString(f[2]) {
			token = f[2]
		}
		w.mu.Lock()
		cp, ours := w.pipes[pane]
		n := len(w.pipes)
		w.mu.Unlock()
		if ours {
			select {
			case <-cp.done: // ended: closed or replaced by someone else
				w.forget(cp)
			default:
				continue
			}
		}
		if f[1] == "1" {
			if token == "" {
				continue // the user's own pipe
			}
			_, _ = w.run(copyCloseArgs(pane, token)...)
		}
		if n >= copyPanes {
			continue
		}
		w.openPipe(pane)
	}
}

// openPipe opens one pipe on pane, onto a fresh FIFO, unless the pane
// has a pipe by then.
func (w *pipeWatch) openPipe(pane string) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return
	}
	token := hex.EncodeToString(b[:])
	fifo := filepath.Join(w.dir, token)
	if !copyPathRe.MatchString(fifo) {
		return
	}
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		return
	}
	cp := &copyPipe{pane: pane, token: token, fifo: fifo, done: make(chan struct{})}
	w.readers.Add(1)
	go w.read(cp)
	out, err := w.run(copyOpenArgs(pane, fifo, token)...)
	if err != nil || strings.TrimSpace(out) != token {
		// Not opened (a pipe came first, or the pane went): the reader
		// waits for a writer that never comes.
		cp.unblock()
		return
	}
	w.mu.Lock()
	if w.stopped || !w.open {
		w.mu.Unlock()
		w.closePipe(cp)
		return
	}
	w.pipes[pane] = cp
	w.mu.Unlock()
}

// read reads one pipe's FIFO until its writer, the pipe's cat, closes it
// (the pipe closed or replaced, the pane gone, tmux gone), feeding what it
// reads to an Extractor of its own. The open blocks until the cat opens
// the FIFO (or unblock).
func (w *pipeWatch) read(cp *copyPipe) {
	defer w.readers.Done()
	defer close(cp.done)
	defer os.Remove(cp.fifo)
	f, err := os.OpenFile(cp.fifo, os.O_RDONLY, 0)
	if err != nil {
		return
	}
	cp.mu.Lock()
	cp.f = f
	cp.mu.Unlock()
	defer f.Close()
	x := osc52.NewExtractor()
	emit := func(b64 []byte) {
		w.emitMu.Lock()
		defer w.emitMu.Unlock()
		w.emit(cp.pane, b64)
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := f.Read(buf)
		if n > 0 {
			x.Feed(cp.pane, buf[:n], emit)
		}
		if err != nil {
			return
		}
	}
}

// unblock ends a reader whose FIFO no writer opened, or that is still
// reading: it opens the FIFO for writing and closes it (so an open that
// waits returns, and reads its end), and closes the reader's file.
func (cp *copyPipe) unblock() {
	for range 50 {
		select {
		case <-cp.done:
			return
		default:
		}
		cp.mu.Lock()
		f := cp.f
		cp.mu.Unlock()
		if f != nil {
			_ = f.Close()
		} else if fd, err := syscall.Open(cp.fifo, syscall.O_WRONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0); err == nil {
			_ = syscall.Close(fd)
		}
		select {
		case <-cp.done:
			return
		case <-time.After(10 * time.Millisecond):
		}
	}
}

// closePipe closes one of the engine's pipes, if it is still the one the
// engine opened; one whose reader has ended (closed or replaced by someone
// else) is only unmarked.
func (w *pipeWatch) closePipe(cp *copyPipe) {
	select {
	case <-cp.done:
		_, _ = w.run(copyUnmarkArgs(cp.pane, cp.token)...)
	default:
		_, _ = w.run(copyCloseArgs(cp.pane, cp.token)...)
	}
}

// forget drops an ended pipe from the watch, and its token from the pane.
func (w *pipeWatch) forget(cp *copyPipe) {
	w.mu.Lock()
	if w.pipes[cp.pane] == cp {
		delete(w.pipes, cp.pane)
	}
	w.mu.Unlock()
	_, _ = w.run(copyUnmarkArgs(cp.pane, cp.token)...)
}

// closeAll closes the watch's pipes (op is held by the caller).
func (w *pipeWatch) closeAll() {
	w.mu.Lock()
	pipes := w.pipes
	w.pipes = map[string]*copyPipe{}
	w.mu.Unlock()
	for _, cp := range pipes {
		w.closePipe(cp)
	}
}

// tick closes the window once its length has passed since the last input:
// the pipes are closed.
func (w *pipeWatch) tick() {
	w.mu.Lock()
	if w.stopped || !w.open {
		w.mu.Unlock()
		return
	}
	if d := time.Until(w.until); d > 0 {
		w.timer.Reset(d)
		w.mu.Unlock()
		return
	}
	w.open = false
	w.mu.Unlock()
	w.op.Lock()
	defer w.op.Unlock()
	w.mu.Lock()
	reopened := w.open
	w.mu.Unlock()
	if !reopened {
		w.closeAll()
	}
}

// fail ends the watch with err (the first only).
func (w *pipeWatch) fail(err error) {
	w.mu.Lock()
	defer w.mu.Unlock()
	if w.err == nil {
		w.err = err
		close(w.failed)
	}
}

func (w *pipeWatch) failure() error {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.err
}

// stop ends the watch: its pipes are closed, and its readers end
// (copyEndWait at most, then the engine closes their FIFOs itself).
func (w *pipeWatch) stop() {
	w.mu.Lock()
	w.stopped, w.open = true, false
	w.timer.Stop()
	w.mu.Unlock()
	w.op.Lock()
	all := make([]*copyPipe, 0, len(w.pipes))
	for _, cp := range w.pipes {
		all = append(all, cp)
	}
	w.closeAll()
	w.op.Unlock()
	done := make(chan struct{})
	go func() { w.readers.Wait(); close(done) }()
	select {
	case <-done:
		return
	case <-time.After(copyEndWait):
	}
	for _, cp := range all {
		cp.unblock()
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

// CopiesSupported implements provider.TerminalCopies: false on a tmux
// older than 3.2 (pipe-pane, pane options and the formats the watch's
// commands use are older, but 3.2a to 3.8 are the versions measured). The
// version is read once per process, as Capabilities reads it (a failure
// is not kept). A version it cannot read (a build from source) is tried.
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
