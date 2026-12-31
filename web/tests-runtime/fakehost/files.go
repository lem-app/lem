// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"encoding/json"
	"fmt"
	"net/http"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
)

// The engine's "file" and "folder" streams, as the page sees them: a file is taken, its bytes
// counted, and its path given back once its FIN is in; no file is written. The folder is one
// under a fixed home, /home/rt/dev/api until a spec moves it (/folder?to=…); a drop for a folder
// other than the one now is refused "folder_changed", as the engine does. A session with a
// key works in sessionFolder, for a drop that names it by that key.
const (
	fakeHome   = "/home/rt"
	fakeFolder = "/home/rt/dev/api"
	// Where a session with a key works.
	sessionFolder = "/home/rt/dev/web"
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

// folderOf is where a drop on st goes; not ok for a session there is not.
func (s *session) folderOf(st *stream) (folder string, ok bool) {
	key, named := st.syn["session"]
	if !named {
		return currentFolder(), true
	}
	agentMu.Lock()
	defer agentMu.Unlock()
	for _, a := range agents {
		if session, _ := a.session.(map[string]any); session["key"] != nil && session["key"] == key {
			return sessionFolder, true
		}
	}
	return "", false
}

func (s *session) openFile(id uint32, st *stream, fin bool) {
	folder, ok := s.folderOf(st)
	if !ok {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "not_found", "message": "not found"})
		return
	}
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
		"session": st.syn["session"], "size": size, "got": st.body.Len()})
	if int(size) != st.body.Len() {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": "invalid_argument", "message": "invalid argument"})
		return
	}
	folder, _ := s.folderOf(st)
	path := folder + "/" + name
	if into == "paste" {
		path = fakeHome + "/.lem/pasted/paste-20261217-101010.png"
	}
	b, _ := json.Marshal(map[string]string{"path": path})
	s.send(id, flagFIN, b)
}

// What a project's own documents hold, and what a hostile one would.
const (
	fakeReadme = "# Checkout API\n\nTakes a basket and **makes an order**. See the [guide](https://docs.example/guide), " +
		"the [notes](docs/notes.md) and `src/app.ts`.\n\n## Start\n\n```sh\nnpm install\nnpm run dev -- --port 5173\n```\n\n" +
		"Then open [the app](http://localhost:5173/admin).\n\n- [x] Orders\n- [ ] Refunds\n  - by card\n  - by *voucher*\n\n" +
		"| Route | Method | Time |\n|:--|:-:|--:|\n| `/orders` | POST | 12 ms |\n| `/orders/:id` | GET | 3 ms |\n\n" +
		"> Prices are in cents.\n\n1. Build\n2. Test\n3. Ship\n\n---\n\n![Diagram](https://img.example/flow.png)\n"
	fakeHostile = "<script>window.__planted = 1</script>\n\n<img src=x onerror=\"window.__planted = 2\">\n\n" +
		"[run](javascript:window.__planted=3) [page](data:text/html,<script>1</script>) [tab](java\tscript:1)\n\n" +
		"![pixel](https://evil.example/pixel.png)\n\n" +
		"[https://bank.example](https://evil.example/login) [a\u202eb\x1b](https://evil.example/\u202egnp.exe) " +
		"[user](https://bank.example@evil.example/)\n\n"
	// Quotes, a new line and markup in cells, and rows of other lengths.
	fakeCSV = "id,customer,note,total\r\n1,\"Lovelace, A\",\"said \"\"now\"\"\",12.50\r\n" +
		"2,Hopper,\"two\nlines\",3.00\r\n3,<img src=x onerror=\"window.__planted=1\">,a\u202eb,0\r\n4,short\r\n"
	fakeJSON = "{\"id\":12345678901234567890,\"id\":2,\"list\":[1,{\"a\":[]}],\"s\":\"{,}\\u202e\"}"
)

