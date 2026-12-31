// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"sync"

	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A stream of type "open" brings the owner's page what the programs in a terminal want opened, for
// their typing permit only (router.go):
//
//	{"type":"open","resource":"trm_…","v":1}
//
// The engine answers {"v":1}, then each way the DATs are one run of bytes: JSON objects, each on a
// line of its own. The engine's are {"id","url"} and {"id","returned"}, the page's {"id","state"}
// and {"id","return"}.
type openHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu sync.Mutex
	r  OpensRead

	// The start of a line whose end is still to come.
	line []byte
}

var _ streamtype.ResetHandler = (*openHandler)(nil)

func (h *openHandler) Type() string           { return string(StreamOpen) }
func (h *openHandler) OnConnect(string) error { return nil }

func (h *openHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	if !parseV1SYN(payload) {
		return errAgentInput
	}
	r, err := h.hc.a.cfg.Resources.OpenOpens(h.hc.lease, h.ref)
	if err != nil {
		return refusalFor(err)
	}
	h.mu.Lock()
	h.r = r
	h.mu.Unlock()
	if s.WriteSYN([]byte(`{"v":1}`)) != nil {
		r.Close()
		return nil
	}
	go pumpAgent(s, r)
	return nil
}

func (h *openHandler) reading() OpensRead {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.r
}

func (h *openHandler) close() {
	if r := h.reading(); r != nil {
		r.Close()
	}
}

func (h *openHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	r := h.reading()
	if r == nil {
		return errAgentInput
	}
	for {
		piece, rest, ended := bytes.Cut(p, []byte("\n"))
		if h.line = append(h.line, piece...); len(h.line) >= wire.MaxOpenLine {
			return errAgentInput
		}
		if !ended {
			return nil
		}
		line := h.line
		h.line, p = nil, rest
		if r.Answer(line) != nil {
			return errAgentInput
		}
	}
}

func (h *openHandler) OnFIN(streamtype.Stream, []byte) error {
	h.close()
	return nil
}

func (h *openHandler) OnReset(streamtype.Stream, string, string) { h.close() }
