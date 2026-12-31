// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"crypto/rand"
	"errors"
	"io"
	"sync"
	"sync/atomic"
	"time"

	"github.com/gorilla/websocket"

	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	maxControlBytes   = 256 << 10
	maxSignalingBytes = 96 << 10
	outQueue          = 256
	engineWriteBuffer = 128 << 10
	writeTimeout      = 10 * time.Second
)

var (
	errOversize = errors.New("live: message over the channel cap")
	errRefused  = errors.New("live: message refused by the contract")
)

// A peer whose queue is full is closed, so a slow socket cannot stall the hub.
type peer struct {
	ws       *websocket.Conn
	channel  string
	max      int
	out      chan []byte
	forwards forwards // an engine's alone
	done     chan struct{}
	ended    sync.Once
	said     sync.Once
	wmu      sync.Mutex
	pong     chan struct{}
	answer   func(ping string) error
	nonce    atomic.Pointer[string]
	// Off for the engine until hello_ack: pings must not hold an
	// unauthenticated socket open. Only the reading goroutine touches it.
	keepalive   bool
	size        int // of the message read last; only the reading goroutine touches it
	closeLater  bool
	closeCode   int
	closeReason string
	proto       atomic.Int32
}

func newPeer(ws *websocket.Conn, channel string, max int, keepalive bool) *peer {
	p := pendingPeer(channel, max, keepalive)
	p.attach(ws)
	return p
}

// Sends queue before the upgrade answers, so a socket the other end already
// sees open hears whatever the hub routed to it.
func pendingPeer(channel string, max int, keepalive bool) *peer {
	return &peer{channel: channel, max: max, out: make(chan []byte, outQueue), forwards: forwards{wake: make(chan struct{}, 1)},
		done: make(chan struct{}), pong: make(chan struct{}, 1), keepalive: keepalive}
}

func (p *peer) attach(ws *websocket.Conn) {
	ws.SetPongHandler(func(data string) error {
		if n := p.nonce.Load(); n == nil || data != *n {
			return nil
		}
		select {
		case p.pong <- struct{}{}:
		default:
		}
		return nil
	})
	p.answer = ws.PingHandler()
	p.wmu.Lock()
	p.ws = ws
	if p.closeLater {
		p.shut(p.closeCode, p.closeReason)
	}
	p.wmu.Unlock()
	go p.writeLoop()
}

func (p *peer) writeLoop() {
	for {
		b := p.next()
		if b == nil {
			return
		}
		p.wmu.Lock()
		err := p.write(b)
		p.wmu.Unlock()
		if err != nil {
			p.close(wire.CloseReauth, "write failed")
			return
		}
	}
}

// The caller holds wmu.
func (p *peer) write(b []byte) error {
	_ = p.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
	return p.ws.WriteMessage(websocket.TextMessage, b)
}

// Written here and not queued: the engine reads the session's version from hello_ack on, so a
// disconnect is at that version exactly when hello_ack went out before it.
func (p *peer) acknowledge(ack *wire.HelloAck) error {
	b, err := p.encode(ack)
	if err != nil {
		return err
	}
	p.wmu.Lock()
	defer p.wmu.Unlock()
	if p.closed() {
		return errRefused
	}
	if err := p.write(b); err != nil {
		return err
	}
	p.proto.Store(int32(ack.Proto))
	return nil
}

// next waits for a message to write; nil once the peer is closed.
func (p *peer) next() []byte {
	for {
		select {
		case <-p.done:
			return nil
		case b := <-p.out:
			return b
		default:
		}
		if b := p.forwards.next(); b != nil {
			return b
		}
		select {
		case <-p.done:
			return nil
		case b := <-p.out:
			return b
		case <-p.forwards.wake:
		}
	}
}

func (p *peer) send(msg any) bool {
	ok, slow := p.enqueue(msg)
	if slow {
		p.hangUp(wire.CloseReauth, "too slow")
	}
	return ok
}

