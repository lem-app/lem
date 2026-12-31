// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"fmt"
	"io/fs"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/agentsetup"
	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/protocol"
)

type fakeSessions struct{ done chan struct{} }

func (f *fakeSessions) Next() ([]byte, error) { <-f.done; return nil, agent.ErrClosed }
func (f *fakeSessions) Done() <-chan struct{} { return f.done }
func (f *fakeSessions) Close() {
	select {
	case <-f.done:
	default:
		close(f.done)
	}
}

func (r *fakeResources) OpenSessions(_ *protocol.ConnectionLease, ref protocol.Ref, every bool) (SessionsRead, error) {
	r.mu.Lock()
	kind := "sessions"
	if every {
		kind = "sessions of every pane"
	}
	r.opens = append(r.opens, openCall{ref: ref, kind: kind})
	r.mu.Unlock()
	return &fakeSessions{done: make(chan struct{})}, nil
}

func sessionsSYN(res string) string {
	return fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1}`, res)
}

// Planted: a guest who types, one who watches, a permit of another terminal and an app's ask for
// the list. Each is refused as for a terminal that does not exist, and the resource side, which
// here would give it to anyone, is never asked.
func TestSessionsStreamRefusesOthers(t *testing.T) {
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
			h.share(c.role, time.Hour)
			g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(c.act)})
			if _, reset := g.open(1, c.syn); reset != nil {
				t.Fatalf("control: %+v", reset)
			}
			refused(t, h, g, sessionsSYN(trmA))
		})
	}
	h := newHarness(t, harnessOpts{})
	refused(t, h, h.establish(browserOpts{res: trmB}), sessionsSYN(trmA))
	refused(t, h, h.establish(browserOpts{res: appA}), sessionsSYN(trmA), sessionsSYN(appA))
	b := h.establish(browserOpts{res: trmA})
	refused(t, h, b, fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1,"mode":"control"}`, trmA),
		fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1,"mode":"view"}`, trmA))
	if resp, reset := b.open(1, sessionsSYN(trmA)); reset != nil || string(resp.Payload) != `{"v":1}` {
		t.Fatalf("the owner: %+v", reset)
	}
	for i, rest := range []string{`}`, `,"v":2}`, `,"v":"1"}`, `,"v":1,"from":{}}`, `,"v":1,"path":"/"}`,
		`,"v":1,"panes":"all"}`, `,"v":1,"panes":true}`, `,"v":1,"panes":null}`, `,"v":1,"panes":["every"]}`, `,"panes":"every"}`} {
		if _, reset := b.open(uint32(3+2*i), fmt.Sprintf(`{"type":"sessions","resource":%q`, trmA)+rest); reset == nil || reset.Code != "invalid_argument" {
			t.Errorf("%s: %+v", rest, reset)
		}
	}
	h = newHarness(t, harnessOpts{})
	b = h.establish(browserOpts{res: trmA})
	for i, rest := range []string{`}`, `,"panes":"focused"}`, `,"panes":"every"}`} {
		b.agentOpen(uint32(3+2*i), fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1`, trmA)+rest)
	}
	h.res.mu.Lock()
	var asked []string
	for _, o := range h.res.opens {
		asked = append(asked, o.kind)
	}
	h.res.mu.Unlock()
	if want := []string{"sessions", "sessions", "sessions of every pane"}; !slices.Equal(asked, want) {
		t.Errorf("asked for %q, not %q", asked, want)
	}
	p := b.agentOpen(21, sessionsSYN(trmA))
	b.send(21, swsp.FlagDAT, []byte("{}\n"))
	if l, ended := p.next(); ended != "invalid_argument" {
		t.Fatalf("what a page sent: %v, %q", l, ended)
	}
}

// titled writes the file that Claude Code would have for the agent of dir (agentIn).
func titled(t *testing.T, claude, dir, title string) (file string) {
	t.Helper()
	pid, err := os.ReadFile(filepath.Join(dir, "pid"))
	if err != nil {
		t.Fatal(err)
	}
	of := strings.TrimSpace(string(pid))
	file = filepath.Join(claude, "sessions", of+".json")
	_ = os.MkdirAll(filepath.Dir(file), 0o700)
	if err := os.WriteFile(file, []byte(fmt.Sprintf(`{"pid":%s,"sessionId":"s","name":%q,"nameSource":"auto"}`, of, title)), 0o600); err != nil {
		t.Fatal(err)
	}
	return file
}

