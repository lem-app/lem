// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"bufio"
	"bytes"
	"cmp"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http/httputil"
	"os"
	"path/filepath"
	"slices"
	"sync"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/protocol"
)

// ServicesDir is beside the socket, and has a directory for each machine with a socket for each service.
const ServicesDir = "services"

// Service is one of another machine's that this machine holds access to, by the names typed for it.
type Service struct {
	ID, Name, Machine string
	// The port the owner turned on for it here, and its kind. None is 0.
	Port int
	Kind string
	// An app or a service of this machine is at that port, though it may be stopped now.
	Taken bool
	// The access is over, though it is still held.
	Ended bool
}

// Stream is a stream to a service. Closed before both ways have ended it is cut off.
type Stream interface {
	io.ReadWriteCloser
	CloseWrite() error
}

type Config struct {
	Socket string
	// Services says what is held now, and how soon at the latest to ask again.
	Services func() (all []Service, again time.Duration)
	// Moved has a value after whatever may have changed that.
	Moved <-chan struct{}
	Open  func(ctx context.Context, id string) (Stream, error)
	State func(id string) dial.State
	// Ports is told of the services without the port turned on for them, and why, each time that is looked at.
	Ports func(without map[string]State)
	// Unread is how long a service may go on with nobody left to hear it.
	Unread time.Duration
	Clock  protocol.Clock
	Logf   func(format string, args ...any)

	// For tests: the only user whose connections are taken, the engine's own if nil.
	uid *int
}

type server struct {
	Config
	ctx     context.Context
	user    int
	running sync.WaitGroup
	// By path. Only Serve's own goroutine has it.
	sockets map[string]socket

	mu    sync.Mutex
	ports map[string]*port // by the ID of the service
}

type socket struct {
	id string
	ln *net.UnixListener
}

// Serve takes programs on the socket, on one for each service and on the ports of those that have one, until
// ctx ends.
func Serve(ctx context.Context, cfg Config) error {
	s := &server{Config: cfg, user: os.Geteuid(), sockets: map[string]socket{}}
	if cfg.uid != nil {
		s.user = *cfg.uid
	}
	ln, err := peer.Listen("connect socket", cfg.Socket)
	if err != nil {
		return err
	}
	all := filepath.Join(filepath.Dir(cfg.Socket), ServicesDir)
	// An engine that was killed leaves its sockets.
	if err := os.RemoveAll(all); err != nil {
		_ = ln.Close()
		return err
	}
	var stop context.CancelFunc
	s.ctx, stop = context.WithCancel(ctx)
	defer func() {
		stop()
		_ = ln.Close()
		for _, k := range s.sockets {
			_ = k.ln.Close()
		}
		s.open(nil)
		s.running.Wait()
		_ = os.RemoveAll(all)
	}()
	s.running.Go(func() { s.accept(ln, s.own(s.asked)) })
	for {
		due := make(chan struct{})
		held, again := s.Services()
		s.place(all, held)
		s.open(held)
		unset := s.Clock.AfterFunc(max(0, again), func() { close(due) })
		select {
		case <-ctx.Done():
			unset()
			return nil
		case <-s.Moved:
			unset()
		case <-due:
		}
	}
}

// place has a socket for each service that this machine has access to, and none for any other.
func (s *server) place(all string, held []Service) {
	want := map[string]Service{}
	for _, v := range held {
		if path := s.socketOf(v); !v.Ended && fits(path) {
			want[path] = v
		}
	}
	for path, k := range s.sockets {
		if want[path].ID != k.id {
			_ = k.ln.Close()
			delete(s.sockets, path)
			_ = os.Remove(filepath.Dir(path)) // refused while another is in it
		}
	}
	for path, v := range want {
		if _, there := s.sockets[path]; there {
			continue
		}
		if err := os.Mkdir(all, 0o700); err != nil && !errors.Is(err, os.ErrExist) {
			s.Logf("connect: no socket for %s: %v", v.ID, err)
			continue
		}
		ln, err := peer.Listen("service socket", path)
		if err != nil {
			s.Logf("connect: no socket for %s: %v", v.ID, err)
			continue
		}
		s.sockets[path] = socket{v.ID, ln}
		s.running.Go(func() { s.accept(ln, s.own(func(c *net.UnixConn) { s.joined(c, v.ID) })) })
	}
}

