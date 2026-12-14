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
	"log"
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

// set-clipboard stays off (with it on, tmux answers any pane's query from the clipboard), so the engine reads
// pane output itself through pipe-pane, never as a control-mode client: tmux 3.2 to 3.6 crash on those.
// tmux holds unread pipe output without bound, so pipes are open only for CopyInputWindow after input.
const (
	// The frame's 3 s plus a second for the network.
	CopyInputWindow = 4 * time.Second

	copyOpenWait = 300 * time.Millisecond

	copyRefresh = 250 * time.Millisecond

	copyPanes = 64

	copyCmdWait = 2 * time.Second

	// Ending the reader makes the pipe's cat die at its next write, and tmux then closes the pipe.
	copyUnblockWait = 500 * time.Millisecond

	copyEndWait = 2 * time.Second

	// A user's `pipe-pane -o` closes whoever's pipe is there; backing off lets their next one open theirs.
	copyBackoff = 30 * time.Second

	copyLogEvery = 10 * time.Minute

	copyMarker = "@lem-copy"
)

var copyTokenRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

// Nothing the shell or tmux (formats, #) would read.
var copyPathRe = regexp.MustCompile(`^/[A-Za-z0-9/._-]+$`)

// The FIFO is opened read-write on fd 3 first so the write open never blocks: tmux would hold the pane's
// output without bound for a waiting shell. Bare execs because macOS /bin/sh (bash 3.2) keeps a copy of fd 3 in cat.
func copyCommand(fifo string) string {
	return "[ -p " + fifo + " ] && exec 3<>" + fifo + " >" + fifo + " && exec 3<&- && exec cat"
}

// One command, so nothing comes between the check for an existing pipe and the open.
func copyOpenArgs(pane, fifo, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{?pane_pipe,,1}",
		"pipe-pane -O -t " + pane + " '" + copyCommand(fifo) + "' ; set-option -p -t " + pane + " " + copyMarker + " " + token +
			" ; display-message -p -t " + pane + " '#{" + copyMarker + "}'"}
}

func copyCloseArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{==:#{" + copyMarker + "}," + token + "}",
		"pipe-pane -t " + pane + " ; set-option -p -u -t " + pane + " " + copyMarker}
}

func copyUnmarkArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{==:#{" + copyMarker + "}," + token + "}",
		"set-option -p -u -t " + pane + " " + copyMarker}
}

// So a pipe the user opens there later is never taken for that engine's.
func copyStaleArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{?pane_pipe,0,#{==:#{" + copyMarker + "}," + token + "}}",
		"set-option -p -u -t " + pane + " " + copyMarker}
}

// Hex digits only, so what a user sets there cannot shift a list-panes line.
const copyMarkerFormat = "#{?#{m/r:^[0-9a-f]+$,#{" + copyMarker + "}},#{" + copyMarker + "},-}"

const copyListFormat = "#{pane_id} #{pane_pipe} " + copyMarkerFormat

func copyToken(f string) string {
	if copyTokenRe.MatchString(f) {
		return f
	}
	return ""
}

// Never in lem-tmux's runtime directory, which systemd deletes whenever lem-tmux.service stops or restarts.

// Checked again at every watch's start, so a directory deleted under a running engine is made again.
func (p *Provider) copyDir() (string, error) {
	dir := p.cfg.CopyDir
	if dir == "" {
		return "", fmt.Errorf("%w: no runtime directory for the copy FIFOs", provider.ErrCopiesUnsupported)
	}
	if !copyPathRe.MatchString(dir) || filepath.Clean(dir) != dir {
		return "", fmt.Errorf("%w: copy directory %q has characters a pipe's command cannot hold", provider.ErrCopiesUnsupported, dir)
	}
	p.copyDirMu.Lock()
	defer p.copyDirMu.Unlock()
	if err := privateDir(filepath.Dir(dir), 0o022); err != nil {
		return "", err
	}
	if err := privateDir(dir, 0o077); err != nil {
		return "", err
	}
	if err := copyLockDir(dir); err != nil {
		return "", err
	}
	if !p.copySwept {
		if ents, err := os.ReadDir(dir); err == nil {
			for _, e := range ents {
				_ = os.Remove(filepath.Join(dir, e.Name()))
			}
		}
		p.copySwept = true
	}
	return dir, nil
}

var errCopyDirBusy = errors.New("tmux: program copy: another engine process of this user holds the copy directory")

