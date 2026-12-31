// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"crypto/rand"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"html"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/screen"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
	"github.com/pion/turn/v4"
)

const appPort = 8080

var neverImage, slowScript atomic.Bool

const neverImagePath = "/never-ends.png"

func testApp(app string) http.Handler {
	mux := http.NewServeMux()
	page := func(w http.ResponseWriter, title, body string) {
		w.Header().Set("Content-Type", "text/html; charset=utf-8")
		fmt.Fprintf(w, "<!doctype html><title>%s</title><h1 id=title>%s</h1><p id=app>%s</p>%s",
			html.EscapeString(title), html.EscapeString(title), html.EscapeString(app), body)
	}
	mux.HandleFunc("/", func(w http.ResponseWriter, r *http.Request) {
		extra := ""
		if neverImage.Load() {
			extra = `<img id=never alt="" src="` + neverImagePath + `">`
		}
		if slowScript.Load() {
			extra += `<script src="` + slowPrefix + `script"></script>`
		}
		page(w, "Test app", `<p><a id=self href="/landed">same-origin link</a> <a id=ext href="https://evil.test/landing">external link</a></p>`+extra)
	})
	mux.HandleFunc("/whoami", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"app": app, "method": r.Method, "path": r.URL.Path,
			"cookie": r.Header.Get("Cookie"), "origin": r.Header.Get("Origin")})
	})
	mux.HandleFunc("/login", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Add("Set-Cookie", "sid="+app+"-session; Path=/; HttpOnly")
		w.Header().Add("Set-Cookie", "pref=visible; Path=/")
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprint(w, `{"ok":true}`)
	})
	mux.HandleFunc("/redirect-external", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, "https://evil.test/landing", http.StatusFound)
	})
	mux.HandleFunc("/redirect-upstream", func(w http.ResponseWriter, r *http.Request) {
		http.Redirect(w, r, fmt.Sprintf("http://127.0.0.1:%d/landed", appPort), http.StatusFound)
	})
	mux.HandleFunc("/landed", func(w http.ResponseWriter, r *http.Request) { page(w, "Landed", "") })
	mux.HandleFunc("/early", func(w http.ResponseWriter, r *http.Request) {
		head := "<script>window.loaded = 0;</script>"
		for i := range 3 {
			head += fmt.Sprintf(`<script type=module src="/burst/m/%d.js?%s" onload="window.loaded++"></script>`, i, html.EscapeString(r.URL.RawQuery))
		}
		page(w, "Early", head)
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
	mux.HandleFunc("/isolated", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "sandbox allow-scripts")
		page(w, "Isolated", "<input id=grab>")
	})
	mux.HandleFunc("/sandboxed", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Security-Policy", "sandbox allow-scripts allow-forms")
		page(w, "Sandboxed", `<meta name=referrer content=unsafe-url>`+
			`<form method=POST action="/post-target?sbx"><input name=x value=1></form>`+
			`<script>document.forms[0].submit()</script>`)
	})
	mux.HandleFunc("/post-target", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		fmt.Fprintf(w, `{"method":%q}`, r.Method)
	})
	burstFiles(mux)
	return mux
}

