// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package connector

import (
	"bufio"
	"bytes"
	"context"
	"errors"
	"fmt"
	"io"
	"log"
	"net"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
)

// website is a machine whose service is what h says, and its port.
func website(t *testing.T, h http.HandlerFunc) (*rig, Service) {
	t.Helper()
	far := httptest.NewServer(h)
	t.Cleanup(far.Close)
	return reaching(t, far)
}

func reaching(t *testing.T, far *httptest.Server) (*rig, Service) {
	t.Helper()
	v := at(t, Service{ID: "mgr_api", Name: "api", Machine: "devbox"}, KindHTTP)
	r := newRig(t, nil, v)
	r.mu.Lock()
	r.opens = func(ctx context.Context, _ string) (Stream, error) {
		var d net.Dialer
		c, err := d.DialContext(ctx, "tcp4", far.Listener.Addr().String())
		if err != nil {
			return nil, err
		}
		return c.(*net.TCPConn), nil
	}
	r.mu.Unlock()
	return r, v
}

type talk struct {
	*net.TCPConn
	t  *testing.T
	in *bufio.Reader
}

func (r *rig) talks(v Service) talk {
	c := r.calls(v)
	return talk{c, r.t, bufio.NewReader(c)}
}

// asks sends one request as it is written, and reads its answer.
func (c talk) asks(request string) (*http.Response, string) {
	c.t.Helper()
	if _, err := io.WriteString(c, request); err != nil {
		c.t.Fatal(err)
	}
	type answer struct {
		r    *http.Response
		body string
		err  error
	}
	done := make(chan answer, 1)
	go func() {
		r, err := http.ReadResponse(c.in, nil)
		if err != nil {
			done <- answer{err: err}
			return
		}
		b, err := io.ReadAll(r.Body)
		done <- answer{r, string(b), err}
	}()
	a := get(c.t, "an answer", done)
	if a.err != nil {
		c.t.Fatalf("%q: %v", request, a.err)
	}
	return a.r, a.body
}