// The lock is the process's, shared by every Provider in it.
var copyLocks struct {
	mu   sync.Mutex
	held map[string]*os.File
	busy map[string]bool
}

// Two engine processes of one user would take each other's FIFOs for an earlier engine's; one holds the lock.
// flock, not a lock file: a file would be the sweep's to remove and would outlive a crash.
func copyLockDir(dir string) error {
	copyLocks.mu.Lock()
	defer copyLocks.mu.Unlock()
	if f := copyLocks.held[dir]; f != nil {
		var held, now syscall.Stat_t
		if syscall.Fstat(int(f.Fd()), &held) == nil && syscall.Lstat(dir, &now) == nil &&
			held.Dev == now.Dev && held.Ino == now.Ino {
			return nil
		}
		_ = f.Close()
		delete(copyLocks.held, dir)
	}
	// Never through a symlink, and checked again on the descriptor: what is locked is what privateDir checked.
	fd, err := syscall.Open(dir, syscall.O_RDONLY|syscall.O_DIRECTORY|syscall.O_NOFOLLOW|syscall.O_CLOEXEC, 0)
	if err != nil {
		return fmt.Errorf("tmux: copy directory: %w", err)
	}
	f := os.NewFile(uintptr(fd), dir)
	var st syscall.Stat_t
	if err := syscall.Fstat(fd, &st); err != nil || st.Mode&syscall.S_IFMT != syscall.S_IFDIR ||
		int(st.Uid) != os.Geteuid() || st.Mode&0o077 != 0 {
		_ = f.Close()
		return fmt.Errorf("tmux: copy directory %s: not a private directory of the engine's user", dir)
	}
	if err := syscall.Flock(fd, syscall.LOCK_EX|syscall.LOCK_NB); err != nil {
		_ = f.Close()
		if !errors.Is(err, syscall.EWOULDBLOCK) {
			return fmt.Errorf("tmux: copy directory: lock: %w", err)
		}
		if !copyLocks.busy[dir] {
			if copyLocks.busy == nil {
				copyLocks.busy = map[string]bool{}
			}
			copyLocks.busy[dir] = true
			log.Printf("tmux: program copy is off in this engine process (pid %d): another engine process of this user holds %s, and runs it for Lem's terminals", os.Getpid(), dir)
		}
		return errCopyDirBusy
	}
	if copyLocks.busy[dir] {
		delete(copyLocks.busy, dir)
		log.Printf("tmux: program copy is on again in this engine process (pid %d): %s is free", os.Getpid(), dir)
	}
	if copyLocks.held == nil {
		copyLocks.held = map[string]*os.File{}
	}
	copyLocks.held[dir] = f
	return nil
}

func privateDir(dir string, deny os.FileMode) error {
	if err := os.Mkdir(dir, 0o700); err == nil {
		if err := os.Chmod(dir, 0o700); err != nil { // the umask
			return fmt.Errorf("tmux: copy directory: %w", err)
		}
	} else if !errors.Is(err, os.ErrExist) {
		return fmt.Errorf("tmux: copy directory: %w", err)
	}
	fi, err := os.Lstat(dir)
	if err != nil {
		return fmt.Errorf("tmux: copy directory: %w", err)
	}
	st, ok := fi.Sys().(*syscall.Stat_t)
	switch {
	case !fi.IsDir():
		return fmt.Errorf("tmux: copy directory %s is not a directory (a symlink?)", dir)
	case !ok || int(st.Uid) != os.Geteuid():
		return fmt.Errorf("tmux: copy directory %s is not the engine user's", dir)
	case fi.Mode().Perm()&deny != 0:
		return fmt.Errorf("tmux: copy directory %s has mode %v", dir, fi.Mode().Perm())
	}
	return nil
}

func (p *Provider) copyLog(err error) {
	p.copyMu.Lock()
	now := time.Now()
	if !p.copyLogged.IsZero() && now.Sub(p.copyLogged) < copyLogEvery {
		p.copyQuiet++
		p.copyMu.Unlock()
		return
	}
	quiet := p.copyQuiet
	p.copyLogged, p.copyQuiet = now, 0
	p.copyMu.Unlock()
	log.Printf("tmux: program copy: %v (%d more not logged)", err, quiet)
}

func (p *Provider) copyRegister(cp *copyPipe) {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	if p.copyLive == nil {
		p.copyLive = map[string]*copyPipe{}
	}
	p.copyLive[cp.token] = cp
}