func (s *session) serveHTTP(id uint32, st *stream) {
	method := str(st.syn, "method")
	path := str(st.syn, "pathname")
	req := httptest.NewRequest(method, path, strings.NewReader(st.body.String()))
	headers, _ := st.syn["headers"].(map[string]any)
	unsafe := method != "GET" && method != "HEAD" && method != "OPTIONS"
	sentOrigin, _ := headers["origin"].(string)
	sentReferer, _ := headers["referer"].(string)
	if !s.originAllowed(headers, unsafe) {
		logbook.add("refused", map[string]any{"machine": s.c.m.id, "app": s.claims.Res, "method": method, "path": path, "origin": sentOrigin})
		meta, _ := json.Marshal(map[string]any{"status": 403, "headers": map[string]any{"Content-Type": "text/plain"}})
		s.send(id, flagSYN, meta)
		s.sendBody(id, []byte("origin refused"), nil)
		s.releaseApp()
		return
	}
	for k, v := range headers {
		req.Header.Set(k, fmt.Sprint(v))
	}
	logbook.add("upstream", map[string]any{"machine": s.c.m.id, "app": s.claims.Res, "method": method, "path": path,
		"cookie": req.Header.Get("Cookie"), "origin": req.Header.Get("Origin"), "sent_origin": sentOrigin,
		"referer": req.Header.Get("Referer"), "sent_referer": sentReferer})
	if path == neverImagePath {
		meta, _ := json.Marshal(map[string]any{"status": 200, "headers": map[string]any{"Content-Type": "image/png"}})
		s.send(id, flagSYN, meta)
		return
	}
	if strings.HasPrefix(path, burstPrefix) {
		go func() {
			time.Sleep(burstDelayOf(path))
			s.respond(id, req)
			s.releaseApp()
		}()
		return
	}
	s.respond(id, req)
	s.releaseApp()
}

func (s *session) respond(id uint32, req *http.Request) {
	rec := httptest.NewRecorder()
	testApp(s.claims.Res).ServeHTTP(rec, req)
	out := map[string]any{}
	for k, v := range rec.Header() {
		if strings.EqualFold(k, "Set-Cookie") {
			out[k] = v
		} else {
			out[k] = strings.Join(v, ", ")
		}
	}
	meta, _ := json.Marshal(map[string]any{"status": rec.Code, "headers": out})
	s.send(id, flagSYN, meta)
	s.sendBody(id, rec.Body.Bytes(), nil)
}

func (s *session) wsData(id uint32, st *stream, flags uint16, payload []byte) {
	if flags&flagFIN != 0 {
		b, _ := json.Marshal(map[string]any{"code": 1000, "reason": "bye"})
		s.send(id, flagFIN, b)
		return
	}
	st.rx = append(st.rx, payload...)
	if flags&flagMORE != 0 {
		return
	}
	msg := st.rx
	st.rx = nil
	for off := 0; off < len(msg); off += 16384 {
		end := min(off+16384, len(msg))
		f := uint16(0)
		if end < len(msg) {
			f = flagMORE
		}
		s.send(id, f, msg[off:end])
	}
}

func (s *session) termWrite(id uint32, text string) {
	s.historyWrote(id, text)
	if s.framesWrite(id, text) {
		return
	}
	// At most 16 KiB per DAT, as the engine sends them: a frame drops one over the SWSP chunk size.
	for off := 0; off < len(text) || off == 0; off += 16384 {
		end := min(off+16384, len(text))
		s.send(id, 0, append([]byte{1}, text[off:end]...))
	}
}

const hostileOutput = "\x1b]8;;javascript:window.top.pwned=1\x07js-link\x1b]8;;\x07 " +
	"\x1b]8;;data:text/html,<script>alert(1)</script>\x07data-link\x1b]8;;\x07 " +
	"\x1b]8;;https://evil.test/landing\x07https-link\x1b]8;;\x07\r\n" +
	"\x1b]52;c;cHduZWQ=\x07" + // OSC 52: write "pwned" to the clipboard
	"\x1b]2;title-from-host\x07" + // OSC 2: set the title
	"\x1b[21t" + // CSI 21 t: report the title
	"\x1b[?2004h" + // bracketed paste on
	"hostile done\r\n$ "

func osc52(text string) string {
	return "\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte(text)) + "\x07"
}

// Past term.js PROGRAM_COPY.window (3 s): a write then is a background job's.
const copyLater = 4500 * time.Millisecond

