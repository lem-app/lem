// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unsafe"
)

const (
	termA = "trm_A"
	termB = "trm_B"
	begin = `{"t":"begin","session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`
	live  = `{"t":"live"}`
)

type rig struct {
	t    *testing.T
	hub  *Hub
	sock string
	on   atomic.Bool

	mu   sync.Mutex
	term string
	err  error
	log  bytes.Buffer
}

func shortDir(t *testing.T) string {
	t.Helper()
	// Short: a socket's path is limited to about a hundred bytes.
	root, err := os.MkdirTemp("", "ag")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(root) })
	return root
}

func newRig(t *testing.T, mod func(*Config)) *rig {
	t.Helper()
	r := &rig{t: t, sock: filepath.Join(shortDir(t), "run", "agent.sock"), term: termA}
	r.on.Store(true)
	r.hub = NewHub(r.on.Load)
	cfg := Config{Hub: r.hub, Socket: r.sock, apart: true,
		Terminal: func(_ context.Context, pid int) (string, error) {
			if pid != os.Getppid() {
				t.Errorf("asked whose process %d is, not %d", pid, os.Getppid())
			}
			r.mu.Lock()
			defer r.mu.Unlock()
			return r.term, r.err
		},
		Logf: func(f string, a ...any) {
			r.mu.Lock()
			defer r.mu.Unlock()
			fmt.Fprintf(&r.log, f+"\n", a...)
		}}
	if mod != nil {
		mod(&cfg)
	}
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() { served <- Serve(ctx, cfg) }()
	t.Cleanup(func() {
		cancel()
		if err := <-served; err != nil {
			t.Errorf("Serve: %v", err)
		}
	})
	r.until("the socket", func() bool {
		// It takes a dial from the moment it is made, before its mode is set and it is served.
		if fi, err := os.Stat(r.sock); err != nil || fi.Mode().Perm() != 0o600 {
			return false
		}
		c, err := net.Dial("unix", r.sock)
		return err == nil && c.Close() == nil
	})
	return r
}

func (r *rig) fail(err error) {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.err = err
}

func (r *rig) until(what string, f func() bool) {
	r.t.Helper()
	for end := time.Now().Add(10 * time.Second); !f(); time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			r.t.Fatalf("never came: %s", what)
		}
	}
}

type conn struct {
	net.Conn
	r *bufio.Reader
}

func (r *rig) dial() *conn {
	r.t.Helper()
	c, err := net.Dial("unix", r.sock)
	if err != nil {
		r.t.Fatal(err)
	}
	r.t.Cleanup(func() { _ = c.Close() })
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	return &conn{Conn: c, r: bufio.NewReader(c)}
}

func (c *conn) say(lines ...string) {
	for _, l := range lines {
		_, _ = c.Write([]byte(l + "\n"))
	}
}

func (c *conn) hears() string {
	l, _ := c.r.ReadString('\n')
	return strings.TrimSpace(l)
}

// ended waits for the engine to end the link, which it must do without a word more.
func (c *conn) ended(t *testing.T) {
	t.Helper()
	b, err := io.ReadAll(c.r)
	if len(b) > 0 || err != nil && strings.Contains(err.Error(), "timeout") {
		t.Fatalf("the link was not ended: %q, %v", b, err)
	}
}

func (r *rig) link(lines ...string) *conn {
	r.t.Helper()
	c := r.dial()
	c.say(`{"t":"hello","v":1}`)
	if got := c.hears(); got != `{"t":"linked"}` {
		r.t.Fatalf("hello was answered %q", got)
	}
	c.say(lines...)
	return c
}

func event(s string) string { return `{"t":"event","event":` + s + `}` }

func msg(id, text string, done bool) string {
	return event(fmt.Sprintf(`{"kind":"message","id":%q,"at":1,"role":"assistant","text":%q,"done":%v}`, id, text, done))
}

type page struct {
	t   *testing.T
	sub *Sub
}

func (r *rig) page(term, epoch string, seq uint64) *page {
	p := &page{r.t, r.hub.Subscribe(term, epoch, seq, true)}
	r.t.Cleanup(p.sub.Close)
	return p
}

// whole is what a page that opens now is sent.
func (r *rig) whole() []map[string]any {
	r.t.Helper()
	p := r.page(termA, "", 0)
	defer p.sub.Close()
	return p.until("ready")
}

func (r *rig) linked() {
	r.t.Helper()
	r.until("the session", func() bool { return r.whole()[0]["session"] != nil })
}

func (p *page) next() map[string]any {
	p.t.Helper()
	timer := time.AfterFunc(10*time.Second, p.sub.Close)
	defer timer.Stop()
	l, err := p.sub.Next()
	if err != nil {
		p.t.Fatalf("the page was sent no more: %v", err)
	}
	var m map[string]any
	if err := json.Unmarshal(l, &m); err != nil || l[len(l)-1] != '\n' || bytes.Count(l, []byte("\n")) != 1 {
		p.t.Fatalf("not a line of JSON: %q", l)
	}
	return m
}

func (p *page) until(kind string) []map[string]any {
	p.t.Helper()
	var out []map[string]any
	for {
		m := p.next()
		out = append(out, m)
		if m["kind"] == kind {
			return out
		}
	}
}