func (p *Provider) copyUnregister(cp *copyPipe) {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	if p.copyLive[cp.token] == cp {
		delete(p.copyLive, cp.token)
	}
}

// It stays live so no sweep takes a pipe the user opened there since for an earlier engine's.
func (p *Provider) copyUnmarkLater(cp *copyPipe) {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	if p.copyUnmark == nil {
		p.copyUnmark = map[string]*copyPipe{}
	}
	p.copyUnmark[cp.token] = cp
}

func (p *Provider) copyUnmarkPending() []*copyPipe {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	cps := make([]*copyPipe, 0, len(p.copyUnmark))
	for _, cp := range p.copyUnmark {
		cps = append(cps, cp)
	}
	return cps
}

func (p *Provider) copyUnmarked(cp *copyPipe) {
	p.copyMu.Lock()
	if p.copyUnmark[cp.token] == cp {
		delete(p.copyUnmark, cp.token)
	}
	p.copyMu.Unlock()
	p.copyUnregister(cp)
}

func (p *Provider) copyIsLive(token string) bool {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	_, ok := p.copyLive[token]
	return ok
}

func (p *Provider) copyLiveCount() int {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	return len(p.copyLive)
}

func (p *Provider) copyBackOff(pane string) {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	if p.copyBackoff == nil {
		p.copyBackoff = map[string]time.Time{}
	}
	p.copyBackoff[pane] = time.Now().Add(copyBackoff)
}

func (p *Provider) copyBackedOff(pane string) bool {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	until, ok := p.copyBackoff[pane]
	if ok && !time.Now().Before(until) {
		delete(p.copyBackoff, pane)
		return false
	}
	return ok
}

// A control-mode client left by an older engine can still crash tmux before 3.7, and detaching one is a
// crash path itself: only a restart of lem-tmux.service ends it, so it is only logged.
func (p *Provider) sweepCopies(ctx context.Context, panes []Pane) {
	// Only a directory held elsewhere stops the sweep: that process's live tokens are not in copyLive.
	_, err := p.copyDir()
	if errors.Is(err, errCopyDirBusy) {
		p.checkControlClients(ctx)
		return
	}
	owned := err == nil
	if pending := p.copyUnmarkPending(); len(pending) > 0 {
		there := make(map[string]bool, len(panes))
		for _, pn := range panes {
			there[pn.ID] = true
		}
		for _, cp := range pending {
			if !there[cp.pane] {
				p.copyUnmarked(cp)
				continue
			}
			cctx, cancel := context.WithTimeout(ctx, copyCmdWait)
			_, err := p.cfg.Runner.Run(cctx, copyUnmarkArgs(cp.pane, cp.token)...)
			cancel()
			if err == nil {
				p.copyUnmarked(cp)
			}
		}
	}
	for _, pn := range panes {
		if pn.CopyToken == "" || p.copyIsLive(pn.CopyToken) {
			continue
		}
		args := copyStaleArgs(pn.ID, pn.CopyToken)
		if pn.Pipe {
			args = copyCloseArgs(pn.ID, pn.CopyToken)
		}
		cctx, cancel := context.WithTimeout(ctx, copyCmdWait)
		_, _ = p.cfg.Runner.Run(cctx, args...)
		cancel()
	}
	if dir := p.cfg.CopyDir; owned {
		if fi, err := os.Lstat(dir); err == nil && fi.IsDir() {
			if ents, err := os.ReadDir(dir); err == nil {
				for _, e := range ents {
					if !p.copyIsLive(e.Name()) {
						_ = os.Remove(filepath.Join(dir, e.Name()))
					}
				}
			}
		}
	}
	p.checkControlClients(ctx)
}

func (p *Provider) checkControlClients(ctx context.Context) {
	p.mu.Lock()
	checked := p.ctlChecked
	p.ctlChecked = true
	p.mu.Unlock()
	if !checked {
		p.logControlClients(ctx)
	}
}