func TestAnHTTPPortIsNotForOtherSitesPages(t *testing.T) {
	r, v := website(t, func(w http.ResponseWriter, r *http.Request) { fmt.Fprint(w, "served ", r.Method) })
	own := addr(v)
	local, named := fmt.Sprintf("localhost:%d", v.Port), fmt.Sprintf("api.devbox.localhost:%d", v.Port)
	const get, post = "GET / HTTP/1.1\r\n", "POST / HTTP/1.1\r\nContent-Length: 4\r\n"
	refused := int64(0)
	for name, c := range map[string]struct {
		request string
		good    bool
	}{
		"a program":                                {get + "Host: " + own, true},
		"by localhost":                             {get + "Host: " + local, true},
		"by the service's name":                    {get + "Host: " + named, true},
		"typed in the address bar":                 {get + "Host: " + own + "\r\nSec-Fetch-Site: none", true},
		"the service's own page":                   {post + "Host: " + named + "\r\nOrigin: http://" + named + "\r\nSec-Fetch-Site: same-origin", true},
		"a rebound name":                           {get + "Host: evil.example:" + fmt.Sprint(v.Port) + "\r\nSec-Fetch-Site: same-origin", false},
		"a rebound name, its form":                 {post + "Host: evil.example:" + fmt.Sprint(v.Port) + "\r\nOrigin: http://evil.example:" + fmt.Sprint(v.Port), false},
		"a request line that names another":        {"GET http://evil.example/ HTTP/1.1\r\nHost: " + own, false},
		"another service's name":                   {get + "Host: " + strings.Replace(named, "api", "db", 1), false},
		"no port":                                  {get + "Host: localhost", false},
		"another port":                             {get + "Host: localhost:1", false},
		"another address of this machine":          {get + "Host: 127.0.0.2:" + fmt.Sprint(v.Port), false},
		"a name that begins so":                    {get + "Host: " + local + ".evil.example", false},
		"no name":                                  {"GET / HTTP/1.0", false},
		"a cross-site form":                        {post + "Host: " + own + "\r\nOrigin: http://evil.example\r\nSec-Fetch-Site: cross-site", false},
		"a cross-site form, the origin alone":      {post + "Host: " + own + "\r\nOrigin: http://evil.example", false},
		"a form of no origin":                      {post + "Host: " + own + "\r\nOrigin: null", false},
		"an origin with nothing in it":             {post + "Host: " + own + "\r\nOrigin: ", false},
		"the same by https":                        {post + "Host: " + own + "\r\nOrigin: https://" + own, false},
		"two origins":                              {post + "Host: " + own + "\r\nOrigin: http://" + own + "\r\nOrigin: http://evil.example", false},
		"another site's page at the service's own": {post + "Host: " + own + "\r\nOrigin: http://" + own + "\r\nSec-Fetch-Site: cross-site", false},
		"the local name with a dot":                {get + "Host: localhost.:" + fmt.Sprint(v.Port), false},
		"the name at another machine":              {get + "Host: " + strings.Replace(named, "devbox", "laptop", 1), false},
		"a cross-site image":                       {get + "Host: " + own + "\r\nSec-Fetch-Site: cross-site", false},
		"a page at another port of this machine":   {get + "Host: " + local + "\r\nSec-Fetch-Site: same-site", false},
		"two words for where it is from":           {get + "Host: " + own + "\r\nSec-Fetch-Site: none\r\nSec-Fetch-Site: cross-site", false},
		"a word nobody knows":                      {get + "Host: " + own + "\r\nSec-Fetch-Site: Same-Origin", false},
		"a cross-site WebSocket":                   {get + "Host: " + own + "\r\nOrigin: https://evil.example\r\nConnection: Upgrade\r\nUpgrade: websocket", false},
		"a cross-site question whether it may ask": {"OPTIONS / HTTP/1.1\r\nHost: " + own + "\r\nOrigin: http://evil.example\r\nAccess-Control-Request-Method: PUT", false},
	} {
		body := ""
		if strings.HasPrefix(c.request, "POST") {
			body = "word"
		}
		before := len(r.openings())
		a, said := r.talks(v).asks(c.request + "\r\n\r\n" + body)
		reached := len(r.openings()) - before
		if c.good {
			if a.StatusCode != http.StatusOK || !strings.HasPrefix(said, "served ") || reached != 1 {
				t.Errorf("%s: %d %q, reached %d times", name, a.StatusCode, said, reached)
			}
			continue
		}
		refused++
		if a.StatusCode != http.StatusForbidden || said != "Only programs on this computer, and pages opened at this address, can use it.\n" || reached != 0 || len(a.Header["Access-Control-Allow-Origin"]) != 0 {
			t.Errorf("%s: %d %q, reached %d times", name, a.StatusCode, said, reached)
		}
	}
	if row := r.row(v); row.Refused != refused || row.Port != v.Port {
		t.Errorf("%d were refused, listed as %+v", refused, row)
	}
}

// A browser may send the requests of different pages on one connection.
func TestEachRequestOfAConnectionIsLookedAt(t *testing.T) {
	var heard []string
	r, v := website(t, func(_ http.ResponseWriter, r *http.Request) { heard = append(heard, r.URL.Path) })
	c := r.talks(v)
	for path, more := range map[string]string{"/1": "", "/2": "\r\nSec-Fetch-Site: same-origin"} {
		if a, _ := c.asks("GET " + path + " HTTP/1.1\r\nHost: " + addr(v) + more + "\r\n\r\n"); a.StatusCode != http.StatusOK {
			t.Errorf("%s: %d", path, a.StatusCode)
		}
	}
	if a, _ := c.asks("GET /3 HTTP/1.1\r\nHost: " + addr(v) + "\r\nSec-Fetch-Site: cross-site\r\n\r\n"); a.StatusCode != http.StatusForbidden {
		t.Errorf("the third: %d", a.StatusCode)
	}
	if a, _ := c.asks("GET /4 HTTP/1.1\r\nHost: " + addr(v) + "\r\n\r\n"); a.StatusCode != http.StatusOK {
		t.Errorf("the fourth: %d", a.StatusCode)
	}
	if n := len(r.openings()); len(heard) != 3 || strings.Contains(strings.Join(heard, ""), "3") || n != 1 {
		t.Errorf("heard %q over %d streams", heard, n)
	}
}

