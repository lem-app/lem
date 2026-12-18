// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"encoding/json"
	"fmt"
	"strings"
)

// The engine's "file" and "folder" streams, as the page sees them: a file is taken, its bytes
// counted, and its path given back once its FIN is in; no file is written. The folder is a
// fixed one under a fixed home.
const (
	fakeHome   = "/home/rt"
	fakeFolder = "/home/rt/dev/api"
)

func (s *session) openFile(id uint32, st *stream, fin bool) {
	if st.kind == "folder" {
		b, _ := json.Marshal(map[string]string{"folder": fakeFolder, "home": fakeHome})
		s.send(id, flagSYN, nil)
		s.send(id, flagFIN, b)
		return
	}
	s.send(id, flagSYN, nil)
	if fin {
		s.fileData(id, st, flagFIN, nil)
	}
}

func (s *session) fileData(id uint32, st *stream, flags uint16, payload []byte) {
	st.body.Write(payload)
	if flags&flagFIN == 0 {
		return
	}
	size, _ := st.syn["size"].(float64)
	name := strings.ReplaceAll(str(st.syn, "name"), "/", "_")
	into := str(st.syn, "into")
	logbook.add("file", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "into": into, "name": name,
		"size": size, "got": st.body.Len()})
	if int(size) != st.body.Len() {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "invalid_argument", "message": "invalid argument"})
		return
	}
	path := fakeFolder + "/" + name
	if into == "paste" {
		path = fakeHome + "/.lem/pasted/paste-20261217-101010.png"
	}
	b, _ := json.Marshal(map[string]string{"path": path})
	s.send(id, flagFIN, b)
}

// The engine's "read" stream, as the page sees it: a few fixed files, by the path the page
// asks for, relative to fakeFolder or under ~/ as the engine reads them. The engine's own rules
// for reading are tested in internal/engine/resources.
func fakeRead(path string) (abs string, body []byte, size int, code string) {
	switch {
	case strings.HasPrefix(path, "/"):
		abs = path
	case strings.HasPrefix(path, "~/"):
		abs = fakeHome + path[1:]
	default:
		abs = fakeFolder + "/" + strings.TrimPrefix(path, "./")
	}
	switch abs {
	case fakeFolder + "/src/app.ts":
		var b strings.Builder
		for i := 1; i <= 120; i++ {
			fmt.Fprintf(&b, "export const line%d = %d; // \u202eevil\n", i, i)
		}
		return abs, []byte(b.String()), b.Len(), ""
	case fakeFolder + "/logo.png":
		return abs, []byte("\x89PNG\r\n\x1a\n\x00\x00"), 10, ""
	case fakeFolder + "/blank.txt":
		b := strings.Repeat("\n", 5<<20)
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/dump.bin":
		return abs, nil, 142 << 20, ""
	case fakeFolder + "/secret.txt":
		return "", nil, 0, "permission_denied"
	}
	return "", nil, 0, "not_found"
}

func (s *session) openRead(id uint32, st *stream) {
	path := str(st.syn, "path")
	whole, _ := st.syn["whole"].(bool)
	logbook.add("read", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "path": path, "whole": whole})
	abs, body, size, code := fakeRead(path)
	if code != "" {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": code, "message": strings.ReplaceAll(code, "_", " ")})
		return
	}
	bytes := body != nil && (whole || size <= 5<<20)
	b, _ := json.Marshal(map[string]any{"path": abs, "home": fakeHome, "size": size, "bytes": bytes})
	s.send(id, flagSYN, b)
	if bytes {
		for len(body) > 0 {
			n := min(len(body), 16384)
			s.send(id, 0, body[:n])
			body = body[n:]
		}
	}
	s.send(id, flagFIN, nil)
}
