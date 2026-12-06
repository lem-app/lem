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
// in its own runtime directory (copyDir; copyCommand); tmux expands
// formats in it, so nothing else goes in, and the path is checked to hold
// no character that the shell or tmux would read. A process of the user's
// can write that FIFO, any pane's, as well as it can write any pane's
// terminal (the PTY is the user's, and tmux reads it as that pane's
// output): what the engine reads there is no more trusted than a pane's
// output, and it takes only OSC 52 sets from it, under the same checks.
//
// The pipes are open only for CopyInputWindow after a user's input, as the
// frame takes a copy only then, and only on the panes of the window shown:
// tmux holds what a pipe's reader has not read, without bound, so the
// engine reads them only while it wants them and closes them after; and
// it drops any copy read from a pipe it is closing, or once the window has
// passed, whether or not tmux has closed the pipe yet. An input that opens
// the window waits (copyOpenWait at most) for the pipes to be open before
// it goes on to the terminal: tmux takes a pane's output for a pipe from
// the moment the pipe-pane command returns, so a set the program writes
// on that input is read. The engine opens a pipe only on a pane that has
// none (a user's own pipe is never replaced) and closes only its own: each
// carries its token in the pane option @lem-copy, set in the same tmux
// command that opens it, and checked in the one that closes it. The tokens
// of the live watches are the engine's (copyLive): a pipe with a token
// that none of them holds is an earlier engine's, and is closed
// (sweepCopies, at every Observe).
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
	// (a split, another window chosen: an input may have made one) this
	// long after an input, once for all the inputs meanwhile: four tmux
	// commands a second at most while a user types.
	copyRefresh = 250 * time.Millisecond

	// copyPanes bounds the pipes one watch keeps open.
	copyPanes = 64

	// copyCmdWait bounds one tmux command of the watch.
	copyCmdWait = 2 * time.Second

	// copyUnblockWait: a pipe's reader still reading this long after the
	// engine closed the pipe (tmux did not run the close, or not yet) is
	// ended by the engine: the pipe's cat then dies at its next write,
	// and tmux closes the pipe.
	copyUnblockWait = 500 * time.Millisecond

	// copyEndWait bounds each of an ended watch's two waits for its
	// readers: first as their pipes close, then once it has ended them
	// itself.
	copyEndWait = 2 * time.Second

	// copyBackoff: where someone else closed the engine's pipe (a user's
	// `pipe-pane -o` closes the pipe there, whoever's it is), the engine
	// opens none for this long, so the user's next `pipe-pane -o` opens
	// theirs.
	copyBackoff = 30 * time.Second

	// copyLogEvery: a copy directory that keeps failing is logged once in
	// this long.
	copyLogEvery = 10 * time.Minute

	// copyMarker is the pane option that carries the engine's token for
	// the pipe it opened on the pane.
	copyMarker = "@lem-copy"
)

// copyTokenRe is a pipe's token: also its FIFO's name.
var copyTokenRe = regexp.MustCompile(`^[0-9a-f]{16}$`)

// copyPathRe is what a FIFO's path may hold: nothing the shell (word
// splitting, globbing, quoting, expansion) or tmux (formats, #) reads.
var copyPathRe = regexp.MustCompile(`^/[A-Za-z0-9/._-]+$`)

// copyCommand is a pipe's command: fixed but for the FIFO's path. It
// writes only to a FIFO (`[ -p ]`: a FIFO the engine has removed is not
// made again as a file), and it never waits for a reader: the shell
// opens the FIFO read-write first (fd 3, which never blocks), so its
// open for writing finds a reader at once, and closes fd 3 before cat
// runs. cat then writes to the engine alone: with the engine gone (dead
// between its open and the shell's, or the FIFO's reader ended), cat dies
// at its next write (EPIPE), and tmux closes the pipe. A shell that
// waited in its open read nothing, and tmux would hold the pane's output
// for it without bound (measured: the implementation notes).
//
// The redirections are each a bare exec's, made for good, never one
// command's: macOS's /bin/sh (bash 3.2) running `exec cat 3<>F >F 3<&-`
// keeps a copy of fd 3 open in cat (fd 12, to restore it after the
// "builtin"), so cat was its own reader and never ended (the macOS
// runner, TestSECURECopyCommandNeverWaits).
func copyCommand(fifo string) string {
	return "[ -p " + fifo + " ] && exec 3<>" + fifo + " >" + fifo + " && exec 3<&- && exec cat"
}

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