func TestARequestArrivesAsItWasSent(t *testing.T) {
	big := someBytes(3<<20 + 1)
	r, v := website(t, func(w http.ResponseWriter, r *http.Request) {
		b, _ := io.ReadAll(r.Body)
		w.Header().Set("Heard", fmt.Sprintf("%s %s %s %q %q %d", r.Method, r.RequestURI, r.Host, r.Header["User-Agent"], r.Header["Accept-Encoding"], len(b)))
		w.WriteHeader(http.StatusTeapot)
		_, _ = w.Write(b)
	})
	a, said := r.talks(v).asks(fmt.Sprintf("PUT /a%%2Fb?x=1;y=%%zz HTTP/1.1\r\nHost: %s\r\nContent-Length: %d\r\n\r\n%s", addr(v), len(big), big))
	if want := fmt.Sprintf(`PUT /a%%2Fb?x=1;y=%%zz %s [] [] %d`, addr(v), len(big)); a.Header.Get("Heard") != want || a.StatusCode != http.StatusTeapot || said != big {
		t.Errorf("%d, %q, want %q, %d bytes back", a.StatusCode, a.Header.Get("Heard"), want, len(said))
	}
}

func hijacks(t *testing.T, w http.ResponseWriter, says string) *net.TCPConn {
	c, _, err := http.NewResponseController(w).Hijack()
	if err != nil {
		t.Error(err)
		return nil
	}
	_, _ = io.WriteString(c, says)
	return c.(*net.TCPConn)
}

const upgrades = "HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n"

func TestAWebSocketGoesThroughAnHTTPPort(t *testing.T) {
	r, v := website(t, func(w http.ResponseWriter, _ *http.Request) {
		c := hijacks(t, w, upgrades+"first ")
		_, _ = io.Copy(c, c)
		_ = c.Close()
	})
	c := r.calls(v)
	_, _ = io.WriteString(c, "GET / HTTP/1.1\r\nHost: "+addr(v)+"\r\nOrigin: http://"+addr(v)+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	in := bufio.NewReader(c)
	if a, err := http.ReadResponse(in, nil); err != nil || a.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("%+v %v", a, err)
	}
	if got := get(t, "a word before any is said", readAll(io.LimitReader(in, 6))); got.out != "first " {
		t.Errorf("%+v", got)
	}
	all := someBytes(1 << 20)
	go func() { _, _ = io.WriteString(c, all); _ = c.CloseWrite() }()
	if got := get(t, "all of it back, and its end", readAll(in)); got.err != nil || got.out != all {
		t.Errorf("%d bytes, %v", len(got.out), got.err)
	}
}

