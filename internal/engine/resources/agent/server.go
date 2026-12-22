// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"bufio"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"net"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

// Version is the socket's protocol.
const Version = 1

const (
	// Links at once, each with a session's memory.
	maxLinks  = 32
	helloWait = 5 * time.Second
	// How far up an agent's processes are looked at: more than any terminal has.
	maxAbove = 64
	// How often the links and readings there are, are held to the account's switch.
	offCheck = 2 * time.Second
	// A helper says it is alive every aliveEvery. One that was stopped does not, and must not
	// keep its agent's only link for good.
	aliveEvery = 10 * time.Second
	maxSilence = 3 * aliveEvery
)

// Why a link is refused. Off and busy may pass; the others do not.
const (
	codeOff        = "off"
	codeBusy       = "busy"
	codeNoTerminal = "no_terminal"
	codeVersion    = "version"
)

// ErrNoTerminal is what Config.Terminal says of a process in no terminal of this engine's, or
// when it can never know.
var ErrNoTerminal = errors.New("agent: not in a terminal of this engine's")

// Not final, unlike ErrNoTerminal: a helper that connects in the moment it began is taken the
// next time it tries.
var errTooNew = errors.New("agent: the process began as it connected")

// Config is what the socket's end needs.
type Config struct {
	Hub    *Hub
	Socket string
	// Terminal says which terminal process pid runs in, by the kernel's word and the terminals'
	// holder's: nothing a peer says counts.
	Terminal func(ctx context.Context, pid int) (string, error)
	// Pane, asked only of a process in no terminal, says which pane of a terminal multiplexer it
	// runs in, by the multiplexer's word checked against the kernel's: a key no terminal id is,
	// whose session terminals show while they have that pane in focus (Hub.Follow). Nil: none.
	Pane func(ctx context.Context, pid int) (string, error)
	Logf func(format string, args ...any)

	// For tests: the only user whose connections are taken, the engine's own if nil; how long a
	// link may be silent, 0 for maxSilence; and each link an agent's of its own.
	uid     *int
	silence time.Duration
	apart   bool
	// What the kernel says of processes, so that a test can have a number given to another.
	kernel *kernel
}

type kernel struct {
	hold   func(*net.UnixConn) (alive func() bool, release func(), err error)
	status func(pid int) (parent int, start uint64, ok bool)
	now    func() uint64
}

// message is one line on the socket, either way.
type message struct {
	T       string          `json:"t"`
	V       int             `json:"v,omitempty"`
	N       uint64          `json:"n,omitempty"`
	Code    string          `json:"code,omitempty"`
	Session *Session        `json:"session,omitempty"`
	Cut     bool            `json:"cut,omitempty"`
	Event   json.RawMessage `json:"event,omitempty"`
	// What the agent calls the conversation begun last, "" for nothing. For the list of live
	// sessions alone (Live): no page's reading of the session carries it.
	Title *string `json:"title,omitempty"`
	// Of begin: what the plugin calls this conversation, repeated with each action, so that none
	// asked for in one conversation is done in the next; and the actions it takes.
	Conv uint64   `json:"conv,omitempty"`
	Can  []string `json:"can,omitempty"`
	Do   *action  `json:"do,omitempty"`
	// Of outcome.
	Re string `json:"re,omitempty"`
	OK *bool  `json:"ok,omitempty"`
}

// Serve takes links on the socket until ctx ends.
func Serve(ctx context.Context, cfg Config) error {
	uid := os.Geteuid()
	if err := os.Mkdir(filepath.Dir(cfg.Socket), 0o700); err != nil && !errors.Is(err, os.ErrExist) {
		return err
	}
	// Another user who could write in the directory could put a socket of their own there.
	if err := hostuser.CheckSocketDir("agent socket", cfg.Socket, uid, 0o077); err != nil {
		return err
	}
	if err := os.Remove(cfg.Socket); err != nil && !errors.Is(err, os.ErrNotExist) {
		return err
	}
	ln, err := net.Listen("unix", cfg.Socket)
	if err != nil {
		return err
	}
	if err := os.Chmod(cfg.Socket, 0o600); err != nil {
		_ = ln.Close()
		return err
	}
	if cfg.uid != nil {
		uid = *cfg.uid
	}
	if cfg.kernel == nil {
		cfg.kernel = &kernel{hold, status, now}
	}
	s := &server{cfg: cfg, uid: uid, conns: map[net.Conn]func() bool{}, linked: map[process]struct{}{}}
	ctx, stop := context.WithCancel(ctx)
	var wg sync.WaitGroup
	defer func() {
		stop()
		_ = ln.Close()
		wg.Wait()
	}()
	go func() {
		t := time.NewTicker(offCheck)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				_ = ln.Close()
				return
			case <-t.C:
				if !cfg.Hub.on() {
					s.closeAll()
					cfg.Hub.off()
				}
				s.closeLeft()
			}
		}
	}()
	for {
		c, err := ln.Accept()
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
		at := cfg.kernel.now()
		wg.Add(1)
		go func() {
			defer wg.Done()
			s.serve(ctx, c.(*net.UnixConn), at)
		}()
	}
}

