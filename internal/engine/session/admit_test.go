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

package session

import (
	"encoding/json"
	"sync"
	"testing"

	"github.com/lem-app/lem/internal/engine/auth"
	"github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/streamtype"
)

type sentFrame struct {
	stream  uint32
	flags   uint16
	payload []byte
}

func newAdmitSession(t *testing.T, admit func([]byte) (streamtype.StreamHandler, *Refusal)) (*Session, func() []sentFrame) {
	t.Helper()
	var mu sync.Mutex
	var sent []sentFrame
	s := &Session{
		PIN:      auth.New(""),
		handlers: map[string]streamtype.StreamHandler{},
		streams:  make(map[uint32]*streamState),
		done:     make(chan struct{}),
		Admit:    admit,
	}
	s.sendFrame = func(id uint32, flags uint16, p []byte) error {
		mu.Lock()
		sent = append(sent, sentFrame{id, flags, append([]byte(nil), p...)})
		mu.Unlock()
		return nil
	}
	t.Cleanup(s.Close)
	connect, _ := json.Marshal(map[string]any{"type": "connect", "version": protocol.SWSPVersion})
	s.HandleMessage(protocol.BuildFrame(0, protocol.FlagSYN, connect))
	return s, func() []sentFrame {
		mu.Lock()
		defer mu.Unlock()
		return append([]sentFrame(nil), sent...)
	}
}

func TestAdmitRefusalIsTheResetItNames(t *testing.T) {
	h := &countingHandler{}
	var seen []byte
	s, sent := newAdmitSession(t, func(syn []byte) (streamtype.StreamHandler, *Refusal) {
		seen = syn
		return nil, &Refusal{Code: "not_found", Message: "not found"}
	})
	s.handlers["http"] = h // the type dispatch must not be consulted
	s.HandleMessage(protocol.BuildFrame(3, protocol.FlagSYN, []byte(`{"type":"http","resource":"app_x"}`)))
	waitFor(t, func() bool { return len(sent()) >= 2 })
	if string(seen) != `{"type":"http","resource":"app_x"}` {
		t.Fatalf("Admit saw %q", seen)
	}
	var reset protocol.StreamReset
	last := sent()[len(sent())-1]
	if last.stream != 0 || json.Unmarshal(last.payload, &reset) != nil {
		t.Fatalf("last frame %+v", last)
	}
	if reset.Type != protocol.ControlStreamReset || reset.StreamID != 3 || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("reset %+v", reset)
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.onSYN != 0 {
		t.Fatal("a refused SYN reached a handler")
	}
}

func TestAdmitHandlerServesTheStream(t *testing.T) {
	h := &countingHandler{}
	s, _ := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) { return h, nil })
	s.HandleMessage(protocol.BuildFrame(5, protocol.FlagSYN, []byte(`{"type":"terminal"}`)))
	s.HandleMessage(protocol.BuildFrame(5, protocol.FlagDAT, []byte("x")))
	waitFor(t, func() bool { h.mu.Lock(); defer h.mu.Unlock(); return h.onSYN == 1 && h.onDAT == 1 })
}

// refusingHandler refuses from OnSYN, as the host agent's stream handlers
// do when the resource side turns the stream away after admission.
type refusingHandler struct {
	countingHandler
	reset chan string
}

func (h *refusingHandler) OnSYN(streamtype.Stream, []byte, bool) error {
	return &Refusal{Code: "unavailable", Message: "unavailable"}
}

func (h *refusingHandler) OnReset(_ streamtype.Stream, code, _ string) { h.reset <- code }

func lastReset(t *testing.T, sent func() []sentFrame) protocol.StreamReset {
	t.Helper()
	var reset protocol.StreamReset
	last := sent()[len(sent())-1]
	if last.stream != 0 || json.Unmarshal(last.payload, &reset) != nil || reset.Type != protocol.ControlStreamReset {
		t.Fatalf("last frame %+v", last)
	}
	return reset
}

// A handler's *Refusal is the stream's reset, with exactly its code and
// message: not handler_error and the error's own text.
func TestHandlerRefusalIsTheResetItNames(t *testing.T) {
	h := &refusingHandler{reset: make(chan string, 1)}
	s, sent := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) { return h, nil })
	s.HandleMessage(protocol.BuildFrame(9, protocol.FlagSYN, []byte(`{}`)))
	waitFor(t, func() bool { return len(sent()) >= 2 })
	if r := lastReset(t, sent); r.StreamID != 9 || r.Code != "unavailable" || r.Message != "unavailable" {
		t.Fatalf("reset %+v", r)
	}
	if code := <-h.reset; code != "unavailable" {
		t.Fatalf("OnReset got %q", code)
	}
}

// Resetter: a handler's own goroutine can end its stream with a fixed reset.
func TestStreamResetFromTheHandler(t *testing.T) {
	got := make(chan streamtype.Stream, 1)
	h := &capturingHandler{got: got}
	s, sent := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) { return h, nil })
	s.HandleMessage(protocol.BuildFrame(11, protocol.FlagSYN, []byte(`{}`)))
	st := <-got
	st.(Resetter).Reset("unavailable", "unavailable")
	waitFor(t, func() bool { return len(sent()) >= 2 })
	if r := lastReset(t, sent); r.StreamID != 11 || r.Code != "unavailable" {
		t.Fatalf("reset %+v", r)
	}
	// The stream is gone: a later DAT reaches nothing.
	s.HandleMessage(protocol.BuildFrame(11, protocol.FlagDAT, []byte("x")))
	if err := st.WriteDAT([]byte("x")); err == nil {
		t.Fatal("a reset stream still writes")
	}
}

type capturingHandler struct {
	countingHandler
	got chan streamtype.Stream
}

func (h *capturingHandler) OnSYN(s streamtype.Stream, _ []byte, _ bool) error { h.got <- s; return nil }

func TestAdmitNilHandlerIsRefused(t *testing.T) {
	s, sent := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) { return nil, nil })
	s.HandleMessage(protocol.BuildFrame(7, protocol.FlagSYN, []byte(`{}`)))
	waitFor(t, func() bool { return len(sent()) >= 2 })
}
