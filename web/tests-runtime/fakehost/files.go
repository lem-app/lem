// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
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
	fakeSVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="#000" stroke-width="2">` +
		`<circle cx="12" cy="12" r="9"/><path d="M8 12l3 3 5-6" stroke="#fff"/></svg>`
	// Everything an SVG can carry to run, load, restyle the page around it or pass for part of it.
	fakeHostileSVG = `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="200" height="120" onload="window.__planted = 1">` +
		`<style>@import url(https://evil.example/a.css); .lem-viewer-bar { display: none !important; } rect { fill: url(https://evil.example/fill.svg#x) #a00; }</style>` +
		`<script>window.__planted = 2; top.__planted = 2;</script><script href="https://evil.example/x.js"/>` +
		`<rect width="200" height="120"/><image href="https://evil.example/pixel.png" width="9" height="9" onerror="window.__planted = 3"/>` +
		`<image xlink:href="https://evil.example/old.png" width="9" height="9"/><use href="https://evil.example/use.svg#x"/>` +
		`<animate attributeName="x" dur="1s" onbegin="window.__planted = 4"/>` +
		`<a href="https://evil.example/link"><rect width="200" height="120" fill="#0a0"/></a>` +
		`<foreignObject width="200" height="120"><body xmlns="http://www.w3.org/1999/xhtml"><script>window.__planted = 5</script>` +
		`<img src="https://evil.example/inner.png" onerror="window.__planted = 6"/><iframe src="https://evil.example/frame"></iframe>` +
		`<form action="https://evil.example/form"><button>Sign in</button></form></body></foreignObject></svg>`
	fakeJSON = "{\"id\":12345678901234567890,\"id\":2,\"list\":[1,{\"a\":[]}],\"s\":\"{,}\\u202e\"}"
)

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
	case fakeFolder + "/icon.svg":
		return abs, []byte(fakeSVG), len(fakeSVG), ""
	case fakeFolder + "/hostile.svg":
		return abs, []byte(fakeHostileSVG), len(fakeHostileSVG), ""
	case fakeFolder + "/bomb.svg", fakeFolder + "/bomb-inside.svg":
		// Ten uses of ten uses, eight deep: a hundred million elements in two kilobytes.
		b := `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><g id="g0"><rect width="1" height="1"/></g>`
		for i := 1; i <= 8; i++ {
			b += fmt.Sprintf(`<g id="g%d">%s</g>`, i, strings.Repeat(fmt.Sprintf(`<use href="#g%d"/>`, i-1), 10))
		}
		b += "</svg>"
		if abs == fakeFolder+"/bomb-inside.svg" {
			b = `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><image width="200" height="120" href="data:image/svg+xml;base64,` +
				base64.StdEncoding.EncodeToString([]byte(b)) + `"/></svg>`
		}
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/large.svg":
		b := `<svg xmlns="http://www.w3.org/2000/svg" width="200" height="120"><!--` + strings.Repeat("x", 2<<20) + "--></svg>"
		return abs, []byte(b), len(b), ""
	case fakeFolder + "/broken.svg":
		const b = "<svg xmlns=\"http://www.w3.org/2000/svg\"><g>"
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
// asks for (none the terminal's folder, "~" home). The engine's own rules for listing are tested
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
	case fakeFolder + "/src":
		return abs, []fakeEntry{f("app.ts", 4321)}, false, 0, ""
	case fakeFolder + "/many":
		for i := 0; i < 2000; i++ {
			entries = append(entries, f(fmt.Sprintf("f%04d.txt", i), int64(i)))
		}
		return abs, entries, true, 0, ""
	case "/root":
		return "", nil, false, 0, "permission_denied"
	case fakeFolder + "/out":
		return "", nil, false, 0, "unsupported"
	}
	return "", nil, false, 0, "not_found"
}

func (s *session) openList(id uint32, st *stream) {
	path := str(st.syn, "path")
	logbook.add("list", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "path": path})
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
