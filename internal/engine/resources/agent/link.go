// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net"
	"os"
	"sync"
	"syscall"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/hostuser"
)

// Link is the helper between an agent's plugin, on in and out, and the engine's socket: a
// plugin can start a program and cannot open a socket itself. It is there so that nothing the
// engine does, or fails to do, reaches the agent: in is always emptied, whatever waits for the
// engine is bounded, and past the bound the link is dropped and made anew.
//
// The plugin is told {"t":"linked","n":N} and {"t":"unlinked"}, and answers each linked with
// {"t":"begin","n":N,…}: what it sent for an earlier link is dropped here. In between
// it is told {"t":"do",…}, an action of the page's, as the engine wrote it, and {"t":"alive"}, so
// that it can tell a helper that hangs.
type Link struct {
	Socket string
	// Between two tries, doubled up to Max. 0 is a second and thirty.
	Min, Max time.Duration
	// What may wait for the engine; 0 is 8 MiB.
	Waiting int
	// How often the engine is told that this end lives; 0 is aliveEvery.
	Alive time.Duration
}

var errOverflow = errors.New("the engine does not take what it is sent")

// Run works until in ends, or the engine says this process can never have a link.
func (l Link) Run(ctx context.Context, in io.Reader, out io.Writer) {
	if l.Min == 0 {
		l.Min = time.Second
	}
	if l.Max == 0 {
		l.Max = 30 * time.Second
	}
	if l.Waiting == 0 {
		l.Waiting = 8 << 20
	}
	if l.Alive == 0 {
		l.Alive = aliveEvery
	}
	ctx, stop := context.WithCancel(ctx)
	defer stop()
	out = &lines{w: out}
	go func() {
		t := time.NewTicker(l.Alive)
		defer t.Stop()
		for {
			select {
			case <-ctx.Done():
				return
			case <-t.C:
				_, _ = out.Write(encode(message{T: "alive"}))
			}
		}
	}()
	q := &queue{max: l.Waiting, wake: make(chan struct{}, 1)}
	go func() {
		defer stop()
		r := bufio.NewReaderSize(in, 64<<10)
		for {
			line, err := readLine(r)
			if err != nil {
				return
			}
			q.add(line)
		}
	}()
	wait := l.Min
	for n := uint64(1); ctx.Err() == nil; n++ {
		began := time.Now()
		if final := l.once(ctx, q, out, n); final {
			return
		}
		if time.Since(began) > l.Max {
			wait = l.Min
		}
		select {
		case <-ctx.Done():
		case <-time.After(wait):
		}
		wait = min(2*wait, l.Max)
	}
}

// lines lets more than one write, each whole lines.
type lines struct {
	mu sync.Mutex
	w  io.Writer
}

func (l *lines) Write(p []byte) (int, error) {
	l.mu.Lock()
	defer l.mu.Unlock()
	return l.w.Write(p)
}

// ours says whether the engine at the other end of c is this user's, and the socket where no
// other user could have put one: what it says is done in the agent as the user's own word. It
// does not keep out the user's own programs, which could do as much without it.
func ours(c *net.UnixConn, sock string, me int, peer func(*net.UnixConn) (uid, pid int, err error)) bool {
	fi, err := os.Lstat(sock)
	if err != nil || hostuser.CheckSocketDir("agent socket", sock, me, 0o077) != nil {
		return false
	}
	if st, ok := fi.Sys().(*syscall.Stat_t); !ok || int(st.Uid) != me || fi.Mode()&os.ModeSocket == 0 || fi.Mode().Perm()&0o077 != 0 {
		return false
	}
	uid, _, err := peer(c)
	return err == nil && uid == me
}

// readLine is the next line, its end included; nil for one longer than the engine takes, which
// is read to its end and dropped.
func readLine(r *bufio.Reader) ([]byte, error) {
	var line []byte
	long := false
	for {
		p, err := r.ReadSlice('\n')
		if !long {
			line = append(line, p...)
		}
		if len(line) > MaxLine {
			line, long = nil, true
		}
		if err == nil {
			return line, nil
		}
		if err != bufio.ErrBufferFull {
			return nil, err
		}
	}
}