func copyOutput(cmd string) (out, later string, after time.Duration, ok bool) {
	switch cmd {
	case "copy":
		return osc52("copied by a program") + "copy done\r\n$ ", "", 0, true
	case "copy2":
		return osc52("first copy") + osc52("second copy") + "copy2 done\r\n$ ", "", 0, true
	case "copylater":
		return "$ ", osc52("late copy") + "later done\r\n$ ", copyLater, true
	case "copysoon":
		return "$ ", osc52("soon copy") + "soon done\r\n$ ", 1500 * time.Millisecond, true
	case "copyquery":
		return "\x1b]52;c;?\x07query done\r\n$ ", "", 0, true
	case "copybad":
		return "\x1b]52;c;not base64!\x07" +
			"\x1b]52;c;" + base64.StdEncoding.EncodeToString([]byte{0x61, 0xff, 0xfe}) + "\x07" +
			"\x1b]52;p;" + base64.StdEncoding.EncodeToString([]byte("primary only")) + "\x07" +
			"\x1b]52;c;\x07" +
			"bad done\r\n$ ", "", 0, true
	case "copybig":
		return osc52(strings.Repeat("a", 100*1024+1)) + "big done\r\n$ ", "", 0, true
	case "copyesc":
		return osc52("echo hi\x1b[201~;\u202e rm -rf ~\u009b\x07\r") + "esc done\r\n$ ", "", 0, true
	case "copyburst":
		return osc52("burst-1") + osc52("burst-2") + osc52("burst-3") + osc52("burst-4") + osc52("burst-5") + "burst done\r\n$ ", "", 0, true
	}
	return "", "", 0, false
}

const mouseOutput = "\x1b[?1000h\x1b[?1006hmouse on\r\n$ "

const altOutput = "\x1b[?1049h\x1b[?2004h\x1b[Halt screen\r\n$ "

func rulerOutput() string {
	var b strings.Builder
	for i := 1; i <= 120; i++ {
		switch {
		case i%10 == 0:
			fmt.Fprintf(&b, "%d", (i/10)%10)
		case i%5 == 0:
			b.WriteByte('+')
		default:
			b.WriteByte('.')
		}
	}
	b.WriteString("\r\n+" + strings.Repeat("-", 78) + "+\r\n")
	for _, l := range []string{"an 80-column program", "PID USER  PR  NI    VIRT    RES  %CPU  %MEM     TIME+ COMMAND"} {
		fmt.Fprintf(&b, "| %-76s |\r\n", l)
	}
	b.WriteString("+" + strings.Repeat("-", 78) + "+\r\nruler done\r\n$ ")
	return b.String()
}

// scrollbackOutput prints the fake history as output, for a stream of frames, whose history is
// the screen's own scrollback. The hostile line keeps what a cell can hold (a link, markup as
// text); what would act on the live screen as it is printed (a copy, a title, a clear, a
// report, controls that move the cursor) is no part of a row.
func scrollbackOutput() string {
	var b strings.Builder
	// From a clear screen and no scrollback: the history starts at its first line.
	b.WriteString("\x1b[H\x1b[2J\x1b[3J")
	for i, l := range fakeHistory() {
		if i+1 == 1400 {
			l = "\x1b]8;;javascript:window.top.pwned=1\x07js-link\x1b]8;;\x07<img src=x onerror=window.top.pwned=2>hostile-history"
		}
		b.WriteString(l + "\r\n")
	}
	return b.String() + "$ "
}

func linesOutput() string {
	var b strings.Builder
	for i := 1; i <= 200; i++ {
		fmt.Fprintf(&b, "line-%d\r\n", i)
	}
	return b.String() + "$ "
}

