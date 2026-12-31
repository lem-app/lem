// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/herdr"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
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
// and one dropped into the terminal's; so may one that reads what the terminal shows, while that is the
// same session. Planted: a file of neither; and the same file named by a page that reads another
// session, or once the terminal shows another.
func TestFilesOfAHeldSessionsFolder(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p1"}
	e, ids, _ := paned(t, h, "one")
	folders := &showing{fronts: e.m.terminals.(*fronts), folder: t.TempDir()}
	e.m.terminals = folders
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	e.agentLive(ids[0], "own")
	_, start, _ := peer.Real.Status(os.Getppid())
	agents, ok := folderOfProcess(peer.Process{PID: os.Getppid(), Start: start})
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
	// As a page that reads what the terminal shows has it followed.
	_, stop := e.m.followFocus(ids[0])
	t.Cleanup(stop)
	e.follows(t, ids[0], keyIn(oneHerdr, "w1:p1"))
	for _, c := range []struct{ name, key, file, want string }{
		{"its agent's folder", e.keyOf("s1"), theirs.Name(), ""},
		{"the terminal's folder", e.keyOf("s1"), here, ""},
		{"neither", e.keyOf("s1"), outside, "invalid"},
		{"its agent's folder, read as the terminal shows it", "", theirs.Name(), ""},
		{"another session's folder", e.keyOf("own"), theirs.Name(), "invalid"},
		{"a key of no session", "0123456789abcdef", theirs.Name(), "invalid"},
	} {
		if code := e.m.attachments(l, trm(ids[0]), c.key)([]string{c.file}); code != c.want {
			t.Errorf("%s: %q, not %q", c.name, code, c.want)
		}
	}
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	e.follows(t, ids[0], keyIn(oneHerdr, "w1:p2"))
	if code := e.m.attachments(l, trm(ids[0]), "")([]string{theirs.Name()}); code != "invalid" {
		t.Errorf("read as the terminal shows it, with the focus on another pane: %q", code)
	}
}

// showing has every terminal of a herdr's work in folder, herdr's own, and the pane in focus in pane.
type showing struct {
	*fronts
	folder string
}

func (p *showing) TakesFolders(context.Context) bool { return true }

func (p *showing) Folder(context.Context, string) (string, string, error) {
	return p.folder, "/", nil
}

func (p *showing) FolderInFront(ctx context.Context, id string) (string, string, int, error) {
	_, home, front, err := p.fronts.FolderInFront(ctx, id)
	return p.folder, home, front, err
}

// dropEnv is a terminal with herdr in front, in a folder of its own, a session of an agent that works
// in a second, in a pane, and the focus on a pane that works in a third.
func dropEnv(t *testing.T) (e *env, id string, terminal, agents, focused string) {
	t.Helper()
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p2"}
	e, ids, _ := paned(t, h, "one", "two")
	dir := func() string {
		d, err := filepath.EvalSymlinks(t.TempDir())
		if err != nil {
			t.Fatal(err)
		}
		return d
	}
	terminal, agents, focused = dir(), dir(), dir()
	e.m.terminals = &showing{fronts: e.m.terminals.(*fronts), folder: terminal}
	wasInner, wasAgents := innerFolder, agentsFolder
	t.Cleanup(func() { innerFolder, agentsFolder = wasInner, wasAgents })
	innerFolder = func(context.Context, int, string) (string, bool) { return focused, true }
	agentsFolder = func(p peer.Process) (string, bool) { return agents, p.PID == os.Getppid() }
	e.agentInPane(oneHerdr, "w1:p1", "s1")
	return e, ids[0], terminal, agents, focused
}

func (e *env) drop(id, key, shown, name string) (string, error) {
	e.t.Helper()
	w, err := e.m.openFile(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), key, IntoHere, shown, name, 1)
	if err != nil {
		return "", err
	}
	if err := w.Write([]byte("x")); err != nil {
		return "", err
	}
	return w.Commit()
}

func (e *env) folder(id, key string) (string, error) {
	f, _, err := e.m.terminalFolder(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), key)
	return f, err
}