// What the plugin says reaches a page as it is said, in order and numbered; a page that comes
// later is sent the same, whole; one that comes back, only what changed.
func TestSessionReachesPages(t *testing.T) {
	r := newRig(t, nil)
	p := r.page(termA, "", 0)
	if got := p.until("ready"); len(got) != 2 || got[0]["session"] != nil {
		t.Fatalf("with no agent: %v", got)
	}
	c := r.link(begin, event(`{"kind":"message","id":"u1","at":1,"role":"user","text":"old","done":true,"source":"terminal"}`), live)
	got := p.until("ready")
	if len(got) != 3 || got[0]["session"].(map[string]any)["cwd"] != "/w" || got[0]["resumed"] != false || got[1]["text"] != "old" {
		t.Fatalf("the history: %v", got)
	}
	epoch := got[0]["epoch"].(string)
	c.say(msg("a1", "one ", false), event(`{"kind":"delta","id":"a1","text":"two <b>"}`))
	if m := p.next(); m["kind"] != "message" || m["done"] != false || m["text"] != "one " {
		t.Fatalf("%v", m)
	}
	if m := p.next(); m["kind"] != "delta" || m["text"] != "two <b>" || m["seq"] != float64(3) {
		t.Fatalf("%v", m)
	}
	if late := r.whole(); len(late) != 4 || late[2]["text"] != "one two <b>" || late[2]["done"] != false {
		t.Fatalf("a late page: %v", late)
	}
	c.say(event(`{"kind":"tool","id":"t1","at":2,"name":"Bash","input":{"command":"ls"},"state":"running"}`),
		event(`{"kind":"result","id":"t1","state":"done","text":"out","patch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["-a","+b"]}]}`),
		event(`{"kind":"state","status":"waiting","waiting_for":"permission"}`))
	p.until("state")
	back := r.page(termA, epoch, 3).until("ready")
	if len(back) != 5 || back[0]["resumed"] != true || back[1]["state"] != "done" || back[2]["kind"] != "result" || back[3]["status"] != "waiting" {
		t.Fatalf("a page that came back: %v", back)
	}
	if other := r.page(termB, "", 0).until("ready"); other[0]["session"] != nil {
		t.Fatalf("another terminal's page: %v", other)
	}
	// The plugin starts over: a new epoch, shown only once whole, and an old place in it is void.
	c.say(begin, msg("a2", "new", true), live)
	if got = p.until("ready"); got[0]["epoch"] == epoch || len(got) != 3 {
		t.Fatalf("started over: %v", got)
	}
	if again := r.page(termA, epoch, 5).until("ready"); again[0]["resumed"] != false || len(again) != 3 {
		t.Fatalf("a page with an old epoch: %v", again)
	}
	_ = c.Close()
	if got = p.until("ready"); got[0]["session"] != nil || len(got) != 2 {
		t.Fatalf("after the agent's end: %v", got)
	}
}

// Nothing of a session is in the log: only the terminal and why a link ended.
func TestLogHasNothingOfTheSession(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(strings.Replace(begin, "/w", "/SECRET", 1), msg("SECRET1", "SECRET", true), live, event(`{"kind":"SECRET"}`))
	c.ended(t)
	r.until("the end in the log", func() bool {
		r.mu.Lock()
		defer r.mu.Unlock()
		return strings.Contains(r.log.String(), "ended: malformed event")
	})
	r.mu.Lock()
	defer r.mu.Unlock()
	if !strings.Contains(r.log.String(), termA) || strings.Contains(r.log.String(), "SECRET") {
		t.Errorf("the log: %s", r.log.String())
	}
}

// Of two agents in one terminal the one linked last is shown, then the other.
func TestTheLastLinkedIsShown(t *testing.T) {
	r := newRig(t, nil)
	one := r.link(begin, msg("a", "first", true), live)
	r.linked()
	p := r.page(termA, "", 0)
	p.until("ready")
	two := r.link(begin, msg("b", "second", true), live)
	if got := p.until("ready"); got[1]["text"] != "second" {
		t.Fatalf("after the second's start: %v", got)
	}
	one.say(msg("c", "hidden", true))
	// Two connections: the hub has the first's word before the second's is said.
	r.until("the first's word", func() bool {
		r.hub.mu.Lock()
		defer r.hub.mu.Unlock()
		return r.hub.terms[termA].sessions[0].byID["c"] != nil
	})
	two.say(msg("d", "shown", true))
	if m := p.next(); m["text"] != "shown" {
		t.Fatalf("of the one not shown: %v", m)
	}
	_ = two.Close()
	if got := p.until("ready"); got[1]["text"] != "first" {
		t.Fatalf("after the second's end: %v", got)
	}
}

