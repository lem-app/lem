// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"reflect"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/agentsetup"
	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Planted: everyone but the owner on a typing permit of their own asks for the list, whatever the
// streams' router let through, with a terminal, a share and a session there. Each is refused as
// for a terminal that does not exist.
func TestSessionsAreTheOwnersAlone(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	var on atomic.Bool
	on.Store(true)
	e.m.cfg.AgentView = on.Load
	id, other := e.createTerminal("one"), e.createTerminal("other")
	watcher := protocol.Principal{Issuer: owner.Issuer, Subject: "u_watcher", Tenant: owner.Tenant}
	if e.grantShare(shrA, id, watcher.Subject, protocol.RoleTerminalViewer, time.Hour, "Wim").State != resource.OpSucceeded ||
		e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	guestTypes(e, shrB, id)
	app := e.createApp(3000)
	elsewhere := e.lease(trm(id), protocol.ActTerminalAttach)
	elsewhere.g.Machine = "m_other"
	appRef, otherMachine := protocol.Ref{Kind: protocol.KindApp, ID: app}, protocol.Ref{Kind: protocol.KindMachine, ID: "m_other"}
	listElsewhere := e.lease(machine, protocol.ActSessionsList)
	listElsewhere.g.Machine = "m_other"
	for name, c := range map[string]struct {
		l   *fakeLease
		ref protocol.Ref
	}{
		"a guest who types, attached": {e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach), trm(id)},
		"a guest who watches":         {e.guestLease(watcher, shrA, trm(id), protocol.ActTerminalView), trm(id)},
		"another user":                {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: "u_x", Tenant: owner.Tenant}, "", trm(id), protocol.ActTerminalAttach), trm(id)},
		"another tenant's owner":      {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: owner.Subject, Tenant: "t_2"}, "", trm(id), protocol.ActTerminalAttach), trm(id)},
		"the owner by a share":        {e.guestLease(owner, shrB, trm(id), protocol.ActTerminalAttach), trm(id)},
		"the owner's view permit":     {e.lease(trm(id), protocol.ActTerminalView), trm(id)},
		"another terminal's permit":   {e.lease(trm(other), protocol.ActTerminalAttach), trm(id)},
		"another machine's terminal":  {elsewhere, trm(id)},
		"a terminal not here":         {e.lease(trm(resource.NewID(resource.PrefixTerminal, time.Now())), protocol.ActTerminalAttach), trm(id)},
		"an app's permit":             {e.lease(appRef, protocol.ActAppOpen), trm(id)},
		"an app":                      {e.lease(appRef, protocol.ActAppOpen), appRef},
		"the machine's, by a guest":   {e.guestLease(guest, shrB, machine, protocol.ActSessionsList), machine},
		"the machine's, by another":   {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: "u_x", Tenant: owner.Tenant}, "", machine, protocol.ActSessionsList), machine},
		"the machine's, by a share":   {e.guestLease(owner, shrB, machine, protocol.ActSessionsList), machine},
		"a permit to type, for all":   {e.lease(trm(id), protocol.ActTerminalAttach), machine},
		"to type in the machine":      {e.lease(machine, protocol.ActTerminalAttach), machine},
		"the list's, for a terminal":  {e.lease(machine, protocol.ActSessionsList), trm(id)},
		"the list of a terminal":      {e.lease(trm(id), protocol.ActSessionsList), trm(id)},
		"the list of another machine": {e.lease(otherMachine, protocol.ActSessionsList), otherMachine},
		"another machine's list":      {listElsewhere, machine},
	} {
		for _, every := range []bool{false, true} {
			if p, err := e.m.openSessions(c.l, c.ref, every); p != nil || resource.CodeOf(err) != resource.ErrNotFound {
				t.Errorf("%s, every pane %v: %v", name, every, err)
			}
		}
	}
	on.Store(false)
	if p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false); p != nil || resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("switched off: %v", err)
	}
	on.Store(true)
	if _, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false); err != nil {
		t.Errorf("the owner: %v", err)
	}
	if _, err := e.m.openSessions(e.lease(machine, protocol.ActSessionsList), machine, false); err != nil {
		t.Errorf("the owner, of the machine: %v", err)
	}
}