func (s *session) termData(id uint32, st *stream, flags uint16, payload []byte) {
	if flags&flagFIN != 0 || len(payload) < 1 {
		return
	}
	if payload[0] == 4 && len(payload) == 5 { // resize: cols u16 LE, rows u16 LE
		logbook.add("resize", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res,
			"cols": int(payload[1]) | int(payload[2])<<8, "rows": int(payload[3]) | int(payload[4])<<8})
		historyResized(st, int(payload[3])|int(payload[4])<<8)
		s.framesResize(id, int(payload[1])|int(payload[2])<<8, int(payload[3])|int(payload[4])<<8)
		return
	}
	if payload[0] == wire.TagFramesAck && s.framesAck(id, payload) {
		return
	}
	// The page's default colours and palette on a stream of frames (tag 14: nineteen RGB
	// triples), which the engine answers OSC 10, 11, 12 and 4 from; logged, so a spec sees what
	// the page told.
	// A snapshot stream's too: logged, as the engine's holder would answer from them.
	if payload[0] == 14 {
		f := s.frames(id)
		if len(payload) == 58 {
			// The screen answers colour queries from them, as the engine's holder does.
			if f != nil {
				var pc screen.PageColours
				for i := range pc {
					copy(pc[i][:], payload[1+3*i:4+3*i])
				}
				f.mu.Lock()
				f.s.SetColours(&pc)
				f.mu.Unlock()
			}
			logbook.add("colours", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res,
				"fg": fmt.Sprintf("%x", payload[1:4]), "bg": fmt.Sprintf("%x", payload[4:7]), "cursor": fmt.Sprintf("%x", payload[7:10]),
				"palette": fmt.Sprintf("%x", payload[10:58])})
		}
		return
	}
	if payload[0] == wire.TagHistory {
		if s.framesHistory(id, payload) {
			return
		}
		s.historyRequest(id, st, payload)
		return
	}
	if payload[0] == 5 && len(payload) == 3 { // scroll: lines i16 LE
		logbook.add("scroll", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res,
			"lines": int(int16(uint16(payload[1]) | uint16(payload[2])<<8))})
		s.termWrite(id, "\x1b7\x1b8")
		return
	}
	if payload[0] != 0 {
		return
	}
	in := payload[1:]
	if st.sink {
		sinkTake(s.claims.Res, in)
		return
	}
	logbook.add("stdin", map[string]any{"machine": s.c.m.id, "terminal": s.claims.Res, "data": string(in)})
	if strings.Contains(string(in), "\x03") && s.stopFlood(id) {
		st.body.Reset()
		return
	}
	if strings.HasPrefix(string(in), "\x1b[<") || strings.HasPrefix(string(in), "\x1b[M") {
		return
	}
	if isReply(string(in)) {
		return
	}
	st.body.Write(in)
	line := st.body.String()
	echo := strings.ReplaceAll(string(in), "\r", "\r\n")
	if strings.HasSuffix(line, "\r") {
		cmd := strings.TrimSpace(line)
		st.body.Reset()
		if cmd == "sink" {
			st.sink = true
			sinkReset(s.claims.Res)
			s.termWrite(id, echo+"\x1b[?2004hsink on\r\n$ ")
			return
		}
		// A frame no reader takes, on a stream of frames: the page goes back to the byte stream.
		if cmd == "badframe" && s.frames(id) != nil {
			s.send(id, 0, []byte{wire.TagFrames, 1, 0xff, 0xff, 0xff})
			return
		}
		// The shell exits: its last words, then the stream's end.
		if cmd == "exit" {
			s.termWrite(id, echo+"logout\r\n")
			s.framesLast(id)
			s.send(id, flagFIN, nil)
			return
		}
		if out, ok := shellSays(cmd); ok {
			s.termWrite(id, echo+out)
			return
		}
		if cmd == "hostile" {
			s.termWrite(id, echo+hostileOutput)
			return
		}
		if cmd == "mouse" {
			s.termWrite(id, echo+mouseOutput)
			return
		}
		if cmd == "lines" {
			s.termWrite(id, echo+linesOutput())
			return
		}
		if cmd == "scrollback" {
			s.termWrite(id, echo+scrollbackOutput())
			return
		}
		if cmd == "ruler" {
			s.termWrite(id, echo+rulerOutput())
			return
		}
		if cmd == "alt" {
			s.termWrite(id, echo+altOutput)
			return
		}
		if cmd == "appcursor" {
			s.termWrite(id, echo+"\x1b[?1happ cursor\r\n$ ")
			return
		}
		if cmd == "normcursor" {
			s.termWrite(id, echo+"\x1b[?1lnormal cursor\r\n$ ")
			return
		}
		if out, later, after, ok := statusOutput(cmd); ok {
			s.termWrite(id, echo+out)
			if later != "" {
				time.AfterFunc(after, func() { s.termWrite(id, later) })
			}
			return
		}
		if out, later, after, ok := copyOutput(cmd); ok {
			s.termWrite(id, echo+out)
			if later != "" {
				time.AfterFunc(after, func() { s.termWrite(id, later) })
			}
			return
		}
		if cmd == "histlate" {
			historyLate(st)
			s.termWrite(id, echo+"$ ")
			return
		}
		if cmd == "histbad" {
			historyBad(st)
			s.termWrite(id, echo+"$ ")
			return
		}
		if cmd == "fullscreen" {
			historyFullscreen(st)
			s.termWrite(id, echo+"full screen\r\n$ ")
			return
		}
		if cmd == "reports" {
			s.termWrite(id, echo+reportsOutput)
			return
		}
		if cmd == "flood" || cmd == "glyphs" {
			s.termWrite(id, echo)
			s.startFlood(id, cmd == "glyphs")
			return
		}
		if cmd == "more" {
			s.termWrite(id, echo+"more-output-1\r\nmore-output-2\r\n$ ")
			return
		}
		if cmd == "redraw" {
			s.termWrite(id, echo+"pick alpha-beta gamma\r\n$ ")
			time.AfterFunc(1500*time.Millisecond, func() {
				s.termWrite(id, "\x1b7\x1b[1A\rpick SECRET-XY gamma\x1b8")
			})
			return
		}
		s.termWrite(id, echo+"$ ")
		return
	}
	if shellPrompt() == lineEditor {
		for _, t := range liveTerms(s.claims.Res) {
			t.s.termWrite(t.id, echo)
		}
		return
	}
	s.termWrite(id, echo)
}

