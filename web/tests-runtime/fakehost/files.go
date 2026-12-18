// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"encoding/json"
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