// A file dropped on a session lands in the folder its agent works in, whatever has the focus; one
// dropped on the terminal in that of the pane in focus; and one dropped on the terminal's own session
// in the terminal's.
func TestADroppedFileLandsInTheSessionsFolder(t *testing.T) {
	e, id, terminal, agents, focused := dropEnv(t)
	e.agentLive(id, "own")
	for _, c := range []struct{ name, key, want string }{
		{"a session in a pane", e.keyOf("s1"), agents},
		{"the terminal", "", focused},
		{"the terminal's own session", e.keyOf("own"), terminal},
	} {
		shown, err := e.folder(id, c.key)
		if err != nil || shown != c.want {
			t.Errorf("%s: shown %q, %v, not %q", c.name, shown, err, c.want)
			continue
		}
		// Planted: a name that would leave the folder.
		if path, err := e.drop(id, c.key, shown, "../../a.txt"); err != nil || path != filepath.Join(c.want, ".._.._a.txt") {
			t.Errorf("%s: landed at %q, %v", c.name, path, err)
		}
	}
}

// Planted: a page that names a folder of its choosing for a session, the terminal's and the focused
// pane's among them; a key of no session, of one in a herdr this terminal does not show, and of
// another terminal; a guest who may type and has the key; and a paste, which goes to no session.
func TestADroppedFilesFolderIsTheEnginesWord(t *testing.T) {
	e, id, terminal, agents, focused := dropEnv(t)
	other := e.createTerminal("other")
	e.agentLive(other, "elsewhere")
	e.agentInPane(herdr.Server{PID: 6161, Start: 3}, "w1:p1", "unseen")
	key := e.keyOf("s1")
	for _, shown := range []string{terminal, focused, filepath.Dir(agents), t.TempDir()} {
		if path, err := e.drop(id, key, shown, "a.txt"); !errors.Is(err, ErrFolderChanged) {
			t.Errorf("a page's own folder %s: landed at %q, %v", shown, path, err)
		}
	}
	for name, key := range map[string]string{
		"no session": "0123456789abcdef", "another terminal": e.keyOf("elsewhere"), "a herdr not shown": e.keyOf("unseen"),
	} {
		if _, err := e.folder(id, key); resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("the folder by a key of %s: %v", name, err)
		}
		if _, err := e.drop(id, key, agents, "a.txt"); resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("a drop by a key of %s: %v", name, err)
		}
	}
	if _, err := e.m.openFile(context.Background(), e.lease(trm(id), protocol.ActTerminalAttach), trm(id), key, IntoPaste, "", "a.png", 1); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("a paste for a session: %v", err)
	}
	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	g := e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach)
	if _, _, err := e.m.terminalFolder(context.Background(), g, trm(id), key); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a guest was told the session's folder: %v", err)
	}
	if _, err := e.m.openFile(context.Background(), g, trm(id), key, IntoHere, agents, "a.txt", 1); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("a guest's drop on the session: %v", err)
	}
	for _, dir := range []string{terminal, agents, focused} {
		if got := names(t, dir); len(got) != 0 {
			t.Errorf("%s holds %q", dir, got)
		}
	}
}

// Planted: a session that works in a folder another user owns.
func TestADropOnASessionOnlyInTheUsersOwnFolder(t *testing.T) {
	e, id, _, agents, _ := dropEnv(t)
	owner := folderOwner
	folderOwner = func() int { return owner() + 1 }
	t.Cleanup(func() { folderOwner = owner })
	if path, err := e.drop(id, e.keyOf("s1"), agents, "a.txt"); resource.CodeOf(err) != resource.ErrPermissionDenied {
		t.Errorf("landed at %q, %v", path, err)
	}
	if got := names(t, agents); len(got) != 0 {
		t.Errorf("the folder holds %q", got)
	}
}

// Planted: a key the page still has once the Agent view is switched off. The terminal's own drop
// does not need the switch.
func TestADropByAKeyNeedsTheAgentView(t *testing.T) {
	e, id, _, agents, focused := dropEnv(t)
	key := e.keyOf("s1")
	e.m.cfg.AgentView = func() bool { return false }
	if got, err := e.folder(id, key); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("shown %q, %v", got, err)
	}
	if path, err := e.drop(id, key, agents, "a.txt"); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("landed at %q, %v", path, err)
	}
	if _, err := e.drop(id, "", focused, "a.txt"); err != nil {
		t.Errorf("the terminal's: %v", err)
	}
}