const crockford = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"

func ulid() string {
	t := uint64(time.Now().UnixMilli())
	var b [26]byte
	for i := 9; i >= 0; i-- {
		b[i] = crockford[t%32]
		t /= 32
	}
	var r [16]byte
	_, _ = rand.Read(r[:])
	for i := 0; i < 16; i++ {
		b[10+i] = crockford[r[i]%32]
	}
	return string(b[:])
}

func env(k, d string) string {
	if v := os.Getenv(k); v != "" {
		return v
	}
	return d
}

func startTURN(publicIP string) {
	udp, err := net.ListenPacket("udp4", "0.0.0.0:3478")
	if err != nil {
		log.Fatalf("turn: %v", err)
	}
	_, err = turn.NewServer(turn.ServerConfig{
		Realm: "lem.test",
		AuthHandler: func(username, realm string, _ net.Addr) ([]byte, bool) {
			return turn.GenerateAuthKey(username, realm, "rt-secret"), true
		},
		PacketConnConfigs: []turn.PacketConnConfig{{
			PacketConn:            lateRelay{udp},
			RelayAddressGenerator: &turn.RelayAddressGeneratorStatic{RelayAddress: net.ParseIP(publicIP), Address: "0.0.0.0"},
		}},
		EventHandler: relayEvents,
	})
	if err != nil {
		log.Fatalf("turn: %v", err)
	}
}

