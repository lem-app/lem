// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"context"
	"errors"
	"fmt"
	"io"
	"math/rand/v2"
	"net"
	"os"
	"runtime"
	"slices"
	"syscall"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/session"
)

// at is v with a port that nobody has, below those the kernel gives out by itself.
func at(t *testing.T, v Service, kind string) Service {
	t.Helper()
	for range 100 {
		port := 20000 + rand.IntN(12000)
		if ln, err := net.Listen("tcp4", fmt.Sprintf("127.0.0.1:%d", port)); err == nil {
			_ = ln.Close()
			v.Port, v.Kind = port, kind
			return v
		}
	}
	t.Fatal("no port is free")
	return v
}

func addr(v Service) string { return fmt.Sprintf("127.0.0.1:%d", v.Port) }

func (r *rig) calls(v Service) *net.TCPConn {
	r.t.Helper()
	var c net.Conn
	r.until("its port", func() (ok bool) {
		var err error
		c, err = net.Dial("tcp4", addr(v))
		return err == nil
	})
	r.t.Cleanup(func() { _ = c.Close() })
	return c.(*net.TCPConn)
}

func (r *rig) row(v Service) Row {
	r.t.Helper()
	rows, err := List(r.t.Context(), r.sock)
	if err != nil {
		r.t.Fatal(err)
	}
	i := slices.IndexFunc(rows, func(w Row) bool { return w.Service == v.Name && w.Machine == v.Machine })
	if i < 0 {
		return Row{}
	}
	return rows[i]
}

// closed waits until nobody answers at the port.
func (r *rig) closed(v Service) {
	r.t.Helper()
	r.until("the end of its port", func() bool {
		c, err := net.Dial("tcp4", addr(v))
		if err == nil {
			_ = c.Close()
		}
		return errors.Is(err, syscall.ECONNREFUSED)
	})
}

func isReset(err error) bool { return errors.Is(err, syscall.ECONNRESET) }

func TestAPortAnswersAt127001Alone(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	r.calls(v)
	others := []string{"::1", "127.0.0.2", "::ffff:127.0.0.2"}
	ifs, err := net.InterfaceAddrs()
	if err != nil {
		t.Fatal(err)
	}
	for _, a := range ifs {
		if ip := a.(*net.IPNet).IP; !ip.IsLoopback() && !ip.IsLinkLocalUnicast() {
			others = append(others, ip.String())
		}
	}
	if len(others) == 3 {
		t.Log("this machine has no address but its loopback")
	}
	for _, ip := range others {
		if c, err := net.DialTimeout("tcp", net.JoinHostPort(ip, fmt.Sprint(v.Port)), time.Second); err == nil {
			_ = c.Close()
			t.Errorf("it answers at %s", ip)
		}
	}
}

// Half of what was to come must not look like all of it.
func TestAProgramCutOffAtAPortSeesAReset(t *testing.T) {
	for name, cut := range map[string]func(*rig, Service, *stream){
		"the stream breaks":     func(_ *rig, _ Service, st *stream) { st.breaks(&dial.ResetError{Code: "busy"}) },
		"the connection breaks": func(_ *rig, _ Service, st *stream) { st.breaks(&dial.ClosedError{}) },
		"the access is gone":    func(r *rig, _ Service, _ *stream) { r.moves() },
		"the access has ended":  func(r *rig, v Service, _ *stream) { v.Ended = true; r.moves(v) },
		"its end is found late": func(r *rig, _ Service, _ *stream) {
			r.holds()
			r.until("a look", func() bool { return r.clock.ring(again) > 0 })
		},
		"the port is turned off": func(r *rig, _ Service, _ *stream) { r.moves(postgres) },
		"it is another port":     func(r *rig, v Service, _ *stream) { r.moves(at(r.t, v, v.Kind)) },
		"it is of another kind":  func(r *rig, v Service, _ *stream) { v.Kind = KindHTTP; r.moves(v) },
		"another names it too":   func(r *rig, v Service, _ *stream) { o := other; o.Port, o.Kind = v.Port, v.Kind; r.moves(v, o) },
		"the engine stops":       func(r *rig, _ Service, _ *stream) { r.stop() },
	} {
		t.Run(name, func(t *testing.T) {
			v := at(t, postgres, KindTCP)
			r := newRig(t, nil, v, redis)
			c := r.calls(v)
			st := get(t, "the stream", r.opened)
			_, _ = io.WriteString(st.says, "half")
			if got := get(t, "a word", readAll(io.LimitReader(c, 4))); got.out != "half" {
				t.Fatalf("%+v", got)
			}
			cut(r, v, st)
			if got := get(t, "the end", readAll(c)); !isReset(got.err) {
				t.Errorf("%+v", got)
			}
			get(t, "the stream's end", st.cut)
		})
	}
	t.Run("it is not reached", func(t *testing.T) {
		v := at(t, postgres, KindTCP)
		r := newRig(t, nil, v)
		r.mu.Lock()
		r.opens = func(context.Context, string) (Stream, error) { return nil, dial.ErrOffline }
		r.mu.Unlock()
		if got := get(t, "the end", readAll(r.calls(v))); !isReset(got.err) || got.out != "" {
			t.Errorf("%+v", got)
		}
	})
}

