// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"sync"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// A stream of type "file" puts one file on the machine through a terminal, for the owner's
// typing permit only (router.go). Its SYN says where it goes and what it is:
//
//	{"type":"file","resource":"trm_…","into":"paste"|"here","name":"shot.png","size":1234}
//
// An empty SYN answers that the file was taken; the page then sends its bytes as DATs, and a
// FIN once all of them are sent. The engine's FIN carries {"path":"/abs/path"} where the file
// now is; a reset says it is not, and nothing of it is left.
type fileHandler struct {
	hc  *hostConn
	ref protocol.Ref

	mu sync.Mutex
	w  FileWrite
}

var _ streamtype.ResetHandler = (*fileHandler)(nil)

// The longest name a SYN may give, before the engine makes it a file's.
const maxFileSYNName = 1024

func (h *fileHandler) Type() string           { return string(StreamFile) }
func (h *fileHandler) OnConnect(string) error { return nil }

func parseFileSYN(payload []byte) (into, name string, size int64, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return "", "", 0, false
	}
	for k := range m {
		switch k {
		case "type", "resource", "into", "name", "size":
		default:
			return "", "", 0, false
		}
	}
	if json.Unmarshal(m["into"], &into) != nil || json.Unmarshal(m["name"], &name) != nil || json.Unmarshal(m["size"], &size) != nil {
		return "", "", 0, false
	}
	if (into != string(resources.IntoPaste) && into != string(resources.IntoHere)) || len(name) > maxFileSYNName || size < 0 {
		return "", "", 0, false
	}
	return into, name, size, true
}

func (h *fileHandler) OnSYN(s streamtype.Stream, payload []byte, final bool) error {
	into, name, size, ok := parseFileSYN(payload)
	if !ok {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	w, err := h.hc.a.cfg.Resources.OpenFile(ctx, h.hc.lease, h.ref, into, name, size)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	h.mu.Lock()
	h.w = w
	h.mu.Unlock()
	if s.WriteSYN(nil) != nil {
		w.Abort()
		return nil
	}
	if final {
		h.finish(s)
	}
	return nil
}

func (h *fileHandler) write() FileWrite {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.w
}

func (h *fileHandler) OnDAT(_ streamtype.Stream, p []byte) error {
	w := h.write()
	if w == nil {
		return nil
	}
	if err := w.Write(p); err != nil {
		return refusalFor(err)
	}
	return nil
}

func (h *fileHandler) OnFIN(s streamtype.Stream, _ []byte) error {
	h.finish(s)
	return nil
}

func (h *fileHandler) finish(s streamtype.Stream) {
	w := h.write()
	if w == nil {
		return
	}
	path, err := w.Commit()
	if err != nil {
		reset(s, refusalFor(err))
		return
	}
	b, _ := json.Marshal(struct {
		Path string `json:"path"`
	}{path})
	_ = s.WriteFIN(b)
}

func (h *fileHandler) OnReset(streamtype.Stream, string, string) {
	if w := h.write(); w != nil {
		w.Abort()
	}
}

// A stream of type "folder" asks where a file dropped on the terminal would go, so the page
// can say so before the drop: {"type":"folder","resource":"trm_…"}. The engine answers with an
// empty SYN and a FIN of {"folder":"/abs","home":"/abs"}, or a reset.
type folderHandler struct {
	hc  *hostConn
	ref protocol.Ref
}

func (h *folderHandler) Type() string           { return string(StreamFolder) }
func (h *folderHandler) OnConnect(string) error { return nil }

func (h *folderHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil || len(m) != 2 {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	folder, home, err := h.hc.a.cfg.Resources.TerminalFolder(ctx, h.hc.lease, h.ref)
	cancel()
	if err != nil {
		return refusalFor(err)
	}
	b, _ := json.Marshal(struct {
		Folder string `json:"folder"`
		Home   string `json:"home"`
	}{folder, home})
	if s.WriteSYN(nil) == nil {
		_ = s.WriteFIN(b)
	}
	return nil
}

func (h *folderHandler) OnDAT(streamtype.Stream, []byte) error { return nil }
func (h *folderHandler) OnFIN(streamtype.Stream, []byte) error { return nil }
