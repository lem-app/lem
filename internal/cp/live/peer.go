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

// Size caps per channel (docs/protocol/messages.md).
const (
	maxControlBytes   = 256 << 10
	maxSignalingBytes = 96 << 10
	outQueue          = 256
	writeTimeout      = 10 * time.Second
)

var (
	errOversize = errors.New("live: message over the channel cap")
	errRefused  = errors.New("live: message refused by the contract")
)

// peer is one WebSocket speaking one wire channel. Sends are queued and
// never block the caller: a peer whose queue is full is closed, so a slow
// or stuck socket cannot stall the hub (review 2, I6).
type peer struct {
	ws      *websocket.Conn
	channel string
	max     int
	out     chan []byte
	done    chan struct{}
	once    sync.Once
	wmu     sync.Mutex
	pong    chan struct{}
	// nonce is the payload of the ping in flight (ping): only a pong that
	// echoes it counts.
	nonce atomic.Pointer[string]
	// keepalive lets the other end's pings push the read deadline back.
	// It is off for the engine until hello_ack (review control-live 1, S2:
	// pings must not hold an unauthenticated socket open). Only the
	// reading goroutine touches it.
	keepalive bool
	// A close that came before attach, which attach carries out (wmu).
	closeLater  bool
	closeCode   int
	closeReason string
	// proto is the control session's version once hello_ack is sent (0
	// before): every later message, both ways, carries it as v, and the
	// frozen ones 1 (wire.CheckVersion). Control channel only.
	proto atomic.Int32
}

func newPeer(ws *websocket.Conn, channel string, max int, keepalive bool) *peer {
	p := pendingPeer(channel, max, keepalive)
	p.attach(ws)
	return p
}

// pendingPeer is a peer whose socket is not upgraded yet. It can be
// registered, sent to (sends queue) and closed before the upgrade answers,
// so that a socket the other end sees open already hears whatever the hub
// routed to it; attach gives it the socket.
func pendingPeer(channel string, max int, keepalive bool) *peer {
	return &peer{channel: channel, max: max, out: make(chan []byte, outQueue),
		done: make(chan struct{}), pong: make(chan struct{}, 1), keepalive: keepalive}
}

// attach starts serving ws, and carries out a close that came before it.
// It runs once, on the goroutine that then reads p.
func (p *peer) attach(ws *websocket.Conn) {
	ws.SetPongHandler(func(data string) error {
		if n := p.nonce.Load(); n == nil || data != *n {
			return nil // not the answer to the ping in flight
		}
		select {
		case p.pong <- struct{}{}:
		default:
		}
		return nil
	})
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
		select {
		case <-p.done:
			return
		case b := <-p.out:
			p.wmu.Lock()
			_ = p.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
			err := p.ws.WriteMessage(websocket.TextMessage, b)
			p.wmu.Unlock()
			if err != nil {
				p.close(wire.CloseReauth, "write failed")
				return
			}
		}
	}
}

// send encodes msg for the peer's channel and queues it. It reports false
// if the message could not be queued (the peer is then closing).
func (p *peer) send(msg any) bool {
	ok, slow := p.enqueue(msg)
	if slow {
		p.close(wire.CloseReauth, "too slow")
	}
	return ok
}

// enqueue is send without the close: it never blocks and never writes to
// the socket, so a caller may hold h.mu. slow reports a full queue, which
// the caller answers with send's close once it has let go of the lock.
func (p *peer) enqueue(msg any) (ok, slow bool) {
	v := wire.Version
	if n := int(p.proto.Load()); n > 0 && p.channel == wire.ChanControl {
		v = n
	}
	b, err := wire.EncodeV(p.channel, v, msg)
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

// close sends disconnect (control channel only), then the close frame with
// the same code, and closes the socket. It is idempotent. On a peer not
// attached yet, attach does it.
func (p *peer) close(code int, reason string) {
	p.once.Do(func() {
		close(p.done)
		p.wmu.Lock()
		defer p.wmu.Unlock()
		if p.ws == nil {
			p.closeLater, p.closeCode, p.closeReason = true, code, reason
			return
		}
		p.shut(code, reason)
	})
}

// shut is close's work on the socket; wmu is held.
func (p *peer) shut(code int, reason string) {
	if p.channel == wire.ChanControl {
		if b, err := wire.Encode(p.channel, &wire.Disconnect{Envelope: wire.Envelope{ID: ulidNow()}, Code: code, Reason: reason}); err == nil {
			_ = p.ws.SetWriteDeadline(time.Now().Add(writeTimeout))
			_ = p.ws.WriteMessage(websocket.TextMessage, b)
		}
	}
	_ = p.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
	// Complete the close handshake: the reader sees the other end's close
	// frame and calls finish; the timer covers an end that never answers.
	_ = p.ws.SetReadDeadline(time.Now().Add(closeWait))
	time.AfterFunc(closeWait, p.finish)
}

// closeWait bounds how long a close waits for the other end's close frame.
const closeWait = time.Second

// finish drops the TCP connection; callers run it when their read loop ends.
func (p *peer) finish() { _ = p.ws.Close() }

// drain reads until the other end's close frame (or closeWait), then
// drops the connection: the end of a closed peer's read loop.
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

// ping sends a WebSocket ping carrying a fresh 16-byte nonce and reports
// whether a pong echoing it came back in time: at most a second for the
// write, then wait. It runs only on an
// attached peer. WriteControl may run alongside the write loop, so wmu
// is not taken: a write stuck on a dead path (up to writeTimeout) would
// otherwise stretch the bound.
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

// read returns the next message, decoded strictly, within the deadline
// (0: none). With keepalive, pings from the other end extend the deadline
// (the engine pings every 30 s); without it the deadline is absolute.
func (p *peer) read(deadline time.Duration) (any, error) {
	if p.closed() {
		deadline = closeWait // only the other end's close frame is still awaited
	}
	if deadline > 0 {
		_ = p.ws.SetReadDeadline(time.Now().Add(deadline))
	}
	extend := p.keepalive && deadline > 0
	p.ws.SetPingHandler(func(data string) error {
		if extend && !p.closed() {
			_ = p.ws.SetReadDeadline(time.Now().Add(deadline))
		}
		p.wmu.Lock()
		defer p.wmu.Unlock()
		return p.ws.WriteControl(websocket.PongMessage, []byte(data), time.Now().Add(time.Second))
	})
	typ, r, err := p.ws.NextReader()
	if err != nil {
		return nil, err
	}
	b, err := io.ReadAll(io.LimitReader(r, int64(p.max)+1))
	if err != nil {
		return nil, err
	}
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