// The Files panel opens where a file dropped on the terminal goes: the focused pane's folder, not
// herdr's own.
func TestTheFilesPanelOpensInTheFocusedPanesFolder(t *testing.T) {
	e, id, _, _, focused := dropEnv(t)
	if fl, err := e.list(id, ""); err != nil || fl.Path != focused {
		t.Errorf("opened in %+v, %v, not %q", fl, err, focused)
	}
}

// Planted: an agent's process that ended and whose number another has by now.
func TestTheFolderOfAProcessIsNoLaterOnes(t *testing.T) {
	if runtime.GOOS != "linux" {
		t.Skip("Linux only")
	}
	_, start, ok := peer.Real.Status(os.Getpid())
	if !ok {
		t.Fatal("no start of this process")
	}
	if f, ok := folderOfProcess(peer.Process{PID: os.Getpid(), Start: start}); !ok {
		t.Errorf("its own folder: %q", f)
	}
	if f, ok := folderOfProcess(peer.Process{PID: os.Getpid(), Start: start - 1}); ok {
		t.Errorf("the folder of an earlier process of its number: %q", f)
	}
}

// Planted: a link on the way to the session's folder, and to the focused pane's. Neither is followed,
// as on the way to a terminal's.
func TestADropOnASessionFollowsNoLink(t *testing.T) {
	e, id, _, agents, _ := dropEnv(t)
	outside := filepath.Join(agents, "outside")
	if err := os.MkdirAll(filepath.Join(outside, "app"), 0o700); err != nil {
		t.Fatal(err)
	}
	work := filepath.Join(agents, "work")
	if err := os.Symlink(outside, work); err != nil {
		t.Fatal(err)
	}
	linked := filepath.Join(work, "app")
	agentsFolder = func(peer.Process) (string, bool) { return linked, true }
	innerFolder = func(context.Context, int, string) (string, bool) { return linked, true }
	for _, key := range []string{e.keyOf("s1"), ""} {
		if path, err := e.drop(id, key, linked, "a.txt"); resource.CodeOf(err) != resource.ErrPermissionDenied {
			t.Errorf("by key %q: landed at %q, %v", key, path, err)
		}
	}
	if got := names(t, filepath.Join(outside, "app")); len(got) != 0 {
		t.Errorf("the link's target holds %q", got)
	}
}

// A session whose folder is gone, or has a name that is not typed, has none, as a terminal then has:
// no other takes its place unsaid. A focused pane's leaves the terminal's, which the page shows.
func TestADropWhereTheFolderIsGone(t *testing.T) {
	e, id, terminal, agents, _ := dropEnv(t)
	gone := filepath.Join(agents, "gone")
	if err := os.Mkdir(gone, 0o700); err != nil {
		t.Fatal(err)
	}
	p := exec.Command("sleep", "60")
	p.Dir = gone
	if err := p.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = p.Process.Kill(); _ = p.Wait() })
	_, start, _ := peer.Real.Status(p.Process.Pid)
	works := peer.Process{PID: p.Process.Pid, Start: start}
	if f, ok := folderOfProcess(works); !ok || f != gone {
		t.Fatalf("before: %q, %v", f, ok)
	}
	if err := os.Remove(gone); err != nil {
		t.Fatal(err)
	}
	key := e.keyOf("s1")
	for name, f := range map[string]func(peer.Process) (string, bool){
		"gone":      func(peer.Process) (string, bool) { return folderOfProcess(works) },
		"not typed": func(peer.Process) (string, bool) { return agents + "/\x1b[2J", true },
	} {
		agentsFolder = f
		if got, err := e.folder(id, key); resource.CodeOf(err) != resource.ErrUnsupported {
			t.Errorf("%s: shown %q, %v", name, got, err)
		}
		if path, err := e.drop(id, key, terminal, "a.txt"); resource.CodeOf(err) != resource.ErrUnsupported {
			t.Errorf("%s: landed at %q, %v", name, path, err)
		}
	}
	for name, f := range map[string]func(context.Context, int, string) (string, bool){
		"gone":         func(context.Context, int, string) (string, bool) { return gone, true },
		"not said":     func(context.Context, int, string) (string, bool) { return "", false },
		"not a folder": func(context.Context, int, string) (string, bool) { return "/dev/null", true },
	} {
		innerFolder = f
		if got, err := e.folder(id, ""); err != nil || got != terminal {
			t.Errorf("the focused pane's %s: shown %q, %v", name, got, err)
		}
	}
}
