// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The holder: one long-lived process a user that owns the shells' terminals, so that an engine
// restart, upgrade or crash leaves them running. The engine is its only client, over a Unix
// socket private to the user. What a terminal shows lives in the holder's memory and goes to
// subscribers; none of it is written to a file or a log line.
package ptyholder

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"
	"unicode/utf8"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/pty"
	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/screen"
)

type Config struct {
	// The socket's directory is made if absent and must be the user's alone.
	Socket string
	// The login shell and home of the user the holder runs as, and the account's name when it
	// is known.
	User     hostuser.Account
	UserName string
	// nil in a build without an emulator: the holder answers and creates no terminal.
	NewScreen NewScreen
	Limits    Limits
	// What shells inherit; nil is the holder's own environment.
	Env []string
	// Diagnostics only. nil discards them.
	Logf func(format string, args ...any)

	// The only user whose connections are taken; the holder's own unless a test says otherwise.
	peerUID *int
	// The protocol version spoken; the build's own unless a test says otherwise.
	version int
	// Answers as a holder from before guests' snapshots were kept apart, for a test.
	mixedGuests bool
	// The host's processes and the terminal's size; the kernel's unless a test says otherwise.
	procs   *procTable
	setsize func(*os.File, *unix.Winsize) error
}

// procTable is what the holder asks of the host about processes it did not start itself.
type procTable struct {
	// The processes of a session that still run; false when they cannot be listed.
	list func(sid int) ([]proc, bool)
	// Signals p if it is still the process that was listed, in that session.
	signal func(p proc, sid int, sigs ...syscall.Signal) bool
	// Signals a process group.
	group func(pgid int, sig syscall.Signal)
	// Returns when the child pid has exited, and leaves it to be collected.
	await func(pid int) error
}

var hostProcs = procTable{
	list:   sessionProcs,
	signal: signalProc,
	group:  func(pgid int, sig syscall.Signal) { _ = syscall.Kill(-pgid, sig) },
	await:  awaitExit,
}

type Server struct {
	cfg     Config
	lim     Limits
	id      Info
	env     []string
	uid     int
	procs   procTable
	setsize func(*os.File, *unix.Winsize) error

	mu    sync.Mutex
	terms map[string]*term
	// Terminals being made.
	creating map[string]*making
	// The holder is ending: no terminal is made or kept from here on.
	stopping bool
	conns    int

	used, usedPeak, peakOfTerm, resyncs, restarts, viewSnaps, crowdedOut atomic.Int64
	// The emulator cannot make a screen for any terminal, and said why once.
	noEmulator atomic.Bool

	snapMu sync.Mutex
	// Bytes of snapshots held by the owner's subscribers, and by guests'.
	snapAll  [2]int64
	snapPeak int64
}

// making is a terminal on its way: done closes when it is there, has failed, or was ended
// because it was closed before it was there.
type making struct {
	done   chan struct{}
	closed bool
}

const helloTimeout = 5 * time.Second

func noteMax(a *atomic.Int64, v int64) {
	for {
		old := a.Load()
		if v <= old || a.CompareAndSwap(old, v) {
			return
		}
	}
}

func (s *Server) charge(n int64) { noteMax(&s.usedPeak, s.used.Add(n)) }

// reserve counts n more bytes waiting for subscribers unless the machine's bound would be
// passed: terminals share the count, so the check and the add are one step. A quarter of the
// bound is the typists' alone.
func (s *Server) reserve(n int64, view bool) bool {
	bound := s.lim.MachineQueue
	if view {
		bound -= bound / 4
	}
	for {
		old := s.used.Load()
		if old+n > bound {
			return false
		}
		if s.used.CompareAndSwap(old, old+n) {
			noteMax(&s.usedPeak, old+n)
			return true
		}
	}
}

func (s *Server) notePeakOfTerm(n int64) { noteMax(&s.peakOfTerm, n) }