// copyStaleArgs takes an earlier engine's token off pane if the pane has
// no pipe (a late open whose shell found no FIFO leaves it), so that a
// pipe the user opens there later is never taken for that engine's.
func copyStaleArgs(pane, token string) []string {
	return []string{"if-shell", "-F", "-t", pane, "#{?pane_pipe,0,#{==:#{" + copyMarker + "}," + token + "}}",
		"set-option -p -u -t " + pane + " " + copyMarker}
}

// copyMarkerFormat is the pane's marker as a format, if it is hex digits
// only (else "-", unset included), so that what the user may set there (a
// space, a '|', a newline) cannot shift a line of list-panes.
const copyMarkerFormat = "#{?#{m/r:^[0-9a-f]+$,#{" + copyMarker + "}},#{" + copyMarker + "},-}"

// copyListFormat is list-panes' line for each pane of the window shown.
const copyListFormat = "#{pane_id} #{pane_pipe} " + copyMarkerFormat

// copyToken is the token in a marker field (copyMarkerFormat), or "".
func copyToken(f string) string {
	if copyTokenRe.MatchString(f) {
		return f
	}
	return ""
}

// DefaultCopyDir and the engine's runtime directory are per platform
// (platform_*.go): the FIFOs are never in lem-tmux's own runtime
// directory, which systemd deletes whenever lem-tmux.service stops or
// restarts while the engine runs on.

// copyDir is the directory of the watches' FIFOs (Config.CopyDir), made
// and checked again at every watch's start, so that a directory deleted
// under a running engine is made again: it and its parent, the engine's
// runtime directory, are made 0700 where missing and refused unless each
// is a real directory (lstat: no symlink) of the engine's user, the
// FIFOs' own one 0700 exactly and the parent writable by no one else. It
// is then locked for this process (copyLockDir): a second engine process
// of the same user finds it held and runs no program copy. The first
// success in a process empties it: what is there is an earlier engine's.
// A failure is not kept: the next watch tries again.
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

// errCopyDirBusy: another engine process of the user holds the FIFO
// directory (copyLockDir).
var errCopyDirBusy = errors.New("tmux: program copy: another engine process of this user holds the copy directory")

// copyLocks are the FIFO directories this process holds, each under an
// exclusive flock on the directory itself, for the process's life. The
// lock is the process's, shared by every Provider in it (an engine has
// one; a test that restarts its engine in one process has several).
var copyLocks struct {
	mu   sync.Mutex
	held map[string]*os.File
	busy map[string]bool // the last try found it held elsewhere (logged once)
}

// copyLockDir takes dir's lock for this process unless it has it. Two
// engine processes of one user (a second `lem engine run` beside the
// service, say) share Lem's tmux server and this directory: each would
// take the other's FIFOs and tokens for an earlier engine's, empty the one
// and close the other. With the lock one of them runs program copy; the
// other refuses it (its attachments are told "copy": false, its sweep
// touches nothing), says so once in its log, and takes over at a later try
// once the holder's process has ended (the kernel lets the lock go with
// it). A directory made again under the holder (a new inode) is locked
// again. flock, not a lock file: a file in the directory would be the
// sweep's to remove, and it would outlive a crash.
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
	// The directory itself, never through a symlink, and checked again on
	// the descriptor: what is locked is what privateDir checked.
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

// privateDir makes dir 0700 unless it is there, and refuses it unless it
// is a real directory (lstat: not a symlink) of the engine's user with
// none of the permission bits in deny.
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