func (p *Provider) logControlClients(ctx context.Context) int {
	cctx, cancel := context.WithTimeout(ctx, copyCmdWait)
	defer cancel()
	out, err := p.cfg.Runner.Run(cctx, "list-clients", "-F", "#{client_control_mode} #{client_pid}")
	if err != nil {
		return 0
	}
	var pids []string
	for _, line := range strings.Split(out, "\n") {
		if pid, ok := strings.CutPrefix(line, "1 "); ok {
			pids = append(pids, pid)
		}
	}
	if len(pids) > 0 {
		log.Printf("tmux: %d control-mode client(s) attached to Lem's tmux server (pids %s): an older engine (v0.1.5, v0.1.6) or a tool of the user's attached them; on tmux before 3.7 they can crash the server and every terminal with it. The engine leaves them be (detaching one can crash it too); restarting Lem's tmux server when no terminal is in use ends them, and every terminal (docs/operations/upgrade.md)",
			len(pids), strings.Join(pids, ","))
	}
	return len(pids)
}

func (p *Provider) WatchCopies(ctx context.Context, id string, started func(provider.CopyInput), emit func(pane string, b64 []byte)) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if !p.copiesVersionSupported(ctx) {
		return provider.ErrCopiesUnsupported
	}
	// The directory again: it may have gone since the attachment's CopiesSupported.
	dir, err := p.copyDir()
	if err != nil {
		if !errors.Is(err, errCopyDirBusy) {
			p.copyLog(err)
		}
		return err
	}
	// A gone terminal ends the watch at once: it reads nothing before an input, so it would not find out until then.
	hctx, cancel := context.WithTimeout(ctx, copyCmdWait)
	_, err = p.cfg.Runner.Run(hctx, "has-session", "-t", exact(id))
	cancel()
	if err != nil {
		return fmt.Errorf("tmux: copy watch: %w", err)
	}
	w := &pipeWatch{p: p, id: id, dir: dir, emit: emit, window: p.cfg.CopyInputWindow,
		pipes: map[string]*copyPipe{}, alive: map[*copyPipe]struct{}{}, failed: make(chan struct{})}
	w.timer = time.AfterFunc(time.Hour, w.tick)
	w.timer.Stop()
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

// mu guards the state; op orders the tmux commands, so an open and a close of the same window never cross.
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
	relist  *time.Timer
	pipes   map[string]*copyPipe
	alive   map[*copyPipe]struct{}
	stopped bool
	err     error
	failed  chan struct{}
	wg      sync.WaitGroup
}

var _ provider.CopyInput = (*pipeWatch)(nil)

type copyPipe struct {
	pane  string
	token string
	fifo  string
	done  chan struct{}

	mu        sync.Mutex
	hold      int
	f         *os.File
	closing   bool
	closed    bool
	unblocked bool
}

func (cp *copyPipe) ended() bool {
	select {
	case <-cp.done:
		return true
	default:
		return false
	}
}

func (cp *copyPipe) isClosing() bool {
	cp.mu.Lock()
	defer cp.mu.Unlock()
	return cp.closing
}

// Opened before the pipe's command ran, so its shell finds a reader.
func (cp *copyPipe) releaseHold() {
	cp.mu.Lock()
	fd := cp.hold
	cp.hold = -1
	cp.mu.Unlock()
	if fd >= 0 {
		_ = syscall.Close(fd)
	}
}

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
	if w.relist == nil {
		w.wg.Add(1)
		w.relist = time.AfterFunc(copyRefresh, func() {
			defer w.wg.Done()
			w.mu.Lock()
			w.relist = nil
			w.mu.Unlock()
			w.sync()
		})
	}
	var synced chan struct{}
	if opening {
		synced = make(chan struct{})
		w.wg.Add(1)
		go func() {
			defer w.wg.Done()
			defer close(synced)
			w.sync()
		}()
	}
	w.mu.Unlock()
	if !opening {
		return
	}
	t := time.NewTimer(copyOpenWait)
	defer t.Stop()
	select {
	case <-synced:
	case <-t.C:
	}
}

func (w *pipeWatch) reading() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.open && !w.stopped && time.Now().Before(w.until)
}

func (w *pipeWatch) run(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), copyCmdWait)
	defer cancel()
	return w.p.cfg.Runner.Run(ctx, args...)
}