// Whatever the streams' router and the verifier let through, the list's permit opens no terminal,
// app, file or conversation, and runs nothing.
func TestTheListsPermitDoesNothingElse(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	app := e.createApp(3000)
	for _, ref := range []protocol.Ref{machine, trm(id)} {
		l := e.lease(ref, protocol.ActSessionsList)
		_, _, folder := e.m.terminalFolder(context.Background(), l, trm(id), "")
		_, file := e.m.openFile(context.Background(), l, trm(id), "", IntoPaste, "", "a.txt", 1)
		_, read := e.m.openRead(context.Background(), l, trm(id), "a.txt", false)
		_, list := e.m.listFolder(context.Background(), l, trm(id), "/")
		_, conversation := e.m.openAgent(l, trm(id), "", "", 0)
		for name, err := range map[string]error{
			"a terminal": openTerm(e, l, trm(id)), "an app": openApp(e, l, protocol.Ref{Kind: protocol.KindApp, ID: app}),
			"its folder": folder, "a file into it": file, "a file of it": read, "a folder of it": list, "its agent": conversation,
		} {
			if resource.CodeOf(err) != resource.ErrNotFound {
				t.Errorf("%s, by the list of %s: %v", name, ref.Kind, err)
			}
		}
		if o := e.apply(e.grant(ref, protocol.ActSessionsList), randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State == resource.OpSucceeded || o.Error == nil {
			t.Errorf("terminal.stop, by the list of %s: %+v", ref.Kind, o)
		}
	}
}

// agentHere links an agent of terminal id to the engine and has it say lines.
func (e *env) agentHere(id string) (say func(lines ...string)) {
	e.t.Helper()
	say, _ = e.agentUntil(id)
	return say
}

// agentUntil is agentHere for an agent that ends before the test does.
func (e *env) agentUntil(id string) (say func(lines ...string), end func()) {
	e.t.Helper()
	dir, err := os.MkdirTemp("", "ls")
	if err != nil {
		e.t.Fatal(err)
	}
	sock := filepath.Join(dir, "a", "s")
	ctx, cancel := context.WithCancel(context.Background())
	served, ran := make(chan struct{}), make(chan struct{})
	go func() {
		defer close(served)
		_ = agent.Serve(ctx, agent.Config{Hub: e.m.agents, Socket: sock, Logf: func(string, ...any) {},
			Terminal: func(context.Context, int) (string, error) { return id, nil }})
	}()
	in, w := io.Pipe()
	r, out := io.Pipe()
	go func() {
		defer close(ran)
		agent.Link{Socket: sock, Min: 10 * time.Millisecond}.Run(ctx, in, out)
	}()
	end = sync.OnceFunc(func() {
		cancel()
		_, _, _ = w.Close(), r.Close(), in.Close()
		<-served
		<-ran
		_ = os.RemoveAll(dir)
	})
	e.t.Cleanup(end)
	var linked struct {
		T string
		N int
	}
	d := json.NewDecoder(r)
	for linked.T != "linked" {
		if err := d.Decode(&linked); err != nil {
			e.t.Fatal(err)
		}
	}
	go func() { _, _ = io.Copy(io.Discard, io.MultiReader(d.Buffered(), r)) }()
	return func(lines ...string) {
		for _, l := range lines {
			// A begin names the link it is for.
			_, _ = io.WriteString(w, strings.Replace(l, `"n":0`, fmt.Sprintf(`"n":%d`, linked.N), 1)+"\n")
		}
	}, end
}

func agentBegins(id, cwd string) []string {
	return []string{fmt.Sprintf(`{"t":"begin","n":0,"session":{"agent":"claude-code","version":"2","id":%q,"cwd":%q}}`, id, cwd), `{"t":"live"}`}
}

func agentState(status string) string {
	return fmt.Sprintf(`{"t":"event","event":{"kind":"state","status":%q}}`, status)
}

// list is the next list, within the time a test has.
func (p *SessionsPage) list(t *testing.T) (l sessionList, err error) {
	t.Helper()
	got := make(chan struct{})
	var line []byte
	go func() { defer close(got); line, err = p.Next() }()
	select {
	case <-got:
	case <-time.After(20 * time.Second):
		t.Fatal("no list came")
	}
	if err == nil {
		if jerr := json.Unmarshal(line, &l); jerr != nil || line[len(line)-1] != '\n' {
			t.Fatalf("%s: %v", line, jerr)
		}
	}
	return l, err
}

// until reads lists until one is as ok says.
func (p *SessionsPage) until(t *testing.T, what string, ok func(sessionList) bool) sessionList {
	t.Helper()
	for end := time.Now().Add(20 * time.Second); time.Now().Before(end); {
		l, err := p.list(t)
		if err != nil {
			t.Fatalf("%s: %v", what, err)
		}
		if ok(l) {
			return l
		}
	}
	t.Fatalf("never came: %s", what)
	return sessionList{}
}

// claudeSays writes what Claude Code has of session id, for the process the engine takes the
// agent to be: this test's parent, as the test links to the engine itself (agentHere).
func (e *env) claudeSays(id, name string) (file string) {
	e.t.Helper()
	if e.m.cfg.AgentSetup.Claude == nil {
		e.m.cfg.AgentSetup.Claude = &agentsetup.Setup{ConfigDir: e.t.TempDir()}
	}
	file = filepath.Join(e.m.cfg.AgentSetup.Claude.ConfigDir, "sessions", fmt.Sprintf("%d.json", os.Getppid()))
	_ = os.MkdirAll(filepath.Dir(file), 0o700)
	if err := os.WriteFile(file, []byte(fmt.Sprintf(`{"pid":%d,"sessionId":%q,"name":%q,"nameSource":"auto"}`, os.Getppid(), id, name)), 0o600); err != nil {
		e.t.Fatal(err)
	}
	return file
}

// A page is told of a session as it begins, changes and ends, and of a title as Claude Code gives
// it, though nothing tells the engine of that.
func TestSessionsFollowed(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	e.claudeSays("another", "Not this one's")
	id := e.createTerminal("one")
	say := e.agentHere(id)
	say(agentBegins("s1", "/home/u/shop")...)
	for end := time.Now().Add(10 * time.Second); len(e.m.agents.Live()) == 0; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no session")
		}
	}
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	l, err := p.list(t)
	if err != nil || len(l.Sessions) != 1 || l.More {
		t.Fatalf("%+v, %v", l, err)
	}
	first := l.Sessions[0]
	if first.Terminal != id || first.Folder != "/home/u/shop" || first.State != agent.Idle || first.Since == 0 || first.Title != "shop" {
		t.Fatalf("%+v", first)
	}
	e.claudeSays("s1", "Fix the login")
	p.until(t, "its title", func(l sessionList) bool { return l.Sessions[0].Title == "Fix the login" })
	say(agentState("busy"))
	p.until(t, "it works", func(l sessionList) bool {
		return l.Sessions[0].State == agent.Working && l.Sessions[0].Title == "Fix the login"
	})

	// Planted: it changes its mind without end. The page is sent no more than one list a floor.
	began, lists, flooded := time.Now(), 0, make(chan struct{})
	go func() {
		for time.Since(began) < 4*sessionsFloor {
			say(agentState("waiting"), agentState("busy"))
			time.Sleep(time.Millisecond)
		}
		close(flooded)
		say(agentState("waiting"))
	}()
	p.until(t, "it waits", func(l sessionList) bool {
		lists++
		select {
		case <-flooded:
			return l.Sessions[0].State == agent.Blocked
		default:
			return false
		}
	})
	if most := int(time.Since(began)/sessionsFloor) + 2; lists > most {
		t.Fatalf("%d lists in %v", lists, time.Since(began))
	}
	say(agentBegins("s2", "/")...)
	if l := p.until(t, "another", func(l sessionList) bool { return l.Sessions[0].Title != "Fix the login" }); l.Sessions[0].Title != "/" {
		t.Fatalf("%+v", l)
	}
	p.Close()
	if _, err := p.list(t); !errors.Is(err, agent.ErrClosed) {
		t.Fatalf("closed: %v", err)
	}
}

