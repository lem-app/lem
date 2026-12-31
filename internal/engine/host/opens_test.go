// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io/fs"
	"net"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var takesOpens sync.Map // *fakeResources → true

func (r *fakeResources) HasOpens() bool { _, ok := takesOpens.Load(r); return ok }

type fakeOpens struct {
	fakeSessions
	said chan string
}

func (f *fakeOpens) Answer(line []byte) error {
	if string(line) == "bad" {
		return resources.ErrOpenAnswer
	}
	f.said <- string(line)
	return nil
}

var lastOpens sync.Map // *fakeResources → *fakeOpens

func (r *fakeResources) OpenOpens(_ *protocol.ConnectionLease, ref protocol.Ref) (OpensRead, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "open"})
	r.mu.Unlock()
	f := &fakeOpens{fakeSessions{done: make(chan struct{})}, make(chan string, 8)}
	lastOpens.Store(r, f)
	return f, nil
}

// Set, this test program is the helper (TestMain), and its argument the address.
const openEnv = "LEM_TEST_OPEN"

// Set, it is a program that signs its user in and has the opener run as another program does, and its
// argument the file for what the browser came back with.
const signInEnv = "LEM_TEST_SIGN_IN"

func signIn(sock, out string) int {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 1
	}
	self, err := os.Executable()
	if err != nil {
		return 1
	}
	helper := exec.Command(self, fmt.Sprintf("https://id.example/authorize?redirect_uri=http%%3A%%2F%%2Flocalhost%%3A%d%%2Fcallback&state=MARKER", ln.Addr().(*net.TCPAddr).Port))
	helper.Env = append(slices.DeleteFunc(os.Environ(), func(e string) bool { return strings.HasPrefix(e, signInEnv) }), openEnv+"="+sock)
	if helper.Run() != nil {
		return 127
	}
	came := make(chan string, 1)
	srv := http.Server{Handler: http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		came <- r.RequestURI
		http.Redirect(w, r, "https://id.example/done", http.StatusFound)
	})}
	go func() { _ = srv.Serve(ln) }()
	select {
	case uri := <-came:
		if srv.Shutdown(context.Background()) != nil || os.WriteFile(out, []byte(uri), 0o600) != nil {
			return 1
		}
		return 0
	case <-time.After(30 * time.Second):
		return 2
	}
}

func openSYN(res string) string { return fmt.Sprintf(`{"type":"open","resource":%q,"v":1}`, res) }

// Planted: a guest who types, one who watches, a permit of another terminal and an app's ask for
// the stream. None is offered it, each is refused as for a terminal that does not exist, and the
// resource side, which here would give it to anyone, is never asked.
func TestOpenStreamRefusesOthers(t *testing.T) {
	parallel(t)
	refused := func(t *testing.T, h *harness, b *browser, syns ...string) {
		t.Helper()
		before := h.res.openCount()
		for i, syn := range syns {
			if _, reset := b.open(uint32(101+2*i), syn); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
				t.Errorf("%s: %+v", syn, reset)
			}
		}
		if h.res.openCount() != before {
			t.Error("the resource side was asked")
		}
	}
	for name, c := range map[string]struct {
		role protocol.Role
		act  protocol.Action
		syn  string
	}{
		"a guest who may type": {protocol.RoleTerminalTypist, protocol.ActTerminalAttach, terminalSYN(trmA)},
		"a guest who watches":  {protocol.RoleTerminalViewer, protocol.ActTerminalView, viewSYN(trmA)},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: sharingCP})
			takesOpens.Store(h.res, true)
			h.share(c.role, time.Hour)
			g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(c.act)})
			resp, reset := g.open(1, c.syn)
			if reset != nil || strings.Contains(string(resp.Payload), `"open"`) {
				t.Fatalf("control: %s, %+v", resp.Payload, reset)
			}
			refused(t, h, g, openSYN(trmA))
		})
	}
	h := newHarness(t, harnessOpts{cp: sharingCP})
	refused(t, h, h.establish(browserOpts{res: trmB}), openSYN(trmA))
	refused(t, h, h.establish(browserOpts{res: appA}), openSYN(trmA), openSYN(appA))
	b := h.establish(browserOpts{res: trmA})
	refused(t, h, b, strings.Replace(openSYN(trmA), "}", `,"mode":"control"}`, 1), strings.Replace(openSYN(trmA), "}", `,"mode":"view"}`, 1))
	if resp, reset := b.open(1, terminalSYN(trmA)); reset != nil || strings.Contains(string(resp.Payload), `"open"`) {
		t.Fatalf("offered by an engine that takes none: %s, %+v", resp.Payload, reset)
	}
	takesOpens.Store(h.res, true)
	if resp, reset := b.open(3, viewSYN(trmA)); reset != nil || strings.Contains(string(resp.Payload), `"open"`) {
		t.Fatalf("offered to the owner's view: %s, %+v", resp.Payload, reset)
	}
	if resp, reset := b.open(5, terminalSYN(trmA)); reset != nil || !strings.Contains(string(resp.Payload), `"open":true`) {
		t.Fatalf("not offered to the owner: %s, %+v", resp.Payload, reset)
	}
	for i, more := range []string{`}`, `,"v":2}`, `,"v":1,"url":"https://a.example/"}`} {
		if _, reset := b.open(uint32(7+2*i), fmt.Sprintf(`{"type":"open","resource":%q`, trmA)+more); reset == nil || reset.Code != "invalid_argument" {
			t.Errorf("%s: %+v", more, reset)
		}
	}
}