// Planted attacks: a link that says anything but what the protocol has is ended, and nothing
// after it is taken.
func TestMalformedEndsTheLink(t *testing.T) {
	r := newRig(t, nil)
	for name, line := range map[string]string{
		"not JSON":              `{"t":`,
		"two values":            `{"t":"alive"} {"t":"alive"}`,
		"unknown line":          `{"t":"do"}`,
		"unknown member":        `{"t":"live","terminal":"trm_B"}`,
		"no event":              `{"t":"event"}`,
		"no such kind":          event(`{"kind":"start"}`),
		"unknown event member":  event(`{"kind":"state","status":"idle","html":"<b>"}`),
		"a number of its own":   event(`{"kind":"state","status":"idle","seq":9}`),
		"another kind's member": event(`{"kind":"state","status":"idle","text":"x"}`),
		"bad id":                event(`{"kind":"message","id":"a b","role":"user","text":"x","done":true}`),
		"long id":               event(`{"kind":"message","id":"` + strings.Repeat("a", 129) + `","role":"user","text":"x","done":true}`),
		"bad agent":             event(`{"kind":"message","id":"a","role":"user","text":"x","done":true,"agent":"<b>"}`),
		"no text":               event(`{"kind":"message","id":"a","role":"user","done":true}`),
		"text not a text":       event(`{"kind":"message","id":"a","role":"user","text":{"a":1},"done":true}`),
		"bad role":              event(`{"kind":"message","id":"a","role":"system","text":"x","done":true}`),
		"bad state":             event(`{"kind":"tool","id":"t","name":"Bash","state":"allowed"}`),
		"long delta":            event(`{"kind":"delta","id":"a","text":"` + strings.Repeat("a", maxText+1) + `"}`),
		"delta to a tool":       event(`{"kind":"delta","id":"tool","text":"x"}`),
		"result of a message":   event(`{"kind":"result","id":"msg","state":"done","text":"x"}`),
		"live twice":            live,
		"not UTF-8":             event("{\"kind\":\"tool\",\"id\":\"t\",\"name\":\"B\",\"state\":\"running\",\"input\":{\"a\":\"\xff\"}}"),
		"long name":             event(`{"kind":"tool","id":"t","name":"` + strings.Repeat("a", maxName+1) + `","state":"running"}`),
		"long model":            event(`{"kind":"state","status":"idle","model":"` + strings.Repeat("a", maxName+1) + `"}`),
		"a time before any":     event(`{"kind":"message","id":"a","at":-1,"role":"user","text":"x","done":true}`),
		"long mode":             event(`{"kind":"state","status":"idle","mode":"` + strings.Repeat("a", maxName+1) + `"}`),
		"mode not a text":       event(`{"kind":"state","status":"idle","mode":["plan"]}`),
		"context without max":   event(`{"kind":"state","status":"idle","context":{"used":1}}`),
		"context without used":  event(`{"kind":"state","status":"idle","context":{"max":1}}`),
		"context of no window":  event(`{"kind":"state","status":"idle","context":{"used":0,"max":0}}`),
		"context below none":    event(`{"kind":"state","status":"idle","context":{"used":-1,"max":10}}`),
		"context past counting": event(`{"kind":"state","status":"idle","context":{"used":1,"max":9007199254740993}}`),
		"context in parts":      event(`{"kind":"state","status":"idle","context":{"used":1.5,"max":10}}`),
		"context member":        event(`{"kind":"state","status":"idle","context":{"used":1,"max":10,"percent":0}}`),
		"commands in a state":   event(`{"kind":"state","status":"idle","commands":[]}`),
		"no commands":           event(`{"kind":"commands"}`),
		"null commands":         event(`{"kind":"commands","commands":null}`),
		"commands not a list":   event(`{"kind":"commands","commands":{"name":"a","description":""}}`),
		"too many commands":     event(`{"kind":"commands","commands":[` + strings.Repeat(`{"name":"a","description":""},`, maxCommands) + `{"name":"a","description":""}]}`),
		"command without name":  event(`{"kind":"commands","commands":[{"name":"","description":"x"}]}`),
		"command, no about":     event(`{"kind":"commands","commands":[{"name":"a"}]}`),
		"long command name":     event(`{"kind":"commands","commands":[{"name":"` + strings.Repeat("a", maxName+1) + `","description":""}]}`),
		"long description":      event(`{"kind":"commands","commands":[{"name":"a","description":"` + strings.Repeat("a", maxAbout+1) + `"}]}`),
		"command member":        event(`{"kind":"commands","commands":[{"name":"a","description":"","source":"user"}]}`),
		"a state's member":      event(`{"kind":"commands","commands":[],"status":"idle"}`),
		"choices without modes": event(`{"kind":"choices","models":[]}`),
		"choices, no models":    event(`{"kind":"choices","modes":[]}`),
		"too many models":       event(`{"kind":"choices","modes":[],"models":[` + strings.Repeat(`{"name":"a","label":"a"},`, maxChoices) + `{"name":"a","label":"a"}]}`),
		"too many modes":        event(`{"kind":"choices","models":[],"modes":[` + strings.Repeat(`{"name":"a","label":"a"},`, maxChoices) + `{"name":"a","label":"a"}]}`),
		"choice without label":  event(`{"kind":"choices","models":[{"name":"opus"}],"modes":[]}`),
		"choice of no name":     event(`{"kind":"choices","models":[],"modes":[{"name":"","label":"x"}]}`),
		"long label":            event(`{"kind":"choices","models":[{"name":"a","label":"` + strings.Repeat("a", maxName+1) + `"}],"modes":[]}`),
		"choice member":         event(`{"kind":"choices","models":[{"name":"a","label":"a","set":true}],"modes":[]}`),
		"a list past a line":    event(`{"kind":"commands","commands":[` + strings.Repeat(`{"name":"a","description":"`+strings.Repeat("\u2028", maxAbout/3)+`"},`, 700) + `{"name":"a","description":""}]}`),
	} {
		c := r.link(begin, event(`{"kind":"tool","id":"tool","name":"Bash","state":"running"}`), msg("msg", "x", false), live)
		r.linked()
		p := r.page(termA, "", 0)
		p.until("ready")
		c.say(line, msg("after", "AFTER", true))
		c.ended(t)
		if got := p.next(); got["kind"] != "start" || got["session"] != nil {
			t.Errorf("%s: the page was sent %v", name, got)
		}
		p.sub.Close()
	}
	// Before a begin there is no account to add to.
	for _, line := range []string{msg("a", "x", true), live, `{"t":"begin"}`,
		`{"t":"begin","session":{"agent":"x y","version":"","id":"a","cwd":"/"}}`,
		strings.Replace(begin, "/w", "/"+strings.Repeat("w", maxField), 1)} {
		r.link(line).ended(t)
	}
}

// A line without an end is not gathered for ever.
func TestLineTooLongEndsTheLink(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, live)
	go func() { _, _ = c.Write(bytes.Repeat([]byte("a"), MaxLine+1)) }()
	c.ended(t)
}

