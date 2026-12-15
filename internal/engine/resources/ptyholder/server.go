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
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/creack/pty"
	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
	"github.com/lem-app/lem/internal/engine/resources/resource"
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
}

type Server struct {
	cfg  Config
	lim  Limits
	info Info
	env  []string
	uid  int

	mu    sync.Mutex
	terms map[string]*term
	// Terminals being made, each closed when it is there or has failed.
	creating map[string]chan struct{}
	conns    int

	used, usedPeak, peakOfTerm, resyncs, pauses, restarts atomic.Int64

	snapMu                       sync.Mutex
	snapView, snapType, snapPeak int64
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

// chargeSnap counts n bytes of a snapshot on its way to a subscriber, whatever the bound.
func (s *Server) chargeSnap(n int64, view bool) {
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	if view {
		s.snapView += n
	} else {
		s.snapType += n
	}
	s.snapPeak = max(s.snapPeak, s.snapView+s.snapType)
}

// reserveSnap counts n bytes of a snapshot unless the bound would be passed. A quarter of the
// bound is the typists' alone, and one typist's snapshot goes whatever its size when no other
// typist's is on its way: a bound that one snapshot exceeds must not keep every typist out.
func (s *Server) reserveSnap(n int64, view bool) bool {
	s.snapMu.Lock()
	defer s.snapMu.Unlock()
	all, bound := s.snapView+s.snapType, s.lim.Snapshots
	if view {
		if all+n > bound-bound/4 {
			return false
		}
		s.snapView += n
	} else {
		if all+n > bound && s.snapType > 0 {
			return false
		}
		s.snapType += n
	}
	s.snapPeak = max(s.snapPeak, s.snapView+s.snapType)
	return true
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
	s := &Server{cfg: cfg, lim: cfg.Limits.withDefaults(), terms: map[string]*term{}, creating: map[string]chan struct{}{}, uid: uid,
		info: Info{V: cfg.version, PID: os.Getpid(), Start: time.Now().Unix(), Emulator: cfg.NewScreen != nil}}
	if cfg.peerUID != nil {
		s.uid = *cfg.peerUID
	}
	s.env = shellEnv(cfg.Env, cfg.User, cfg.UserName)
	go func() {
		<-ctx.Done()
		_ = ln.Close()
	}()
	s.logf("holder %d listening on %s", s.info.PID, cfg.Socket)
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
// theirs is left running under a service manager that stops only the holder's own group.
func (s *Server) closeAll() {
	s.mu.Lock()
	terms := s.terms
	s.terms = map[string]*term{}
	s.mu.Unlock()
	var ends []<-chan struct{}
	for _, t := range terms {
		ends = append(ends, t.kill())
	}
	for _, end := range ends {
		<-end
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
	_ = c.SetReadDeadline(time.Now().Add(helloTimeout))
	typ, body, err := readFrame(c)
	if err != nil {
		return
	}
	var h helloMsg
	if typ != msgHello || json.Unmarshal(body, &h) != nil {
		refuse(c, errf(CodeInvalid, "a connection opens with a hello"))
		return
	}
	if h.V != s.cfg.version {
		e := errf(CodeVersion, "this holder speaks version %d", s.cfg.version)
		e.V = s.cfg.version
		refuse(c, e)
		return
	}
	_ = c.SetReadDeadline(time.Time{})
	switch h.Role {
	case roleControl:
		s.control(c)
	case roleType, roleView:
		s.attach(c, h.ID, h.Role == roleView)
	default:
		refuse(c, errf(CodeInvalid, "no such role"))
	}
}

func refuse(c net.Conn, e *Error) {
	_ = c.SetWriteDeadline(time.Now().Add(helloTimeout))
	_, _ = c.Write(jsonFrame(msgErr, e))
}

func (s *Server) control(c net.Conn) {
	if _, err := c.Write(jsonFrame(msgOK, s.info)); err != nil {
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
			out, e = s.create(m)
		case msgList:
			out = s.list()
		case msgClose, msgStatus:
			var m idMsg
			if json.Unmarshal(body, &m) != nil || !resource.ParseID(resource.PrefixTerminal, m.ID) {
				e = errf(CodeInvalid, "bad terminal id")
				break
			}
			if typ == msgClose {
				s.closeTerm(m.ID)
				out = struct{}{}
			} else if t := s.term(m.ID); t != nil {
				out = t.info()
			} else {
				e = errf(CodeNotFound, "no such terminal")
			}
		case msgStats:
			out = s.stats()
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

func (s *Server) term(id string) *term {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.terms[id]
}

func (s *Server) list() listMsg {
	s.mu.Lock()
	terms := make([]*term, 0, len(s.terms))
	for _, t := range s.terms {
		terms = append(terms, t)
	}
	s.mu.Unlock()
	out := listMsg{Info: s.info, Terminals: []TermInfo{}}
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
	snaps, snapPeak := s.snapView+s.snapType, s.snapPeak
	s.snapMu.Unlock()
	return Stats{Terminals: n, Queued: s.used.Load(), QueuedPeak: s.usedPeak.Load(),
		QueuedPeakOfTerm: s.peakOfTerm.Load(), Screens: screens, Resyncs: s.resyncs.Load(), Pauses: s.pauses.Load(),
		Snapshots: snaps, SnapshotsPeak: snapPeak, ScreenRestarts: s.restarts.Load()}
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
	if _, held := s.screens(); held >= s.lim.ScreenBytes {
		return TermInfo{}, errf(CodeExhausted, "the terminals' screens hold %d bytes", held)
	}
	cwd, err := hostuser.ResolveCwd(m.Cwd, s.cfg.User.UID, s.cfg.User.Home, nil)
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
		wait := s.creating[m.ID]
		if wait == nil {
			break
		}
		s.mu.Unlock()
		<-wait
	}
	if len(s.terms)+len(s.creating) >= s.lim.Terminals {
		n := len(s.terms)
		s.mu.Unlock()
		return TermInfo{}, errf(CodeExhausted, "the holder has %d terminals", n)
	}
	made := make(chan struct{})
	s.creating[m.ID] = made
	s.mu.Unlock()

	t, e := s.start(m, shell, cwd)
	s.mu.Lock()
	delete(s.creating, m.ID)
	if t != nil {
		s.terms[m.ID] = t
	}
	s.mu.Unlock()
	close(made)
	if e != nil {
		return TermInfo{}, e
	}
	go t.read()
	go t.write()
	go t.wait()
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
		s.logf("holder: screen for %s: %v", m.ID, err)
		return nil, errf(CodeInternal, "terminal could not be created")
	}
	cmd := exec.Command(shell, "-l")
	cmd.Dir = cwd
	cmd.Env = s.env
	f, err := pty.StartWithAttrs(cmd, &pty.Winsize{Rows: m.Rows, Cols: m.Cols}, &syscall.SysProcAttr{Setsid: true, Setctty: true})
	if err != nil {
		scr.Close()
		s.logf("holder: start %s: %v", m.ID, err)
		return nil, errf(CodeInternal, "terminal could not be created")
	}
	return &term{srv: s, id: m.ID, pid: cmd.Process.Pid, pty: f, cmd: cmd, cols: m.Cols, rows: m.Rows, scr: scr,
		subs: map[*sub]struct{}{}, running: true,
		inWake: make(chan struct{}, 1), readDone: make(chan struct{}), done: make(chan struct{})}, nil
}

// Forgets the terminal at once; its shell is hung up and, if it stays, killed.
func (s *Server) closeTerm(id string) {
	s.mu.Lock()
	t := s.terms[id]
	delete(s.terms, id)
	s.mu.Unlock()
	if t != nil {
		t.kill()
	}
}

func (s *Server) attach(c net.Conn, id string, view bool) {
	if !resource.ParseID(resource.PrefixTerminal, id) {
		refuse(c, errf(CodeInvalid, "bad terminal id"))
		return
	}
	t := s.term(id)
	if t == nil {
		refuse(c, errf(CodeNotFound, "no such terminal"))
		return
	}
	sb, e := t.subscribe(c, view)
	if e != nil {
		refuse(c, e)
		return
	}
	go sb.run()
	defer sb.close()
	for {
		typ, body, err := readFrame(c)
		if err != nil {
			return
		}
		// A viewer's connection carries nothing towards the terminal: there is no message it
		// may send, so whatever arrives is refused before it is looked at.
		if view {
			s.logf("holder: %s: a message of type %d on a view subscription, refused", id, typ)
			refuse(c, errf(CodeRefused, "a view subscription takes no messages"))
			return
		}
		// Nothing here waits for the program: a signal or a resize sent after input the program
		// is not reading acts at once.
		switch typ {
		case msgInput:
			if !t.typed(body) {
				refuse(c, errf(CodeExhausted, "the program is not reading its input"))
				return
			}
		case msgResize:
			var m sizeMsg
			if json.Unmarshal(body, &m) == nil {
				t.resize(m.Cols, m.Rows, sb)
			}
		case msgSignal:
			var m signalMsg
			if json.Unmarshal(body, &m) == nil {
				_ = t.signalTo(m.Name)
			}
		default:
			refuse(c, errf(CodeInvalid, "not a subscription message"))
			return
		}
	}
}

func lookupAccount(ctx context.Context) (hostuser.Account, error) {
	return hostuser.LookupAccount(ctx, uint32(os.Getuid()))
}
