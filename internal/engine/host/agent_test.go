// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (r *fakeResources) HasAgents() bool { return false }

func (r *fakeResources) OpenAgent(_ *protocol.ConnectionLease, ref protocol.Ref, key, _ string, _ uint64) (AgentRead, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "agent" + key})
	r.mu.Unlock()
	return nil, resource.NotFound()
}

// Set, this test program is the helper (TestMain): a shell of the real holder's runs it as a
// plugin would.
const agentLinkEnv = "LEM_TEST_AGENT_LINK"

func agentSYN(res string) string { return fmt.Sprintf(`{"type":"agent","resource":%q,"v":1}`, res) }

// agentIn starts an agent's helper in a terminal, by typing in it, and has it say what a plugin
// would: a session and one message, in a session of its own as Claude Code starts its programs, then whatever is sent to the returned function.
func (h *harness) agentIn(id, text string) (say func(line string), dir string) {
	h.t.Helper()
	var err error
	dir, err = os.MkdirTemp("", "la")
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(func() { _ = os.RemoveAll(dir) })
	self, err := os.Executable()
	if err != nil {
		h.t.Fatal(err)
	}
	script := fmt.Sprintf(`cd %s; mkfifo in; %s=%s setsid %s <in >out &
exec 3>in
until grep -q linked out 2>/dev/null; do sleep 0.05; done
echo '{"t":"begin","n":1,"can":["send","queue","interrupt"],"session":{"agent":"claude-code","version":"2","id":"s","cwd":"/%s"}}' >&3
echo '{"t":"event","event":{"kind":"message","id":"m","at":1,"role":"assistant","text":"%s","done":true}}' >&3
echo '{"t":"live"}' >&3
mkfifo in2; exec 4<>in2
%s=%s setsid %s <in2 >out2 &
echo $$ >pid
touch began
tail -f more >&3
`, dir, agentLinkEnv, h.real.agentSock, self, text, text, agentLinkEnv, h.real.agentSock, self)
	if err := os.WriteFile(filepath.Join(dir, "run"), []byte(script), 0o600); err != nil {
		h.t.Fatal(err)
	}
	more, err := os.OpenFile(filepath.Join(dir, "more"), os.O_CREATE|os.O_WRONLY|os.O_APPEND, 0o600)
	if err != nil {
		h.t.Fatal(err)
	}
	h.t.Cleanup(func() { _ = more.Close() })
	b := h.establish(browserOpts{res: id})
	b.termOpen(1, terminalSYN(id))
	b.send(1, swsp.FlagDAT, stdin("sh "+dir+"/run\n"))
	for end := time.Now().Add(20 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if _, err := os.Stat(filepath.Join(dir, "began")); err == nil {
			break
		}
		if time.Now().After(end) {
			shown, _, _ := h.real.shown(h.t, id)
			h.t.Fatalf("the helper was never linked: %q", shown)
		}
	}
	return func(line string) { _, _ = more.WriteString(line + "\n") }, dir
}

// agentPage is an agent stream as a page takes it: lines, wherever the DATs end.
type agentPage struct {
	b      *browser
	stream uint32
	buf    bytes.Buffer
}

func (b *browser) agentOpen(stream uint32, syn string) *agentPage {
	b.h.t.Helper()
	resp, reset := b.open(stream, syn)
	if reset != nil || string(resp.Payload) != `{"v":1}` {
		b.h.t.Fatalf("open %s: %q, %+v", syn, resp.Payload, reset)
	}
	return &agentPage{b: b, stream: stream}
}

