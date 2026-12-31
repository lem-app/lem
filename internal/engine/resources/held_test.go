// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

func (e *env) keyOf(session string) string {
	e.t.Helper()
	for _, s := range e.m.agents.Apart() {
		if s.ID == session {
			return s.Key
		}
	}
	e.t.Fatalf("no session %s", session)
	return ""
}

// startOf is the start the page is sent next, as the engine wrote it.
func (p *AgentPage) startOf(t *testing.T) (line string, session map[string]any) {
	t.Helper()
	for {
		l, err := p.Next()
		if err != nil {
			t.Fatal(err)
		}
		var m map[string]any
		if err := json.Unmarshal(l, &m); err != nil {
			t.Fatal(err)
		}
		if m["kind"] == "start" {
			session, _ = m["session"].(map[string]any)
			return string(l), session
		}
	}
}

// The owner's page reads any session a list of every pane has under its terminal, by its key,
// whatever has the focus: that of a pane, the terminal's own behind it. Planted: the key of a
// session in another terminal, in another herdr's pane, in a herdr no terminal shows, and of none.
func TestASessionIsReadByItsKeyFromItsOwnTerminal(t *testing.T) {
	other, unseen := herdr.Server{PID: 5151, Start: 9}, herdr.Server{PID: 6161, Start: 3}
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1", apart: map[int]place{4245: {other, "w1:p1"}}}
	e, ids, plain := paned(t, h, "one", "two", "three")
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentInPane(oneHerdr, "w1:p2", "s2")
	e.agentInPane(other, "w1:p1", "theirs")
	e.agentInPane(unseen, "w1:p1", "unseen")
	e.agentLive(ids[0], "own")
	e.agentLive(plain.ref.ID, "elsewhere")
	id := ids[0]
	open := func(key string) (*AgentPage, error) {
		return e.m.openAgent(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), key, "", 0)
	}
	for _, want := range []string{"s1", "s2", "own"} {
		key := e.keyOf(want)
		p, err := open(key)
		if err != nil {
			t.Fatalf("%s: %v", want, err)
		}
		t.Cleanup(p.Close)
		line, s := p.startOf(t)
		if s["id"] != want || s["key"] != key {
			t.Errorf("by the key of %s: %v", want, s)
		}
		for _, secret := range []string{panePrefix, "w1:p", fmt.Sprint(os.Getppid(), ".")} {
			if strings.Contains(line, secret) {
				t.Errorf("a start says %q: %s", secret, line)
			}
		}
	}
	// What it reads does not depend on the focus, and nothing asks for that on its behalf.
	plain.Close()
	if !eventually(10*time.Second, func() bool { return e.followed(id) == "none" }) {
		t.Error("the focus is followed for pages that each read one session")
	}
	for name, key := range map[string]string{
		"another terminal's": e.keyOf("elsewhere"), "another herdr's": e.keyOf("theirs"),
		"of a herdr no terminal shows": e.keyOf("unseen"), "of no session": "0123456789abcdef",
	} {
		if p, err := open(key); p != nil || resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("a key %s: %v", name, err)
		}
	}
}

// Planted: a guest who may type here has the key of a session in this terminal, and the owner's page
// holds one when its permit becomes a guest's. A key is believed from the owner alone, at the open
// and for each action.
func TestASessionByKeyIsTheOwnersAlone(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	e.agentLive(id, "s1")
	key := e.keyOf("s1")
	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	guestTypes(e, shrB, id)
	for name, l := range map[string]*fakeLease{
		"a guest who types":    e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach),
		"the owner by a share": e.guestLease(owner, shrB, trm(id), protocol.ActTerminalAttach),
	} {
		if p, err := e.m.openAgent(l, trm(id), key, "", 0); p != nil || resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("%s: %v", name, err)
		}
	}
	p, err := e.m.openAgent(e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach), trm(id), "", "", 0)
	if err != nil {
		t.Fatal(err)
	}
	if line, _ := p.startOf(t); strings.Contains(line, key) {
		t.Errorf("a guest is told the key: %s", line)
	}
	p.Close()

	l := e.lease(trm(id), protocol.ActTerminalAttach)
	if p, err = e.m.openAgent(l, trm(id), key, "", 0); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(p.Close)
	_, _ = p.startOf(t)
	guestTypes(e, shrB, id)
	l.mu.Lock()
	l.g = e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach).g
	l.mu.Unlock()
	if err := p.Do([]byte("no action")); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("the permit is a guest's by now: %v", err)
	}
}

// A page that reads a pane's session by its key may hand it a file of the folder its agent works in,
// and one dropped into the terminal's. Planted: a file of neither; and the same file named by a page
// that reads what the terminal shows, or another session.
func TestFilesOfAHeldSessionsFolder(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one")
	folders := &inFolder{TerminalProvider: e.m.terminals, folder: t.TempDir()}
	e.m.terminals = folders
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentLive(ids[0], "own")
	agents, ok := folderOfProcess(os.Getppid())
	if !ok {
		t.Fatal("no folder of the agent's process")
	}
	here := filepath.Join(folders.folder, "dropped")
	outside := filepath.Join(t.TempDir(), "outside")
	theirs, err := os.CreateTemp(agents, "held-*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = theirs.Close(); _ = os.Remove(theirs.Name()) })
	for _, p := range []string{here, outside} {
		if err := os.WriteFile(p, nil, 0o600); err != nil {
			t.Fatal(err)
		}
	}
	l := e.lease(trm(ids[0]), protocol.ActTerminalAttach)
	for _, c := range []struct{ name, key, file, want string }{
		{"its agent's folder", e.keyOf("s1"), theirs.Name(), ""},
		{"the terminal's folder", e.keyOf("s1"), here, ""},
		{"neither", e.keyOf("s1"), outside, "invalid"},
		{"its agent's folder, read as the terminal shows it", "", theirs.Name(), "invalid"},
		{"another session's folder", e.keyOf("own"), theirs.Name(), "invalid"},
		{"a key of no session", "0123456789abcdef", theirs.Name(), "invalid"},
	} {
		if code := e.m.attachments(l, trm(ids[0]), c.key)([]string{c.file}); code != c.want {
			t.Errorf("%s: %q, not %q", c.name, code, c.want)
		}
	}
}