// The page's lines, wherever its DATs end; one that is no answer, or that never ends, ends the
// stream.
func TestOpenStreamAnswers(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	p := b.agentOpen(1, openSYN(trmA))
	for _, d := range []string{"on", "e\ntwo\nth", "ree\n"} {
		b.send(1, swsp.FlagDAT, []byte(d))
	}
	f, _ := lastOpens.Load(h.res)
	for _, want := range []string{"one", "two", "three"} {
		select {
		case got := <-f.(*fakeOpens).said:
			if got != want {
				t.Fatalf("%q, not %q", got, want)
			}
		case <-time.After(10 * time.Second):
			t.Fatalf("%q never came", want)
		}
	}
	b.send(1, swsp.FlagDAT, []byte("bad\n"))
	if _, ended := p.next(); ended != "invalid_argument" {
		t.Fatalf("no answer: %s", ended)
	}
	p = b.agentOpen(3, openSYN(trmA))
	b.send(3, swsp.FlagDAT, bytes.Repeat([]byte("x"), wire.MaxOpenLine))
	if _, ended := p.next(); ended != "invalid_argument" {
		t.Fatalf("a line without end: %s", ended)
	}
}

// opens is a shell's page: attached to type, with the open stream beside it.
type opens struct {
	h    *harness
	b    *browser
	page *agentPage
	dir  string
}

func (h *harness) opensIn(id string) *opens {
	h.t.Helper()
	b := h.establish(browserOpts{res: id})
	if reply := b.termOpen(1, terminalSYN(id)); reply["open"] != true {
		h.t.Fatalf("the owner's SYN reply: %v", reply)
	}
	return &opens{h: h, b: b, page: b.agentOpen(3, openSYN(id)), dir: h.t.TempDir()}
}

// run types a line in the shell; with the words HELP in it for the helper. What the line ends with
// is returned by code.
func (o *opens) run(line string) (code func() string) {
	o.h.t.Helper()
	self, err := os.Executable()
	if err != nil {
		o.h.t.Fatal(err)
	}
	done := filepath.Join(o.dir, "code")
	_ = os.Remove(done)
	line = strings.ReplaceAll(line, "HELP", fmt.Sprintf("%s=%s %s", openEnv, o.h.real.openSock, self))
	script := filepath.Join(o.dir, "run")
	if err := os.WriteFile(script, []byte(line+"\necho $? >"+done+".new; mv "+done+".new "+done+"\n"), 0o600); err != nil {
		o.h.t.Fatal(err)
	}
	o.b.send(1, swsp.FlagDAT, stdin("sh "+script+"\n"))
	return func() string {
		o.h.t.Helper()
		for end := time.Now().Add(30 * time.Second); ; time.Sleep(10 * time.Millisecond) {
			if b, err := os.ReadFile(done); err == nil {
				return strings.TrimSpace(string(b))
			}
			if time.Now().After(end) {
				o.h.t.Fatalf("never ended: %s", line)
			}
		}
	}
}