// next is the next line, or how the stream ended: "fin" or a reset's code.
func (p *agentPage) next() (line map[string]any, ended string) {
	p.b.h.t.Helper()
	for {
		if i := bytes.IndexByte(p.buf.Bytes(), '\n'); i >= 0 {
			if err := json.Unmarshal(p.buf.Next(i+1), &line); err != nil {
				p.b.h.t.Fatalf("not a line of JSON: %v", err)
			}
			return line, ""
		}
		f := p.b.next()
		switch {
		case f.StreamID == 0 && controlType(f) == swsp.ControlStreamReset:
			var r swsp.StreamReset
			_ = json.Unmarshal(f.Payload, &r)
			if r.StreamID == p.stream {
				return nil, r.Code
			}
		case f.StreamID == p.stream && f.IsFIN():
			return nil, "fin"
		case f.StreamID == p.stream:
			p.buf.Write(f.Payload)
		}
	}
}

// whole reads on to a "ready": what there is now.
func (p *agentPage) whole() (lines []map[string]any) {
	p.b.h.t.Helper()
	for {
		l, ended := p.next()
		if ended != "" {
			p.b.h.t.Fatalf("the stream ended: %s", ended)
		}
		if lines = append(lines, l); l["kind"] == "ready" {
			return lines
		}
	}
}

// newAgentHarness is an engine whose owner's account has the agent view, by the control plane's
// word.
func newAgentHarness(t *testing.T, log io.Writer) *harness { return newAgentHarnessOf(t, log, "") }

// newAgentHarnessOf has claude, unless it is "", as the folder of the user's Claude Code.
func newAgentHarnessOf(t *testing.T, log io.Writer, claude string) *harness {
	h := newHarness(t, harnessOpts{real: true, agents: true, logTo: log, claude: claude,
		cp: func(cp *fakeCP) { cp.helloAckProto = engineVersion }})
	h.agentView(true)
	return h
}

// agentView has the control plane tell the engine the account's switch.
func (h *harness) agentView(on bool) {
	h.t.Helper()
	h.session().send(&wire.AgentView{Envelope: env(), On: on})
	for end := time.Now().Add(10 * time.Second); h.engine.AgentView() != on; time.Sleep(5 * time.Millisecond) {
		if time.Now().After(end) {
			h.t.Fatalf("the engine never took the switch: %v", on)
		}
	}
}

