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

// Command testapp is the web app the end-to-end harness reaches through the
// engine's proxy: cookie login, a WebSocket echo, an SSE stream, and upload
// and download endpoints whose bytes come from a seeded generator so either
// end can check them. It listens on every port given in PORTS (default
// 8080), and reports the port and Host it was reached on, so a test can tell
// which target a request really went to.
//
// Standard library only: the image builds with no module download.
//
// REUSEPORT=1 binds with SO_REUSEPORT, so a second program can listen on
// the same port beside it (the program pin of a shared app, ADR-0013
// §5.2: a co-listener holds the grant). Its arguments are ignored, so a
// test can start the same program with other arguments.
package main

import (
	"bufio"
	"context"
	"crypto/sha1"
	"crypto/sha256"
	"encoding/base64"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"os"
	"strconv"
	"strings"
	"sync"
	"syscall"
	"time"
)

const wsGUID = "258EAFA5-E914-47DA-95CA-C5AB0DC85B11"

func main() {
	ports := strings.Split(envOr("PORTS", "8080"), ",")
	host := os.Getenv("LISTEN_HOST") // "" is every address; the harness uses 127.0.0.1
	var lc net.ListenConfig
	if os.Getenv("REUSEPORT") == "1" {
		lc.Control = func(_, _ string, c syscall.RawConn) error {
			var serr error
			if err := c.Control(func(fd uintptr) {
				serr = syscall.SetsockoptInt(int(fd), syscall.SOL_SOCKET, soReusePort, 1)
			}); err != nil {
				return err
			}
			return serr
		}
	}
	errs := make(chan error, len(ports))
	for _, p := range ports {
		p := strings.TrimSpace(p)
		go func() {
			ln, err := lc.Listen(context.Background(), "tcp", net.JoinHostPort(host, p))
			if err != nil {
				errs <- err
				return
			}
			log.Printf("testapp listening on %s:%s", host, p)
			errs <- http.Serve(ln, logged(newMux(p)))
		}()
	}
	log.Fatal(<-errs)
}

// soReusePort is SO_REUSEPORT on Linux, where the harness runs the app.
const soReusePort = 0xf

// seen is what reached the app: every request's method, path, Origin and
// whether it carried a cookie, newest last, at most 1000. GET /_seen
// returns it (and is not itself recorded), so a test can tell whether a
// refused request reached the upstream and what Origin one arrived with.
var seen struct {
	sync.Mutex
	list []seenRequest
}

type seenRequest struct {
	At      int64  `json:"at"` // Unix ms
	Method  string `json:"method"`
	Path    string `json:"path"`
	Query   string `json:"query"`
	Origin  string `json:"origin"`
	Referer string `json:"referer"`
	Cookie  string `json:"cookie"`
	Host    string `json:"host"`
}

func logged(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/_seen" {
			seen.Lock()
			out := append([]seenRequest{}, seen.list...)
			seen.Unlock()
			writeJSON(w, out)
			return
		}
		seen.Lock()
		if len(seen.list) >= 1000 {
			seen.list = seen.list[1:]
		}
		seen.list = append(seen.list, seenRequest{At: time.Now().UnixMilli(), Method: r.Method, Path: r.URL.Path, Query: r.URL.RawQuery,
			Origin: r.Header.Get("Origin"), Referer: r.Header.Get("Referer"), Cookie: r.Header.Get("Cookie"), Host: r.Host})
		seen.Unlock()
		next.ServeHTTP(w, r)
	})
}

func envOr(name, def string) string {
	if v := os.Getenv(name); v != "" {
		return v
	}
	return def
}

func writeJSON(w http.ResponseWriter, v any) {
	w.Header().Set("Content-Type", "application/json")
	w.Header().Set("Cache-Control", "no-store")
	_ = json.NewEncoder(w).Encode(v)
}