// admit counts n more bytes of the snapshots that subscribers of to's class hold of its
// terminal, unless that class's bound would be passed, with t.mu held: to.short then says
// which. The owner's are counted against Snapshots and guests' against GuestSnapshots, and a
// snapshot that both hold is counted in both: what guests hold never takes the owner's room,
// and the owner never waits for a guest.
//
// A guest who can type decides how large a shared terminal's snapshots are (a screen of 1000
// by 1000 cells whose colours alternate is described in some 58 MiB), and a snapshot is held
// until the slowest subscriber it was given to has it. So within a class each terminal's first
// is let through past the bound, up to twice it in all: one terminal's, however large, does
// not keep another's waiting, and every terminal can be drawn. Past its first, a terminal has
// at most half the bound, and all terminals together the bound. last is a terminal's last
// snapshot, at its shell's exit, which is taken as its first.
func (s *Server) admit(to *sub, n int64, last bool) bool {
	t, c := to.t, to.class()
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	bound := s.lim.Snapshots
	if c == guests {
		bound = s.lim.GuestSnapshots
	}
	all := s.snapAll[c]
	if last && c == owners {
		// The owner is never sent an exit in place of the screen.
	} else if last || t.shots[c] == 0 {
		if all+n > 2*bound {
			to.short = shortOfAll
			return false
		}
	} else if t.shots[c]+n > bound/2 {
		to.short = shortOfTerm
		return false
	} else if all+n > bound {
		to.short = shortOfAll
		return false
	}
	s.snapAll[c] += n
	t.shots[c] += n
	s.snapPeak = max(s.snapPeak, s.snapAll[owners]+s.snapAll[guests])
	return true
}

// unadmit gives back n bytes of t's snapshots of class c, with t.mu held.
func (s *Server) unadmit(t *term, c class, n int64) {
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	s.snapAll[c] -= n
	t.shots[c] -= n
}

// makeRoom ends one subscription that holds a snapshot and has taken nothing of it for
// StallWait, for the typist to, which was refused one: a viewer's before a typist's, and the
// one stalled longest. Only one of to's own class, so that nothing a guest does ends the
// owner's, and only where its room is what to is short of. One that reads is left to finish,
// however slowly: ended, it would begin again, and two slow ones could end each other for ever.
// So is one whose shell has exited: it could not attach again for the terminal's last screen.
// It is called with no lock held.
func (s *Server) makeRoom(to *sub, short shortage) {
	terms := []*term{to.t}
	if short == shortOfAll {
		s.mu.Lock()
		for _, t := range s.terms {
			terms = append(terms, t)
		}
		s.mu.Unlock()
	}
	var out *sub
	var since time.Time
	for _, t := range terms {
		t.mu.Lock()
		for o := range t.subs {
			if o.class() != to.class() || o.last || o.shot == nil || o.writeBegan.IsZero() || time.Since(o.writeBegan) < s.lim.StallWait {
				continue
			}
			if out == nil || o.view && !out.view || o.view == out.view && o.writeBegan.Before(since) {
				out, since = o, o.writeBegan
			}
		}
		t.mu.Unlock()
	}
	if out != nil {
		out.close()
	}
}

func (s *Server) logf(format string, args ...any) {
	if s.cfg.Logf != nil {
		s.cfg.Logf(format, args...)
	}
}

// DefaultSocket is where the holder of the engine's user listens: under the user's runtime
// directory, or on macOS, which has none, under the account's home. "" when that is not known.
func DefaultSocket(home string) string {
	if defaultSocketInHome {
		if filepath.IsAbs(home) {
			return filepath.Join(filepath.Clean(home), ".local", "lib", "lem", "run", "holder", "holder.sock")
		}
		return ""
	}
	if rt := os.Getenv("XDG_RUNTIME_DIR"); filepath.IsAbs(rt) {
		return filepath.Join(filepath.Clean(rt), "lem-holder", "holder.sock")
	}
	return ""
}

// The directory must be the user's and closed to everyone else, or another user could put a
// holder of their own at the path and be handed the browser's keystrokes.
func checkDir(sock string, uid int) error {
	return hostuser.CheckSocketDir("holder socket", sock, uid, 0o077)
}