// A pane whose pipe carries no token is the user's: it is left be, and nothing is read from it.
func (w *pipeWatch) sync() {
	w.op.Lock()
	defer w.op.Unlock()
	w.mu.Lock()
	open := w.open && !w.stopped
	w.mu.Unlock()
	if !open {
		return
	}
	out, err := w.run("list-panes", "-t", exact(w.id)+":", "-F", copyListFormat)
	if err != nil {
		w.fail(fmt.Errorf("tmux: copy watch: list-panes: %w", err))
		return
	}
	type listed struct {
		pane  string
		pipe  bool
		token string
	}
	var panes []listed
	shown := map[string]bool{}
	for _, line := range strings.Split(out, "\n") {
		f := strings.Fields(line)
		if len(f) != 3 {
			continue
		}
		if got, rest, ok := paneID([]byte(f[0])); !ok || got != f[0] || len(rest) != 0 {
			continue
		}
		panes = append(panes, listed{pane: f[0], pipe: f[1] == "1", token: copyToken(f[2])})
		shown[f[0]] = true
	}
	w.mu.Lock()
	var away []*copyPipe
	for pane, cp := range w.pipes {
		if !shown[pane] {
			delete(w.pipes, pane)
			away = append(away, cp)
		}
	}
	w.mu.Unlock()
	for _, cp := range away {
		w.closePipe(cp)
	}
	for _, l := range panes {
		w.mu.Lock()
		cp, ours := w.pipes[l.pane]
		if ours && cp.ended() {
			delete(w.pipes, l.pane)
			ours = false
		}
		n := len(w.pipes)
		w.mu.Unlock()
		if ours || w.p.copyBackedOff(l.pane) {
			continue
		}
		if l.pipe {
			if l.token == "" || w.p.copyIsLive(l.token) {
				continue
			}
			_, _ = w.run(copyCloseArgs(l.pane, l.token)...)
		}
		if n >= copyPanes {
			continue
		}
		if !w.openPipe(l.pane) {
			return
		}
	}
}

// lem uninstall removes only FIFOs of this shape (install.copyFIFORE): keep the two in step.
func newCopyToken() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// The token is live before its FIFO is made, and the FIFO is held open for reading before the pipe's command runs.
func (w *pipeWatch) openPipe(pane string) bool {
	token, err := newCopyToken()
	if err != nil {
		return true
	}
	fifo := filepath.Join(w.dir, token)
	if !copyPathRe.MatchString(fifo) {
		return true
	}
	cp := &copyPipe{pane: pane, token: token, fifo: fifo, done: make(chan struct{}), hold: -1}
	w.p.copyRegister(cp)
	if err := syscall.Mkfifo(fifo, 0o600); err != nil {
		w.p.copyUnregister(cp)
		w.fail(fmt.Errorf("tmux: copy watch: %w", err))
		return false
	}
	hold, err := syscall.Open(fifo, syscall.O_RDONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0)
	if err != nil {
		_ = os.Remove(fifo)
		w.p.copyUnregister(cp)
		w.fail(fmt.Errorf("tmux: copy watch: %w", err))
		return false
	}
	cp.hold = hold
	w.mu.Lock()
	w.alive[cp] = struct{}{}
	w.mu.Unlock()
	w.wg.Add(1)
	go w.read(cp)
	out, err := w.run(copyOpenArgs(pane, fifo, token)...)
	if err != nil || strings.TrimSpace(out) != token {
		cp.mu.Lock()
		cp.closing = true
		cp.mu.Unlock()
		cp.unblock()
		return true
	}
	w.mu.Lock()
	if w.stopped || !w.open {
		w.mu.Unlock()
		w.closePipe(cp)
		return true
	}
	w.pipes[pane] = cp
	w.mu.Unlock()
	return true
}

// A copy is handed on only while the window is open and the pipe is not closing: the gate holds here,
// whatever tmux did with the close.
func (w *pipeWatch) read(cp *copyPipe) {
	defer w.wg.Done()
	defer close(cp.done)
	defer w.ended(cp)
	f, err := os.OpenFile(cp.fifo, os.O_RDONLY, 0)
	cp.releaseHold()
	if err != nil {
		return
	}
	cp.mu.Lock()
	if cp.unblocked {
		cp.mu.Unlock()
		_ = f.Close()
		return
	}
	cp.f = f
	cp.mu.Unlock()
	defer f.Close()
	x := osc52.NewExtractor()
	emit := func(b64 []byte) {
		if cp.isClosing() || !w.reading() {
			return
		}
		w.emitMu.Lock()
		defer w.emitMu.Unlock()
		w.emit(cp.pane, b64)
	}
	buf := make([]byte, 32<<10)
	for {
		n, err := f.Read(buf)
		cp.mu.Lock()
		unblocked := cp.unblocked
		cp.mu.Unlock()
		if unblocked {
			return
		}
		if n > 0 {
			x.Feed(cp.pane, buf[:n], emit)
		}
		if err != nil {
			return
		}
	}
}