// What is too long to keep is cut and says so, and a session keeps no more than its bound.
func TestBounds(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, live)
	r.linked()
	p := r.page(termA, "", 0)
	p.until("ready")
	c.say(msg("long", strings.Repeat("é", maxText), true))
	if m := p.next(); m["cut"] != true || len(m["text"].(string)) != maxText {
		t.Fatalf("cut %v at %d", m["cut"], len(m["text"].(string)))
	}
	c.say(event(`{"kind":"tool","id":"t","name":"Write","input":"` + strings.Repeat("a", maxInput) + `","state":"running"}`))
	if m := p.next(); m["cut"] != true || m["input"] != nil {
		t.Fatalf("a long input: cut %v", m["cut"])
	}
	patch := func(n int) string {
		return `"patch":[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1,"lines":["` + strings.Repeat("a", n) + `"]}]`
	}
	c.say(event(`{"kind":"result","id":"t","state":"done","text":"`+strings.Repeat("b", maxResult+1)+`",`+patch(10)+`}`),
		event(`{"kind":"result","id":"t","state":"done","text":"b",`+patch(maxPatch)+`}`))
	if m := p.next(); m["cut"] != true || len(m["text"].(string)) != maxResult || m["patch"] == nil {
		t.Fatalf("a long result: cut %v at %d", m["cut"], len(m["text"].(string)))
	}
	if m := p.next(); m["cut"] != true || m["patch"] != nil {
		t.Fatalf("a long patch: cut %v", m["cut"])
	}
	// A message that grows past its bound is sent once more, cut, and then no more of it.
	c.say(msg("grows", strings.Repeat("a", maxText-1), false), event(`{"kind":"delta","id":"grows","text":"bcd"}`),
		event(`{"kind":"delta","id":"grows","text":"efg"}`), event(`{"kind":"state","status":"idle"}`))
	if got := p.until("state"); len(got) != 3 || got[1]["cut"] != true || !strings.HasSuffix(got[1]["text"].(string), "ab") {
		t.Fatalf("a message that outgrew its bound: %d events", len(got))
	}
	for i := 0; i < 100; i++ {
		c.say(msg(fmt.Sprint("m", i), strings.Repeat("a", maxText), true))
		p.until("message")
	}
	all, size := r.whole(), 0
	for _, m := range all {
		s, _ := m["text"].(string)
		size += len(s)
	}
	if size > maxSession || all[0]["cut"] != true || all[len(all)-3]["id"] != "m99" {
		t.Fatalf("a session of %d bytes kept, cut %v, last %v", size, all[0]["cut"], all[len(all)-3]["id"])
	}
	for i := 0; i < maxItems+10; i++ {
		c.say(msg(fmt.Sprint("n", i), "", true))
		p.until("message")
	}
	if all := r.whole(); len(all) != 1+maxItems+2 || all[1]["id"] != "n10" {
		t.Fatalf("%d lines of a session of many items, from %v", len(all), all[1]["id"])
	}
}

// What a session has is held whole, the last word counting, and a page that opens or comes back
// is told it; each list may be as long as its bound and no longer (TestMalformedEndsTheLink).
func TestCommandsAndChoices(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, event(`{"kind":"commands","commands":[{"name":"old","description":""}]}`), live)
	r.linked()
	p := r.page(termA, "", 0)
	if got := p.until("ready"); len(got) != 3 || got[1]["kind"] != "commands" {
		t.Fatalf("the history: %v", got)
	}
	most := strings.Repeat(`{"name":"c","description":"d"},`, maxCommands-1) + `{"name":"` + strings.Repeat("n", maxName) + `","description":"` + strings.Repeat("d", maxAbout) + `"}`
	choices := `{"kind":"choices","models":[` + strings.Repeat(`{"name":"opus","label":"Opus"},`, maxChoices-1) + `{"name":"sonnet","label":"` + strings.Repeat("l", maxName) + `"}],"modes":[]}`
	c.say(event(`{"kind":"commands","commands":[`+most+`]}`), event(choices),
		event(`{"kind":"state","status":"idle","model":"claude-opus-5-5","mode":"plan","context":{"used":76000,"max":200000}}`))
	got := p.until("state")
	if n := len(got[0]["commands"].([]any)); got[0]["kind"] != "commands" || n != maxCommands {
		t.Fatalf("%v with %d commands", got[0]["kind"], n)
	}
	if got[1]["kind"] != "choices" || len(got[1]["models"].([]any)) != maxChoices || got[1]["modes"] == nil || len(got[1]["modes"].([]any)) != 0 {
		t.Fatalf("choices: %v", got[1]["kind"])
	}
	if ctx := got[2]["context"].(map[string]any); got[2]["mode"] != "plan" || ctx["used"] != float64(76000) || ctx["max"] != float64(200000) {
		t.Fatalf("state: %v", got[2])
	}
	// A request may hold more than the window says, as a compaction is on its way.
	c.say(event(`{"kind":"state","status":"idle","context":{"used":300000,"max":200000}}`))
	if m := p.next(); m["context"].(map[string]any)["used"] != float64(300000) {
		t.Fatalf("used above max: %v", m)
	}
	c.say(event(`{"kind":"state","status":"idle","model":"claude-opus-5-5","mode":"plan","context":{"used":76000,"max":200000}}`))
	p.next()
	// An empty list says there are none, and replaces what came before.
	c.say(event(`{"kind":"commands","commands":[]}`))
	if m := p.next(); m["kind"] != "commands" || m["commands"] == nil || len(m["commands"].([]any)) != 0 {
		t.Fatalf("no commands: %v", m)
	}
	all := r.whole()
	var kinds []string
	for _, m := range all {
		kinds = append(kinds, m["kind"].(string))
	}
	if strings.Join(kinds, " ") != "start commands choices state ready" || len(all[1]["commands"].([]any)) != 0 || all[3]["mode"] != "plan" {
		t.Fatalf("a late page: %v", kinds)
	}
	epoch := all[0]["epoch"].(string)
	seq := uint64(all[1]["seq"].(float64))
	if back := r.page(termA, epoch, seq).until("ready"); len(back) != 2 || back[0]["resumed"] != true {
		t.Fatalf("a page that has it all: %v", back)
	}
}