// A title goes with the file that has it, and when that names another session. Over a file caught
// half written it stays. Planted: one that is never whole again, which keeps it no longer than
// titleKept.
func TestATitleGoesWithItsFile(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	file := e.claudeSays("s1", "Fix the login")
	say := e.agentHere(id)
	say(agentBegins("s1", "/home/u/shop")...)
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	p.until(t, "the session", func(l sessionList) bool { return len(l.Sessions) == 1 })
	p.Close() // made by hand from here on
	for p.list(t); !errors.Is(err, agent.ErrClosed); _, err = p.list(t) {
	}
	is := func(what, want string) {
		t.Helper()
		var l sessionList
		if err := json.Unmarshal(p.line(), &l); err != nil || len(l.Sessions) != 1 || l.Sessions[0].Title != want {
			t.Fatalf("%s: %+v, %v", what, l, err)
		}
	}
	tear := func() {
		t.Helper()
		if err := os.WriteFile(file, []byte(`{"pid":1,"sess`), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	is("its own", "Fix the login")
	tear()
	is("torn", "Fix the login")
	// Planted: the session was taken up again by another process, whose own file is not whole yet.
	// What the first one called it is not this one's.
	run := agentRun{os.Getppid(), "s1"}
	kept := p.titles[run]
	p.titles = map[agentRun]title{{run.pid + 1, run.id}: kept}
	is("another process's", "shop")
	p.titles = map[agentRun]title{run: kept}
	is("torn, its own again", "Fix the login")
	was := p.titles[run]
	was.read = was.read.Add(-titleKept)
	p.titles[run] = was
	is("never whole again", "shop")
	is("still torn", "shop")
	e.claudeSays("s1", "Fix the login")
	is("whole", "Fix the login")
	e.claudeSays("s2", "Another")
	is("another session's", "shop")
	tear()
	is("torn, and nothing to keep", "shop")
	e.claudeSays("s1", "Fix the login")
	is("whole", "Fix the login")
	// Planted: what the plugin called it, taken back while the file is torn. It was not the file's.
	sends := func(title string) {
		t.Helper()
		say(fmt.Sprintf(`{"t":"title","title":%q}`, title))
		for end := time.Now().Add(10 * time.Second); e.m.agents.Live()[0].Title != title; time.Sleep(time.Millisecond) {
			if time.Now().After(end) {
				t.Fatalf("the title never came: %q", title)
			}
		}
	}
	sends("The plugin's")
	is("the plugin's", "The plugin's")
	tear()
	sends("")
	is("taken back", "shop")
	e.claudeSays("s1", "Fix the login")
	is("whole", "Fix the login")
	if err := os.Remove(file); err != nil {
		t.Fatal(err)
	}
	is("gone", "shop")
}

// Planted: a session in a pane that no terminal shows. The list has it in no row: a pane's key is
// no terminal's id, and tells of the multiplexer's own numbers.
func TestSessionsOfAPaneNotShown(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	e.agentHere("herdr:1.2")(agentBegins("hidden", "/w")...)
	e.agentHere(id)(agentBegins("s1", "/w")...)
	for end := time.Now().Add(10 * time.Second); len(e.m.agents.Live()) != 2; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no sessions")
		}
	}
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	if l, err := p.list(t); err != nil || len(l.Sessions) != 1 || l.Sessions[0].Terminal != id {
		t.Fatalf("%+v, %v", l, err)
	}
	if l, err := e.sessionsOf(id, true).list(t); err != nil || rowsOf(l) != "w in "+id {
		t.Fatalf("of every pane: %+v, %v", l, err)
	}
}

