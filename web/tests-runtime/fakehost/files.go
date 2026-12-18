// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"encoding/json"
	"net/http"
	"strings"
	"sync/atomic"
)

// The engine's "file" and "folder" streams, as the page sees them: a file is taken, its bytes
// counted, and its path given back once its FIN is in; no file is written. The folder is one
// under a fixed home, /home/rt/dev/api until a spec moves it (/folder?to=…); a drop for a folder
// other than the one now is refused "folder_changed", as the engine does.
const (
	fakeHome   = "/home/rt"
	fakeFolder = "/home/rt/dev/api"
)

var folderNow atomic.Value

func currentFolder() string {
	if f, ok := folderNow.Load().(string); ok {
		return f
	}
	return fakeFolder
}

func folderAPI(w http.ResponseWriter, r *http.Request) {
	to := r.URL.Query().Get("to")
	if !strings.HasPrefix(to, fakeHome+"/") {
		http.Error(w, "to is a folder under "+fakeHome, http.StatusBadRequest)
		return
	}
	folderNow.Store(to)
	w.WriteHeader(http.StatusNoContent)
}

func (s *session) openFile(id uint32, st *stream, fin bool) {
	folder := currentFolder()
	if st.kind == "folder" {
		b, _ := json.Marshal(map[string]string{"folder": folder, "home": fakeHome})
		s.send(id, flagSYN, nil)
		s.send(id, flagFIN, b)
		return
	}
	shown, has := st.syn["folder"].(string)
	if into := str(st.syn, "into"); has != (into == "here") || has && shown != folder {
		code := "invalid_argument"
		if has && into == "here" {
			code = "folder_changed"
		}
		logbook.add("file", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "into": into, "name": str(st.syn, "name"),
			"refused": code})
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": code, "message": strings.ReplaceAll(code, "_", " ")})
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
	path := currentFolder() + "/" + name
	if into == "paste" {
		path = fakeHome + "/.lem/pasted/paste-20261217-101010.png"
	}
	b, _ := json.Marshal(map[string]string{"path": path})
	s.send(id, flagFIN, b)
}
