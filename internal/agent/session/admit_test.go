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

	"github.com/lem-app/lem/internal/agent/auth"
	"github.com/lem-app/lem/internal/agent/protocol"
	"github.com/lem-app/lem/internal/agent/streamtype"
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

func TestAdmitNilHandlerIsRefused(t *testing.T) {
	s, sent := newAdmitSession(t, func([]byte) (streamtype.StreamHandler, *Refusal) { return nil, nil })
	s.HandleMessage(protocol.BuildFrame(7, protocol.FlagSYN, []byte(`{}`)))
	waitFor(t, func() bool { return len(sent()) >= 2 })
}
