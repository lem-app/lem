// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"errors"
	"path/filepath"
	"sync"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/session"
	"github.com/lem-app/lem/internal/engine/streamtype"
	"github.com/lem-app/lem/internal/protocol"
)

// A stream of type "file" puts one file on the machine through a terminal, for the owner's
// typing permit only (router.go). Its SYN says where it goes and what it is:
//
//	{"type":"file","resource":"trm_…","into":"paste"|"here"[,"session":"fedcba9876543210"],"folder":"/abs","name":"shot.png","size":1234}
//
// folder, for "here" alone and required there, is the folder the page showed the user for the
// drop: the engine writes in it only while it is still the terminal's, and refuses the file with
// "folder_changed" when it is not, so a file never lands where the user was not told.
// session, for "here" alone, is the key of the session it was dropped on: the folder is then that
// session's, which the engine finds itself.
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

// The longest name a SYN may give, before the engine makes it a file's, and the longest folder.
const (
	maxFileSYNName   = 1024
	maxFileSYNFolder = 4096
)

// The reset of a dropped file whose terminal works in another folder than the one shown.
var refuseFolderChanged = &session.Refusal{Code: "folder_changed", Message: "folder changed"}

func (h *fileHandler) Type() string           { return string(StreamFile) }
func (h *fileHandler) OnConnect(string) error { return nil }

type fileOpen struct {
	session, into, folder, name string
	size                        int64
}

func parseFileSYN(payload []byte) (f fileOpen, ok bool) {
	m, err := protocol.ParseStrictObject(payload)
	if err != nil {
		return fileOpen{}, false
	}
	for k := range m {
		switch k {
		case "type", "resource", "into", "session", "folder", "name", "size":
		default:
			return fileOpen{}, false
		}
	}
	if json.Unmarshal(m["into"], &f.into) != nil || json.Unmarshal(m["name"], &f.name) != nil || json.Unmarshal(m["size"], &f.size) != nil {
		return fileOpen{}, false
	}
	if (f.into != string(resources.IntoPaste) && f.into != string(resources.IntoHere)) || len(f.name) > maxFileSYNName || f.size < 0 {
		return fileOpen{}, false
	}
	if f.session, ok = sessionIn(m); !ok || f.session != "" && f.into != string(resources.IntoHere) {
		return fileOpen{}, false
	}
	raw, has := m["folder"]
	if has != (f.into == string(resources.IntoHere)) {
		return fileOpen{}, false
	}
	if has && (json.Unmarshal(raw, &f.folder) != nil || len(f.folder) > maxFileSYNFolder || !filepath.IsAbs(f.folder) || filepath.Clean(f.folder) != f.folder) {
		return fileOpen{}, false
	}
	return f, true
}

// sessionIn is the key m names a session by, "" for none; not ok for what is no key.
func sessionIn(m map[string]json.RawMessage) (key string, ok bool) {
	raw, there := m["session"]
	return key, !there || json.Unmarshal(raw, &key) == nil && agentEpoch.MatchString(key)
}

func (h *fileHandler) OnSYN(s streamtype.Stream, payload []byte, final bool) error {
	f, ok := parseFileSYN(payload)
	if !ok {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	w, err := h.hc.a.cfg.Resources.OpenFile(ctx, h.hc.lease, h.ref, f.session, f.into, f.folder, f.name, f.size)
	cancel()
	if errors.Is(err, resources.ErrFolderChanged) {
		return refuseFolderChanged
	}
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
// can say so before the drop: {"type":"folder","resource":"trm_…"[,"session":"fedcba9876543210"]},
// session as a file's. The engine answers with an
// empty SYN and a FIN of {"folder":"/abs","home":"/abs"}, or a reset.
type folderHandler struct {
	hc  *hostConn
	ref protocol.Ref
}

func (h *folderHandler) Type() string           { return string(StreamFolder) }
func (h *folderHandler) OnConnect(string) error { return nil }

func (h *folderHandler) OnSYN(s streamtype.Stream, payload []byte, _ bool) error {
	m, err := protocol.ParseStrictObject(payload)
	key, ok := sessionIn(m)
	if n := len(m); err != nil || !ok || key == "" && n != 2 || key != "" && n != 3 {
		return &session.Refusal{Code: "invalid_argument", Message: stepSixMessages["invalid_argument"]}
	}
	ctx, cancel := context.WithTimeout(context.Background(), openTimeout)
	folder, home, err := h.hc.a.cfg.Resources.TerminalFolder(ctx, h.hc.lease, h.ref, key)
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