// Files a spec gave (/file), by their whole path.
var givenFiles sync.Map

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
	if b, ok := givenFiles.Load(abs); ok {
		return abs, b.([]byte), len(b.([]byte)), ""
	}
	switch abs {
	case fakeFolder + "/src/app.ts":
		var b strings.Builder
		for i := 1; i <= 120; i++ {
			fmt.Fprintf(&b, "export const line%d = %d; // \u202eevil\n", i, i)
		}
		return abs, []byte(b.String()), b.Len(), ""
	case fakeFolder + "/README.md":
		return abs, []byte(fakeReadme), len(fakeReadme), ""
	case fakeFolder + "/apps.md":
		const b = "Open [the admin](http://localhost:8080/admin).\n"
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/hostile.md":
		b := fakeHostile + strings.Repeat("> ", 5000) + "deep\n\n" + strings.Repeat("*a _b [", 100000) + "\n\nThe end\n"
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/long-link.md":
		b := "[x](https://evil.example/" + strings.Repeat("www.bank.example/login/", 400) + ") [short](https://evil.example/)\n"
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/orders.csv":
		return abs, []byte(fakeCSV), len(fakeCSV), ""
	case fakeFolder + "/big.csv":
		b := "n" + strings.Repeat(",a column", 119) + "\n" + strings.Repeat("1,2,3\n", 700000)
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/open.csv":
		const b = "a,b\n\"never closed,1\n"
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/data.json":
		return abs, []byte(fakeJSON), len(fakeJSON), ""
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

// The engine's "list" stream, as the page sees it: a few fixed folders, by the path the page
// asks for (none the terminal's folder, "~" home), and those of the files a spec gave. The engine's own rules for listing are tested
// in internal/engine/resources.
type fakeEntry struct {
	Name  string `json:"name"`
	Kind  string `json:"kind"`
	Size  int64  `json:"size"`
	MTime int64  `json:"mtime"`
}

// 2026-12-18 10:42 UTC, and a year before.
const fakeNow, fakeLastYear = 1797590520, 1766054520

func fakeList(path string) (abs string, entries []fakeEntry, more bool, unnamed int, code string) {
	abs, entries, more, unnamed, code = fixedList(path)
	if given := givenIn(abs); code == "not_found" && len(given) > 0 {
		return abs, given, false, 0, ""
	}
	return abs, entries, more, unnamed, code
}

func forgetGiven(dir string) {
	givenFiles.Range(func(k, _ any) bool {
		if strings.HasPrefix(k.(string), dir+"/") {
			givenFiles.Delete(k)
		}
		return true
	})
}

// What of the files a spec gave is in the folder dir.
func givenIn(dir string) []fakeEntry {
	var entries []fakeEntry
	givenFiles.Range(func(k, v any) bool {
		rest, in := strings.CutPrefix(k.(string), dir+"/")
		if !in {
			return true
		}
		e := fakeEntry{rest, "file", int64(len(v.([]byte))), fakeNow}
		if name, _, deeper := strings.Cut(rest, "/"); deeper {
			e = fakeEntry{name, "dir", 0, fakeNow}
		}
		if !slices.Contains(entries, e) {
			entries = append(entries, e)
		}
		return true
	})
	return entries
}

func fixedList(path string) (abs string, entries []fakeEntry, more bool, unnamed int, code string) {
	switch path {
	case "":
		abs = currentFolder()
	case "~":
		abs = fakeHome
	default:
		abs = path
	}
	f := func(name string, size int64) fakeEntry { return fakeEntry{name, "file", size, fakeNow} }
	d := func(name string) fakeEntry { return fakeEntry{name, "dir", 0, fakeLastYear} }
	switch abs {
	case "/":
		return abs, []fakeEntry{d("home"), d("etc"), d("root")}, false, 0, ""
	case "/home":
		return abs, []fakeEntry{d("rt")}, false, 0, ""
	case fakeHome:
		return abs, []fakeEntry{d("dev"), d("planted"), f(".bashrc", 3771), f("notes.md", 120)}, false, 0, ""
	case fakeHome + "/planted":
		return abs, []fakeEntry{f("-rf", 1), f("x'; touch pwned; '", 1), f("$(touch pwned)", 1), f("a\ntouch pwned", 1)}, false, 0, ""
	case fakeHome + "/dev":
		return abs, []fakeEntry{d("api")}, false, 0, ""
	case fakeFolder:
		return abs, []fakeEntry{d("src"), d("many"), f("README.md", 2048), f("logo.png", 10), f("blank.txt", 5<<20),
			f("dump.bin", 142<<20), f("secret.txt", 9), f(".env", 12), {"out", "link", 0, fakeNow}, {"sock", "other", 0, fakeNow},
			{"a-very-long-file-name-that-will-not-fit-in-a-narrow-panel-on-a-phone.log", "file", 81920, fakeLastYear}}, false, 2, ""
	case fakeHome + "/many":
		for i := 0; i < 7; i++ {
			entries = append(entries, d(fmt.Sprintf("m%d", i)))
		}
		return abs, entries, false, 0, ""
	case fakeFolder + "/src":
		return abs, []fakeEntry{f("app.ts", 4321)}, false, 0, ""
	case fakeFolder + "/many", fakeHome + "/many/m0", fakeHome + "/many/m1", fakeHome + "/many/m2", fakeHome + "/many/m3", fakeHome + "/many/m4", fakeHome + "/many/m5", fakeHome + "/many/m6":
		for i := 0; i < 2000; i++ {
			entries = append(entries, f(fmt.Sprintf("f%04d.txt", i), int64(i)))
		}
		return abs, entries, true, 0, ""
	case "/root":
		return "", nil, false, 0, "permission_denied"
	case fakeFolder + "/out":
		return "", nil, false, 0, "unsupported"
	}
	return abs, nil, false, 0, "not_found"
}

// The folders whose listing waits, each with what ends the wait.
var heldLists sync.Map

// /list?path=…&hold=1: the listings of that folder are answered once hold=0 is asked for.
func listAPI(w http.ResponseWriter, r *http.Request) {
	path := r.URL.Query().Get("path")
	if r.URL.Query().Get("hold") == "1" {
		heldLists.LoadOrStore(path, make(chan struct{}))
	} else if held, ok := heldLists.LoadAndDelete(path); ok {
		close(held.(chan struct{}))
	}
	w.WriteHeader(http.StatusNoContent)
}

func (s *session) openList(id uint32, st *stream) {
	path := str(st.syn, "path")
	logbook.add("list", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "path": path})
	if held, ok := heldLists.Load(path); ok {
		go func() {
			<-held.(chan struct{})
			s.answerList(id, path)
		}()
		return
	}
	s.answerList(id, path)
}

func (s *session) answerList(id uint32, path string) {
	abs, entries, more, unnamed, code := fakeList(path)
	if code != "" {
		s.sendControl(map[string]any{"type": "stream_reset", "stream_id": id, "code": code, "message": strings.ReplaceAll(code, "_", " ")})
		return
	}
	if entries == nil {
		entries = []fakeEntry{}
	}
	b, _ := json.Marshal(map[string]any{"path": abs, "home": fakeHome, "entries": entries, "more": more, "unnamed": unnamed})
	s.send(id, flagSYN, nil)
	for len(b) > 0 {
		n := min(len(b), 16384)
		s.send(id, 0, b[:n])
		b = b[n:]
	}
	s.send(id, flagFIN, nil)
}