func TestAnAnswerAtAPortIsWholeThoughTheRestIsNotTaken(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	c := r.calls(v)
	st := get(t, "the stream", r.opened)
	_ = st.heard.CloseWithError(&dial.ResetError{Code: "busy"})
	_, _ = io.WriteString(c, "a word")
	all := someBytes(300 << 10)
	go func() { _, _ = io.WriteString(st.says, all); _ = st.says.Close() }()
	if got := get(t, "the answer", readAll(c)); got.err != nil || got.out != all {
		t.Errorf("%d bytes, %v", len(got.out), got.err)
	}
}

func TestAnAnswerIsWholeThoughTheProgramGoesOnSending(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	all := someBytes(4 << 20)
	for name, first := range map[string]bool{"it reads as it sends": false, "it ends that before it reads": true} {
		t.Run(name, func(t *testing.T) {
			for range 10 {
				c := r.calls(v)
				_ = c.SetReadBuffer(64 << 10)
				st := get(t, "the stream", r.opened)
				_ = st.heard.CloseWithError(&dial.ResetError{Code: "busy"})
				go func() { _, _ = io.WriteString(st.says, all); _ = st.says.Close() }()
				sent := make(chan struct{})
				go func() {
					defer close(sent)
					_, _ = c.Write(make([]byte, 20<<20))
					if first {
						_ = c.CloseWrite()
					}
				}()
				if first {
					get(t, "the end of its sending", sent)
				}
				time.Sleep(still / 10) // wait-ok: nothing tells that the engine is ahead of the program
				if got := get(t, "the answer", readAll(c)); got.err != nil || got.out != all {
					t.Fatalf("%d of %d bytes, %v", len(got.out), len(all), got.err)
				}
				get(t, "the stream's end, while the program is still there", st.cut)
				_ = c.Close()
			}
		})
	}
}

func TestAPortIsThereWhileTheAccessIs(t *testing.T) {
	v := at(t, postgres, KindTCP)
	over := v
	over.Ended = true
	r := newRig(t, nil, redis)
	if row := r.row(redis); row.Port != 0 {
		t.Errorf("without a port: %+v", row)
	}
	r.moves(v)
	c := r.calls(v)
	st := get(t, "the stream", r.opened)
	if row := r.row(v); row.Port != v.Port || row.State != StateIdle {
		t.Errorf("%+v", row)
	}
	r.moves(v, redis)
	_, _ = io.WriteString(st.says, "still")
	if got := get(t, "a word", readAll(io.LimitReader(c, 5))); got.out != "still" {
		t.Errorf("another service came: %+v", got)
	}
	r.moves(over)
	r.closed(v)
	if row := r.row(v); row.Port != 0 || row.State != StateEnded {
		t.Errorf("ended: %+v", row)
	}
	r.moves(v)
	r.calls(v)
	r.moves()
	r.closed(v)
	r.moves(v)
	r.calls(v)
	r.stop()
	r.closed(v)
}

// Whoever has the port first keeps it, and no other is taken instead.
func TestAPortThatAnotherHasIsSaidAndWaitedFor(t *testing.T) {
	v := at(t, postgres, KindTCP)
	if err := vacant(v.Port); err != nil {
		t.Fatalf("with nobody there: %v", err)
	}
	for _, where := range []string{"127.0.0.1", "0.0.0.0", "[::]"} {
		first, err := net.Listen("tcp", fmt.Sprintf("%s:%d", where, v.Port))
		if err != nil {
			t.Fatal(err)
		}
		// The kernel says so by itself on Linux, and not on macOS.
		if err := vacant(v.Port); !errors.Is(err, syscall.EADDRINUSE) {
			t.Errorf("with a program at %s: %v", where, err)
		}
		r := newRig(t, nil, v)
		r.until("its state", func() bool {
			return r.row(v) == Row{Service: v.Name, Machine: v.Machine, State: StatePortInUse, Port: v.Port}
		})
		c := r.calls(v)
		if theirs, err := first.Accept(); err != nil || theirs.RemoteAddr().String() != c.LocalAddr().String() {
			t.Errorf("%v", err)
		}
		if n := r.openings(); len(n) != 0 {
			t.Errorf("reached: %q", n)
		}
		// The service is reached all the same where no port is needed.
		r.dials(r.path(v))
		get(t, "the stream", r.opened)
		_ = first.Close()
		_ = c.Close()
		r.until("the next look", func() bool { r.clock.ring(again); return r.row(v).State == StateIdle })
		r.calls(v)
		get(t, "the stream", r.opened)
		r.stop()
	}
}