// The token comes off at once, so a pipe the user opened over the engine's is never taken for the engine's.
func (w *pipeWatch) ended(cp *copyPipe) {
	cp.releaseHold()
	cp.mu.Lock()
	unblocked, closing, closed := cp.unblocked, cp.closing, cp.closed
	cp.mu.Unlock()
	later := false
	if !closed {
		_, err := w.run(copyUnmarkArgs(cp.pane, cp.token)...)
		switch {
		case err != nil:
			later = true // the token stays live until it is off the pane
		case !closing && !unblocked:
			w.p.copyBackOff(cp.pane)
		}
	}
	_ = os.Remove(cp.fifo)
	if later {
		w.p.copyUnmarkLater(cp)
	} else {
		w.p.copyUnregister(cp)
	}
	w.mu.Lock()
	delete(w.alive, cp)
	w.mu.Unlock()
}

// A written byte ends a waiting read on every platform: on darwin a FIFO is not in Go's poller,
// and closing the file does not end a read.
func (cp *copyPipe) unblock() {
	cp.mu.Lock()
	cp.unblocked = true
	f := cp.f
	cp.mu.Unlock()
	if cp.ended() {
		return
	}
	if fd, err := syscall.Open(cp.fifo, syscall.O_WRONLY|syscall.O_NONBLOCK|syscall.O_CLOEXEC, 0); err == nil {
		_, _ = syscall.Write(fd, []byte{0})
		_ = syscall.Close(fd)
	}
	if f != nil {
		_ = f.Close()
	}
}

// op is held by the caller.
func (w *pipeWatch) closePipe(cp *copyPipe) {
	cp.mu.Lock()
	cp.closing = true
	cp.mu.Unlock()
	if cp.ended() {
		return
	}
	if _, err := w.run(copyCloseArgs(cp.pane, cp.token)...); err == nil {
		cp.mu.Lock()
		cp.closed = true
		cp.mu.Unlock()
	}
	w.wg.Add(1)
	go func() {
		defer w.wg.Done()
		t := time.NewTimer(copyUnblockWait)
		defer t.Stop()
		select {
		case <-cp.done:
		case <-t.C:
			cp.unblock()
		}
	}()
}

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
	if w.open || w.stopped {
		w.mu.Unlock()
		return
	}
	pipes := w.pipes
	w.pipes = map[string]*copyPipe{}
	w.mu.Unlock()
	for _, cp := range pipes {
		w.closePipe(cp)
	}
}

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

func (w *pipeWatch) stop() {
	w.mu.Lock()
	w.stopped, w.open = true, false
	w.timer.Stop()
	if w.relist != nil && w.relist.Stop() {
		w.relist = nil
		w.wg.Done()
	}
	w.mu.Unlock()
	w.op.Lock()
	w.mu.Lock()
	pipes := w.pipes
	w.pipes = map[string]*copyPipe{}
	w.mu.Unlock()
	for _, cp := range pipes {
		w.closePipe(cp)
	}
	w.op.Unlock()
	if w.waitAll(copyEndWait) {
		return
	}
	w.mu.Lock()
	var alive []*copyPipe
	for cp := range w.alive {
		alive = append(alive, cp)
	}
	w.mu.Unlock()
	for _, cp := range alive {
		cp.unblock()
	}
	if !w.waitAll(copyEndWait) {
		log.Printf("tmux: copy watch on %s: a reader still running after its end", w.id)
	}
}

func (w *pipeWatch) waitAll(d time.Duration) bool {
	done := make(chan struct{})
	go func() { w.wg.Wait(); close(done) }()
	t := time.NewTimer(d)
	defer t.Stop()
	select {
	case <-done:
		return true
	case <-t.C:
		return false
	}
}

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

// False before tmux 3.2 and while the FIFO directory is unusable, so an attachment is never told
// "copy": true when no copy can come. A version that cannot be read (a source build) is tried.
func (p *Provider) CopiesSupported(ctx context.Context) bool {
	if !p.copiesVersionSupported(ctx) {
		return false
	}
	if _, err := p.copyDir(); err != nil {
		if !errors.Is(err, errCopyDirBusy) {
			p.copyLog(err)
		}
		return false
	}
	return true
}

func (p *Provider) copiesVersionSupported(ctx context.Context) bool {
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

const visibleFormat = "#{pane_id} #{pane_active} #{window_zoomed_flag}"

// A pane is visible only if it is listed and no other pane of the window is zoomed.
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