func main() {
	cfg := config{
		cpControl: env("CP_CONTROL_URL", "ws://fakecp:8090/v1/engine/control"),
		cpOrigin:  env("CP_ORIGIN", "https://app.lem.test"),
	}
	startTURN(env("TURN_PUBLIC_IP", "127.0.0.1"))
	machines := []machine{}
	for _, id := range strings.Split(env("MACHINES", "m_01JDX5Q0Z8K3M4N5P6R7S8T9MA,m_01JDX5Q0Z8K3M4N5P6R7S8T9MB"), ",") {
		machines = append(machines, newMachine(id))
	}
	for _, m := range machines {
		c := &control{m: m, cfg: cfg, conn: map[string]*session{}}
		addControl(c)
		go c.run()
	}
	mux := http.NewServeMux()
	mux.HandleFunc("/machines", func(w http.ResponseWriter, _ *http.Request) {
		out := map[string]string{}
		for _, m := range machines {
			out[m.id] = m.pub()
		}
		_ = json.NewEncoder(w).Encode(out)
	})
	mux.HandleFunc("/log", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(logbook.get(r.URL.Query().Get("kind")))
	})
	mux.HandleFunc("/view", viewAPI)
	mux.HandleFunc("/stream", streamAPI)
	// /print?terminal=…: the body written to that terminal's open streams as its program's
	// output, for specs that print as if a program did.
	mux.HandleFunc("/print", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 1<<20))
		terms := liveTerms(r.URL.Query().Get("terminal"))
		if len(terms) == 0 {
			http.Error(w, "no open stream for that terminal", http.StatusNotFound)
			return
		}
		for _, t := range terms {
			t.s.termWrite(t.id, string(body))
		}
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("DELETE /folder", func(w http.ResponseWriter, r *http.Request) {
		forgetGiven(fakeFolder + "/" + r.URL.Query().Get("name"))
		w.WriteHeader(http.StatusNoContent)
	})
	// /file?name=…: the body is that file's, in the folder the terminals are in, from then on.
	mux.HandleFunc("/file", func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(io.LimitReader(r.Body, 8<<20))
		givenFiles.Store(fakeFolder+"/"+r.URL.Query().Get("name"), body)
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/list", listAPI)
	mux.HandleFunc("/sink", sinkAPI)
	mux.HandleFunc("/snapshot", snapshotAPI)
	mux.HandleFunc("/follow", followAPI)
	mux.HandleFunc("/restart", restartAPI)
	mux.HandleFunc("/relay", relayAPI)
	mux.HandleFunc("/folder", folderAPI)
	mux.HandleFunc("/agent", agentAPI)
	mux.HandleFunc("/shell", shellAPI)
	mux.HandleFunc("/setup", setupAPI)
	mux.HandleFunc("/sessions", sessionsAPI)
	mux.HandleFunc("/opens", opensAPI)
	mux.HandleFunc("/app", func(w http.ResponseWriter, r *http.Request) {
		neverImage.Store(r.URL.Query().Get("never-image") == "1")
		slowScript.Store(r.URL.Query().Get("slow-script") == "1")
		w.WriteHeader(http.StatusNoContent)
	})
	mux.HandleFunc("/reset", func(w http.ResponseWriter, _ *http.Request) {
		neverImage.Store(false)
		slowScript.Store(false)
		snapshotOn.Store(false)
		snapshotHeld.Store(false)
		viewFrames.Store(false)
		ignorePong.Store(false)
		otherFp.Store(false)
		lateICE.Store(false)
		refuseOnGrant.Store(false)
		folderNow.Store(fakeFolder)
		agentReset()
		sessionsReset()
		opensReset()
		logbook.mu.Lock()
		logbook.lines = map[string][]map[string]any{}
		logbook.mu.Unlock()
		w.WriteHeader(http.StatusNoContent)
	})
	log.Printf("fakehost: test API on :8091, TURN on :3478")
	log.Fatal(http.ListenAndServe(":8091", mux))
}

// Mirrors the engine's Origin rule: on an unsafe request or WebSocket open, a present Origin other
// than the resource's own ("null" included) is refused.
func (s *session) originAllowed(headers map[string]any, unsafe bool) bool {
	own, err := protocol.OriginHost(s.c.cfg.cpOrigin, s.claims.Sub, s.c.m.id, s.claims.Res, env("ORIGIN_SUFFIX", "u.lem.test"))
	if err != nil {
		return false
	}
	ownOrigin := "https://" + own
	upstream := fmt.Sprintf("http://127.0.0.1:%d", appPort)
	if headers == nil {
		return true
	}
	if o, ok := headers["origin"].(string); ok {
		if o == ownOrigin {
			headers["origin"] = upstream
		} else if unsafe {
			return false
		}
	}
	if r, ok := headers["referer"].(string); ok {
		if strings.HasPrefix(r, ownOrigin+"/") {
			headers["referer"] = upstream + strings.TrimPrefix(r, ownOrigin)
		} else {
			delete(headers, "referer")
		}
	}
	return true
}