// A terminal that shows a pane's session has that session's title in its row, or its folder's name,
// and never the title of the session of the terminal's own, which is there all the while.
func TestAFollowedPanesRowHasItsOwnTitle(t *testing.T) {
	h := &fakeHerdr{client: oneHerdr, focusAt: oneHerdr, pane: "w1:p2"}
	e, ids, p := paned(t, h, "one")
	id, pane := ids[0], keyIn(oneHerdr, "w1:p1")
	e.agentHere(id)(append([]string{agentBegins("own", "/own")[0], `{"t":"title","title":"The terminal's own"}`}, `{"t":"live"}`)...)
	say := e.agentHere(pane)
	say(agentBegins("paned", "/barn")...)
	for end := time.Now().Add(10 * time.Second); len(e.m.agents.Live()) != 2; time.Sleep(time.Millisecond) {
		if time.Now().After(end) {
			t.Fatal("no sessions")
		}
	}
	is := func(what, folder, title string) {
		t.Helper()
		l := p.until(t, what, func(l sessionList) bool { return len(l.Sessions) == 1 && l.Sessions[0].Folder == folder })
		for l.Sessions[0].Title != title && l.Sessions[0].Title != "The terminal's own" {
			l = p.until(t, what, func(sessionList) bool { return true })
		}
		if l.Sessions[0].Title != title {
			t.Fatalf("%s: %+v", what, l)
		}
	}
	is("its own", "/own", "The terminal's own")
	h.set(func(h *fakeHerdr) { h.pane = "w1:p1" })
	is("the pane's, with no title", "/barn", "barn")
	say(`{"t":"title","title":"The pane's"}`)
	is("the pane's", "/barn", "The pane's")
	h.set(func(h *fakeHerdr) { h.pane = "w1:p2" })
	is("its own again", "/own", "The terminal's own")
}