type server struct {
	cfg Config
	uid int

	mu sync.Mutex
	// Whether the process at the other end is still the one that was let in; nil before that.
	conns map[net.Conn]func() bool
	// The agents that have a link. Each has one at a time, and keeps the first: a command it runs
	// could otherwise pass as the agent itself. It is no wall against the user's own programs: a
	// server or a hook the agent starts before its plugin has linked may come first.
	linked map[process]struct{}
}

type process struct {
	pid   int
	start uint64
}

// take gives agent its link, unless it or a process that started it has one: what an agent
// starts in its own terminal, its servers say, is not another agent there. A program that has
// itself taken over by another process (a double fork) gets round that.
func (s *server) take(agent process) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	for p, i := agent, 0; i < maxAbove && !s.cfg.apart; i++ {
		if _, held := s.linked[p]; held {
			return false
		}
		up, _, ok := s.cfg.kernel.status(p.pid)
		_, start, ok2 := s.cfg.kernel.status(up)
		if !ok || !ok2 || up <= 1 {
			break
		}
		p = process{up, start}
	}
	s.linked[agent] = struct{}{}
	return true
}

func (s *server) closeAll() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for c := range s.conns {
		_ = c.Close()
	}
}

// closeLeft ends the links whose process has ended, or has another parent: the socket is then in
// hands the kernel did not name.
func (s *server) closeLeft() {
	s.mu.Lock()
	defer s.mu.Unlock()
	for c, same := range s.conns {
		if same != nil && !same() {
			_ = c.Close()
		}
	}
}

func (s *server) serve(ctx context.Context, c *net.UnixConn, at uint64) {
	defer c.Close()
	defer context.AfterFunc(ctx, func() { _ = c.Close() })()
	// The directory's mode is checked once, at start; the kernel's word on who connected is
	// asked every time.
	uid, pid, err := peer(c)
	if err != nil || uid != s.uid {
		s.cfg.Logf("agent: refused a connection: peer uid %d, error %v", uid, err)
		return
	}
	s.mu.Lock()
	over := len(s.conns) >= maxLinks
	if !over {
		s.conns[c] = nil
	}
	s.mu.Unlock()
	if over {
		s.refuse(c, codeBusy)
		return
	}
	defer func() {
		s.mu.Lock()
		delete(s.conns, c)
		s.mu.Unlock()
	}()
	tctx, cancel := context.WithTimeout(ctx, helloWait)
	agent, term, same, release, err := s.agentOf(tctx, c, pid, at)
	cancel()
	defer release()
	// No terminal first, whatever the switch: that ends the helper of an agent outside Lem's
	// terminals for good, while off is tried again, as the switch may be turned on later.
	if errors.Is(err, ErrNoTerminal) {
		s.refuse(c, codeNoTerminal)
		return
	}
	if !s.cfg.Hub.on() {
		s.refuse(c, codeOff)
		return
	}
	if err != nil {
		s.refuse(c, codeBusy)
		return
	}
	_ = c.SetReadDeadline(time.Now().Add(helloWait))
	in := bufio.NewScanner(c)
	in.Buffer(make([]byte, 64<<10), MaxLine)
	var hello message
	if !in.Scan() || decode(in.Bytes(), &hello) != nil || hello.T != "hello" {
		return
	}
	if hello.V != Version {
		s.refuse(c, codeVersion)
		return
	}
	if !s.take(agent) {
		s.cfg.Logf("agent: refused a second link of one agent in terminal %s", term)
		s.refuse(c, codeBusy)
		return
	}
	defer func() {
		s.mu.Lock()
		delete(s.linked, agent)
		s.mu.Unlock()
	}()
	s.mu.Lock()
	s.conns[c] = same
	s.mu.Unlock()
	if s.write(c, message{T: "linked"}) != nil {
		return
	}
	s.cfg.Logf("agent: linked in terminal %s", term)
	why := "closed"
	if err := s.read(c, in, term, agent.pid, same); err != nil {
		why = err.Error()
	}
	s.cfg.Logf("agent: link in terminal %s ended: %s", term, why)
}