// copyLog logs a copy watch's failure to start, once in copyLogEvery.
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

// copyRegister holds cp's token as a live watch's, before its FIFO is
// made; copyUnregister lets it go once the FIFO is gone.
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

// copyUnmarkLater: the token of cp's ended pipe could not be taken off
// its pane (the command failed: a tmux client that hung, a server that
// ran it late). It stays live, so that no sweep takes a pipe the user
// opened there since for an earlier engine's and closes it; the sweep
// tries again (sweepCopies) until the token is off or the pane is gone.
func (p *Provider) copyUnmarkLater(cp *copyPipe) {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	if p.copyUnmark == nil {
		p.copyUnmark = map[string]*copyPipe{}
	}
	p.copyUnmark[cp.token] = cp
}

// copyUnmarkPending is a copy of the tokens copyUnmarkLater holds.
func (p *Provider) copyUnmarkPending() []*copyPipe {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	cps := make([]*copyPipe, 0, len(p.copyUnmark))
	for _, cp := range p.copyUnmark {
		cps = append(cps, cp)
	}
	return cps
}

// copyUnmarked lets cp's token go: off its pane, or the pane gone.
func (p *Provider) copyUnmarked(cp *copyPipe) {
	p.copyMu.Lock()
	if p.copyUnmark[cp.token] == cp {
		delete(p.copyUnmark, cp.token)
	}
	p.copyMu.Unlock()
	p.copyUnregister(cp)
}

// copyIsLive reports whether a live watch of this engine holds token.
func (p *Provider) copyIsLive(token string) bool {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	_, ok := p.copyLive[token]
	return ok
}

// copyLiveCount is the number of tokens live watches hold (tests).
func (p *Provider) copyLiveCount() int {
	p.copyMu.Lock()
	defer p.copyMu.Unlock()
	return len(p.copyLive)
}

// copyBackOff: someone else closed the engine's pipe on pane; no pipe is
// opened there for copyBackoff.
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

// sweepCopies runs at every Observe, the engine's start included, with
// its panes: a pipe that carries an engine token no live watch of this
// engine holds is an earlier engine's (one that died with its window
// open, or a pipe whose close or open tmux ran late) and is closed; such
// a token on a pane with no pipe is taken off; and what is in the FIFO
// directory that no live watch holds is removed. Once per process it says
// so in the log if a control-mode client is attached: one an engine
// before the pipes (v0.1.5, v0.1.6) left can still crash tmux before 3.7,
// and the engine never detaches one (that is a crash path itself); only a
// restart of lem-tmux.service ends it.
//
// A process that finds the FIFO directory held by another (copyLockDir)
// does not sweep: that one's live tokens are not in copyLive. One with no
// usable directory sweeps the panes, not the directory.
// Before the rest, the tokens whose removal failed when their pipe ended
// are tried again (copyUnmarkLater): each is let go once it is off its
// pane, or the pane is gone.
func (p *Provider) sweepCopies(ctx context.Context, panes []Pane) {
	// Only a directory held elsewhere stops the sweep: with none, or one
	// that is not usable, this process runs no watch, and an earlier
	// engine's tokens and pipes are still its to take off and close.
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

// checkControlClients logs the control-mode clients once per process.
func (p *Provider) checkControlClients(ctx context.Context) {
	p.mu.Lock()
	checked := p.ctlChecked
	p.ctlChecked = true
	p.mu.Unlock()
	if !checked {
		p.logControlClients(ctx)
	}
}

// logControlClients logs the control-mode clients attached to Lem's tmux
// server, if any (see sweepCopies). It reports how many it found.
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

// WatchCopies implements provider.TerminalCopies: until ctx ends, it reads
// the panes of the window the terminal's session shows through pipes, for
// CopyInputWindow from each input given to started's CopyInput (none at
// its start: the caller gives one when an attachment's arrival is to count
// as one), and calls emit with the pane and the base64 of each OSC 52 set
// they write (osc52's rules). It holds no copy: what emit is not given is
// gone. It returns ctx's error, or the error that ended it (the session
// gone, the FIFO directory gone).
func (p *Provider) WatchCopies(ctx context.Context, id string, started func(provider.CopyInput), emit func(pane string, b64 []byte)) error {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		return resource.Errorf(resource.ErrInvalidArgument, "bad terminal id", id)
	}
	if !p.copiesVersionSupported(ctx) {
		return provider.ErrCopiesUnsupported
	}
	// The directory again, as it may have gone since the attachment's
	// CopiesSupported: a failure ends this watch and the Manager starts
	// another later (one held by another engine process is retried too).
	dir, err := p.copyDir()
	if err != nil {
		if !errors.Is(err, errCopyDirBusy) { // that one is logged once
			p.copyLog(err)
		}
		return err
	}
	// A terminal that is gone ends the watch at once (it reads nothing
	// before an input, so it would not find out until then).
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
	relist  *time.Timer            // a list of the panes due, or nil
	pipes   map[string]*copyPipe   // the engine's open pipes, by pane
	alive   map[*copyPipe]struct{} // every pipe whose reader has not ended
	stopped bool
	err     error
	failed  chan struct{}
	wg      sync.WaitGroup // readers, reapers, the syncs an input starts
}