// A page that takes nothing is let go, and neither the link nor another page waits for it.
func TestSlowPageIsLetGo(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, live)
	r.linked()
	slow, quick := r.page(termA, "", 0), r.page(termA, "", 0)
	quick.until("ready")
	for i := 0; i < 2*maxBehind/maxText; i++ {
		c.say(msg("m", strings.Repeat("a", maxText), true))
		quick.until("message")
	}
	if _, err := slow.sub.Next(); err != ErrBehind {
		t.Fatalf("the slow page: %v", err)
	}
}

// The directory keeps other users out; were it opened up, the kernel's word on who connected
// does.
func TestOtherUserIsRefused(t *testing.T) {
	r := newRig(t, nil)
	di, err1 := os.Stat(filepath.Dir(r.sock))
	si, err2 := os.Stat(r.sock)
	if err1 != nil || err2 != nil || di.Mode().Perm() != 0o700 || si.Mode().Perm() != 0o600 {
		t.Fatalf("the directory %v, the socket %v (%v, %v)", di, si, err1, err2)
	}
	stranger := os.Getuid() + 1
	r = newRig(t, func(c *Config) { c.uid = &stranger })
	c := r.dial()
	c.say(`{"t":"hello","v":1}`)
	c.ended(t)
}

// A directory others may enter is not served in.
func TestOpenDirectoryIsRefused(t *testing.T) {
	dir := shortDir(t)
	if err := os.Chmod(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	ctx, cancel := context.WithTimeout(context.Background(), time.Second)
	defer cancel()
	if err := Serve(ctx, Config{Hub: NewHub(func() bool { return true }), Socket: filepath.Join(dir, "agent.sock")}); err == nil {
		t.Fatal("served in a directory open to others")
	}
}

func TestRefusals(t *testing.T) {
	r := newRig(t, nil)
	r.fail(ErrNoTerminal)
	if got := r.dial().hears(); got != `{"t":"no","code":"no_terminal"}` {
		t.Fatalf("a process in no terminal: %q", got)
	}
	r.fail(io.ErrUnexpectedEOF)
	if got := r.dial().hears(); got != `{"t":"no","code":"busy"}` {
		t.Fatalf("a holder that does not answer: %q", got)
	}
	r.fail(nil)
	c := r.dial()
	c.say(`{"t":"hello","v":2}`)
	if got := c.hears(); got != `{"t":"no","code":"version"}` {
		t.Fatalf("another version: %q", got)
	}
	_ = c.Close()
	// The refused connections may take a moment to be gone.
	r.until("the most links", func() bool {
		c := r.dial()
		c.say(`{"t":"hello","v":1}`)
		return c.hears() == `{"t":"no","code":"busy"}`
	})
}

// The helper has a session of its own, so the terminal is that of the process that started it;
// one further up counts for nothing.
func TestTerminalIsTheParents(t *testing.T) {
	above, _, _ := status(os.Getppid())
	for pid, want := range map[int]string{os.Getppid(): `{"t":"linked"}`, above: `{"t":"no","code":"no_terminal"}`} {
		r := newRig(t, func(cfg *Config) {
			cfg.Terminal = func(_ context.Context, p int) (string, error) {
				if p == pid {
					return termA, nil
				}
				return "", ErrNoTerminal
			}
		})
		c := r.dial()
		c.say(`{"t":"hello","v":1}`)
		if got := c.hears(); got != want {
			t.Errorf("the terminal of process %d: %q, not %q", pid, got, want)
		}
	}
}

// Planted: a program in another terminal connects, hands the socket on and ends, and its number
// is given to a process of this terminal before the question is answered; or the number of its
// parent is. None is taken for this terminal's.
func TestNumberGivenToAnother(t *testing.T) {
	const helper, agent = 1, 2
	type proc struct {
		parent int
		start  uint64
	}
	const no, busy, linked = `{"t":"no","code":"no_terminal"}`, `{"t":"no","code":"busy"}`, `{"t":"linked"}`
	for name, tc := range map[string]struct {
		// Whether the kernel can keep the process in hand, and whether it had ended by then.
		holds, ended bool
		first        map[int]proc // until the holder has been asked
		then         map[int]proc // after, where it differs
		dies         bool         // while the holder is asked
		want         string
	}{
		"nothing happens":                           {holds: true, want: linked},
		"nothing happens, an older kernel":          {want: linked},
		"it ended before":                           {holds: true, ended: true, want: no},
		"it ends while the holder is asked":         {holds: true, dies: true, want: no},
		"its number is newer than its connection":   {first: map[int]proc{helper: {agent, 101}}, want: busy},
		"its number is as new as its connection":    {first: map[int]proc{helper: {agent, 100}}, want: busy},
		"its number cannot be looked up":            {first: map[int]proc{helper: {}}, want: no},
		"its number changes hands meanwhile":        {then: map[int]proc{helper: {agent, 101}}, want: no},
		"its number is free afterwards":             {then: map[int]proc{helper: {}}, want: no},
		"its parent's number changes hands":         {holds: true, then: map[int]proc{agent: {9, 101}}, want: no},
		"its parent's number is free afterwards":    {holds: true, then: map[int]proc{agent: {}}, want: no},
		"its parent ended and another took it over": {holds: true, then: map[int]proc{helper: {9, 50}}, want: no},
	} {
		t.Run(name, func(t *testing.T) {
			var alive, asked atomic.Bool
			real := os.Getpid()
			// One connection at a time, each from the beginning: the first is newRig's own.
			var one sync.Mutex
			r := newRig(t, func(cfg *Config) {
				cfg.Terminal = func(_ context.Context, pid int) (string, error) {
					asked.Store(true)
					alive.Store(!tc.dies)
					if pid != agent {
						return "", ErrNoTerminal
					}
					return termA, nil
				}
				k := &kernel{now: func() uint64 { return 100 }}
				k.hold = func(*net.UnixConn) (func() bool, func(), error) {
					if tc.ended {
						return nil, nil, net.ErrClosed
					}
					one.Lock()
					asked.Store(false)
					alive.Store(true)
					if tc.holds {
						return alive.Load, one.Unlock, nil
					}
					return nil, one.Unlock, nil
				}
				k.status = func(pid int) (int, uint64, bool) {
					if pid == real {
						pid = helper
					}
					p, ok := map[int]proc{helper: {agent, 50}, agent: {9, 40}}[pid]
					if q, is := tc.first[pid]; is && !asked.Load() {
						p = q
					}
					if q, is := tc.then[pid]; is && asked.Load() {
						p = q
					}
					return p.parent, p.start, ok && p != proc{}
				}
				cfg.kernel = k
			})
			c := r.dial()
			c.say(`{"t":"hello","v":1}`)
			if got := c.hears(); got != tc.want {
				t.Fatalf("%q, not %q", got, tc.want)
			}
		})
	}
}

// Planted: the helper ends, or its agent does, once it is linked, and the socket lives on in
// other hands. The link ends, and what comes over it then is not taken.
func TestLinkEndsWithItsProcess(t *testing.T) {
	for _, quiet := range []bool{false, true} {
		for _, who := range []string{"helper", "agent", "held"} {
			t.Run(fmt.Sprintf("%s, quiet %v", who, quiet), func(t *testing.T) {
				t.Parallel()
				var gone atomic.Bool
				self := os.Getpid()
				r := newRig(t, func(cfg *Config) {
					cfg.kernel = &kernel{now: now,
						hold: func(*net.UnixConn) (func() bool, func(), error) {
							return func() bool { return who != "held" || !gone.Load() }, func() {}, nil
						},
						status: func(pid int) (int, uint64, bool) {
							p, s, ok := status(pid)
							if gone.Load() && (who == "helper" && pid == self || who == "agent" && pid != self) {
								s++ // another process by now
							}
							return p, s, ok
						}}
				})
				c := r.link(begin, once("mine"), live)
				r.linked()
				p := r.page(termA, "", 0)
				p.until("ready")
				gone.Store(true)
				if !quiet {
					c.say(once("IMPOSTOR"))
				}
				if m := p.next(); m["kind"] != "start" || m["session"] != nil {
					t.Fatalf("the page was sent %v", m)
				}
				c.ended(t)
			})
		}
	}
}

// What is cut off a text is not kept in memory behind what is left of it.
func TestCutTextIsACopy(t *testing.T) {
	long := strings.Repeat("x", 1000)
	got, cut := cutText(long, 10)
	if !cut || got != long[:10] || unsafe.StringData(got) == unsafe.StringData(long) {
		t.Fatalf("%q, %v, sharing the memory of the whole", got, cut)
	}
}

// A patch of no known form costs its event the patch: the item and the link stay.
func TestMalformedPatchIsDropped(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, live)
	hunk := func(lines string) string {
		return `[{"oldStart":1,"oldLines":1,"newStart":1,"newLines":1` + lines + `}]`
	}
	bad := []string{`{}`, `"x"`, `null`, `[]`, `[null]`, hunk(``), hunk(`,"lines":"x"`), hunk(`,"lines":[1]`), hunk(`,"lines":[],"more":1`), `[{"oldStart":"1","lines":[]}]`}
	for i, p := range append(bad, hunk(`,"lines":["+a"]`)) {
		c.say(event(fmt.Sprintf(`{"kind":"tool","id":"t%d","name":"B","state":"running"}`, i)),
			event(fmt.Sprintf(`{"kind":"result","id":"t%d","state":"done","text":"ok","patch":%s}`, i, p)))
	}
	r.until("the last result", func() bool { return len(r.whole()) == 2+2*len(bad)+2 })
	for _, e := range r.whole() {
		good := e["id"] == fmt.Sprint("t", len(bad))
		if e["kind"] == "result" && ((e["patch"] != nil) != good || (e["cut"] == true) == good) {
			t.Errorf("%v", e)
		}
	}
}