// Planted: the permit, the terminal or the switch goes with the list still read. It ends, and
// nothing more of the machine is told.
func TestSessionsEndWithTheirPermit(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	var on atomic.Bool
	on.Store(true)
	e.m.cfg.AgentView = on.Load
	id, other := e.createTerminal("one"), e.createTerminal("other")
	say := e.agentHere(other)
	say(agentBegins("s1", "/w")...)
	n := 0
	for _, c := range []struct {
		name string
		stop func(l *fakeLease)
		want error
	}{
		{"its connection ended", func(l *fakeLease) { l.end() }, agent.ErrClosed},
		// Nobody was told yet: found as the next list is made.
		{"the permit ended", func(l *fakeLease) {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.live = false
		}, agent.ErrOff},
		{"it is a guest's by now", func(l *fakeLease) {
			l.mu.Lock()
			defer l.mu.Unlock()
			l.g.Principal = guest
		}, agent.ErrOff},
		// The last: the engine ends its agents' links for it.
		{"switched off", func(*fakeLease) { on.Store(false) }, agent.ErrOff},
	} {
		leases := []*fakeLease{e.lease(trm(id), protocol.ActTerminalAttach), e.lease(machine, protocol.ActSessionsList)}
		pages := make([]*SessionsPage, len(leases))
		for i, l := range leases {
			p, err := e.m.openSessions(l, l.g.Scopes[0].Resource, false)
			if err != nil {
				t.Fatal(err)
			}
			p.until(t, c.name, func(l sessionList) bool { return len(l.Sessions) == 1 && l.Sessions[0].Terminal == other })
			pages[i] = p
		}
		for _, l := range leases {
			c.stop(l)
		}
		// Something to tell, and what the switch leaves of the link: it may have ended it.
		n++
		say(agentState([]string{"busy", "waiting"}[n%2]))
		for i, p := range pages {
			if got, err := p.list(t); !errors.Is(err, c.want) {
				t.Errorf("%s, by %s: %+v, %v", c.name, leases[i].g.Scopes[0].Actions[0], got, err)
			}
			p.Close()
		}
	}
	on.Store(true)
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	p.until(t, "the list", func(sessionList) bool { return true })
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatal(o.Error)
	}
	if got, err := p.list(t); !errors.Is(err, agent.ErrClosed) {
		t.Fatalf("its terminal ended: %+v, %v", got, err)
	}
	// Nor is any of them told of a change any more.
	if n := reflect.ValueOf(e.m.agents).Elem().FieldByName("watchers").Len(); n != 0 {
		t.Fatalf("%d still watch", n)
	}
}

// Planted: names and folders of any length, with escapes, line ends, characters that turn the text
// round or do not show, and bytes that are no text.
func TestSessionTextIsCleaned(t *testing.T) {
	for _, c := range []struct{ name, cwd, title, folder string }{
		{"Fix the login", "/home/u/shop", "Fix the login", "/home/u/shop"},
		{"a\x1b]0;evil\a\x1b[31mb\u009bc", "/w\x1b[2J/x", "a]0;evil[31mbc", "/w[2J/x"},
		{"one\r\ntwo\tthree\u2028four\u2029\v five  ", "/a\nb", "one two three four five", "/a b"},
		{"\u202egnp.exe\u2066\u200b\ufeff\u200d", "/x\u202ey", "gnp.exe", "/xy"},
		{"a \u200b b", "/a \u200b b", "a b", "/a b"},
		{"\xff\xfeok\xc3", "/\xffz", "ok", "/z"},
		{"\x1b\u200b \n", "/home/u/shop\u202e", "shop", "/home/u/shop"},
		{"", "/", "/", "/"},
		{"<b>&\"'\\", "/<b>", "<b>&\"'\\", "/<b>"},
		{strings.Repeat("é", 4000), "/" + strings.Repeat("é", 2000) + "/end", strings.Repeat("é", wire.MaxSessionTitle/2),
			"…" + strings.Repeat("é", (wire.MaxSessionFolder-3-4)/2) + "/end"},
	} {
		r := sessionRow(agent.Live{Cwd: c.cwd}, c.name)
		if r.Title != c.title || r.Folder != c.folder {
			t.Errorf("%q in %q: %q in %q", c.name, c.cwd, r.Title, r.Folder)
		}
		if len(r.Title) > wire.MaxSessionTitle || len(r.Folder) > wire.MaxSessionFolder || !utf8.ValidString(r.Title+r.Folder) {
			t.Errorf("%q: %d and %d bytes", c.name, len(r.Title), len(r.Folder))
		}
	}
}