// Were it the first one's, the next start could give a program that says a password there to the other.
func TestAPortThatTwoServicesNameIsNeithers(t *testing.T) {
	v := at(t, postgres, KindTCP)
	o := redis
	o.Port, o.Kind = v.Port, KindTCP
	r := newRig(t, nil, v)
	r.calls(v)
	get(t, "the stream", r.opened)
	r.moves(v, o)
	r.closed(v)
	over := v
	over.Ended = true
	for _, held := range [][]Service{{v, o}, {o, v}, {over, o}} {
		r.moves(held...)
		r.closed(v)
		if row := r.row(o); row.State != StatePortInUse {
			t.Errorf("%+v", row)
		}
	}
	r.moves(v)
	r.calls(v)
	r.until("the one service", func() bool { ids := r.openings(); return len(ids) == 2 && ids[1] == v.ID })
}

// Planted: a service of this machine that is stopped for a moment, and that a third machine has access to.
func TestAPortOfThisMachinesOwnServiceIsLeftToIt(t *testing.T) {
	v := at(t, postgres, KindTCP)
	mine := v
	mine.Taken = true
	r := newRig(t, nil, mine)
	in := Row{Service: v.Name, Machine: v.Machine, State: StatePortInUse, Port: v.Port}
	for range 3 {
		r.until("the next look", func() bool { return r.clock.ring(again) > 0 && r.row(v) == in })
		r.closed(v)
	}
	r.moves(v)
	c := r.calls(v)
	get(t, "the stream", r.opened)
	r.moves(mine)
	if got := get(t, "the end", readAll(c)); !isReset(got.err) {
		t.Errorf("%+v", got)
	}
	r.closed(v)
}

func TestAKindOfPortNobodyKnowsIsNotOpened(t *testing.T) {
	v := at(t, postgres, "udp")
	r := newRig(t, nil, v)
	r.until("its state", func() bool { return r.row(v).State == StateNoPort })
	r.closed(v)
}

func descriptors(t *testing.T) int {
	t.Helper()
	all, err := os.ReadDir("/dev/fd")
	if err != nil {
		t.Fatal(err)
	}
	return len(all)
}

// Planted: another user of this machine who connects as often as they can.
func TestAPortHasRoomForAsManyAsAConnectionHasStreams(t *testing.T) {
	for _, kind := range []string{KindTCP, KindHTTP} {
		t.Run(kind, func(t *testing.T) {
			v := at(t, postgres, kind)
			r := newRig(t, nil, v)
			streams := make(chan *stream, session.MaxStreams)
			r.mu.Lock()
			r.opens = func(context.Context, string) (Stream, error) {
				st := newStream()
				streams <- st
				return st, nil
			}
			r.mu.Unlock()
			r.until("its port", func() bool { return r.row(v).Port != 0 })
			files, routines := descriptors(t), runtime.NumGoroutine()
			fills := func() (all []*net.TCPConn, theirs []*stream) {
				for range session.MaxStreams {
					all = append(all, r.calls(v))
					if kind == KindTCP {
						theirs = append(theirs, get(t, "the stream", streams))
					}
				}
				return all, theirs
			}
			full, theirs := fills()
			for range 500 {
				c, err := net.Dial("tcp4", addr(v))
				if err != nil {
					if !isReset(err) {
						t.Fatal(err)
					}
					continue
				}
				if got := get(t, "the refusal", readAll(c)); !isReset(got.err) {
					t.Fatalf("one more is taken: %+v", got)
				}
				_ = c.Close()
			}
			if n := descriptors(t); n > files+3*session.MaxStreams {
				t.Errorf("%d descriptors, %d before", n, files)
			}
			// Each goes in a way of its own, and leaves its place.
			for i, c := range full {
				if kind == KindHTTP {
					_ = c.SetLinger(i%2 - 1)
					_ = c.Close()
					continue
				}
				st := theirs[i]
				switch i % 4 {
				case 0:
					_ = c.SetLinger(0)
					_ = c.Close()
				case 1:
					st.breaks(dial.ErrEnded)
				case 2:
					_ = c.CloseWrite()
					_ = st.says.Close()
				case 3:
					_ = c.CloseWrite()
					get(t, "the end of what it says", readAll(st.heard))
					_ = c.SetLinger(0)
					_ = c.Close()
				}
			}
			r.until("every place again", func() bool {
				return descriptors(t) <= files+session.MaxStreams && runtime.NumGoroutine() < routines+10
			})
			for _, c := range full {
				_ = c.Close()
			}
			again, _ := fills()
			r.moves()
			for _, c := range again {
				if got := get(t, "the end", readAll(c)); !isReset(got.err) {
					t.Errorf("%+v", got)
				}
			}
			r.until("nothing left", func() bool {
				return descriptors(t) <= files+session.MaxStreams && runtime.NumGoroutine() < routines+10
			})
		})
	}
}