// A history still on its way is shown to no page.
func TestHistoryIsShownOnceWhole(t *testing.T) {
	r := newRig(t, nil)
	p := r.page(termA, "", 0)
	p.until("ready")
	r.link(begin, msg("a", "x", true), live)
	if m := p.next(); m["kind"] != "start" {
		t.Fatalf("sent before the history was whole: %v", m)
	}
}

// One that connects and says nothing does not keep its place.
func TestSilentConnectionIsEnded(t *testing.T) {
	r := newRig(t, nil)
	r.dial().ended(t)
}

// The kernel's own word on the process that connected: there while it runs, and gone once it
// has ended, though the connection is still open in another's hands.
func TestKernelHoldsTheProcess(t *testing.T) {
	sock := filepath.Join(shortDir(t), "s")
	if path := os.Getenv("LEM_TEST_DIAL"); path != "" {
		c, err := net.Dial("unix", path)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = c.Read(make([]byte, 1))
		return
	}
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	before := now()
	cmd := exec.Command(os.Args[0], "-test.run=^TestKernelHoldsTheProcess$")
	cmd.Env = append(os.Environ(), "LEM_TEST_DIAL="+sock)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	end := func() { _ = cmd.Process.Kill(); _ = cmd.Wait() }
	defer end()
	nc, err := ln.Accept()
	if err != nil {
		t.Fatal(err)
	}
	defer nc.Close()
	c := nc.(*net.UnixConn)
	if _, pid, err := peer(c); err != nil || pid != cmd.Process.Pid {
		t.Fatalf("the peer is %d, %v, not %d", pid, err, cmd.Process.Pid)
	}
	parent, start, ok := status(cmd.Process.Pid)
	if !ok || parent != os.Getpid() || start < before || start > now() {
		t.Fatalf("status: parent %d, start %d between %d and %d, %v", parent, start, before, now(), ok)
	}
	alive, release, err := hold(c)
	if err != nil {
		t.Fatal(err)
	}
	defer release()
	if alive == nil {
		t.Skip("this kernel cannot keep a peer in hand")
	}
	if !alive() {
		t.Fatal("it runs, and is said to have ended")
	}
	end()
	if alive() {
		t.Fatal("it ended, and is said to run")
	}
	if late, release, err := hold(c); err == nil {
		defer release()
		if late == nil || late() {
			t.Fatal("asked only after it ended, it is said to run")
		}
	}
}