func (o *opens) says(id any, state string) {
	o.b.send(3, swsp.FlagDAT, []byte(fmt.Sprintf(`{"id":%q,"state":%q}`+"\n", id, state)))
}

// From a helper in a real shell, over the socket, the kernel's word, the holder's, the engine and a
// data channel to the page, and its answer back to the helper's exit. The address is in that
// stream alone.
func TestOpenEndToEnd(t *testing.T) {
	parallel(t)
	var own syncBuffer
	h := newHarness(t, harnessOpts{real: true, opens: true, logTo: &own})
	id := h.realTerminal()
	o := h.opensIn(id)
	const address = "https://a.example/MARKER?code=MARKER"
	helper := "HELP '" + address + "'"
	// As npm's "open" starts its program.
	apart := "setsid -w sh -c \"" + helper + "\""
	for _, c := range []struct{ line, state, code string }{{helper, "shown", "0"}, {helper, "refused", "127"}, {apart, "shown", "0"}} {
		code := o.run(c.line)
		ask, ended := o.page.next()
		if ended != "" || len(ask) != 2 || ask["url"] != address {
			t.Fatalf("%s: the page was sent %v, %q", c.line, ask, ended)
		}
		o.says(ask["id"], c.state)
		if got := code(); got != c.code {
			t.Errorf("%s, %s: the helper ended with %s", c.line, c.state, got)
		}
		o.says(ask["id"], "closed")
	}
	nowhereElse(t, h, &own, id)
}

// nowhereElse holds that MARKER is not in what the control plane was sent, a log, or a file of the
// engine's, its journal among them.
func nowhereElse(t *testing.T, h *harness, own *syncBuffer, id string) {
	t.Helper()
	h.mu.Lock()
	sent, err := json.Marshal(h.log)
	h.mu.Unlock()
	if err != nil || len(sent) < 100 || bytes.Contains(sent, []byte("MARKER")) {
		t.Fatalf("sent to the control plane: %v, %s", err, sent)
	}
	if l := own.String(); !strings.Contains(l, "resource "+id) || strings.Contains(l, "MARKER") {
		t.Fatalf("the log: %s", l)
	}
	if l := programLog.String(); !strings.Contains(l, "open: a program in terminal "+id) {
		t.Fatal("the resource side did not log it")
	} else if strings.Contains(l, "MARKER") {
		t.Fatal("the resource side logged what it was told")
	}
	files := 0
	if err := filepath.WalkDir(h.dir.Path(), func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		files++
		if b, err := os.ReadFile(p); err != nil || bytes.Contains(b, []byte("MARKER")) {
			t.Errorf("%s: %v, %.200q", p, err, b)
		}
		return nil
	}); err != nil || files == 0 {
		t.Fatalf("%d files, %v", files, err)
	}
}