var _ provider.CopyInput = (*pipeWatch)(nil)

// copyPipe is one pipe the engine opened (or tried to): its FIFO, read by
// read until the pipe's cat closes it or the engine ends the read.
type copyPipe struct {
	pane  string
	token string
	fifo  string
	done  chan struct{} // read has returned, and ended has run

	mu        sync.Mutex
	hold      int      // the FIFO open for reading until the reader has its own end, or -1
	f         *os.File // the reader's end, once a writer came
	closing   bool     // the engine closes it, or never opened it: its copies are dropped
	closed    bool     // the engine's close ran: tmux closed it and took the token off
	unblocked bool     // the engine ended its read itself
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

// releaseHold closes the engine's first read end of the FIFO, opened
// before the pipe's command ran so that its shell finds a reader.
func (cp *copyPipe) releaseHold() {
	cp.mu.Lock()
	fd := cp.hold
	cp.hold = -1
	cp.mu.Unlock()
	if fd >= 0 {
		_ = syscall.Close(fd)
	}
}

// Input implements provider.CopyInput: the window is open for its length
// from now. Opening it, Input opens the pipes and waits, copyOpenWait at
// most, for them; while it is open, the panes are listed again copyRefresh
// after it (once for the inputs meanwhile), for a pane it made, or another
// window chosen.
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

// reading reports whether the window is open: a copy read now is handed
// on (if its pipe is not being closed).
func (w *pipeWatch) reading() bool {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.open && !w.stopped && time.Now().Before(w.until)
}

// run runs one tmux command of the watch.
func (w *pipeWatch) run(args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), copyCmdWait)
	defer cancel()
	return w.p.cfg.Runner.Run(ctx, args...)
}