// once makes one link and serves it to its end; final when there is no use in another.
func (l Link) once(ctx context.Context, q *queue, out io.Writer, n uint64) (final bool) {
	d := net.Dialer{Timeout: helloWait}
	c, err := d.DialContext(ctx, "unix", l.Socket)
	if err != nil {
		return false
	}
	defer c.Close()
	if !ours(c.(*net.UnixConn), l.Socket, os.Geteuid(), peer) {
		return false
	}
	unhook := context.AfterFunc(ctx, func() { _ = c.Close() })
	defer unhook()
	_ = c.SetDeadline(time.Now().Add(2 * helloWait))
	if _, err := c.Write(encode(message{T: "hello", V: Version})); err != nil {
		return false
	}
	r := bufio.NewReader(c)
	line, err := readLine(r)
	var m message
	if err != nil || json.Unmarshal(line, &m) != nil {
		return false
	}
	if m.T != "linked" {
		return m.Code == codeNoTerminal || m.Code == codeVersion
	}
	_ = c.SetDeadline(time.Time{})
	// Closed as the queue fails: the write below may be waiting on an engine that reads nothing.
	q.open(n, func() { _ = c.Close() })
	defer q.shut()
	if _, err := out.Write(encode(message{T: "linked", N: n})); err != nil {
		return true
	}
	// Its end is also how a link that has nothing to send learns that the engine has gone.
	go func() {
		defer q.fail(n)
		for {
			line, err := readLine(r)
			if err != nil {
				return
			}
			var m message
			if decode(line, &m) != nil || m.T != "do" {
				continue
			}
			if _, err := out.Write(line); err != nil {
				return
			}
		}
	}()
	alive := time.NewTicker(l.Alive)
	defer alive.Stop()
	for {
		line, err := q.next(ctx, alive.C)
		if err == nil {
			_, err = c.Write(line)
		}
		if err != nil {
			_, werr := out.Write(encode(message{T: "unlinked"}))
			return werr != nil
		}
	}
}

// queue is what waits for the engine. It is closed to everything while there is no link, and
// until the plugin has begun for the one there is.
type queue struct {
	max  int
	wake chan struct{}

	mu sync.Mutex
	// The link whose begin is waited for; 0 for none.
	want   uint64
	failed func()
	taken  bool
	lines  [][]byte
	size   int
	err    error
}

func (q *queue) open(n uint64, failed func()) {
	q.mu.Lock()
	defer q.mu.Unlock()
	q.want, q.failed, q.taken, q.lines, q.size, q.err = n, failed, false, nil, 0, nil
	select {
	case <-q.wake:
	default:
	}
}

func (q *queue) shut() { q.open(0, nil) }

func (q *queue) add(line []byte) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if line == nil || q.want == 0 || q.err != nil {
		return
	}
	if !q.taken {
		var m struct {
			T string `json:"t"`
			N uint64 `json:"n"`
		}
		if json.Unmarshal(line, &m) != nil || m.T != "begin" || m.N != q.want {
			return
		}
		q.taken = true
	}
	q.lines = append(q.lines, line)
	if q.size += len(line); q.size > q.max {
		q.failLocked(errOverflow)
	}
	q.poke()
}

func (q *queue) poke() {
	select {
	case q.wake <- struct{}{}:
	default:
	}
}

func (q *queue) failLocked(err error) {
	q.err, q.lines, q.size = err, nil, 0
	q.failed()
}

// fail ends link n, if it is still the one there is.
func (q *queue) fail(n uint64) {
	q.mu.Lock()
	defer q.mu.Unlock()
	if q.want == n && q.err == nil {
		q.failLocked(io.ErrClosedPipe)
		q.poke()
	}
}

// next is the next line, or on a tick that this end lives.
func (q *queue) next(ctx context.Context, tick <-chan time.Time) ([]byte, error) {
	for {
		q.mu.Lock()
		if q.err != nil {
			defer q.mu.Unlock()
			return nil, q.err
		}
		if len(q.lines) > 0 {
			line := q.lines[0]
			q.lines[0] = nil
			q.lines = q.lines[1:]
			q.size -= len(line)
			q.mu.Unlock()
			return line, nil
		}
		q.mu.Unlock()
		select {
		case <-ctx.Done():
			return nil, ctx.Err()
		case <-q.wake:
		case <-tick:
			return encode(message{T: "alive"}), nil
		}
	}
}