// A program in a real shell that signs its user in and listens for the browser to come back. The
// address it ended on reaches that program from the page's stream, and is nowhere else.
func TestSignInEndToEnd(t *testing.T) {
	parallel(t)
	var own syncBuffer
	h := newHarness(t, harnessOpts{real: true, opens: true, logTo: &own})
	id := h.realTerminal()
	o := h.opensIn(id)
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	came := filepath.Join(o.dir, "came")
	code := o.run(fmt.Sprintf("%s=%s %s %s", signInEnv, h.real.openSock, self, came))
	ask, ended := o.page.next()
	address, _ := ask["url"].(string)
	back, ok := wire.OpenReturnOf(address)
	if ended != "" || !ok {
		t.Fatalf("the page was sent %v, %q", ask, ended)
	}
	o.says(ask["id"], "shown")
	const query = "?code=MARKER%2F1&state=MARKER"
	o.b.send(3, swsp.FlagDAT, []byte(fmt.Sprintf(`{"id":%q,"return":%q}`+"\n", ask["id"], back.String()+query)))
	if got, ended := o.page.next(); ended != "" || got["id"] != ask["id"] || got["returned"] != true || len(got) != 2 {
		t.Fatalf("the page was told %v, %q", got, ended)
	}
	if got := code(); got != "0" {
		t.Fatalf("the program ended with %s", got)
	}
	if b, err := os.ReadFile(came); err != nil || string(b) != "/callback"+query {
		t.Fatalf("the program was asked for %q, %v", b, err)
	}
	nowhereElse(t, h, &own, id)
}

// Planted: output that asks for a page in every way a terminal has been given for it. Only a
// process in the terminal can ask, and what is printed is none.
func TestOpenIsNeverAskedByWhatIsPrinted(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true, opens: true})
	o := h.opensIn(h.realTerminal())
	code := o.run(`printf '\033]5525;id=1;https://printed.example/\033\\'
printf '\033]5525;https://printed.example/\007'
printf '\033]1337;OpenURL=:aHR0cHM6Ly9wcmludGVkLmV4YW1wbGUv\007'
printf '\033]1337;OpenURL=https://printed.example/\007'
printf '\033]8;;https://printed.example/\033\\a link\033]8;;\033\\\n'
printf '{"v":1,"url":"https://printed.example/"}\n{"id":"0","url":"https://printed.example/"}\n'
HELP https://asked.example/`)
	ask, ended := o.page.next()
	if ended != "" || ask["url"] != "https://asked.example/" {
		t.Fatalf("the page was sent %v, %q", ask, ended)
	}
	o.says(ask["id"], "shown")
	if got := code(); got != "0" {
		t.Fatalf("the helper ended with %s", got)
	}
}

// A process of the same user in none of the engine's terminals, one that has left its terminal
// for good, and one in a terminal whose page does not take asks: each has no opener.
func TestOpenOutsideATerminalIsRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true, opens: true})
	id := h.realTerminal()
	o := h.opensIn(id)
	if got := o.run("true")(); got != "0" {
		t.Fatal("typed in, and nothing ran")
	}
	self, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(self, "https://outside.example/")
	cmd.Env = append(os.Environ(), openEnv+"="+h.real.openSock)
	if err := cmd.Run(); cmd.ProcessState == nil || cmd.ProcessState.ExitCode() != 127 {
		t.Fatalf("outside every terminal: %v", err)
	}
	left := filepath.Join(o.dir, "left")
	o.run(`(setsid sh -c "while [ \$(ps -o ppid= -p \$\$) = $$ ]; do sleep 0.05; done; HELP https://left.example/; echo \$? >` + left + `" &)`)()
	for end := time.Now().Add(30 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if b, err := os.ReadFile(left); err == nil && len(b) > 0 {
			if strings.TrimSpace(string(b)) != "127" {
				t.Fatalf("one that left its terminal ended with %s", b)
			}
			break
		}
		if time.Now().After(end) {
			t.Fatal("the one that left never ended")
		}
	}
	two := h.realTerminalNamed("other")
	b := h.establish(browserOpts{res: two})
	b.termOpen(1, terminalSYN(two))
	if got := (&opens{h: h, b: b, dir: t.TempDir()}).run("HELP https://no-page.example/")(); got != "127" {
		t.Fatalf("with a page that takes none: %s", got)
	}
	code := o.run("HELP https://asked.example/")
	if ask, _ := o.page.next(); ask["url"] != "https://asked.example/" {
		t.Fatalf("the page was asked first about %v", ask)
	}
	// Nothing is said to it: the helper gives up by itself.
	if got := code(); got != "127" {
		t.Fatalf("with no answer: %s", got)
	}
}
