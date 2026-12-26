// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"sync"

	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// A stream of type "sessions" lists the machine's live agent sessions, those of all its terminals,
// for the owner's typing permit of any one of them, or for the owner's permit to list them, which
// names the machine and opens nothing else (router.go):
//
//	{"type":"sessions","resource":"trm_…" or the machine's ID,"v":1}
//
// The engine answers {"v":1}, then its DATs are one run of bytes: JSON objects, each on a line of
// its own and each the whole list, the first at once and another whenever it changed. The page
// sends nothing.
type sessionsHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu sync.Mutex
	r  SessionsRead
}

var _ streamtype.ResetHandler = (*sessionsHandler)(nil)

func (h *sessionsHandler) Type() string           { return string(StreamSessions) }
func (h *sessionsHandler) OnConnect(string) error { return nil }

func parseV1SYN(payload []byte) bool {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil || string(m["v"]) != "1" {
		return false
	}
	for k := range m {
		switch k {
		case "type", "resource", "v":
		default:
			return false
		}
	}
	return true
}

func (h *sessionsHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	if !parseV1SYN(payload) {
		return errAgentInput
	}
	r, err := h.hc.a.cfg.Resources.OpenSessions(h.hc.lease, h.ref)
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

func (h *sessionsHandler) close() {
	h.mu.Lock()
	r := h.r
	h.mu.Unlock()
	if r != nil {
		r.Close()
	}
}

func (h *sessionsHandler) OnDAT(streamtype.Stream, []byte) error {
	return errAgentInput
}

func (h *sessionsHandler) OnFIN(streamtype.Stream, []byte) error {
	h.close()
	return nil
}

func (h *sessionsHandler) OnReset(streamtype.Stream, string, string) { h.close() }
