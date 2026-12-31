// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"context"
	"errors"
	"io"
	"net"
	"net/netip"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/engine/session"
)

// The kinds of port: bytes as they are, or requests of which each is looked at.
const (
	KindTCP  = "tcp"
	KindHTTP = "http"
)

// port is a service at a port of 127.0.0.1, for every user and program of this machine: there the kernel
// says of nobody who they are.
type port struct {
	of Service
	// Without a listener the port could not be had, for this reason.
	ln      *net.TCPListener
	err     error
	ctx     context.Context
	stop    context.CancelFunc
	running *sync.WaitGroup
	// One for each program connected, as many as a connection to another machine has streams.
	places  chan struct{}
	refused atomic.Int64
}

// open has a port for each service that the owner turned one on for, while there is access to it. A port
// that two of them name is neither's: which one came first would be another at the next start. One that this
// machine's own service is at stays that one's while it is stopped: others may have access to it.
func (s *server) open(held []Service) {
	s.mu.Lock()
	defer s.mu.Unlock()
	names := map[int]int{}
	want := map[string]Service{}
	for _, v := range held {
		if v.Port != 0 {
			names[v.Port]++
			if !v.Ended {
				want[v.ID] = v
			}
		}
	}
	for id, p := range s.ports {
		if want[id] != p.of || names[p.of.Port] > 1 {
			p.close()
		}
	}
	was := s.ports
	s.ports = map[string]*port{}
	for id, v := range want {
		p := was[id]
		if p == nil || p.ctx.Err() != nil {
			p = s.listen(v, v.Taken || names[v.Port] > 1)
			if old := was[id]; p.err != nil && (old == nil || old.err == nil || old.err.Error() != p.err.Error()) {
				s.Logf("connect: no port for %s: %v", id, p.err)
			}
		}
		s.ports[id] = p
	}
	if s.Ports != nil {
		without := map[string]State{}
		for id, p := range s.ports {
			if p.err != nil {
				without[id] = p.without()
			}
		}
		s.Ports(without)
	}
}

func (p *port) without() State {
	if errors.Is(p.err, syscall.EADDRINUSE) {
		return StatePortInUse
	}
	return StateNoPort
}

func (s *server) listen(v Service, taken bool) *port {
	p := &port{of: v, running: &s.running, places: make(chan struct{}, session.MaxStreams)}
	p.ctx, p.stop = context.WithCancel(s.ctx)
	switch {
	case taken:
		p.err = syscall.EADDRINUSE
	case v.Kind != KindTCP && v.Kind != KindHTTP:
		p.err = errors.New("no such kind of port")
	default:
		if p.err = vacant(v.Port); p.err == nil {
			p.ln, p.err = net.ListenTCP("tcp4", &net.TCPAddr{IP: net.IPv4(127, 0, 0, 1), Port: v.Port})
		}
	}
	switch {
	case p.err != nil:
		p.ln = nil
		p.stop()
	case v.Kind == KindHTTP:
		s.running.Go(func() { _ = s.web(p).Serve(p) })
	default:
		s.running.Go(func() { s.accept(p, func(c net.Conn) { s.through(c.(*local), v.ID) }) })
	}
	return p
}

// vacant looks for who listens at every address of this machine: macOS lets a program of the same user have 127.0.0.1
// beside them, and their clients would then speak to the service.
func vacant(port int) error {
	t, err := loopback.ReadTables("/proc")
	if err == nil && loopback.FindListener(t, netip.AddrPortFrom(netip.MustParseAddr("127.0.0.1"), uint16(port))).Found {
		err = syscall.EADDRINUSE
	}
	return err
}

// close cuts off whoever is connected too.
func (p *port) close() {
	p.stop()
	if p.ln != nil {
		_ = p.ln.Close()
	}
}

func (p *port) Close() error   { return p.ln.Close() }
func (p *port) Addr() net.Addr { return p.ln.Addr() }

func (p *port) Accept() (net.Conn, error) {
	for {
		c, err := p.ln.AcceptTCP()
		if err != nil {
			return nil, err
		}
		if l := p.takes(c); l != nil {
			return l, nil
		}
		_ = c.SetLinger(0)
		_ = c.Close()
	}
}

func (p *port) takes(c *net.TCPConn) *local {
	select {
	case p.places <- struct{}{}:
	default:
		return nil
	}
	l := &local{Conn: c, tcp: c, at: p}
	l.ctx, l.over = context.WithCancel(p.ctx)
	// Nothing reads of a program while the service takes nothing, or once it has said its last byte.
	unwatch, err := peer.Broken(c, l.over)
	if err != nil {
		l.over()
		<-p.places
		return nil
	}
	l.unwatch = unwatch
	p.running.Add(1)
	context.AfterFunc(l.ctx, func() { _ = l.Close() })
	return l
}

// local is a program at a port. It sees a reset where it is cut off, and an end only where the service ended.
type local struct {
	net.Conn
	tcp     *net.TCPConn
	at      *port
	ctx     context.Context
	over    context.CancelFunc
	unwatch func()
	cut     atomic.Bool
	last    atomic.Bool // this end's last byte is said
	once    sync.Once
}

func (l *local) Read(p []byte) (int, error) {
	n, err := l.Conn.Read(p)
	if err == io.EOF && peer.Closed(l.tcp) && !l.last.Load() {
		err = errStopped
	}
	return n, err
}

func (l *local) CloseWrite() error {
	l.last.Store(true)
	return l.tcp.CloseWrite()
}

func (l *local) Close() (err error) {
	l.once.Do(func() {
		if l.cut.Load() || l.at.ctx.Err() != nil {
			_ = l.tcp.SetLinger(0)
		}
		err = l.Conn.Close()
		l.over()
		l.unwatch()
		<-l.at.places
		l.at.running.Done()
	})
	return err
}

func (s *server) through(l *local, id string) {
	st, err := s.Open(l.ctx, id)
	if err != nil {
		l.cut.Store(true)
		return
	}
	to := &taking{Stream: st}
	err = carry(l.ctx, l, l, to, l, func() error {
		to.wholeAnswer()
		return l.CloseWrite()
	})
	// An answer that came whole stays so, though the service took no more of what it was sent.
	l.cut.Store(err != nil && !to.answered.Load())
}

// taking goes on taking what the program says once the service takes no more, and throws it away: a connection
// that is closed with bytes of it unread is reset, and of the answer all that is still on its way is lost.
type taking struct {
	Stream
	refused  atomic.Pointer[error]
	answered atomic.Bool
}

func (s *taking) Write(p []byte) (int, error) {
	if s.refused.Load() == nil {
		n, err := s.Stream.Write(p)
		if err == nil {
			return n, nil
		}
		s.refused.Store(&err)
		s.leave()
	}
	return len(p), nil
}

func (s *taking) CloseWrite() error {
	if err := s.refused.Load(); err != nil {
		return *err
	}
	return s.Stream.CloseWrite()
}

func (s *taking) wholeAnswer() {
	s.answered.Store(true)
	s.leave()
}

// leave gives the stream back while the program still speaks, once nothing more goes either way.
func (s *taking) leave() {
	if s.answered.Load() && s.refused.Load() != nil {
		_ = s.Stream.Close()
	}
}