func newMux(port string) *http.ServeMux {
	mux := http.NewServeMux()

	mux.HandleFunc("/health", func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "ok\n")
	})

	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/" {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "text/html")
		fmt.Fprintf(w, `<!doctype html><html><head><title>lem e2e testapp</title></head>
<body><h1 id="app">lem e2e testapp</h1><p id="port">%s</p>
<p><a id=self href="/landed">same-origin link</a> <a id=ext href="https://evil.test/landing">external link</a></p></body></html>`, port)
	})
	page := func(w http.ResponseWriter, title, body string) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><title>%s</title><h1 id=title>%s</h1><p id=app>lem e2e testapp</p>%s", title, title, body)
	}
	// The hostile app's pages (the browser runtime's fakes have the same,
	// web/tests-runtime/fakehost/testapp.go): redirects, strict CSPs,
	// frame-busting headers, a CSP-sandboxed document that posts to the
	// app, and a POST target.
	mux.HandleFunc("/landed", func(w http.ResponseWriter, r *http.Request) { page(w, "Landed", "") })
	mux.HandleFunc("/redirect-external", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.test/landing", http.StatusFound)
	})
	mux.HandleFunc("/redirect-upstream", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "http://"+r.Host+"/landed", http.StatusFound)
	})
	mux.HandleFunc("/csp-nonce", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "script-src 'nonce-rtnonce1234'")
		page(w, "Nonce CSP", `<script nonce="rtnonce1234">window.appInline = 1;</script>`)
	})
	mux.HandleFunc("/csp-self", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "default-src 'self'; script-src 'self'")
		page(w, "Self CSP", `<script>window.appInline = 1;</script>`)
	})
	mux.HandleFunc("/xfo", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Frame-Options", "DENY")
		w.Header().Set("Content-Security-Policy", "frame-ancestors 'none'")
		page(w, "XFO", "")
	})
	mux.HandleFunc("/sandboxed", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "sandbox allow-scripts allow-forms")
		page(w, "Sandboxed", `<meta name=referrer content=unsafe-url>`+
			`<form method=POST action="/post-target?sbx"><input name=x value=1></form>`+
			`<script>document.forms[0].submit()</script>`)
	})
	mux.HandleFunc("/post-target", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]string{"method": r.Method})
	})

	// whoami says which listener and Host a request reached: the proxy
	// target-resolver test uses it to tell an allowed target from another.
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]string{"host": r.Host, "port": port, "method": r.Method, "path": r.URL.Path,
			"cookie": r.Header.Get("Cookie"), "origin": r.Header.Get("Origin")})
	})
	// headers is every request header the app received, as sent (names as
	// the server read them), and the peer's address: what a shared app
	// learns of its visitors (ADR-0013 §7.2).
	mux.HandleFunc("/headers", func(w http.ResponseWriter, r *http.Request) {
		writeJSON(w, map[string]any{"headers": r.Header, "remote": r.RemoteAddr, "host": r.Host, "port": port, "method": r.Method})
	})

	// Cookie login: sets an HttpOnly session cookie and a visible one;
	// GET /me reports the session back.
	mux.HandleFunc("/login", func(w http.ResponseWriter, r *http.Request) {
		http.SetCookie(w, &http.Cookie{Name: "session", Value: "e2e-" + port, Path: "/", HttpOnly: true})
		http.SetCookie(w, &http.Cookie{Name: "pref", Value: "visible", Path: "/"})
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/me", func(w http.ResponseWriter, r *http.Request) {
		if c, err := r.Cookie("session"); err == nil && c.Value == "e2e-"+port {
			writeJSON(w, map[string]any{"auth": true, "session": c.Value})
			return
		}
		writeJSON(w, map[string]any{"auth": false})
	})

	// SSE: "tick N" every second until the client goes away.
	mux.HandleFunc("/sse", func(w http.ResponseWriter, r *http.Request) {
		fl, ok := w.(http.Flusher)
		if !ok {
			http.Error(w, "no flush", http.StatusInternalServerError)
			return
		}
		w.Header().Set("Content-Type", "text/event-stream")
		w.Header().Set("Cache-Control", "no-cache")
		fmt.Fprint(w, "event: hello\ndata: start\n\n")
		fl.Flush()
		tick := time.NewTicker(time.Second)
		defer tick.Stop()
		for n := 1; ; n++ {
			select {
			case <-r.Context().Done():
				return
			case <-tick.C:
				fmt.Fprintf(w, "data: tick %d\n\n", n)
				fl.Flush()
			}
		}
	})

	// Upload: hash the body, and compare it byte for byte with the
	// generator stream for ?seed=, so corruption anywhere is caught.
	mux.HandleFunc("/upload", func(w http.ResponseWriter, r *http.Request) {
		seed := seedParam(r)
		h := sha256.New()
		gen := newGen(seed)
		want := make([]byte, 64*1024)
		got := make([]byte, 64*1024)
		var total int64
		firstBad := int64(-1)
		br := bufio.NewReaderSize(r.Body, 256*1024)
		for {
			n, err := io.ReadFull(br, got)
			if n > 0 {
				h.Write(got[:n])
				gen.fill(want[:n])
				if firstBad < 0 {
					for i := 0; i < n; i++ {
						if got[i] != want[i] {
							firstBad = total + int64(i)
							break
						}
					}
				}
				total += int64(n)
			}
			if err == io.EOF || err == io.ErrUnexpectedEOF {
				break
			}
			if err != nil {
				http.Error(w, err.Error(), http.StatusInternalServerError)
				return
			}
		}
		writeJSON(w, map[string]any{
			"bytes":     total,
			"sha256":    hex.EncodeToString(h.Sum(nil)),
			"first_bad": firstBad,
		})
	})

	// Download: ?mb= mebibytes of the generator stream for ?seed=.
	mux.HandleFunc("/download", func(w http.ResponseWriter, r *http.Request) {
		mb, err := strconv.Atoi(r.URL.Query().Get("mb"))
		if err != nil || mb <= 0 {
			mb = 1
		}
		size := mb * 1024 * 1024
		w.Header().Set("Content-Type", "application/octet-stream")
		w.Header().Set("Content-Length", strconv.Itoa(size))
		w.Header().Set("Cache-Control", "no-store")
		gen := newGen(seedParam(r))
		buf := make([]byte, 64*1024)
		for left := size; left > 0; left -= len(buf) {
			gen.fill(buf)
			if _, err := w.Write(buf); err != nil {
				return
			}
		}
	})

	// A script a hostile page tries to register as its own service worker.
	mux.HandleFunc("/evil-sw.js", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "text/javascript")
		_, _ = io.WriteString(w, "self.addEventListener('fetch', e => e.respondWith(new Response('hijacked')));\n")
	})

	// WebSocket echo (RFC 6455: text and binary, no extensions). /ws-whoami
	// first sends the same JSON as /whoami, then echoes.
	ws := func(w http.ResponseWriter, r *http.Request) {
		key := r.Header.Get("Sec-WebSocket-Key")
		if key == "" {
			http.Error(w, "not a websocket", http.StatusBadRequest)
			return
		}
		sum := sha1.Sum([]byte(key + wsGUID))
		hj, ok := w.(http.Hijacker)
		if !ok {
			http.Error(w, "no hijack", http.StatusInternalServerError)
			return
		}
		conn, rw, err := hj.Hijack()
		if err != nil {
			return
		}
		defer conn.Close()
		fmt.Fprintf(rw, "HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"+
			"Connection: Upgrade\r\nSec-WebSocket-Accept: %s\r\n\r\n",
			base64.StdEncoding.EncodeToString(sum[:]))
		_ = rw.Flush()
		if r.URL.Path == "/ws-whoami" {
			who, _ := json.Marshal(map[string]string{"host": r.Host, "port": port})
			writeFrame(rw, 0x1, who)
		}
		echoWS(rw)
	}
	mux.HandleFunc("/ws", ws)
	mux.HandleFunc("/ws-whoami", ws)

	return mux
}

