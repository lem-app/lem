// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"io"
	"sync"

	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// A stream of type "list" lists one folder on the machine through a terminal, for the owner's
// typing permit only (router.go): the Files panel.
//
//	{"type":"list","resource":"trm_…"[,"path":"/abs"|"~"]}
//
// No path is the folder of the terminal's program in front. The engine answers an empty SYN,
// the listing's JSON document as DATs, and a FIN; a reset says why not.
type listHandler struct {
	hc  *hostConn
	ref protocol.Ref

	// Closed by a reset: the listing on its way stops.
	stop sync.Once
	done chan struct{}
}

var _ streamtype.ResetHandler = (*listHandler)(nil)

func (h *listHandler) Type() string           { return string(StreamList) }
func (h *listHandler) OnConnect(string) error { return nil }

func parseListSYN(payload []byte) (path string, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return "", false
	}
	for k := range m {
		switch k {
		case "type", "resource", "path":
		default:
			return "", false
		}
	}
	if raw, there := m["path"]; there {
		if json.Unmarshal(raw, &path) != nil || path == "" {
			return "", false
		}
	}
	return path, true
}

func (h *listHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	path, ok := parseListSYN(payload)
	if !ok {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	doc, err := h.hc.a.cfg.Resources.ListFolder(ctx, h.hc.lease, h.ref, path)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	if s.WriteSYN(nil) != nil {
		return nil
	}
	go pumpRead(s, &listBody{r: bytes.NewReader(doc), done: h.done})
	return nil
}

func (h *listHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *listHandler) OnFIN(streamtype.Stream, []byte) error { return nil }

func (h *listHandler) OnReset(streamtype.Stream, string, string) {
	h.stop.Do(func() { close(h.done) })
}

// listBody is a listing on its way, sent as a read's bytes are: behind the terminal's output.
type listBody struct {
	r    io.Reader
	done chan struct{}
}

func (b *listBody) Read(p []byte) (int, error) {
	select {
	case <-b.done:
		return 0, io.ErrClosedPipe
	default:
	}
	return b.r.Read(p)
}

func (b *listBody) Close() error                        { return nil }
func (b *listBody) Info() (string, string, int64, bool) { return "", "", 0, false }
func (b *listBody) Done() <-chan struct{}               { return b.done }