func TestAnAnswerCutOffAtAnHTTPPortIsReset(t *testing.T) {
	for name, says := range map[string]string{
		"with a length":    "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf",
		"in chunks":        "HTTP/1.1 200 OK\r\nTransfer-Encoding: chunked\r\n\r\n4\r\nhalf\r\n",
		"until it closes":  "HTTP/1.1 200 OK\r\nConnection: close\r\n\r\nhalf",
		"once a WebSocket": upgrades + "half",
	} {
		for how, cut := range map[string]func(r *rig, far *net.TCPConn){
			"the service breaks": func(_ *rig, far *net.TCPConn) { _ = far.SetLinger(0); _ = far.Close() },
			"the access is gone": func(r *rig, _ *net.TCPConn) { r.moves() },
			"the engine stops":   func(r *rig, _ *net.TCPConn) { r.stop() },
		} {
			t.Run(name+", "+how, func(t *testing.T) {
				fars := make(chan *net.TCPConn, 1)
				r, v := website(t, func(w http.ResponseWriter, _ *http.Request) { fars <- hijacks(t, w, says) })
				c := r.calls(v)
				// An answer to HTTP/1.0 has no chunks, so that its end is the connection's.
				version := "1.1"
				if name == "until it closes" {
					version = "1.0"
				}
				_, _ = io.WriteString(c, "GET / HTTP/"+version+"\r\nHost: "+addr(v)+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
				far := get(t, "the request", fars)
				defer far.Close()
				var got bytes.Buffer
				for !strings.Contains(got.String(), "half") {
					b := make([]byte, 1000)
					n, err := c.Read(b)
					if err != nil {
						t.Fatalf("%q %v", got.String(), err)
					}
					got.Write(b[:n])
				}
				cut(r, far)
				if got := get(t, "the end", readAll(c)); !isReset(got.err) {
					t.Errorf("%+v", got)
				}
			})
		}
	}
}

func TestAnHTTPPortSaysWhyInOurOwnWords(t *testing.T) {
	const theirs = "\x1b[2Jtheirs"
	r, v := website(t, func(w http.ResponseWriter, _ *http.Request) {
		c := hijacks(t, w, "")
		_ = c.SetLinger(0)
		_ = c.Close()
	})
	ask := func() string {
		a, said := r.talks(v).asks("GET / HTTP/1.1\r\nHost: " + addr(v) + "\r\n\r\n")
		if a.StatusCode != http.StatusBadGateway {
			t.Errorf("%d", a.StatusCode)
		}
		return said
	}
	if got := ask(); got != "Lem: the connection to api on devbox failed\n" {
		t.Errorf("the service breaks: %q", got)
	}
	for want, err := range map[string]error{
		"devbox is not connected to Lem now":              &dial.RefusedError{Code: "unavailable"},
		"api on devbox is not running":                    &dial.ResetError{Code: "unavailable", Message: theirs},
		"the connection to api on devbox failed":          &dial.ResetError{Code: theirs, Message: theirs},
		"this machine is not connected to Lem now":        dial.ErrOffline,
		"devbox could not be reached":                     dial.ErrNoPath,
		"another user's program answers as api on devbox": &dial.ResetError{Code: "foreign_listener"},
	} {
		r.mu.Lock()
		r.opens = func(context.Context, string) (Stream, error) { return nil, err }
		r.mu.Unlock()
		if got := ask(); got != "Lem: "+want+"\n" {
			t.Errorf("%q, want %q", got, want)
		}
	}
}

// A page that is left ends what it asked for, at the service too.
func TestAProgramThatLeavesAnHTTPPortEndsItsRequest(t *testing.T) {
	asked, ended := make(chan struct{}), make(chan struct{})
	r, v := website(t, func(_ http.ResponseWriter, r *http.Request) {
		close(asked)
		<-r.Context().Done()
		close(ended)
	})
	c := r.calls(v)
	_, _ = io.WriteString(c, "GET / HTTP/1.1\r\nHost: "+addr(v)+"\r\n\r\n")
	get(t, "the request", asked)
	_ = c.Close()
	get(t, "its end at the service", ended)
	if n := len(r.openings()); n != 1 {
		t.Errorf("%d streams", n)
	}
	// A connection that has said nothing yet has asked for nothing.
	_ = r.calls(v).Close()
	if n := len(r.openings()); n != 1 {
		t.Errorf("%d streams", n)
	}
}

// Its connection to the service would else keep the other machine's from ever being idle.
func TestAProgramThatHasGoneFromAnHTTPPortHoldsNoStream(t *testing.T) {
	left := make(chan struct{}, 1)
	far := httptest.NewUnstartedServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	far.Config.ConnState = func(_ net.Conn, s http.ConnState) {
		if s == http.StateClosed {
			left <- struct{}{}
		}
	}
	far.Start()
	t.Cleanup(far.Close)
	r, v := reaching(t, far)
	c := r.talks(v)
	if a, _ := c.asks("GET / HTTP/1.1\r\nHost: " + addr(v) + "\r\n\r\n"); a.StatusCode != http.StatusOK {
		t.Fatalf("%d", a.StatusCode)
	}
	select {
	case <-left:
		t.Fatal("the stream has gone before the program")
	case <-time.After(still):
	}
	_ = c.Close()
	get(t, "the end of the stream", left)
}

// What it says of them would be a machine's own affairs, told to another.
func TestAServiceIsToldNothingOfWhoAsksAtAnHTTPPort(t *testing.T) {
	r, v := website(t, func(w http.ResponseWriter, r *http.Request) {
		for name := range r.Header {
			if name == "Forwarded" || strings.HasPrefix(name, "X-Forwarded-") {
				fmt.Fprintln(w, name, r.Header[name])
			}
		}
	})
	for _, more := range []string{"", "\r\nForwarded: for=192.0.2.1\r\nX-Forwarded-For: 192.0.2.1\r\nX-Forwarded-Host: intranet\r\nX-Forwarded-Proto: https"} {
		if a, said := r.talks(v).asks("GET / HTTP/1.1\r\nHost: " + addr(v) + more + "\r\n\r\n"); a.StatusCode != http.StatusOK || said != "" {
			t.Errorf("%d, told %q", a.StatusCode, said)
		}
	}
}

func TestAWebSocketWhoseServiceTakesNoMoreIsReset(t *testing.T) {
	v := at(t, postgres, KindHTTP)
	r := newRig(t, nil, v)
	c := r.calls(v)
	_, _ = io.WriteString(c, "GET / HTTP/1.1\r\nHost: "+addr(v)+"\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n")
	st := get(t, "the stream", r.opened)
	if _, err := http.ReadRequest(bufio.NewReader(st.heard)); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(st.says, upgrades+"half")
	in := bufio.NewReader(c)
	if a, err := http.ReadResponse(in, nil); err != nil || a.StatusCode != http.StatusSwitchingProtocols {
		t.Fatalf("%+v %v", a, err)
	}
	if got := get(t, "a word", readAll(io.LimitReader(in, 4))); got.out != "half" {
		t.Fatalf("%+v", got)
	}
	_ = st.heard.CloseWithError(&dial.ResetError{Code: "busy"})
	_, _ = io.WriteString(c, "a word")
	if got := get(t, "the end", readAll(in)); !isReset(got.err) {
		t.Errorf("%+v", got)
	}
}

func TestWhyAnAnswerBrokeIsNotLogged(t *testing.T) {
	v := at(t, postgres, KindHTTP)
	r := newRig(t, nil, v)
	var kept bytes.Buffer
	defer log.SetOutput(log.Writer())
	log.SetOutput(&kept)
	c := r.calls(v)
	_, _ = io.WriteString(c, "GET / HTTP/1.1\r\nHost: "+addr(v)+"\r\n\r\n")
	st := get(t, "the stream", r.opened)
	if _, err := http.ReadRequest(bufio.NewReader(st.heard)); err != nil {
		t.Fatal(err)
	}
	_, _ = io.WriteString(st.says, "HTTP/1.1 200 OK\r\nContent-Length: 1000\r\n\r\nhalf")
	st.breaks(errors.New("planted"))
	if got := get(t, "the end", readAll(c)); !isReset(got.err) {
		t.Errorf("%+v", got)
	}
	_ = log.Writer() // takes the log's lock, after which what it has written can be read
	if got := kept.String(); got != "" {
		t.Errorf("logged: %q", got)
	}
}