// Closed whole, a program's end looks as one that has only said its last byte, until the kernel says that it is gone.
func TestAProgramThatHasGoneFromAPortHoldsNoStream(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	c := r.calls(v)
	st := get(t, "the stream", r.opened)
	_, _ = c.Write([]byte("the last"))
	_ = c.CloseWrite()
	if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != "the last" {
		t.Fatalf("%q %v", got.out, got.err)
	}
	select {
	case <-st.cut:
		t.Fatal("it is taken for gone while it listens")
	case <-time.After(still):
	}
	_ = c.SetLinger(0)
	_ = c.Close()
	get(t, "the stream's end", st.cut)
}

// Nothing of the program is read then, so that no read tells of its going.
func TestAProgramThatIsKilledWhileTheServiceTakesNothingHoldsNoStream(t *testing.T) {
	for _, kind := range []string{KindTCP, KindHTTP} {
		t.Run(kind, func(t *testing.T) {
			v := at(t, postgres, kind)
			r := newRig(t, nil, v)
			c := r.calls(v)
			if kind == KindHTTP {
				_, _ = fmt.Fprintf(c, "POST / HTTP/1.1\r\nHost: %s\r\nContent-Length: 1000000\r\n\r\n", addr(v))
			} else {
				_, _ = c.Write([]byte("a word"))
			}
			st := get(t, "the stream", r.opened)
			_, _ = c.Write(make([]byte, 100<<10))
			time.Sleep(still) // wait-ok: nothing tells that the engine waits for the service
			_ = c.SetLinger(0)
			_ = c.Close()
			get(t, "the stream's end", st.cut)
		})
	}
}

func TestAProgramThatIsKilledWhileItsStreamOpensOpensNone(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	opening, over := make(chan struct{}), make(chan struct{})
	r.mu.Lock()
	r.opens = func(ctx context.Context, _ string) (Stream, error) {
		close(opening)
		<-ctx.Done()
		close(over)
		return nil, ctx.Err()
	}
	r.mu.Unlock()
	c := r.calls(v)
	get(t, "the opening", opening)
	_ = c.SetLinger(0)
	_ = c.Close()
	get(t, "its end", over)
}

// The service may take its time with what both have ended.
func TestWhatAProgramSaidComesWholeAfterTheAnswer(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	c := r.calls(v)
	st := get(t, "the stream", r.opened)
	all := someBytes(100 << 10)
	_, _ = io.WriteString(c, all)
	_ = c.CloseWrite()
	_ = st.says.Close()
	if got := get(t, "the answer", readAll(c)); got.err != nil {
		t.Fatal(got.err)
	}
	time.Sleep(still) // wait-ok: nothing is to be made of the two ends
	if got := get(t, "all that was sent", readAll(st.heard)); got.err != nil || got.out != all {
		t.Errorf("%d bytes, %v", len(got.out), got.err)
	}
}

// A program that is killed while the service speaks: which of the two ways learns of it first is the kernel's.
func TestAProgramThatBreaksOffHasNotEndedWhatItSaid(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	for range 200 {
		c := r.calls(v)
		st := get(t, "the stream", r.opened)
		go func() {
			for {
				if _, err := st.says.Write(make([]byte, 100)); err != nil {
					return
				}
			}
		}()
		_, _ = c.Write([]byte("half"))
		_, _ = io.ReadFull(c, make([]byte, 1000))
		_ = c.SetLinger(0)
		_ = c.Close()
		if got := get(t, "the end of what it says", readAll(st.heard)); got.err == nil {
			t.Fatalf("the service takes %q for whole", got.out)
		}
	}
}

// Planted: a port that leads back to itself, as through a service of this machine that other machines are given.
func TestAPortThatLeadsToItselfEnds(t *testing.T) {
	v := at(t, postgres, KindTCP)
	r := newRig(t, nil, v)
	r.mu.Lock()
	r.opens = func(ctx context.Context, _ string) (Stream, error) {
		var d net.Dialer
		c, err := d.DialContext(ctx, "tcp4", addr(v))
		if err != nil {
			return nil, err
		}
		return c.(*net.TCPConn), nil
	}
	r.mu.Unlock()
	c := r.calls(v)
	_, _ = io.WriteString(c, "round")
	get(t, "the end", readAll(c))
	if n := len(r.openings()); n > session.MaxStreams {
		t.Errorf("%d times round", n)
	}
}