// Planted: a command an agent runs asks for a link as the agent's plugin does. It is refused
// while the plugin has its own, and what it says is not read; once that one has ended, or its
// helper was stopped and says nothing, another may link.
func TestOneLinkAnAgent(t *testing.T) {
	r := newRig(t, func(c *Config) { c.apart, c.silence = false, 400*time.Millisecond })
	again := func() (*conn, string) {
		c := r.dial()
		c.say(`{"t":"hello","v":1}`)
		return c, c.hears()
	}
	first := r.link(begin, once("mine"), live)
	r.linked()
	for i := 0; i < 5; i++ {
		c, got := again()
		if got != `{"t":"no","code":"busy"}` {
			t.Fatalf("a second link: %q", got)
		}
		c.say(begin, once("IMPOSTOR"), live)
		first.say(`{"t":"alive"}`)
		time.Sleep(150 * time.Millisecond)
	}
	if got := r.whole(); got[1]["text"] != "mine" {
		t.Fatalf("shown: %v", got)
	}
	// Open, and silent.
	var second *conn
	r.until("a link after a silent one", func() bool {
		c, got := again()
		second = c
		return got == `{"t":"linked"}`
	})
	_ = second.Close()
	r.until("a link after one that ended", func() bool { _, got := again(); return got == `{"t":"linked"}` })
}

// Planted: a program the agent started, in its own terminal, has a child ask for a link, whose
// parent is then that program and not the agent.
func TestNoLinkBelowAnAgent(t *testing.T) {
	type proc struct {
		parent int
		start  uint64
	}
	ps := map[int]proc{1: {0, 1}, 5: {1, 5}, 10: {5, 10}, 20: {10, 20}, 30: {20, 30}, 40: {5, 40}}
	s := &server{linked: map[process]struct{}{}, cfg: Config{kernel: &kernel{status: func(pid int) (int, uint64, bool) {
		p, ok := ps[pid]
		return p.parent, p.start, ok
	}}}}
	agent := process{10, 10}
	if !s.take(agent) {
		t.Fatal("the agent itself")
	}
	for _, p := range []process{agent, {20, 20}, {30, 30}} {
		if s.take(p) {
			t.Errorf("a link for %d, which runs below the agent", p.pid)
		}
	}
	if !s.take(process{40, 40}) {
		t.Error("refused another agent of the same shell")
	}
	// Its number given to another, the agent is nobody's parent.
	ps[10] = proc{5, 99}
	if !s.take(process{30, 30}) {
		t.Error("refused for a process that is gone")
	}
}

// The plugin of an agent whose place another took is refused, and has it once the other ends.
func TestRefusedHelperTriesAgain(t *testing.T) {
	r := newRig(t, func(c *Config) { c.apart = false })
	first := r.link(begin, live)
	_, out, _ := runLink(t, r.sock, 0)
	for end, waits := time.After(200*time.Millisecond), true; waits; {
		select {
		case got := <-out.all:
			if got != `{"t":"alive"}` {
				t.Fatalf("told %q beside another's link", got)
			}
		case <-end:
			waits = false
		}
	}
	_ = first.Close()
	out.want(t, `{"t":"linked","n":`)
}

func once(text string) string { return msg("m", text, true) }

// Switched off, no one links and what there is ends, with nothing more taken or passed on.
func TestSwitchedOff(t *testing.T) {
	r := newRig(t, nil)
	c := r.link(begin, msg("a", "x", true), live)
	r.linked()
	p := r.page(termA, "", 0)
	r.on.Store(false)
	c.say(msg("b", "SECRET", true))
	if l, err := p.sub.Next(); err != ErrOff {
		t.Fatalf("passed on while off: %q, %v", l, err)
	}
	c.ended(t)
	// With nothing said, the link and the page still end.
	r.on.Store(true)
	c = r.link(begin, live)
	r.linked()
	p = r.page(termA, "", 0)
	p.until("ready")
	none := r.page(termB, "", 0)
	none.until("ready")
	r.on.Store(false)
	if _, err := p.sub.Next(); err != ErrOff && err != nil {
		t.Fatalf("a quiet page: %v", err)
	}
	c.ended(t)
	// So does a page where no agent runs.
	if _, err := none.sub.Next(); err != ErrOff {
		t.Fatalf("a page with no agent: %v", err)
	}
	if got := r.dial().hears(); got != `{"t":"no","code":"off"}` {
		t.Fatalf("a link while off: %q", got)
	}
	// An agent outside Lem's terminals is told so while off too, which ends its helper for good;
	// one inside is told off, and tries again.
	r.fail(ErrNoTerminal)
	if got := r.dial().hears(); got != `{"t":"no","code":"no_terminal"}` {
		t.Fatalf("a process in no terminal while off: %q", got)
	}
}