// Planted: more sessions than a list has room for, by number and by size. Those that wait for a
// person are kept, and the page is told that there are others.
func TestSessionsAreBounded(t *testing.T) {
	made := func(n int, folder string) []SessionRow {
		rows := make([]SessionRow, n)
		for i := range rows {
			rows[i] = SessionRow{Terminal: fmt.Sprintf("trm_%03d", i), Title: strings.Repeat(`"`, wire.MaxSessionTitle), Folder: folder,
				State: []string{agent.Idle, agent.Working, agent.Blocked}[i%3], Since: int64(i)}
		}
		return rows
	}
	read := func(rows []SessionRow) (l sessionList) {
		t.Helper()
		line := encodeSessions(rows, nil)
		if err := json.Unmarshal(line, &l); err != nil || len(line) > wire.MaxSessionsLine || len(l.Sessions) > wire.MaxSessions {
			t.Fatalf("%d rows in %d bytes: %v", len(l.Sessions), len(line), err)
		}
		return l
	}
	if l := read(made(wire.MaxSessions, "/w")); len(l.Sessions) != wire.MaxSessions || l.More {
		t.Fatalf("%d of %d, more %v", len(l.Sessions), wire.MaxSessions, l.More)
	}
	for _, folder := range []string{"/w", strings.Repeat(`"`, wire.MaxSessionFolder)} {
		l := read(made(3*wire.MaxSessions, folder))
		if !l.More || len(l.Sessions) < 32 {
			t.Fatalf("%d rows, more %v", len(l.Sessions), l.More)
		}
		for i, s := range l.Sessions {
			if s.State != agent.Blocked || i > 0 && s.Since > l.Sessions[i-1].Since {
				t.Fatalf("row %d: %+v", i, s)
			}
		}
	}
	if got := string(encodeSessions([]SessionRow{}, nil)); got != `{"sessions":[],"more":false}`+"\n" {
		t.Fatalf("none: %s", got)
	}
}

// The title is the one the session's own plugin sent, cleaned as any is, else for Claude Code's
// alone what Claude keeps, else the folder's name. Planted: a file of Claude's that names the
// session of another agent's process.
func TestATitleIsThePluginsFirst(t *testing.T) {
	parallel(t)
	e := newEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	id := e.createTerminal("one")
	e.claudeSays("s1", "Claude's own")
	say := e.agentHere(id)
	p, err := e.m.openSessions(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), false)
	if err != nil {
		t.Fatal(err)
	}
	is := func(what, want string) {
		t.Helper()
		p.until(t, what, func(l sessionList) bool { return len(l.Sessions) == 1 && l.Sessions[0].Title == want })
	}
	title := func(s string) string {
		b, err := json.Marshal(map[string]string{"t": "title", "title": s})
		if err != nil {
			t.Fatal(err)
		}
		return string(b)
	}
	say(agentBegins("s1", "/home/u/shop")...)
	is("what Claude keeps", "Claude's own")
	say(title("The plugin's"))
	is("the plugin's", "The plugin's")
	say(title("a\x1b]0;evil\a\r\nb\u202egnp\u200b <b>" + strings.Repeat("é", 1000)))
	is("cleaned and cut", "a]0;evil bgnp <b>"+strings.Repeat("é", (wire.MaxSessionTitle-len("a]0;evil bgnp <b>"))/2))
	say(title("\x1b\u200b\n"))
	is("nothing left of it", "shop")
	say(title(""))
	is("taken back", "Claude's own")

	other := agentBegins("s1", "/home/u/barn")
	other[0] = strings.Replace(other[0], "claude-code", "opencode", 1)
	say(other...)
	is("another agent's", "barn")
	say(title("Its own"))
	is("the title it sent", "Its own")

	// Planted: it changes its title without end. The page is sent no more than one list a floor.
	began, lists := time.Now(), 0
	go func() {
		for i := 0; time.Since(began) < 4*sessionsFloor; i++ {
			say(title(fmt.Sprint("n", i)))
			time.Sleep(time.Millisecond)
		}
		say(title("at last"))
	}()
	p.until(t, "the last of many", func(l sessionList) bool {
		lists++
		return l.Sessions[0].Title == "at last"
	})
	if most := int(time.Since(began)/sessionsFloor) + 2; lists > most {
		t.Fatalf("%d lists in %v", lists, time.Since(began))
	}
}
