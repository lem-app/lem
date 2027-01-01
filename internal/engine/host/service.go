// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"sync/atomic"

	"github.com/lem-app/lem/internal/engine/bytestream"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// serviceHandler is one TCP connection to a service, which another of the owner's machines asks for with exactly
//
//	{"type":"tcp","resource":"svc_…"}
//
// The engine answers {}. DATs are the bytes each way, and a FIN ends one of the two.
type serviceHandler struct {
	hc   *hostConn
	ref  protocol.Ref
	ctx  context.Context // the stream's life, and the connection's to the service
	end  context.CancelFunc
	conn ServiceStream

	halves atomic.Int32
	said   chan struct{} // closed once nothing more comes from the service
}

var (
	_ streamtype.ResetHandler = (*serviceHandler)(nil)
	_ streamtype.ByteStream   = (*serviceHandler)(nil)
)

func (hc *hostConn) serviceHandler(ref protocol.Ref) *serviceHandler {
	h := &serviceHandler{hc: hc, ref: ref, said: make(chan struct{})}
	h.ctx, h.end = context.WithCancel(context.Background())
	return h
}

func (h *serviceHandler) Type() string           { return string(StreamTCP) }
func (h *serviceHandler) OnConnect(string) error { return nil }
func (h *serviceHandler) IsByteStream()          {}

func (h *serviceHandler) OnSYN(s streamtype.Stream, _ []byte, final bool) error {
	ctx, cancel := context.WithTimeout(h.ctx, openTimeout)
	conn, err := h.hc.a.cfg.Resources.OpenServiceStream(ctx, h.hc.lease, h.ref)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	h.conn = conn
	context.AfterFunc(h.ctx, func() { _ = conn.Close() })
	if s.WriteSYN([]byte("{}")) != nil {
		return nil
	}
	go pumpRead(s, serviceOutput{h}, bytestream.MaxBufferedAmount)
	if final {
		return h.OnFIN(s, nil)
	}
	return nil
}

func (h *serviceHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	if _, err := h.conn.Write(p); err != nil {
		// The service takes no more, and what it said before that is still on its way.
		<-h.said
		return &session.Refusal{Code: "unavailable", Message: stepSixMessages["unavailable"]}
	}
	return nil
}

func (h *serviceHandler) OnFIN(s streamtype.Stream, p []byte) error {
	if len(p) > 0 {
		if err := h.OnDAT(s, p); err != nil {
			return err
		}
	}
	_ = h.conn.CloseWrite()
	h.halfOver()
	return nil
}

func (h *serviceHandler) OnReset(streamtype.Stream, string, string) { h.end() }

func (h *serviceHandler) halfOver() {
	if h.halves.Add(1) == 2 {
		h.end()
	}
}

// serviceOutput is what the service says. Its end is not the end of what the service is told.
type serviceOutput struct{ h *serviceHandler }

func (o serviceOutput) Read(p []byte) (int, error) { return o.h.conn.Read(p) }
func (o serviceOutput) Done() <-chan struct{}      { return o.h.conn.Done() }

func (o serviceOutput) Close() error {
	close(o.h.said)
	o.h.halfOver()
	return nil
}