// What comes while the switch is off is not even taken in: not for the moment until links end.
func TestNothingIsTakenWhileOff(t *testing.T) {
	a, b := net.Pipe()
	defer a.Close()
	defer b.Close()
	h := NewHub(func() bool { return false })
	s := &server{cfg: Config{Hub: h}}
	go func() { _, _ = io.WriteString(b, begin+"\n"); _ = b.Close() }()
	if err := s.read(a, bufio.NewScanner(a), termA, 1, func() bool { return true }); err != ErrOff {
		t.Fatalf("read while off: %v", err)
	}
}

// told is what the helper tells the plugin.
type told struct{ all chan string }

func (l told) Write(p []byte) (int, error) {
	l.all <- strings.TrimSpace(string(p))
	return len(p), nil
}

func (l told) want(t *testing.T, s string) {
	t.Helper()
	for end := time.After(10 * time.Second); ; {
		select {
		case got := <-l.all:
			if got == `{"t":"alive"}` {
				continue
			}
			if !strings.HasPrefix(got, s) {
				t.Fatalf("the plugin was told %q, not %q", got, s)
			}
			return
		case <-end:
			t.Fatalf("the plugin was never told %q", s)
		}
	}
}

func runLink(t *testing.T, sock string, waiting int) (in *io.PipeWriter, out told, done chan struct{}) {
	r, w := io.Pipe()
	out, done = told{make(chan string, 1024)}, make(chan struct{})
	go func() {
		defer close(done)
		Link{Socket: sock, Min: 5 * time.Millisecond, Max: 20 * time.Millisecond, Alive: 100 * time.Millisecond, Waiting: waiting}.Run(context.Background(), r, out)
	}()
	t.Cleanup(func() {
		_ = w.Close()
		select {
		case <-done:
		case <-time.After(10 * time.Second):
			t.Error("the helper outlived its plugin")
		}
	})
	return w, out, done
}

func beginN(n int) string {
	return strings.Replace(begin, `"begin",`, fmt.Sprintf(`"begin","n":%d,`, n), 1)
}

// The helper carries the plugin's lines, drops those of an earlier link, and links again after
// the engine ended one.
func TestLinkCarriesAndRelinks(t *testing.T) {
	r := newRig(t, func(c *Config) { c.silence = 500 * time.Millisecond })
	in, out, _ := runLink(t, r.sock, 0)
	out.want(t, `{"t":"linked","n":1}`)
	// Quiet for longer than the engine would bear, were it not told this end lives.
	time.Sleep(700 * time.Millisecond)
	say := func(s string) { _, _ = io.WriteString(in, s+"\n") }
	say(msg("stale", "STALE", true))
	say(beginN(1))
	say(msg("a", "x", true))
	say(live)
	r.until("the session", func() bool { g := r.whole(); return len(g) == 3 && g[1]["text"] == "x" })
	// A line the engine would end the link for is dropped here, and the link kept.
	say(strings.Repeat("a", MaxLine+10))
	say(msg("b", "y", true))
	r.until("the next", func() bool { return len(r.whole()) == 4 })
	say(`nonsense`)
	out.want(t, `{"t":"unlinked"}`)
	out.want(t, `{"t":"linked","n":2}`)
	// What was said for the link before counts for nothing, though it begins as a session does.
	p := r.page(termA, "", 0)
	p.until("ready")
	say(beginN(1))
	say(msg("c", "STALE", true))
	say(live)
	time.Sleep(100 * time.Millisecond)
	say(beginN(2))
	say(live)
	if got := p.until("ready"); len(got) != 2 || got[0]["session"] == nil {
		t.Fatalf("the page was sent %v", got)
	}
	r.until("the new one", func() bool { g := r.whole(); return len(g) == 2 && g[0]["session"] != nil })
}

// An engine that takes the link and then reads nothing: the plugin's lines are still taken as
// fast as they come, and the link is dropped once its bound waits.
func TestHungEngineNeverHoldsThePlugin(t *testing.T) {
	sock := filepath.Join(shortDir(t), "s")
	ln, err := net.Listen("unix", sock)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.Chmod(sock, 0o600); err != nil {
		t.Fatal(err)
	}
	hung := make(chan struct{})
	go func() {
		defer close(hung)
		var held []net.Conn
		for {
			c, err := ln.Accept()
			if err != nil {
				for _, c := range held {
					_ = c.Close()
				}
				return
			}
			held = append(held, c)
			_, _ = c.Write([]byte("{\"t\":\"linked\"}\n"))
		}
	}()
	t.Cleanup(func() { _ = ln.Close(); <-hung })
	in, out, _ := runLink(t, sock, 1<<20)
	out.want(t, `{"t":"linked","n":1}`)
	wrote := make(chan struct{})
	go func() {
		defer close(wrote)
		_, _ = io.WriteString(in, beginN(1)+"\n")
		line := msg("a", strings.Repeat("a", 60<<10), true) + "\n"
		for i := 0; i < 200; i++ {
			_, _ = io.WriteString(in, line)
		}
	}()
	select {
	case <-wrote:
	case <-time.After(10 * time.Second):
		t.Fatal("the plugin waits for the engine")
	}
	out.want(t, `{"t":"unlinked"}`)
	out.want(t, `{"t":"linked","n":2}`)
}

// Where no link can ever be, the helper ends.
func TestLinkEndsWhereItCannotWork(t *testing.T) {
	r := newRig(t, nil)
	r.fail(ErrNoTerminal)
	_, _, done := runLink(t, r.sock, 0)
	select {
	case <-done:
	case <-time.After(10 * time.Second):
		t.Fatal("the helper goes on in no terminal")
	}
}