func seedParam(r *http.Request) uint32 {
	s, err := strconv.ParseUint(r.URL.Query().Get("seed"), 10, 32)
	if err != nil || s == 0 {
		return 1
	}
	return uint32(s)
}

// gen is xorshift32, emitted as little-endian 32-bit words. The browser
// tests run the same generator (e2e/tests/lib/xorshift.ts); lengths are
// always multiples of four.
type gen struct{ x uint32 }

func newGen(seed uint32) *gen { return &gen{x: seed} }

func (g *gen) fill(b []byte) {
	for i := 0; i+4 <= len(b); i += 4 {
		g.x ^= g.x << 13
		g.x ^= g.x >> 17
		g.x ^= g.x << 5
		binary.LittleEndian.PutUint32(b[i:], g.x)
	}
}

// echoWS reads client frames and writes them straight back, unmasked.
func echoWS(rw *bufio.ReadWriter) {
	for {
		var hdr [2]byte
		if _, err := io.ReadFull(rw, hdr[:]); err != nil {
			return
		}
		opcode := hdr[0] & 0x0f
		masked := hdr[1]&0x80 != 0
		length := uint64(hdr[1] & 0x7f)
		switch length {
		case 126:
			var e [2]byte
			if _, err := io.ReadFull(rw, e[:]); err != nil {
				return
			}
			length = uint64(binary.BigEndian.Uint16(e[:]))
		case 127:
			var e [8]byte
			if _, err := io.ReadFull(rw, e[:]); err != nil {
				return
			}
			length = binary.BigEndian.Uint64(e[:])
		}
		if length > 16<<20 {
			return
		}
		var mask [4]byte
		if masked {
			if _, err := io.ReadFull(rw, mask[:]); err != nil {
				return
			}
		}
		payload := make([]byte, length)
		if _, err := io.ReadFull(rw, payload); err != nil {
			return
		}
		if masked {
			for i := range payload {
				payload[i] ^= mask[i%4]
			}
		}
		switch opcode {
		case 0x8:
			writeFrame(rw, 0x8, payload)
			return
		case 0x9:
			writeFrame(rw, 0xA, payload)
		case 0x1, 0x2:
			writeFrame(rw, opcode, payload)
		}
	}
}

func writeFrame(rw *bufio.ReadWriter, opcode byte, payload []byte) {
	hdr := []byte{0x80 | opcode}
	n := len(payload)
	switch {
	case n < 126:
		hdr = append(hdr, byte(n))
	case n < 65536:
		hdr = append(hdr, 126, byte(n>>8), byte(n))
	default:
		var e [8]byte
		binary.BigEndian.PutUint64(e[:], uint64(n))
		hdr = append(append(hdr, 127), e[:]...)
	}
	_, _ = rw.Write(hdr)
	_, _ = rw.Write(payload)
	_ = rw.Flush()
}
