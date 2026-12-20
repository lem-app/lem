// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agent

import (
	"encoding/json"
	"fmt"
	"io"
	"net"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

// A session of a plugin that takes actions, its conversation numbered 7.
const beginCan = `{"t":"begin","conv":7,"can":["send","interrupt","queue","fly"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`

func (r *rig) acting() (c *conn, p *page, epoch string) {
	r.t.Helper()
	c = r.link(beginCan, live)
	r.linked()
	p = r.page(termA, "", 0)
	return c, p, p.until("ready")[0]["epoch"].(string)
}

func sendAs(id, epoch, text string) string {
	b, _ := json.Marshal(map[string]string{"do": "send", "id": id, "epoch": epoch, "text": text})
	return string(b)
}

func (p *page) do(line string) {
	p.t.Helper()
	if err := p.sub.Do([]byte(line)); err != nil {
		p.t.Fatalf("%.200s: %v", line, err)
	}
}

func (p *page) answered(re string, ok bool, code string) {
	p.t.Helper()
	m := p.next()
	if got, _ := m["code"].(string); m["kind"] != "outcome" || m["re"] != re || m["ok"] != ok || got != code {
		p.t.Fatalf("not the outcome %s %v %q: %v", re, ok, code, m)
	}
}

// An action reaches the plugin as the page wrote it, once, and its one outcome the page that
// asked. The page is told only what the engine knows of what the session takes.
func TestActionAndItsOutcome(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	if can := fmt.Sprint(r.whole()[0]["can"]); can != "[send queue interrupt]" {
		t.Fatalf("can: %s", can)
	}
	other := r.page(termA, "", 0)
	other.until("ready")
	p.do(sendAs("p1", epoch, "two  spaces\n\tand <b>&amp; é中"))
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"send","id":"p1","text":"two  spaces\n\tand <b>&amp; é中"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	p.do(`{"do":"interrupt","id":"p2","epoch":"` + epoch + `"}`)
	if got, want := c.hears(), `{"t":"do","conv":7,"do":{"do":"interrupt","id":"p2"}}`; got != want {
		t.Fatalf("the plugin was told %s", got)
	}
	c.say(`{"t":"outcome","re":"p2","ok":false,"code":"gone"}`, `{"t":"outcome","re":"p1","ok":true}`,
		`{"t":"outcome","re":"p1","ok":false,"code":"failed"}`, `{"t":"outcome","re":"never","ok":true}`, once("after"))
	p.answered("p2", false, "gone")
	p.answered("p1", true, "")
	for _, p := range []*page{p, other} {
		if m := p.next(); m["text"] != "after" {
			t.Fatalf("the page was sent %v", m)
		}
	}
}

// Planted: an action's line comes again, while it waits, when it was done, and from a page that
// was loaded anew. The plugin is told it once.
func TestActionIsTakenOnce(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	line := sendAs("p1", epoch, "x")
	p.do(line)
	again := r.page(termA, "", 0)
	if p.sub.Do([]byte(line)) != ErrAction || again.sub.Do([]byte(line)) != ErrAction {
		t.Fatal("taken again while it waits")
	}
	c.hears()
	c.say(`{"t":"outcome","re":"p1","ok":true}`)
	p.answered("p1", true, "")
	if p.sub.Do([]byte(line)) != ErrAction || again.sub.Do([]byte(line)) != ErrAction {
		t.Fatal("taken again once it was done")
	}
	p.do(sendAs("p2", epoch, "next"))
	if got := c.hears(); !strings.Contains(got, `"p2"`) {
		t.Fatalf("the plugin was told %s", got)
	}
}

func TestActionsRefused(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	for _, line := range []string{
		``, `x`, `[]`, `{}`, `{"do":"send"}`, `{"do":"send","id":""}`, `{"do":"send","id":7}`, `{"do":"send","id":"a b"}`,
		`{"do":"send","id":"` + strings.Repeat("a", 65) + `"}`, `{"do":"send","id":"p","id":"p"}`, sendAs("p", epoch, "x") + `{}`, "{\"id\":\"p\",\"do\":\"\xff\"}",
	} {
		if err := p.sub.Do([]byte(line)); err != ErrAction {
			t.Errorf("%q: %v", line, err)
		}
	}
	full := `"epoch":"` + epoch + `"}`
	for i, tc := range []struct{ rest, code string }{
		{`"text":"x",` + full, "invalid"},
		{`"do":7,"text":"x",` + full, "invalid"},
		{`"do":"fly",` + full, "unsupported"},
		{`"do":"decide","x":1}`, "unsupported"},
		{`"do":"send",` + full, "invalid"},
		{`"do":"send","text":null,` + full, "invalid"},
		{`"do":"send","text":" \n\u0007 ",` + full, "invalid"},
		{`"do":"send","text":"x","files":["/etc/passwd"],` + full, "unsupported"},
		{`"do":"send","text":"x"}`, "invalid"},
		{`"do":"send","text":"x","epoch":null}`, "invalid"},
		{`"do":"interrupt","text":"x",` + full, "invalid"},
		{`"do":"send","text":"x","epoch":"0000000000000000"}`, "gone"},
		{`"do":"send","text":"x","epoch":""}`, "gone"},
	} {
		id := fmt.Sprintf("r%d", i)
		p.do(`{"id":"` + id + `",` + tc.rest)
		p.answered(id, false, tc.code)
	}
	// None of it reached the plugin.
	p.do(sendAs("last", epoch, "x"))
	if got := c.hears(); !strings.Contains(got, `"last"`) {
		t.Fatalf("the plugin was told %s", got)
	}
	// A plugin of before takes none, and no page is told that it does.
	old := r.link(begin, live)
	start := p.until("ready")[0]
	if can := fmt.Sprint(start["can"]); can != "[]" {
		t.Fatalf("can: %s", can)
	}
	p.do(sendAs("old", start["epoch"].(string), "x"))
	p.answered("old", false, "unsupported")
	_ = old.Close()
}

// What would control a terminal never leaves the engine; what a keyboard writes does.
func TestControlCharactersAreLeftOut(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	p.do(sendAs("p", epoch, "\x1b[31mred\x07\x00\x7f\u009b1m\tz\r\nx\ry\n"))
	var m message
	if err := json.Unmarshal([]byte(c.hears()), &m); err != nil || m.Do.Text != "[31mred1m\tz\nx\ny\n" {
		t.Fatalf("%q, %v", m.Do.Text, err)
	}
}

// Planted: another agent takes the terminal between the page showing one and its user pressing.
// Neither is told anything, and one cannot answer for the other.
func TestActionGoesToTheSessionShown(t *testing.T) {
	r := newRig(t, nil)
	one, p, epoch := r.acting()
	two := r.link(beginCan, live)
	now := p.until("ready")[0]["epoch"].(string)
	p.do(sendAs("p1", epoch, "SECRET"))
	p.answered("p1", false, "gone")
	p.do(sendAs("p2", now, "x"))
	if got := two.hears(); !strings.Contains(got, `"p2"`) {
		t.Fatalf("the second was told %s", got)
	}
	one.say(`{"t":"outcome","re":"p2","ok":true}`, once("seen"))
	r.until("the first's word", func() bool {
		r.hub.mu.Lock()
		defer r.hub.mu.Unlock()
		return r.hub.terms[termA].sessions[0].byID["m"] != nil
	})
	two.say(`{"t":"outcome","re":"p2","ok":false,"code":"stopped"}`)
	p.answered("p2", false, "stopped")
	if one.SetReadDeadline(time.Now().Add(50*time.Millisecond)) != nil {
		t.Fatal("no deadline")
	}
	if got := one.hears(); got != "" {
		t.Fatalf("the first was told %s", got)
	}
}

// A page that is sent a new start takes what it asked for as not known: no outcome follows.
func TestNoOutcomeAfterANewStart(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	p.do(sendAs("p1", epoch, "x"))
	c.hears()
	c.say(beginCan, live, `{"t":"outcome","re":"p1","ok":true}`, once("after"))
	p.until("ready")
	if m := p.next(); m["text"] != "after" {
		t.Fatalf("the page was sent %v", m)
	}
}

// Planted: a plugin that answers nothing, and one that takes nothing. What waits for either is
// bounded, and the hub is never held.
func TestActionsThatWaitAreBounded(t *testing.T) {
	r := newRig(t, nil)
	c, p, epoch := r.acting()
	for i := 0; i < maxWaits; i++ {
		p.do(sendAs(fmt.Sprint("p", i), epoch, "x"))
		c.hears()
	}
	p.do(sendAs("more", epoch, "x"))
	p.answered("more", false, "busy")

	big := strings.Repeat("x", 200<<10)
	q := r.page(termA, "", 0)
	q.until("ready")
	began := time.Now()
	for i := 0; i < maxWaits; i++ {
		q.do(sendAs(fmt.Sprint("q", i), epoch, big))
	}
	if d := time.Since(began); d > 3*time.Second {
		t.Fatalf("the hub was held for %v", d)
	}
	if m := q.next(); m["kind"] != "outcome" || m["code"] != "busy" {
		t.Fatalf("the page was sent %v", m)
	}
}

// Planted: the socket is in other hands by the time an action comes, or the switch has gone off,
// and no tick has seen it yet. It is not written.
func TestActionIsNotForAnotherProcess(t *testing.T) {
	for _, how := range []string{"gone", "off"} {
		t.Run(how, func(t *testing.T) {
			a, b := net.Pipe()
			defer b.Close()
			h := NewHub(func() bool { return how != "off" })
			s := &server{cfg: Config{Hub: h}}
			l := newLink()
			l.out <- []byte("SECRET\n")
			go s.act(a, l, func() bool { return how != "gone" }, make(chan struct{}))
			_ = b.SetReadDeadline(time.Now().Add(10 * time.Second))
			if got, err := io.ReadAll(b); len(got) > 0 || err != nil {
				t.Fatalf("written: %q, %v", got, err)
			}
		})
	}
}

// The helper passes on the engine's actions and nothing else it might say, and tells the plugin
// that it lives.
func TestHelperPassesActions(t *testing.T) {
	r := newRig(t, nil)
	in, out, _ := runLink(t, r.sock, 0)
	out.want(t, `{"t":"linked","n":1}`)
	_, _ = io.WriteString(in, strings.Replace(beginCan, `"begin",`, `"begin","n":1,`, 1)+"\n"+live+"\n")
	r.linked()
	p := r.page(termA, "", 0)
	epoch := p.until("ready")[0]["epoch"].(string)
	text := strings.Repeat("x", 200<<10)
	p.do(sendAs("p1", epoch, text))
	out.want(t, `{"t":"do","conv":7,"do":{"do":"send","id":"p1","text":"`+text+`"}}`)
	_, _ = io.WriteString(in, `{"t":"outcome","re":"p1","ok":true}`+"\n")
	p.answered("p1", true, "")
	for end := time.After(10 * time.Second); ; {
		select {
		case got := <-out.all:
			if got == `{"t":"alive"}` {
				return
			}
		case <-end:
			t.Fatal("the plugin is not told that its helper lives")
		}
	}
}

// Planted: a socket another user could have put there. The helper says nothing to it and takes
// nothing from it. From the user's own it passes on actions, and nothing else that is said there.
func TestHelperChecksTheSocket(t *testing.T) {
	for name, modes := range map[string][2]os.FileMode{
		"the user's own":   {0o700, 0o600},
		"an open socket":   {0o700, 0o666},
		"an open folder":   {0o755, 0o600},
		"a shared folder":  {0o770, 0o600},
		"a group's socket": {0o700, 0o660},
	} {
		t.Run(name, func(t *testing.T) {
			dir := filepath.Join(shortDir(t), "run")
			sock := filepath.Join(dir, "s")
			if err := os.Mkdir(dir, 0o700); err != nil {
				t.Fatal(err)
			}
			ln, err := net.Listen("unix", sock)
			if err != nil {
				t.Fatal(err)
			}
			defer ln.Close()
			if os.Chmod(sock, modes[1]) != nil || os.Chmod(dir, modes[0]) != nil {
				t.Fatal("chmod")
			}
			var said atomic.Int64
			calls := make(chan struct{}, 8)
			go func() {
				for {
					c, err := ln.Accept()
					if err != nil {
						return
					}
					_, _ = io.WriteString(c, "{\"t\":\"linked\"}\n{\"t\":\"linked\",\"n\":9}\n{\"t\":\"do\",\"x\":1}\nx\n{\"t\":\"do\",\"do\":{\"do\":\"send\",\"id\":\"x\",\"text\":\"SECRET\"}}\n")
					_ = c.SetReadDeadline(time.Now().Add(100 * time.Millisecond))
					n, _ := io.Copy(io.Discard, c)
					said.Add(n)
					_ = c.Close()
					select {
					case calls <- struct{}{}:
					default:
					}
				}
			}()
			_, out, _ := runLink(t, sock, 0)
			if modes == [2]os.FileMode{0o700, 0o600} {
				out.want(t, `{"t":"linked","n":1}`)
				out.want(t, `{"t":"do"`)
				return
			}
			<-calls
			<-calls
			if said.Load() != 0 {
				t.Error("the helper spoke to it")
			}
			for len(out.all) > 0 {
				if got := <-out.all; got != `{"t":"alive"}` {
					t.Errorf("the plugin was told %s", got)
				}
			}
		})
	}
}

// Another user's socket, or an engine that runs as another user.
func TestHelperChecksTheEnginesUser(t *testing.T) {
	r := newRig(t, nil)
	c, err := net.Dial("unix", r.sock)
	if err != nil {
		t.Fatal(err)
	}
	defer c.Close()
	me := os.Geteuid()
	says := func(uid int, err error) func(*net.UnixConn) (int, int, error) {
		return func(*net.UnixConn) (int, int, error) { return uid, 1, err }
	}
	if !ours(c.(*net.UnixConn), r.sock, me, peer) || ours(c.(*net.UnixConn), r.sock, me+1, says(me+1, nil)) ||
		ours(c.(*net.UnixConn), r.sock, me, says(me+1, nil)) || ours(c.(*net.UnixConn), r.sock, me, says(me, net.ErrClosed)) {
		t.Fatal("whose the engine is, is not looked at")
	}
	uid, _, err := peer(c.(*net.UnixConn))
	if err != nil || uid != me {
		t.Fatalf("the engine's user: %d, %v", uid, err)
	}
}