func (s *server) socketOf(v Service) string {
	return filepath.Join(filepath.Dir(s.Socket), ServicesDir, v.Machine, v.Name+".sock")
}

// fits leaves room for the byte that ends the path.
func fits(path string) bool { return len(path) < len(syscall.RawSockaddrUnix{}.Path) }

func (s *server) accept(ln net.Listener, serve func(net.Conn)) {
	for {
		c, err := ln.Accept()
		if errors.Is(err, net.ErrClosed) {
			return
		}
		if err != nil {
			select {
			case <-s.ctx.Done():
				return
			case <-time.After(100 * time.Millisecond):
			}
			continue
		}
		s.running.Go(func() {
			defer c.Close()
			serve(c)
		})
	}
}

// own is for the sockets, which are this user's alone.
func (s *server) own(serve func(*net.UnixConn)) func(net.Conn) {
	return func(conn net.Conn) {
		c := conn.(*net.UnixConn)
		defer context.AfterFunc(s.ctx, func() { _ = c.Close() })()
		// The directory's mode is checked once; the kernel's word on who connected is asked every time.
		if uid, err := peer.User(c); err != nil || uid != s.user {
			s.Logf("connect: refused a connection: peer uid %d, error %v", uid, err)
			return
		}
		serve(c)
	}
}

// joined is a program at a service's own socket: bytes both ways and nothing else, so one that is cut off
// sees no more than an end.
func (s *server) joined(c *net.UnixConn, id string) {
	ctx, stop := context.WithCancel(s.ctx)
	defer stop()
	unset := func() bool { return true }
	// What a program that closes at once has written is still to arrive, and the service to end by itself.
	watched, err := peer.Gone(c, func() { unset = s.Clock.AfterFunc(s.Unread, stop) })
	if err != nil {
		s.Logf("connect: %v", err)
		return
	}
	defer func() { watched(); unset() }()
	st, err := s.Open(ctx, id)
	if err != nil {
		return
	}
	_ = carry(ctx, c, c, st, c, c.CloseWrite)
}

// asked is the helper's end (Connect, List).
func (s *server) asked(c *net.UnixConn) {
	in := bufio.NewReader(c)
	line, err := in.ReadSlice('\n')
	if err != nil {
		return
	}
	say := func(w io.Writer, r reply) { _ = json.NewEncoder(w).Encode(r) }
	q, ok := parse(line)
	if !ok {
		say(c, reply{Error: Failed})
		return
	}
	held, _ := s.Services()
	if q.List {
		say(c, reply{OK: true, Services: s.rows(held)})
		return
	}
	id, no := find(held, q)
	if no.Error != "" {
		say(c, no)
		return
	}
	ctx, stop := context.WithCancel(s.ctx)
	defer stop()
	// The helper stays until the service has ended: gone before, it was stopped.
	watched, err := peer.Gone(c, stop)
	if err != nil {
		s.Logf("connect: %v", err)
		return
	}
	defer watched()
	st, err := s.Open(ctx, id)
	if err != nil {
		say(c, reply{Error: s.why(id, err)})
		return
	}
	say(c, reply{OK: true})
	out := bufio.NewWriter(c)
	chunks := httputil.NewChunkedWriter(out)
	ends := func(r reply) error { return errors.Join(chunks.Close(), json.NewEncoder(out).Encode(r), out.Flush()) }
	ended := false
	// What came with the line, and then c itself, whose reads are as long as they can be.
	early, _ := in.Peek(in.Buffered())
	err = carry(ctx, c, io.MultiReader(bytes.NewReader(early), helper{c}), st, flushed{chunks, out}, func() error {
		ended = true
		return ends(reply{OK: true})
	})
	last := reply{OK: true}
	if err != nil {
		if last = (reply{Error: s.why(id, err)}); last.Error == Silent {
			last.Error = Failed // it did answer
		}
	}
	if ended {
		say(c, last)
	} else {
		_ = ends(last)
	}
}

var errStopped = errors.New("connector: the program was stopped")

// helper has the end of a helper that was stopped be no end of what it was given to send.
type helper struct{ c *net.UnixConn }

func (h helper) Read(p []byte) (int, error) {
	n, err := h.c.Read(p)
	if err == io.EOF && peer.Closed(h.c) {
		err = errStopped
	}
	return n, err
}

type flushed struct {
	io.Writer
	out *bufio.Writer
}