func (p *peer) encode(msg any) ([]byte, error) {
	v := wire.Version
	if n := int(p.proto.Load()); n > 0 && p.channel == wire.ChanControl {
		v = n
	}
	return wire.EncodeV(p.channel, v, msg)
}

// Never writes to the socket, so a caller may hold h.mu.
func (p *peer) enqueue(msg any) (ok, slow bool) {
	b, err := p.encode(msg)
	if err != nil {
		return false, false
	}
	select {
	case <-p.done:
		return false, false
	default:
	}
	select {
	case p.out <- b:
		return true, false
	default:
		return false, true
	}
}

func (p *peer) close(code int, reason string) {
	p.end(code, reason)
	p.sayClosed()
}

// hangUp is close for a caller that waits for nobody's socket.
func (p *peer) hangUp(code int, reason string) {
	if p.end(code, reason) {
		go p.sayClosed()
	}
}

// end never writes to the socket. Whoever ended the peer, and is told so, has sayClosed run.
func (p *peer) end(code int, reason string) (first bool) {
	p.ended.Do(func() {
		p.closeCode, p.closeReason = code, reason
		close(p.done)
		p.forwards.close()
		first = true
	})
	return first
}

// Waits for a peer that does not read.
func (p *peer) sayClosed() {
	p.said.Do(func() {
		p.wmu.Lock()
		defer p.wmu.Unlock()
		if p.ws == nil {
			p.closeLater = true
			return
		}
		p.shut(p.closeCode, p.closeReason)
	})
}

func (p *peer) shut(code int, reason string) {
	if p.channel == wire.ChanControl {
		if b, err := p.encode(&wire.Disconnect{Envelope: wire.Envelope{ID: ulidNow()}, Code: code, Reason: reason}); err == nil {
			_ = p.write(b)
		}
	}
	_ = p.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	_ = p.ws.SetReadDeadline(time.Now().Add(closeWait))
	time.AfterFunc(closeWait, p.finish)
}

const closeWait = time.Second

func (p *peer) finish() { _ = p.ws.Close() }

func (p *peer) drain() {
	for {
		if _, err := p.read(closeWait); err != nil && !errors.Is(err, errRefused) && !errors.Is(err, errOversize) {
			break
		}
	}
	p.finish()
}

func (p *peer) closed() bool {
	select {
	case <-p.done:
		return true
	default:
		return false
	}
}

// WriteControl may run alongside the write loop, so wmu is not taken: a write
// stuck on a dead path would otherwise stretch the bound.
func (p *peer) ping(wait time.Duration) bool {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	n := string(b)
	p.nonce.Store(&n)
	select {
	case <-p.pong:
	default:
	}
	if err := p.ws.WriteControl(websocket.PingMessage, b, time.Now().Add(time.Second)); err != nil {
		return false
	}
	t := time.NewTimer(wait)
	defer t.Stop()
	select {
	case <-p.pong:
		return true
	case <-p.done:
		return false
	case <-t.C:
		return false
	}
}

func (p *peer) read(deadline time.Duration) (any, error) {
	if p.closed() {
		deadline = closeWait
	}
	if deadline > 0 {
		_ = p.ws.SetReadDeadline(time.Now().Add(deadline))
	}
	extend := p.keepalive && deadline > 0
	p.ws.SetPingHandler(func(data string) error {
		if extend && !p.closed() {
			_ = p.ws.SetReadDeadline(time.Now().Add(deadline))
		}
		return p.answer(data)
	})
	typ, r, err := p.ws.NextReader()
	if err != nil {
		return nil, err
	}
	b, err := io.ReadAll(io.LimitReader(r, int64(p.max)+1))
	if err != nil {
		return nil, err
	}
	p.size = len(b)
	if len(b) > p.max {
		return nil, errOversize
	}
	if typ != websocket.TextMessage {
		return nil, errRefused
	}
	v, err := wire.Decode(p.channel, "", b)
	if err != nil {
		return nil, errRefused
	}
	if p.channel == wire.ChanControl {
		if err := wire.CheckVersion(v, int(p.proto.Load())); err != nil {
			return nil, errRefused
		}
	}
	return v, nil
}