// From helpers in two terminals' shells, over the socket and the engine, to one page that has
// attached to neither, by the permit of one. What the list says is in the page's stream alone:
// not in what the control plane was sent, not in a log, not in a file of the engine's. Nor is the
// control plane sent which agents there are.
func TestSessionsStreamEndToEnd(t *testing.T) {
	parallel(t)
	var own syncBuffer
	claude := t.TempDir()
	if err := os.MkdirAll(filepath.Join(claude, ".config/opencode"), 0o700); err != nil {
		t.Fatal(err)
	}
	for _, name := range []string{"claude", "opencode"} {
		at := filepath.Join(claude, ".local/bin", name)
		if err := os.MkdirAll(filepath.Dir(at), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(at, []byte("#!/bin/sh\n"), 0o700); err != nil {
			t.Fatal(err)
		}
	}
	lib := filepath.Join(claude, "lem")
	if err := os.MkdirAll(lib, 0o700); err != nil {
		t.Fatal(err)
	}
	for _, one := range agentsetup.Of(lib, claude, map[string]string{"CLAUDE_CONFIG_DIR": claude}).All() {
		plan, err := one.Plan(agentsetup.Install)
		if err == nil {
			err = one.Apply(agentsetup.Install, plan.Digest)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
	h := newAgentHarnessOf(t, &own, claude)
	a, b := h.realTerminal(), h.realTerminalNamed("other")
	page := h.establish(browserOpts{res: a}).agentOpen(1, sessionsSYN(a))
	if l, ended := page.next(); ended != "" || fmt.Sprint(l) != "map[agents:[claude-code opencode] more:false sessions:[]]" {
		t.Fatalf("no sessions: %v, %q", l, ended)
	}
	say, dirA := h.agentIn(a, "SECRET-a")
	_, dirB := h.agentIn(b, "SECRET-b")
	titled(t, claude, dirA, "SECRET-title")
	titled(t, claude, dirB, "SECRET-title")
	until := func(what string, ok func(rows map[string]map[string]any) bool) {
		t.Helper()
		for end := time.Now().Add(30 * time.Second); time.Now().Before(end); {
			l, ended := page.next()
			if ended != "" {
				t.Fatalf("%s: the stream ended: %s", what, ended)
			}
			rows := map[string]map[string]any{}
			for _, r := range l["sessions"].([]any) {
				r := r.(map[string]any)
				rows[r["terminal"].(string)] = r
				if len(r) != 5 {
					t.Fatalf("a row: %v", r)
				}
			}
			if ok(rows) {
				return
			}
		}
		t.Fatalf("never came: %s", what)
	}
	until("both", func(rows map[string]map[string]any) bool {
		return len(rows) == 2 && rows[a]["folder"] == "/SECRET-a" && rows[b]["folder"] == "/SECRET-b" &&
			rows[a]["title"] == "SECRET-title" && rows[b]["title"] == "SECRET-title"
	})
	say(`{"t":"title","title":"SECRET-title of its plugin"}`)
	until("a title of its plugin's", func(rows map[string]map[string]any) bool {
		return rows[a]["title"] == "SECRET-title of its plugin" && rows[b]["title"] == "SECRET-title"
	})
	for _, c := range [][2]string{{"busy", "working"}, {"waiting", "blocked"}, {"idle", "idle"}} {
		say(fmt.Sprintf(`{"t":"event","event":{"kind":"state","status":%q}}`, c[0]))
		until(c[1], func(rows map[string]map[string]any) bool {
			return rows[a]["state"] == c[1] && rows[b]["state"] == "idle"
		})
	}
	if r := h.operate(protocol.ActTerminalStop, protocol.Ref{Kind: protocol.KindTerminal, ID: b}, `{}`, nil); r.State != "succeeded" {
		t.Fatalf("terminal.stop: %+v", r)
	}
	until("one ended", func(rows map[string]map[string]any) bool { return len(rows) == 1 && rows[a] != nil })

	h.cp.mu.Lock()
	sent := bytes.Join(h.cp.received, []byte("\n"))
	h.cp.mu.Unlock()
	if !bytes.Contains(sent, []byte("engine_version")) || bytes.Contains(sent, []byte("SECRET")) || bytes.Contains(sent, []byte("opencode")) || bytes.Contains(sent, []byte("claude")) {
		t.Fatalf("sent to the control plane: %s", sent)
	}
	if l := own.String(); !strings.Contains(l, "resource "+a) || strings.Contains(l, "SECRET") {
		t.Fatalf("the log: %s", l)
	}
	if l := programLog.String(); !strings.Contains(l, "agent: linked in terminal "+a) {
		t.Fatal("the resource side did not log it")
	} else if strings.Contains(l, "SECRET-title") || strings.Contains(l, "/SECRET-") {
		t.Fatal("the resource side logged what it was told")
	}
	files := 0
	if err := filepath.WalkDir(h.dir.Path(), func(p string, d fs.DirEntry, err error) error {
		if err != nil || !d.Type().IsRegular() {
			return err
		}
		files++
		if b, err := os.ReadFile(p); err != nil || bytes.Contains(b, []byte("SECRET")) {
			t.Errorf("%s: %v, %.200q", p, err, b)
		}
		return nil
	}); err != nil || files == 0 {
		t.Fatalf("%d files, %v", files, err)
	}
	// The switch ends it, as it does the agent's own stream.
	h.agentView(false)
	for ended := ""; ended == ""; {
		if _, ended = page.next(); ended != "" && ended != "not_found" {
			t.Fatalf("switched off: %s", ended)
		}
	}
}