// agentOf is the agent that started the helper pid, and the terminal it runs in. The agent is
// the helper's parent and nothing further up: Claude Code starts the helper in a session of its
// own, so the helper itself is in no terminal's.
//
// The kernel told a number, and gives it to another process once this one has ended, while the
// socket may live on in other hands. So the helper has to be there still when all is answered
// and for as long as the link is: same says whether it is, and its parent with it. Where the
// kernel cannot keep it in hand it must have begun before its connection was taken (at), and
// its number has to be the same process's all along, as its parent's always has.
func (s *server) agentOf(ctx context.Context, c *net.UnixConn, pid int, at uint64) (agent process, term string, same func() bool, release func(), err error) {
	k := s.cfg.kernel
	alive, release, err := k.hold(c)
	if err != nil {
		return process{}, "", nil, func() {}, ErrNoTerminal
	}
	parent, began, ok := k.status(pid)
	if !ok || parent <= 1 {
		return process{}, "", nil, release, ErrNoTerminal
	}
	if alive == nil && began >= at {
		return process{}, "", nil, release, errTooNew
	}
	_, start, ok := k.status(parent)
	if !ok {
		return process{}, "", nil, release, ErrNoTerminal
	}
	term, err = s.cfg.Terminal(ctx, parent)
	if errors.Is(err, ErrNoTerminal) && s.cfg.Pane != nil {
		term, err = s.cfg.Pane(ctx, parent)
	}
	if err != nil {
		return process{}, "", nil, release, err
	}
	same = func() bool {
		p, b, ok := k.status(pid)
		_, st, ok2 := k.status(parent)
		return ok && ok2 && p == parent && b == began && st == start && (alive == nil || alive())
	}
	if !same() {
		return process{}, "", nil, release, ErrNoTerminal
	}
	return process{parent, start}, term, same, release, nil
}

func (s *server) write(c net.Conn, m message) error {
	_ = c.SetWriteDeadline(time.Now().Add(helloWait))
	_, err := c.Write(encode(m))
	return err
}

func (s *server) refuse(c net.Conn, code string) { _ = s.write(c, message{T: "no", Code: code}) }

var (
	errTooLong = errors.New("line too long")
	errSilent  = errors.New("its helper is silent")
	errGone    = errors.New("its helper or its agent has ended")
)

// read takes a link's lines. Its errors are fixed texts: none holds anything the link said.
func (s *server) read(c net.Conn, in *bufio.Scanner, term string, pid int, same func() bool) error {
	// next is the account whose history is on its way, while cur is still the one shown.
	var cur, next *session
	down := newLink()
	down.pid = pid
	ended := make(chan struct{})
	defer close(ended)
	go s.act(c, down, same, ended)
	defer func() {
		for _, x := range []*session{next, cur} {
			if x != nil {
				x.end()
			}
		}
	}()
	silence := s.cfg.silence
	if silence == 0 {
		silence = maxSilence
	}
	for {
		_ = c.SetReadDeadline(time.Now().Add(silence))
		if !in.Scan() {
			break
		}
		// Asked before anything is taken in: what an account switched off must not be kept.
		if !s.cfg.Hub.on() {
			return ErrOff
		}
		if !same() {
			return errGone
		}
		var m message
		if err := decode(in.Bytes(), &m); err != nil {
			return err
		}
		if m.V != 0 || m.Do != nil || m.T != "begin" && (m.N != 0 || m.Session != nil || m.Cut || m.Conv != 0 || m.Can != nil) ||
			m.T != "outcome" && (m.Code != "" || m.Re != "" || m.OK != nil) || m.T != "event" && m.Event != nil || m.T != "title" && m.Title != nil {
			return errEvent
		}
		switch m.T {
		case "alive":
		case "begin":
			if err := m.Session.check(); err != nil {
				return err
			}
			if next != nil {
				next.end()
			}
			next = s.cfg.Hub.begin(term, down, m)
		case "live":
			if next == nil {
				return errOrder
			}
			if err := next.goLive(); err != nil {
				return err
			}
			if cur != nil {
				cur.end()
			}
			cur, next = next, nil
		case "event":
			var e Event
			if err := decode(m.Event, &e); err != nil {
				return err
			}
			if err := e.check(); err != nil {
				return err
			}
			to := cmp.Or(next, cur)
			if to == nil {
				return errOrder
			}
			if err := to.event(e); err != nil {
				return err
			}
		case "title":
			if m.Title == nil || len(*m.Title) > maxField {
				return errEvent
			}
			to := cmp.Or(next, cur)
			if to == nil {
				return errOrder
			}
			to.called(*m.Title)
		case "outcome":
			if !validID(m.Re) || m.OK == nil || *m.OK != (m.Code == "") || !*m.OK && !oneOf(m.Code, refusals...) {
				return errEvent
			}
			s.cfg.Hub.outcome(term, down, outcome{Re: m.Re, OK: *m.OK, Code: m.Code})
		default:
			return errEvent
		}
	}
	if errors.Is(in.Err(), os.ErrDeadlineExceeded) {
		return errSilent
	}
	if errors.Is(in.Err(), bufio.ErrTooLong) {
		return errTooLong
	}
	return nil
}

// act writes a link's actions until ended. One that cannot be written ends the link, and with it
// the session its page was shown.
func (s *server) act(c net.Conn, l *link, same func() bool, ended <-chan struct{}) {
	for {
		select {
		case <-ended:
			return
		case line := <-l.out:
			// Asked again for each: an action is not for whoever has the socket now.
			if s.cfg.Hub.on() && same() {
				_ = c.SetWriteDeadline(time.Now().Add(helloWait))
				if _, err := c.Write(line); err == nil {
					continue
				}
			}
			_ = c.Close()
			return
		}
	}
}