func (f flushed) Write(p []byte) (int, error) {
	n, err := f.Writer.Write(p)
	if err == nil {
		err = f.out.Flush()
	}
	return n, err
}

// carry has what the program of c says go to the service and what the service says to out, until each has
// ended by itself, or ctx ends. Then, and when c or out fails, both ways are cut off.
func carry(ctx context.Context, c net.Conn, in io.Reader, st Stream, out io.Writer, ended func() error) error {
	defer st.Close()
	defer context.AfterFunc(ctx, func() { _ = st.Close() })()
	var once sync.Once
	var cause error
	// The other way then fails by this one's doing, with an error that says nothing.
	cut := func(err error) {
		once.Do(func() { cause = err })
		_ = st.Close()
	}
	sent := make(chan struct{})
	go func() {
		defer close(sent)
		from := &reading{Reader: in}
		_, err := io.Copy(st, from)
		if err == nil {
			err = st.CloseWrite()
		}
		switch {
		case from.err != nil:
			cut(err)
		case err != nil:
			// The stream broke, and still gives whole what had come whole: cut off here it would not.
			once.Do(func() { cause = err })
		}
	}()
	_, err := io.Copy(out, st)
	if err == nil {
		err = ended()
	}
	if err != nil {
		cut(err)
		_ = c.SetReadDeadline(time.Now())
	}
	<-sent
	return cause
}

func (s *server) rows(held []Service) []Row {
	s.mu.Lock()
	defer s.mu.Unlock()
	out := make([]Row, 0, len(held))
	for _, v := range held {
		r := Row{Service: v.Name, Machine: v.Machine, State: StateIdle, NoSocket: !fits(s.socketOf(v))}
		p := s.ports[v.ID]
		if v.Port != 0 && !v.Ended {
			r.Port = v.Port
			if p != nil {
				r.Refused = p.refused.Load()
			}
		}
		switch at := s.State(v.ID); {
		case v.Ended:
			r.State = StateEnded
		case at == dial.Changed:
			r.State = StateChanged
		case p != nil && p.err != nil:
			r.State = p.without()
		case at == dial.Connected:
			r.State = StateConnected
		}
		out = append(out, r)
	}
	slices.SortFunc(out, func(a, b Row) int {
		return cmp.Or(cmp.Compare(a.Machine, b.Machine), cmp.Compare(a.Service, b.Service))
	})
	return out
}

// find goes by the one name alone only while it says which service is meant.
func find(held []Service, q request) (id string, no reply) {
	var good, over []Service
	for _, v := range held {
		switch {
		case v.Name != q.Service || q.Machine != "" && v.Machine != q.Machine:
		case v.Ended:
			over = append(over, v)
		default:
			good = append(good, v)
		}
	}
	switch {
	case len(good) == 1:
		return good[0].ID, no
	case len(good) > 1:
		no.Error = Several
		for _, v := range good {
			no.Machines = append(no.Machines, v.Machine)
		}
		slices.Sort(no.Machines)
	case len(over) > 0:
		no.Error = Ended
	default:
		no.Error = Unknown
	}
	return "", no
}

// why has access ended by what this machine holds alone, and never by an error, which may be another's word.
func (s *server) why(id string, err error) Code {
	held, _ := s.Services()
	if i := slices.IndexFunc(held, func(v Service) bool { return v.ID == id }); i < 0 || held[i].Ended {
		return Ended
	}
	var refused *dial.RefusedError
	var reset *dial.ResetError
	switch {
	// First, as one that comes after the answer is said to have found no path too.
	case errors.As(err, &refused):
		switch refused.Code {
		case "not_found", "rejected":
			return Refused
		case "held":
			return Held
		case "unavailable":
			return Off
		case "limited":
			return Limited
		}
	case errors.As(err, &reset):
		switch reset.Code {
		case "not_found":
			return Refused
		case "unavailable":
			return Silent
		case "foreign_listener":
			return Foreign
		case "busy":
			return Busy
		}
	case errors.Is(err, dial.ErrChanged):
		return Changed
	// Access that has not ended is not good while this machine has not heard the time.
	case errors.Is(err, dial.ErrOffline), errors.Is(err, dial.ErrEnded):
		return Offline
	case errors.Is(err, dial.ErrNoPath):
		return NoPath
	}
	return Failed
}