// From a helper in a real shell, over the socket, the engine and a data channel to the page:
// each terminal's page has its own terminal's agent and not the other's. None of the agent's
// words is in the engine's log or in anything the control plane is sent.
func TestAgentStreamEndToEnd(t *testing.T) {
	parallel(t)
	var log syncBuffer
	h := newAgentHarness(t, &log)
	a, b := h.realTerminal(), h.realTerminalNamed("other")
	say, dir := h.agentIn(a, "SECRET-a")
	h.agentIn(b, "SECRET-b")
	for id, text := range map[string]string{a: "SECRET-a", b: "SECRET-b"} {
		br := h.establish(browserOpts{res: id})
		if reply := br.termOpen(1, terminalSYN(id)); reply["agent"] != true {
			t.Fatalf("the owner's SYN reply: %v", reply)
		}
		p := br.agentOpen(3, agentSYN(id))
		got := p.whole()
		for got[0]["session"] == nil {
			got = p.whole()
		}
		if len(got) != 3 || got[1]["text"] != text || got[0]["session"].(map[string]any)["cwd"] != "/"+text {
			t.Fatalf("terminal %s's page: %v", id, got)
		}
		if id != a {
			continue
		}
		// Longer than a DAT, and it comes whole.
		long := strings.Repeat("x", 3*swsp.MaxChunkSize) + "é"
		say(fmt.Sprintf(`{"t":"event","event":{"kind":"message","id":"n","at":2,"role":"assistant","text":%q,"done":true}}`, long))
		if l, _ := p.next(); l["text"] != long {
			t.Fatalf("a long message did not come whole")
		}
		// The page came back with what it has.
		again := br.agentOpen(5, fmt.Sprintf(`{"type":"agent","resource":%q,"v":1,"from":{"epoch":%q,"seq":1}}`, id, got[0]["epoch"]))
		if l := again.whole(); l[0]["resumed"] != true || len(l) != 3 || l[1]["id"] != "n" {
			t.Fatalf("resumed: %d lines", len(l))
		}
		// By its key, which a list gives too, it is the same session.
		key, _ := got[0]["session"].(map[string]any)["key"].(string)
		held := br.agentOpen(7, fmt.Sprintf(`{"type":"agent","resource":%q,"v":1,"session":%q,"from":{"epoch":%q,"seq":1}}`, id, key, got[0]["epoch"]))
		if l := held.whole(); l[0]["resumed"] != true || l[0]["session"].(map[string]any)["key"] != key {
			t.Fatalf("read by its key: %v", l[0])
		}
		if l, _ := br.agentOpen(9, fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1,"panes":"every"}`, id)).next(); !strings.Contains(fmt.Sprint(l["sessions"]), "session:"+key+" ") {
			t.Fatalf("the list has not the key %s: %v", key, l)
		}
		held.b = h.establish(browserOpts{res: b})
		if _, reset := held.b.open(1, fmt.Sprintf(`{"type":"agent","resource":%q,"v":1,"session":%q}`, b, key)); reset == nil || reset.Code != "not_found" {
			t.Fatalf("a key of another terminal's: %+v", reset)
		}
		// The terminal's end is the stream's.
		if r := h.operate(protocol.ActTerminalStop, protocol.Ref{Kind: protocol.KindTerminal, ID: id}, `{}`, nil); r.State != "succeeded" {
			t.Fatalf("terminal.stop: %+v", r)
		}
		for ended := ""; ended == ""; {
			if _, ended = p.next(); ended != "" && ended != "fin" {
				t.Fatalf("with its terminal the stream ended: %s", ended)
			}
		}
	}
	// Planted (agentIn): another program of the same agent's asked for a link all the while.
	if out, err := os.ReadFile(filepath.Join(dir, "out2")); err != nil || len(out) != 0 {
		t.Fatalf("a second helper of one agent was told %q, %v", out, err)
	}
	h.mu.Lock()
	sent, err := json.Marshal(h.log)
	h.mu.Unlock()
	if err != nil || len(sent) < 100 || bytes.Contains(sent, []byte("SECRET")) {
		t.Fatalf("sent to the control plane: %v, %s", err, sent)
	}
	if l := log.String(); l == "" || strings.Contains(l, "SECRET") {
		t.Fatalf("the log: %s", l)
	}
}

// A process of the same user in none of the engine's terminals is given no link.
func TestAgentOutsideATerminalIsRefused(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	h.realTerminal()
	in, w := io.Pipe()
	defer w.Close()
	var out syncBuffer
	done := make(chan struct{})
	go func() {
		defer close(done)
		agent.Link{Socket: h.real.agentSock, Min: 10 * time.Millisecond}.Run(context.Background(), in, &out)
	}()
	select {
	case <-done:
	case <-time.After(20 * time.Second):
		t.Fatal("the helper was not refused for good")
	}
	if out.String() != "" {
		t.Fatalf("linked: %q", out.String())
	}
}

// A guest who may type is offered the terminal's agent as the owner is. Planted: those who may
// only see the terminal, or hold a permit of another, ask for it. They are refused as for a
// terminal that does not exist, and told of nothing.
func TestAgentIsForThoseWhoType(t *testing.T) {
	parallel(t)
	for _, c := range []struct {
		name string
		role protocol.Role
		act  protocol.Action
		syn  func(string) string
		may  bool
	}{
		{"a guest who may view", protocol.RoleTerminalViewer, protocol.ActTerminalView, viewSYN, false},
		{"a guest who may type", protocol.RoleTerminalTypist, protocol.ActTerminalAttach, terminalSYN, true},
	} {
		t.Run(c.name, func(t *testing.T) {
			h := newAgentHarness(t, nil)
			id := h.realTerminal()
			h.agentIn(id, "SECRET")
			h.realShare(id, c.role)
			g := h.establish(browserOpts{res: id, permitMut: guestPermit(c.act)})
			reply := g.termOpen(1, c.syn(id))
			if (reply["agent"] == true) != c.may || reply["agent_setup"] != nil || reply["files"] != nil {
				t.Fatalf("SYN reply: %v", reply)
			}
			if _, reset := g.open(3, agentSYN(id)); (reset == nil) != c.may || reset != nil && reset.Code != "not_found" {
				t.Fatalf("the agent's stream: %+v", reset)
			}
		})
	}
	h := newAgentHarness(t, nil)
	id, other := h.realTerminal(), h.realTerminalNamed("other")
	h.agentIn(id, "SECRET")
	b := h.establish(browserOpts{res: other})
	if _, reset := b.open(1, agentSYN(id)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("with another terminal's permit: %+v", reset)
	}
	if reply := b.termOpen(3, viewSYN(other)); reply["agent"] != nil {
		t.Fatalf("a view's SYN reply: %v", reply)
	}
}

// The switch by the control plane's word: off until it says otherwise, then on, then off again
// with a link and a stream open.
func TestAgentSwitchedOff(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true, agents: true, cp: func(cp *fakeCP) { cp.helloAckProto = engineVersion }})
	id := h.realTerminal()
	off := func() {
		t.Helper()
		b := h.establish(browserOpts{res: id})
		if _, reset := b.open(1, agentSYN(id)); reset == nil || reset.Code != "not_found" {
			t.Fatalf("opened while off: %+v", reset)
		}
		if reply := b.termOpen(3, terminalSYN(id)); reply["agent"] != nil {
			t.Fatalf("offered while off: %v", reply)
		}
	}
	off()
	h.agentView(false)
	off()
	h.agentView(true)
	say, dir := h.agentIn(id, "x")
	b := h.establish(browserOpts{res: id})
	p := b.agentOpen(1, agentSYN(id))
	p.whole()
	h.agentView(false)
	say(`{"t":"event","event":{"kind":"message","id":"n","at":2,"role":"assistant","text":"SECRET","done":true}}`)
	for {
		l, ended := p.next()
		if ended == "not_found" {
			break
		}
		if ended != "" || l["text"] == "SECRET" {
			t.Fatalf("switched off: %v, ended %q", l, ended)
		}
	}
	off()
	// The link ended as well: the helper is told so, and gets no other.
	for end := time.Now().Add(10 * time.Second); ; time.Sleep(20 * time.Millisecond) {
		if out, _ := os.ReadFile(filepath.Join(dir, "out")); strings.HasSuffix(string(out), "{\"t\":\"unlinked\"}\n") {
			break
		}
		if time.Now().After(end) {
			t.Fatal("the link outlived the switch")
		}
	}
}

// With no switch at all there is no agent view.
func TestAgentViewIsOffByDefault(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{real: true})
	id := h.realTerminal()
	b := h.establish(browserOpts{res: id})
	if reply := b.termOpen(1, terminalSYN(id)); reply["agent"] != nil {
		t.Fatalf("SYN reply: %v", reply)
	}
	if _, reset := b.open(3, agentSYN(id)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("the agent's stream: %+v", reset)
	}
}

func TestAgentStreamTakesNothing(t *testing.T) {
	parallel(t)
	h := newAgentHarness(t, nil)
	id := h.realTerminal()
	b := h.establish(browserOpts{res: id})
	stream := uint32(1)
	for _, rest := range []string{
		`}`, `,"v":2}`, `,"v":"1"}`, `,"v":1,"from":null}`, `,"v":1,"from":{}}`,
		`,"v":1,"from":{"epoch":"0123456789abcdef"}}`, `,"v":1,"from":{"epoch":"0123456789abcdef","seq":-1}}`,
		`,"v":1,"from":{"epoch":"0123456789abcdef","seq":null}}`, `,"v":1,"from":{"epoch":"../../../../etc/","seq":1}}`,
		`,"v":1,"from":{"epoch":"0123456789abcdef","seq":1,"x":1}}`,
		`,"v":1,"session":""}`, `,"v":1,"session":null}`, `,"v":1,"session":4242}`, `,"v":1,"session":"4242.77"}`,
		`,"v":1,"session":"0123456789ABCDEF"}`, `,"v":1,"session":"../../../../etc/"}`,
	} {
		syn := fmt.Sprintf(`{"type":"agent","resource":%q`, id) + rest
		if _, reset := b.open(stream, syn); reset == nil || reset.Code != "invalid_argument" {
			t.Errorf("%s: %+v", syn, reset)
		}
		stream += 2
	}
	p := b.agentOpen(stream, agentSYN(id))
	p.whole()
	b.send(stream, swsp.FlagDAT, []byte(`{"t":"prompt","text":"do it"}`+"\n"))
	if l, ended := p.next(); ended != "invalid_argument" {
		t.Fatalf("what a page sent: %v, %q", l, ended)
	}
	// A line that never ends is not kept.
	stream += 2
	p = b.agentOpen(stream, agentSYN(id))
	p.whole()
	for n := 0; n <= wire.MaxAgentAction; n += swsp.MaxChunkSize {
		b.send(stream, swsp.FlagDAT, bytes.Repeat([]byte("x"), swsp.MaxChunkSize))
	}
	if l, ended := p.next(); ended != "invalid_argument" {
		t.Fatalf("an endless line: %v, %q", l, ended)
	}
}

// An action goes to the agent in the page's terminal, the owner's wherever its DATs end and a
// typing guest's too, and is answered to the page that asked; one sent once the switch is off
// reaches nothing, and ends the guest's stream as the owner's. None of the words is in the log
// or at the control plane.
func TestAgentActionEndToEnd(t *testing.T) {
	parallel(t)
	var log syncBuffer
	h := newAgentHarness(t, &log)
	id := h.realTerminal()
	say, dir := h.agentIn(id, "x")
	h.realShare(id, protocol.RoleTerminalTypist)
	told := func() string {
		out, _ := os.ReadFile(filepath.Join(dir, "out"))
		return string(out)
	}
	g := h.establish(browserOpts{res: id, permitMut: guestPermit(protocol.ActTerminalAttach)})
	b := h.establish(browserOpts{res: id})
	p := b.agentOpen(1, agentSYN(id))
	start := p.whole()[0]
	for start["session"] == nil {
		start = p.whole()[0]
	}
	if fmt.Sprint(start["can"]) != "[send queue interrupt]" {
		t.Fatalf("can: %v", start["can"])
	}
	act := func(id, text string) string {
		return fmt.Sprintf(`{"do":"send","id":%q,"epoch":%q,"text":%q}`+"\n", id, start["epoch"], text)
	}
	g.termOpen(1, terminalSYN(id))
	gp := g.agentOpen(3, agentSYN(id))
	for s := gp.whole()[0]; s["session"] == nil; {
		s = gp.whole()[0]
	}
	g.send(3, swsp.FlagDAT, []byte(act("g1", "SECRET-guest")))
	two := act("p1", "SECRET-one é") + act("p2", "SECRET-two")
	cut := strings.Index(two, "é") + 1
	b.send(1, swsp.FlagDAT, []byte(two[:cut]))
	b.send(1, swsp.FlagDAT, []byte(two[cut:]))
	for end := time.Now().Add(10 * time.Second); !strings.Contains(told(), "SECRET-two") || !strings.Contains(told(), "SECRET-guest"); time.Sleep(10 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatalf("the plugin was told %s", told())
		}
	}
	say(`{"t":"outcome","re":"p2","ok":false,"code":"stopped"}`)
	say(`{"t":"outcome","re":"p1","ok":true}`)
	say(`{"t":"outcome","re":"g1","ok":true}`)
	if l, ended := gp.next(); fmt.Sprint(l) != "map[kind:outcome ok:true re:g1]" {
		t.Fatalf("the guest is told %v, %q", l, ended)
	}
	for _, want := range []string{"map[code:stopped kind:outcome ok:false re:p2]", "map[kind:outcome ok:true re:p1]"} {
		if l, ended := p.next(); fmt.Sprint(l) != want {
			t.Fatalf("%v, %q, not %s", l, ended, want)
		}
	}
	h.agentView(false)
	b.send(1, swsp.FlagDAT, []byte(act("p3", "SECRET-off")))
	if l, ended := p.next(); ended != "not_found" {
		t.Fatalf("switched off: %v, %q", l, ended)
	}
	if l, ended := gp.next(); ended != "not_found" {
		t.Fatalf("switched off, the guest's: %v, %q", l, ended)
	}
	for end := time.Now().Add(10 * time.Second); !strings.HasSuffix(told(), "{\"t\":\"unlinked\"}\n"); time.Sleep(20 * time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("the link outlived the switch")
		}
	}
	if got := told(); strings.Count(got, "SECRET") != 3 || !strings.Contains(got, `"text":"SECRET-one é"`) {
		t.Fatalf("the plugin was told %s", got)
	}
	h.mu.Lock()
	sent, err := json.Marshal(h.log)
	h.mu.Unlock()
	if err != nil || bytes.Contains(sent, []byte("SECRET")) || strings.Contains(log.String(), "SECRET") {
		t.Fatalf("the log or the control plane has the user's words: %v", err)
	}
}

type offRead struct {
	first bool
	done  chan struct{}
}

func (r *offRead) Next() ([]byte, error) {
	if !r.first {
		r.first = true
		return []byte("{}\n"), nil
	}
	<-r.done
	return nil, agent.ErrOff
}
func (r *offRead) Done() <-chan struct{} { return r.done }
func (r *offRead) Do([]byte) error       { return nil }
func (r *offRead) Close()                {}

// refusedRead takes no action, and knows whether it was closed.
type refusedRead struct {
	offRead
	err    error
	closed bool
}

func (r *refusedRead) Do([]byte) error { return r.err }
func (r *refusedRead) Close()          { r.closed = true }

// A refusal ends the stream with its own code. Had the reading been closed before it was returned,
// the page could be told that its terminal ended.
func TestAgentRefusalIsNotAnEnd(t *testing.T) {
	for name, tc := range map[string]struct {
		line string
		err  error
	}{
		"no action":   {"{}\n", agent.ErrAction},
		"no permit":   {"{}\n", errors.New("x")},
		"no line end": {strings.Repeat("x", wire.MaxAgentAction), nil},
	} {
		r := &refusedRead{err: tc.err}
		if err := (&agentHandler{r: r}).OnDAT(nil, []byte(tc.line)); err == nil || r.closed {
			t.Errorf("%s: %v, closed %v", name, err, r.closed)
		}
	}
}

// An agent's words wait while the connection holds more than readBuffered, so that a terminal's
// output never queues behind them. Switched off meanwhile, the stream is told all the same.
func TestAgentWaitsForTheConnection(t *testing.T) {
	s := &heldStream{unitStream: newUnitStream()}
	s.buffered.Store(readBuffered + 1)
	r := &offRead{done: make(chan struct{})}
	left := make(chan struct{})
	go func() { pumpAgent(s, r); close(left) }()
	time.Sleep(100 * time.Millisecond)
	s.mu.Lock()
	n := len(s.dats)
	s.mu.Unlock()
	if n != 0 {
		t.Fatalf("%d pieces written while the connection held more than %d bytes", n, readBuffered)
	}
	close(r.done)
	<-left
	select {
	case <-s.done:
	default:
		t.Fatal("the stream was neither reset nor ended")
	}
}

// The SYN of a guest who may only watch is refused before the resource side is asked.
func TestAgentStreamWatcherRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.share(protocol.RoleTerminalViewer, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalView)})
	before := h.res.openCount()
	if _, reset := g.open(1, agentSYN(trmA)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("a guest's agent SYN: %+v", reset)
	}
	if h.res.openCount() != before {
		t.Fatal("a guest's agent SYN reached the resource side")
	}
}