// Serve runs the holder until ctx ends. Terminals end with it.
func Serve(ctx context.Context, cfg Config) error {
	uid := os.Geteuid()
	dir := filepath.Dir(cfg.Socket)
	if err := os.Mkdir(dir, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return fmt.Errorf("holder socket directory: %w", err)
	}
	if err := checkDir(cfg.Socket, uid); err != nil {
		return err
	}
	// Held for the holder's life: a second holder must not unlink the first one's socket.
	lock, err := os.OpenFile(filepath.Join(dir, "holder.lock"), os.O_CREATE|os.O_RDWR|syscall.O_NOFOLLOW, 0o600)
	if err != nil {
		return err
	}
	defer lock.Close()
	if err := unix.Flock(int(lock.Fd()), unix.LOCK_EX|unix.LOCK_NB); err != nil {
		return fmt.Errorf("another holder has %s", dir)
	}
	if err := os.Remove(cfg.Socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ln, err := net.Listen("unix", cfg.Socket)
	if err != nil {
		return err
	}
	defer ln.Close()
	if err := os.Chmod(cfg.Socket, 0o600); err != nil {
		return err
	}
	if cfg.version == 0 {
		cfg.version = Version
	}
	s := &Server{cfg: cfg, lim: cfg.Limits.withDefaults(), terms: map[string]*term{}, creating: map[string]*making{}, uid: uid,
		procs: hostProcs, setsize: setWinsize,
		id: Info{V: cfg.version, PID: os.Getpid(), Start: time.Now().Unix(), Emulator: cfg.NewScreen != nil, Guests: !cfg.mixedGuests, Rows: rowsVersions(cfg.NewScreen != nil), Colours: cfg.NewScreen != nil, Folders: true, Whose: true, Fronts: true}}
	if cfg.peerUID != nil {
		s.uid = *cfg.peerUID
	}
	if cfg.procs != nil {
		s.procs = *cfg.procs
	}
	if cfg.setsize != nil {
		s.setsize = cfg.setsize
	}
	s.env = shellEnv(cfg.Env, cfg.User, cfg.UserName)
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	s.logf("holder %d listening on %s", s.id.PID, cfg.Socket)
	// Only the listener's own end stops the holder. Any other failure to accept, such as the
	// process being out of file descriptors, passes: the terminals are worth waiting for it.
	var delay time.Duration
	for {
		c, err := ln.Accept()
		if err != nil {
			if ctx.Err() != nil {
				s.closeAll()
				return nil
			}
			if errors.Is(err, net.ErrClosed) {
				s.closeAll()
				return err
			}
			if delay == 0 {
				s.logf("holder: accept: %v; trying again", err)
			}
			delay = min(max(2*delay, 5*time.Millisecond), time.Second)
			select {
			case <-ctx.Done():
			case <-time.After(delay):
			}
			continue
		}
		delay = 0
		go s.serve(c.(*net.UnixConn))
	}
}

// What the service manager that runs the holder sets for the holder itself. A program in a
// terminal that found them would take itself for that service: it would log to the holder's
// journal stream or answer for its readiness.
var managerEnv = map[string]bool{
	"INVOCATION_ID": true, "JOURNAL_STREAM": true, "SYSTEMD_EXEC_PID": true, "MANAGERPID": true,
	"NOTIFY_SOCKET": true, "WATCHDOG_PID": true, "WATCHDOG_USEC": true,
	"LISTEN_PID": true, "LISTEN_FDS": true, "LISTEN_FDNAMES": true,
	"MEMORY_PRESSURE_WATCH": true, "MEMORY_PRESSURE_WRITE": true,
	"RUNTIME_DIRECTORY": true, "STATE_DIRECTORY": true, "CACHE_DIRECTORY": true,
	"LOGS_DIRECTORY": true, "CONFIGURATION_DIRECTORY": true, "CREDENTIALS_DIRECTORY": true,
	"XPC_SERVICE_NAME": true, "XPC_FLAGS": true,
}

// The environment of every shell: the holder's own, less what is the service manager's, with
// the terminal's type and the account's shell, home and name in place of whatever the holder
// was started with. The working directory's name is set when the shell is started.
func shellEnv(base []string, u hostuser.Account, name string) []string {
	if base == nil {
		base = os.Environ()
	}
	set := map[string]string{"TERM": "xterm-256color", "SHELL": u.Shell, "HOME": u.Home, "PWD": "", "OLDPWD": ""}
	env := []string{"TERM=xterm-256color", "SHELL=" + u.Shell, "HOME=" + u.Home}
	if name != "" {
		set["USER"], set["LOGNAME"] = name, name
		env = append(env, "USER="+name, "LOGNAME="+name)
	}
	for _, kv := range base {
		k, _, _ := strings.Cut(kv, "=")
		if _, own := set[k]; !own && !managerEnv[k] {
			env = append(env, kv)
		}
	}
	return env
}

// The holder is ending: every terminal is ended first, and waited for, so that nothing of
// theirs is left running under a service manager that stops only the holder's own group. A
// terminal still being made ends itself when it is there, and is waited for as well, though
// not for ever: one stuck on a directory that does not answer has started no shell.
func (s *Server) closeAll() {
	s.mu.Lock()
	s.stopping = true
	terms := s.terms
	s.terms = map[string]*term{}
	var coming []*making
	for _, mk := range s.creating {
		coming = append(coming, mk)
	}
	s.mu.Unlock()
	var ends []<-chan struct{}
	for _, t := range terms {
		ends = append(ends, t.kill())
	}
	for _, end := range ends {
		<-end
	}
	late := time.After(2 * killGrace)
	for _, mk := range coming {
		select {
		case <-mk.done:
		case <-late:
			return
		}
	}
}

func (s *Server) serve(c *net.UnixConn) {
	// The directory's mode is checked once, at start; the kernel's word on who connected is
	// checked every time.
	if uid, err := peerUID(c); err != nil || uid != s.uid {
		s.logf("holder: refused a connection: peer uid %d, error %v", uid, err)
		_ = c.Close()
		return
	}
	s.mu.Lock()
	over := s.conns >= s.lim.Connections
	if !over {
		s.conns++
	}
	s.mu.Unlock()
	if over {
		_ = c.Close()
		return
	}
	defer func() {
		_ = c.Close()
		s.mu.Lock()
		s.conns--
		s.mu.Unlock()
	}()
	converse(c, s.cfg.version, s, s.logf)
}

// backend is what a connection's messages can reach: the holder itself, or in a test whatever
// records that it was reached.
type backend interface {
	info() Info
	create(createMsg) (TermInfo, *Error)
	list() listMsg
	closeTerm(id string)
	status(id string) (TermInfo, bool)
	stats() Stats
	folder(id string) (folderMsg, *Error)
	whose(pid int) (idMsg, *Error)
	// subscribe attaches c to a terminal. A viewer's subscription is never asked for anything
	// but to leave. guest: the engine said the attachment is a guest's.
	subscribe(c io.ReadWriter, id string, view, guest bool) (subscription, *Error)
}

// subscription is what a typist's messages reach.
type subscription interface {
	typed(p []byte) bool
	resize(cols, rows uint16)
	signal(name string)
	colours(c screen.PageColours)
	leave()
}

// deadlines is a connection that can bound its reads and writes; one that cannot is not asked.
type deadlines interface {
	SetReadDeadline(time.Time) error
	SetWriteDeadline(time.Time) error
}

func bound(c any, read bool, d time.Duration) {
	dl, ok := c.(deadlines)
	if !ok {
		return
	}
	var at time.Time
	if d > 0 {
		at = time.Now().Add(d)
	}
	if read {
		_ = dl.SetReadDeadline(at)
	} else {
		_ = dl.SetWriteDeadline(at)
	}
}

// converse reads one connection: its hello, which says once and for all what it is for, and
// then the messages of that role and no other.
func converse(c io.ReadWriter, version int, b backend, logf func(string, ...any)) {
	bound(c, true, helloTimeout)
	typ, body, err := readFrame(c)
	if err != nil {
		return
	}
	var h helloMsg
	if typ != msgHello || json.Unmarshal(body, &h) != nil {
		refuse(c, errf(CodeInvalid, "a connection opens with a hello"))
		return
	}
	if h.V != version {
		e := errf(CodeVersion, "this holder speaks version %d", version)
		e.V = version
		refuse(c, e)
		return
	}
	bound(c, true, 0)
	switch h.Role {
	case roleControl:
		control(c, b)
	case roleType, roleView:
		attach(c, b, h, logf)
	default:
		refuse(c, errf(CodeInvalid, "no such role"))
	}
}

func refuse(c io.Writer, e *Error) {
	bound(c, false, helloTimeout)
	_, _ = c.Write(jsonFrame(msgErr, e))
}

func control(c io.ReadWriter, b backend) {
	if _, err := c.Write(jsonFrame(msgOK, b.info())); err != nil {
		return
	}
	for {
		typ, body, err := readFrame(c)
		if err != nil {
			return
		}
		var out any
		var e *Error
		switch typ {
		case msgCreate:
			var m createMsg
			if json.Unmarshal(body, &m) != nil {
				e = errf(CodeInvalid, "create: not understood")
				break
			}
			out, e = b.create(m)
		case msgList:
			out = b.list()
		case msgClose, msgStatus:
			var m idMsg
			if json.Unmarshal(body, &m) != nil || !resource.ParseID(resource.PrefixTerminal, m.ID) {
				e = errf(CodeInvalid, "bad terminal id")
				break
			}
			if typ == msgClose {
				b.closeTerm(m.ID)
				out = struct{}{}
			} else if ti, ok := b.status(m.ID); ok {
				out = ti
			} else {
				e = errf(CodeNotFound, "no such terminal")
			}
		case msgStats:
			out = b.stats()
		case msgFolder:
			var m idMsg
			if json.Unmarshal(body, &m) != nil || !resource.ParseID(resource.PrefixTerminal, m.ID) {
				e = errf(CodeInvalid, "bad terminal id")
				break
			}
			out, e = b.folder(m.ID)
		case msgWhose:
			var m pidMsg
			if json.Unmarshal(body, &m) != nil || m.PID <= 1 {
				e = errf(CodeInvalid, "bad process id")
				break
			}
			out, e = b.whose(m.PID)
		default:
			e = errf(CodeInvalid, "not a control message")
		}
		reply := jsonFrame(msgOK, out)
		if e != nil {
			reply = jsonFrame(msgErr, e)
		}
		if _, err := c.Write(reply); err != nil {
			return
		}
	}
}

func (s *Server) info() Info {
	id := s.id
	if s.noEmulator.Load() {
		id.Emulator = false
	}
	return id
}

func (s *Server) term(id string) *term {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.terms[id]
}

func (s *Server) status(id string) (TermInfo, bool) {
	if t := s.term(id); t != nil {
		return t.info(), true
	}
	return TermInfo{}, false
}

func (s *Server) list() listMsg {
	s.mu.Lock()
	terms := make([]*term, 0, len(s.terms))
	for _, t := range s.terms {
		terms = append(terms, t)
	}
	s.mu.Unlock()
	out := listMsg{Info: s.info(), Terminals: []TermInfo{}}
	for _, t := range terms {
		out.Terminals = append(out.Terminals, t.info())
	}
	return out
}

func (s *Server) screens() (n int, bytes uint64) {
	s.mu.Lock()
	terms := make([]*term, 0, len(s.terms))
	for _, t := range s.terms {
		terms = append(terms, t)
	}
	s.mu.Unlock()
	for _, t := range terms {
		bytes += t.memory()
	}
	return len(terms), bytes
}

func (s *Server) stats() Stats {
	n, screens := s.screens()
	s.snapMu.Lock()
	snaps, snapPeak := s.snapAll[owners]+s.snapAll[guests], s.snapPeak
	s.snapMu.Unlock()
	return Stats{Terminals: n, Queued: s.used.Load(), QueuedPeak: s.usedPeak.Load(),
		QueuedPeakOfTerm: s.peakOfTerm.Load(), Screens: screens, Resyncs: s.resyncs.Load(), TypistsCrowdedOut: s.crowdedOut.Load(),
		Snapshots: snaps, SnapshotsPeak: snapPeak, ViewerSnapshots: s.viewSnaps.Load(), ScreenRestarts: s.restarts.Load()}
}

// folder answers msgFolder: where the terminal's program in front works, the shell's folder
// when that cannot be read, and the user's home.
func (s *Server) folder(id string) (folderMsg, *Error) {
	t := s.term(id)
	if t == nil {
		return folderMsg{}, errf(CodeNotFound, "no such terminal")
	}
	dir, front, ok := t.folder()
	if !ok {
		return folderMsg{}, errf(CodeUnsupported, "the terminal's folder cannot be read")
	}
	// JSON would carry bytes that are not UTF-8 as U+FFFD, naming another folder: such a
	// name is refused here, where it is still whole.
	if !utf8.ValidString(dir) || !utf8.ValidString(s.cfg.User.Home) {
		return folderMsg{}, errf(CodeUnsupported, "the terminal's folder has a name that is not text")
	}
	return folderMsg{Folder: dir, Home: s.cfg.User.Home, Front: front}, nil
}

// whose answers msgWhose: the terminal whose shell leads the session process pid is in. Only
// the holder can say so surely: a session has its leader's process ID, and that number is the
// shell's alone for as long as the holder has not collected it.
//
// The terminals are told apart without a lock and only the one that fits is asked under its own:
// that lock may be held for long, and must hold up no question about another terminal.
func (s *Server) whose(pid int) (idMsg, *Error) {
	sid, err := unix.Getsid(pid)
	if err != nil {
		return idMsg{}, errf(CodeNotFound, "no such terminal")
	}
	s.mu.Lock()
	terms := make([]*term, 0, len(s.terms))
	for _, t := range s.terms {
		terms = append(terms, t)
	}
	s.mu.Unlock()
	for _, t := range terms {
		// Not the only one to fit, perhaps: a terminal that ended keeps its shell's old number.
		if t.pid == sid && t.has(pid) {
			return idMsg{ID: t.id}, nil
		}
	}
	return idMsg{}, errf(CodeNotFound, "no such terminal")
}

// The login shell is run directly, as [shell, "-l"], never through another shell, in a
// directory that is the user's own.
func (s *Server) create(m createMsg) (TermInfo, *Error) {
	if !resource.ParseID(resource.PrefixTerminal, m.ID) {
		return TermInfo{}, errf(CodeInvalid, "bad terminal id")
	}
	if m.Cols < 2 || m.Cols > 1000 || m.Rows < 2 || m.Rows > 1000 {
		return TermInfo{}, errf(CodeInvalid, "cols and rows must be 2 to 1000")
	}
	if t := s.term(m.ID); t != nil {
		return t.info(), nil
	}
	if s.cfg.NewScreen == nil {
		return TermInfo{}, errf(CodeUnsupported, "this build has no terminal emulator")
	}
	if s.noEmulator.Load() {
		return TermInfo{}, errf(CodeUnsupported, "the terminal emulator cannot run in this holder")
	}
	cwd, err := hostuser.ResolveCwd(m.Cwd, s.cfg.User.UID, s.cfg.User.Home)
	if err != nil {
		var re *resource.Error
		if errors.As(err, &re) {
			return TermInfo{}, errf(CodeInvalid, "%s", re.Message)
		}
		return TermInfo{}, errf(CodeInvalid, "cwd refused")
	}
	shell := s.cfg.User.Shell
	if !filepath.IsAbs(shell) {
		return TermInfo{}, errf(CodeInternal, "login shell unusable")
	}

	// The id is taken under the lock and the terminal made outside it: a working directory on
	// a mount that does not answer stops this create, and no other connection.
	for {
		s.mu.Lock()
		if t := s.terms[m.ID]; t != nil {
			s.mu.Unlock()
			return t.info(), nil
		}
		mk := s.creating[m.ID]
		if mk == nil {
			break
		}
		s.mu.Unlock()
		<-mk.done
	}
	if s.stopping {
		s.mu.Unlock()
		return TermInfo{}, errf(CodeRefused, "the holder is stopping")
	}
	if len(s.terms)+len(s.creating) >= s.lim.Terminals {
		n := len(s.terms)
		s.mu.Unlock()
		return TermInfo{}, errf(CodeExhausted, "the holder has %d terminals", n)
	}
	mk := &making{done: make(chan struct{})}
	s.creating[m.ID] = mk
	s.mu.Unlock()
	defer close(mk.done)

	t, e := s.start(m, shell, cwd)
	s.mu.Lock()
	delete(s.creating, m.ID)
	// Closed, or the holder stopped, while it was being made: nobody would end it later.
	unwanted := mk.closed || s.stopping
	if t != nil && !unwanted {
		s.terms[m.ID] = t
	}
	s.mu.Unlock()
	if e != nil {
		return TermInfo{}, e
	}
	go t.read()
	go t.write()
	go t.wait()
	if unwanted {
		<-t.kill()
		return TermInfo{}, errf(CodeRefused, "the terminal was closed while it was being made")
	}
	return t.info(), nil
}

func (s *Server) start(m createMsg, shell, cwd string) (t *term, e *Error) {
	var scr Screen
	var err error
	func() {
		defer func() {
			if recover() != nil {
				scr, err = nil, errors.New("the screen failed as it was made")
			}
		}()
		scr, err = s.cfg.NewScreen(m.Cols, m.Rows)
	}()
	if err != nil {
		return nil, s.noScreen(m.ID, err)
	}
	cmd := exec.Command(shell, "-l")
	cmd.Dir = cwd
	cmd.Env = s.env
	f, err := pty.Start(cmd, m.Cols, m.Rows)
	if err != nil {
		scr.Close()
		return nil, s.noStart(m.ID, err)
	}
	return &term{srv: s, id: m.ID, pid: cmd.Process.Pid, pty: f, cmd: cmd, cols: m.Cols, rows: m.Rows, scr: scr,
		subs: map[*sub]struct{}{}, running: true, exited: make(chan struct{}),
		inWake: make(chan struct{}, 1), readDone: make(chan struct{}), done: make(chan struct{})}, nil
}

// noStart is the refusal for a terminal whose shell could not be started on a terminal
// device. A machine, or a user, that has no process, no terminal device or no file left is
// full, as it is when the holder's own bounds are reached, and may have room again: that is
// not the holder's failure. Anything else is.
func (s *Server) noStart(id string, err error) *Error {
	for _, none := range []syscall.Errno{syscall.EAGAIN, syscall.EMFILE, syscall.ENFILE, syscall.ENOMEM, syscall.ENOSPC} {
		if errors.Is(err, none) {
			s.logf("holder: start %s: no process, terminal device or file left for it: %v", id, err)
			return errf(CodeExhausted, "the machine has no room for another terminal")
		}
	}
	s.logf("holder: start %s: the shell could not be started: %v", id, err)
	return errf(CodeInternal, "terminal could not be created")
}

// noScreen is the refusal for a terminal the emulator made no screen for. The emulator bounds
// its own memory, so a size it has no room for and a machine that is full are refusals like
// the holder's own, not failures. A module that is not the pinned one, or whose memory is not
// counted, can make no terminal at all: the holder says so once, and from then on answers as
// one without an emulator. None of it holds what a terminal showed: there is no terminal yet.
func (s *Server) noScreen(id string, err error) *Error {
	switch {
	case errors.Is(err, screen.ErrSize):
		return errf(CodeInvalid, "a terminal of that size does not fit in a terminal's memory")
	case errors.Is(err, screen.ErrFull):
		return errf(CodeExhausted, "the terminals' screens have no memory left")
	case errors.Is(err, screen.ErrClosed):
		return errf(CodeRefused, "the holder is stopping")
	case errors.Is(err, screen.ErrModule), errors.Is(err, screen.ErrUncounted):
		if s.noEmulator.CompareAndSwap(false, true) {
			s.logf("holder: the terminal emulator cannot run, so this holder makes no terminals: %v", err)
		}
		return errf(CodeUnsupported, "the terminal emulator cannot run in this holder")
	}
	s.logf("holder: screen for %s: the emulator failed to make it: %v", id, err)
	return errf(CodeInternal, "terminal could not be created")
}

// Forgets the terminal at once; its shell is hung up and, if it stays, killed. One that is
// still being made is ended as soon as it is there.
func (s *Server) closeTerm(id string) {
	s.mu.Lock()
	t := s.terms[id]
	delete(s.terms, id)
	if mk := s.creating[id]; mk != nil {
		mk.closed = true
	}
	s.mu.Unlock()
	if t != nil {
		t.kill()
	}
}

// typing is a typist's subscription: the only thing through which a connection reaches a
// terminal's input, size or jobs.
type typing struct {
	t *term
	s *sub
}

func (y typing) typed(p []byte) bool {
	y.t.inUse(y.s)
	return y.t.typed(p, y.s)
}
func (y typing) resize(cols, rows uint16) { y.t.resize(cols, rows, y.s) }
func (y typing) signal(name string)       { _ = y.t.signalTo(name) }
func (y typing) leave()                   { y.s.close() }
func (y typing) colours(c screen.PageColours) {
	y.t.coloursOf(y.s, c)
}

func (s *Server) subscribe(c io.ReadWriter, id string, view, guest bool) (subscription, *Error) {
	conn, ok := c.(net.Conn)
	if !ok {
		return nil, errf(CodeInternal, "not a connection")
	}
	t := s.term(id)
	if t == nil {
		return nil, errf(CodeNotFound, "no such terminal")
	}
	if uc, ok := conn.(*net.UnixConn); ok {
		_ = uc.SetWriteBuffer(subBuffer)
	}
	sb, e := t.subscribe(conn, view, guest, nil)
	if e != nil {
		return nil, e
	}
	go sb.run()
	if view {
		return viewing{s: sb}, nil
	}
	return typing{t: t, s: sb}, nil
}

// viewing is a viewer's subscription. It holds no terminal: there is nothing it could pass on.
type viewing struct{ s *sub }

func (v viewing) typed([]byte) bool          { return false }
func (v viewing) resize(uint16, uint16)      {}
func (v viewing) signal(string)              {}
func (v viewing) colours(screen.PageColours) {}
func (v viewing) leave()                     { v.s.close() }

func attach(c io.ReadWriter, b backend, h helloMsg, logf func(string, ...any)) {
	id, view := h.ID, h.Role == roleView
	if !resource.ParseID(resource.PrefixTerminal, id) {
		refuse(c, errf(CodeInvalid, "bad terminal id"))
		return
	}
	sb, e := subscribeAs(c, b, h)
	if e != nil {
		refuse(c, e)
		return
	}
	defer sb.leave()
	for {
		typ, body, err := readFrame(c)
		if err != nil {
			return
		}
		// Acks of frames, on a subscription of frames, a viewer's too (rows.go).
		if rs, ok := sb.(rowsSub); ok && typ == msgRowsAck {
			if !rs.ack(body) {
				refuse(c, errf(CodeInvalid, "acks of no frame sent"))
				return
			}
			continue
		}
		if rs, ok := sb.(rowsSub); ok && typ == msgRowsAsk {
			if !rs.ask(body) {
				refuse(c, errf(CodeInvalid, "not an ask of history or find"))
				return
			}
			continue
		}
		// A viewer's connection carries nothing towards the terminal: there is no message it
		// may send, so whatever arrives is refused before it is looked at.
		if view {
			logf("holder: %s: a message of type %d on a view subscription, refused", id, typ)
			refuse(c, errf(CodeRefused, "a view subscription takes no messages"))
			return
		}
		// Nothing here waits for the program: a signal or a resize sent after input the program
		// is not reading acts at once.
		switch typ {
		case msgInput:
			if !sb.typed(body) {
				refuse(c, errf(CodeInvalid, "more input than the terminal had taken room for"))
				return
			}
		case msgResize:
			var m sizeMsg
			if json.Unmarshal(body, &m) == nil {
				sb.resize(m.Cols, m.Rows)
			}
		case msgSignal:
			var m signalMsg
			if json.Unmarshal(body, &m) == nil {
				sb.signal(m.Name)
			}
		case msgColours:
			pc, ok := decodeColours(body)
			if !ok {
				refuse(c, errf(CodeInvalid, "not the page's colours"))
				return
			}
			sb.colours(pc)
		default:
			refuse(c, errf(CodeInvalid, "not a subscription message"))
			return
		}
	}
}

func lookupAccount(ctx context.Context) (hostuser.Account, error) {
	return hostuser.LookupAccount(ctx, uint32(os.Getuid()))
}
