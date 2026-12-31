// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"io"
	"sync"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A stream of type "read" reads one file on the machine through a terminal, for the owner's
// typing permit only (router.go): a path in the terminal's output, opened in a viewer or
// downloaded.
//
//	{"type":"read","resource":"trm_…","path":"src/app.ts","whole":false}
//
// The engine's SYN says what it opened, {"path":"/abs","home":"/abs","size":N,"bytes":true},
// then come the file's bytes as DATs when bytes is true, and a FIN; a reset says why not.
type readHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu sync.Mutex
	r  FileRead
}

var _ streamtype.ResetHandler = (*readHandler)(nil)

// What a download may have written and not yet sent: the page's rule for files (term.js
// FILES.keysFirst), so the terminal's output waits behind no more than this of a file.
const readBuffered = wire.ReadBuffered

// How long the pump waits before it looks at what is not yet sent again.
const readWait = 5 * time.Millisecond

func (h *readHandler) Type() string           { return string(StreamRead) }
func (h *readHandler) OnConnect(string) error { return nil }

func parseReadSYN(payload []byte) (path string, whole bool, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return "", false, false
	}
	for k := range m {
		switch k {
		case "type", "resource", "path", "whole":
		default:
			return "", false, false
		}
	}
	if json.Unmarshal(m["path"], &path) != nil || path == "" {
		return "", false, false
	}
	if raw, there := m["whole"]; there {
		switch string(raw) {
		case "true":
			whole = true
		case "false":
		default:
			return "", false, false
		}
	}
	return path, whole, true
}

func (h *readHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	path, whole, ok := parseReadSYN(payload)
	if !ok {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	r, err := h.hc.a.cfg.Resources.OpenRead(ctx, h.hc.lease, h.ref, path, whole)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	h.mu.Lock()
	h.r = r
	h.mu.Unlock()
	abs, home, size, bytes := r.Info()
	b, _ := json.Marshal(struct {
		Path  string `json:"path"`
		Home  string `json:"home"`
		Size  int64  `json:"size"`
		Bytes bool   `json:"bytes"`
	}{abs, home, size, bytes})
	if s.WriteSYN(b) != nil {
		_ = r.Close()
		return nil
	}
	go pumpRead(s, r, readBuffered)
	return nil
}

// source is bytes for a stream. Done is closed once it was closed from elsewhere, or by its reader.
type source interface {
	io.ReadCloser
	Done() <-chan struct{}
}

// pumpRead sends r's bytes, each piece only once what the connection has not yet sent is under
// most, so what else the connection carries is never stuck behind it.
func pumpRead(s streamtype.Stream, r source, most uint64) {
	defer r.Close()
	buf := make([]byte, swsp.MaxChunkSize)
	for {
		n, err := r.Read(buf)
		if n > 0 {
			for s.BufferedAmount() > most {
				select {
				case <-r.Done():
					return
				case <-time.After(readWait):
				}
			}
			if s.WriteDAT(buf[:n]) != nil {
				return
			}
		}
		if err == io.EOF {
			_ = s.WriteFIN(nil)
			return
		}
		if err != nil {
			select {
			case <-r.Done():
				// Ended by a reset, or the connection's end: nobody to tell.
				return
			default:
			}
			reset(s, &session.Refusal{Code: "unavailable", Message: stepSixMessages["unavailable"]})
			return
		}
	}
}

func (h *readHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *readHandler) OnFIN(streamtype.Stream, []byte) error { return nil }

func (h *readHandler) OnReset(streamtype.Stream, string, string) {
	h.mu.Lock()
	r := h.r
	h.mu.Unlock()
	if r != nil {
		_ = r.Close()
	}
}