// sync lists the panes of the window the session shows, while the window
// is open: the engine's pipes on panes no longer there (another window
// chosen, a pane moved to another session or window, or gone) are
// closed, and a pipe is opened on each listed pane that has none. A pane
// whose pipe carries no token has the user's: it is left be, and no copy
// is read from it; one whose token a live watch of this engine holds
// (another terminal's session shows the same window, link-window) is that
// watch's. A pipe with any other token is an earlier engine's: it is
// closed first. A pane where someone else closed the engine's pipe is left
// be for copyBackoff.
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
		// The session (or the server) is gone, or tmux does not answer:
		// the watch ends, and the engine starts another later.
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
		if ours && cp.ended() { // closed or replaced by someone else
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

// newCopyToken is a pipe's token and its FIFO's name: 16 lowercase hex
// digits. lem uninstall removes only FIFOs of this shape from run/copy on
// darwin (install.copyFIFORE); TestCopyFIFOShape pins it.
func newCopyToken() (string, error) {
	var b [8]byte
	if _, err := rand.Read(b[:]); err != nil {
		return "", err
	}
	return hex.EncodeToString(b[:]), nil
}

// openPipe opens one pipe on pane, onto a fresh FIFO, unless the pane
// has a pipe by then. Its token is live before its FIFO is made, and the
// engine holds the FIFO open for reading before the pipe's command runs.
// It reports false when the watch cannot go on (its FIFO directory is
// gone: the watch fails, and the next one makes it again).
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
		// Not opened (a pipe came first, the pane went, or tmux did not
		// answer in time: should it run the open later, its shell finds
		// no FIFO, or a FIFO no one reads).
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

// read reads one pipe's FIFO until its writer, the pipe's cat, closes it
// (the pipe closed or replaced, the pane gone, tmux gone) or the engine
// ends the read (unblock), feeding what it reads to an Extractor of its
// own. The open blocks until the pipe's shell opens the FIFO. A copy is
// handed on only while the window is open and the engine is not closing
// the pipe: the gate holds here, whatever tmux did with the close.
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

// ended runs as a pipe's reader ends. Unless the engine ended the read
// itself, the pipe is gone (closed by the engine, by someone else, or
// with its pane), and the token comes off the pane at once (unless the
// engine's own close took it): a pipe the user opened over the engine's
// (which closes it) is then never taken for the engine's. If the engine
// did not close it and the pane is still there, someone else did: the
// engine opens none there for copyBackoff. Then the FIFO goes, and the
// token is let go.
func (w *pipeWatch) ended(cp *copyPipe) {
	cp.releaseHold()
	cp.mu.Lock()
	unblocked, closing, closed := cp.unblocked, cp.closing, cp.closed
	cp.mu.Unlock()
	// The token comes off unless the engine's own close took it, also for
	// a reader the engine ended (unblocked: its close did not happen, or
	// its open never did): only the token, never the pipe, so that a pipe
	// the user opens there later never carries it.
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

// unblock ends a pipe's reader: one that waits for a writer that never
// came (the open did not happen), or one still reading (the close did
// not happen). The FIFO is opened for writing without blocking, which
// ends an open that waits, and a byte written to it ends a read that
// waits (on every platform: on darwin a FIFO is not in Go's poller, and
// closing the file does not end a read); the reader sees it is unblocked
// and ends. Its end closed, the pipe's cat dies at its next write.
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

// closePipe closes one of the engine's pipes (op is held by the caller).
// From now its copies are dropped. The close runs only while the pane
// still carries the pipe's token; a reader that has not ended
// copyUnblockWait after it is ended by the engine (tmux did not run the
// close, or not yet).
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
	if w.open || w.stopped { // opened again meanwhile, or stop closes them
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

// stop ends the watch: its pipes are closed, and it returns once every
// reader has ended: copyEndWait for them to end with their pipes (each is
// ended copyUnblockWait after its close at most), then the engine ends
// those still reading itself, and waits copyEndWait again.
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

// waitAll waits, d at most, for the watch's goroutines.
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
// commands use are older, but 3.2a to 3.8 are the versions measured), and
// false while the FIFO directory is not usable by this process (copyDir:
// none, as with XDG_RUNTIME_DIR unset; a path a pipe's command cannot hold,
// as a macOS home with a space; not the engine user's; or held by another
// engine process), so that an attachment is not told "copy": true when no
// copy can come. The version is read once per process, as Capabilities
// reads it (a failure is not kept). A version it cannot read (a build
// from source) is tried. The directory is checked at each call.
func (p *Provider) CopiesSupported(ctx context.Context) bool {
	if !p.copiesVersionSupported(ctx) {
		return false
	}
	if _, err := p.copyDir(); err != nil {
		if !errors.Is(err, errCopyDirBusy) { // that one is logged once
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
