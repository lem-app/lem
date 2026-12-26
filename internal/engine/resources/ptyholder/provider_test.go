// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package ptyholder

import (
	"context"
	"encoding/json"
	"errors"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
)

func TestProviderLifecycle(t *testing.T) {
	h := startHolder(t, nil)
	boot := "boot-1"
	p := &Provider{Client: h.c, BootID: func() (string, error) { return boot, nil }}
	c := ctx(t)

	if caps := p.Capabilities(c); !caps.Available || caps.Provider != "holder" ||
		!caps.Has[provider.CapTermPersistent] || !caps.Has[provider.CapTermSurvivesEngineRestart] {
		t.Fatalf("capabilities: %+v", caps)
	}
	if _, err := p.Create(c, "lem-x", resource.TerminalSpec{Cols: 80, Rows: 24}); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("a bad id: %v", err)
	}
	if _, err := p.Create(c, termID(), resource.TerminalSpec{Cols: 1, Rows: 24}); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("one column: %v", err)
	}
	if _, err := p.Create(c, termID(), resource.TerminalSpec{Cols: 80, Rows: 24, Cwd: "relative"}); resource.CodeOf(err) != resource.ErrInvalidArgument {
		t.Errorf("a relative cwd: %v", err)
	}

	id := termID()
	st, err := p.Create(c, id, resource.TerminalSpec{Cols: 90, Rows: 20})
	if err != nil || st.State != resource.TermRunning || st.Local == nil {
		t.Fatalf("create: %+v, %v", st, err)
	}
	want := resource.TerminalLocal{Session: "lem-" + id, ServerPID: h.cmd.Process.Pid, ServerStart: st.Local.ServerStart, BootID: boot}
	if *st.Local != want || st.Local.ServerStart == 0 {
		t.Fatalf("local: %+v, want %+v", *st.Local, want)
	}
	// What state.json holds of a terminal keeps its members: an engine before this one reads
	// the same file after a rollback.
	js, _ := json.Marshal(st.Local)
	var members map[string]any
	_ = json.Unmarshal(js, &members)
	for _, k := range []string{"session", "initial_pane", "server_pid", "server_start", "boot_id"} {
		if _, ok := members[k]; !ok || len(members) != 5 {
			t.Errorf("the persisted terminal state lost %q or gained a member: %s", k, js)
		}
	}
	if again, err := p.Create(c, id, resource.TerminalSpec{Cols: 80, Rows: 24}); err != nil || *again.Local != want {
		t.Errorf("a second create of the id: %+v, %v", again, err)
	}
	if cols, rows, err := p.ViewSize(c, id); err != nil || cols != 90 || rows != 20 {
		t.Errorf("view size: %d %d %v", cols, rows, err)
	}

	// A terminal the engine has no record of is an orphan, and can be adopted.
	stray := termID()
	h.create(stray)
	recorded := map[string]resource.TerminalLocal{id: *st.Local}
	got, orphans, err := p.Observe(c, recorded)
	if err != nil || got[id].State != resource.TermRunning || !slices.Equal(orphans, []string{stray}) {
		t.Fatalf("observe: %+v, %v, %v", got, orphans, err)
	}
	if ad, err := p.Adopt(c, stray); err != nil || ad.State != resource.TermRunning || ad.Local.Session != "lem-"+stray || ad.Local.ServerPID != want.ServerPID {
		t.Errorf("adopt: %+v, %v", ad, err)
	}
	if _, err := p.Adopt(c, termID()); resource.CodeOf(err) != resource.ErrNotFound {
		t.Errorf("adopt of a terminal that is not there: %v", err)
	}
	recorded[stray] = *st.Local

	// Exited, with its exit status, once; the holder then no longer has it, and a terminal
	// this holder does not have ended.
	ty, err := p.Type(c, id, false)
	if err != nil {
		t.Fatal(err)
	}
	f := follow(&ty.View)
	if err := ty.Input([]byte("exit 5\n")); err != nil {
		t.Fatal(err)
	}
	<-f.done
	got, _, err = p.Observe(c, recorded)
	if err != nil || got[id].State != resource.TermExited || got[id].ExitCode == nil || *got[id].ExitCode != 5 || got[stray].State != resource.TermRunning {
		t.Fatalf("observe after exit: %+v, %v", got, err)
	}
	got, _, err = p.Observe(c, recorded)
	if err != nil || got[id].State != resource.TermExited || got[id].ExitCode != nil {
		t.Fatalf("observe of a terminal the holder forgot: %+v, %v", got, err)
	}

	// Stop is idempotent.
	for range 2 {
		if err := p.Stop(c, stray); err != nil {
			t.Fatalf("stop: %v", err)
		}
	}
	if got, _, _ := p.Observe(c, recorded); got[stray].State != resource.TermExited {
		t.Errorf("observe after stop: %+v", got[stray])
	}

	// Another boot: lost, whatever the holder says.
	live := termID()
	lst, err := p.Create(c, live, resource.TerminalSpec{Cols: 80, Rows: 24})
	if err != nil {
		t.Fatal(err)
	}
	recorded = map[string]resource.TerminalLocal{live: *lst.Local}
	boot = "boot-2"
	if got, _, err := p.Observe(c, recorded); err != nil || got[live].State != resource.TermLost {
		t.Errorf("observe after a reboot: %+v, %v", got, err)
	}
	boot = "boot-1"

	// Another run of the holder on the same socket: every terminal of the old one is lost.
	h.stop()
	if _, _, err := p.Observe(c, recorded); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Errorf("observe with the holder down: %v", err)
	}
	boot = "boot-2"
	if got, _, err := p.Observe(c, recorded); err == nil || got[live].State != resource.TermLost {
		t.Errorf("observe with the holder down after a reboot: %+v, %v", got, err)
	}
	boot = "boot-1"
	if caps := p.Capabilities(c); caps.Available || caps.Reason == "" {
		t.Errorf("capabilities with the holder down: %+v", caps)
	}
	h2 := launch(t, h.root, h.cfg)
	h2.waitUp()
	got, orphans, err = p.Observe(c, recorded)
	if err != nil || got[live].State != resource.TermLost || len(orphans) != 0 {
		t.Errorf("observe under a new holder: %+v, %v, %v", got, orphans, err)
	}
}

func TestProviderStartsTheHolderWhenItDoesNotAnswer(t *testing.T) {
	root := newRoot(t)
	tc := baseConfig(root)
	calls := 0
	p := &Provider{Client: &Client{Socket: tc.Socket}, BootID: func() (string, error) { return "b", nil }}
	p.Ensure = func(context.Context) error {
		calls++
		launch(t, root, tc).waitUp()
		return nil
	}
	st, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24})
	if err != nil || st.State != resource.TermRunning || calls != 1 {
		t.Fatalf("create with no holder running: %+v, %v, %d starts", st, err, calls)
	}
	if _, err := p.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24}); err != nil || calls != 1 {
		t.Errorf("create with the holder running: %v, %d starts", err, calls)
	}

	failing := &Provider{Client: &Client{Socket: baseConfig(newRoot(t)).Socket}, Ensure: func(context.Context) error { return errors.New("no service manager") }}
	if _, err := failing.Create(ctx(t), termID(), resource.TerminalSpec{Cols: 80, Rows: 24}); resource.CodeOf(err) != resource.ErrUnavailable {
		t.Errorf("create when the holder cannot be started: %v", err)
	}
}

// A holder that answers and cannot say where a terminal works is one an update left running:
// its restart brings folders. One that says it can, or does not answer, is not.
func TestFoldersNeedRestartOnlyForAnOlderHolder(t *testing.T) {
	c := context.Background()
	p := &Provider{Client: &Client{Socket: "/nonexistent/holder.sock"}}
	if p.FoldersNeedRestart(c) {
		t.Fatal("a holder that does not answer was called old")
	}
	p.Client.last.Store(&Info{V: Version, Emulator: true, Colours: true, Rows: 1 << RowsVersion, Whose: true})
	if !p.FoldersNeedRestart(c) || p.TakesFolders(c) {
		t.Fatal("a holder without folders was not called old")
	}
	if got := p.Client.last.Load().Lacks(); !slices.Equal(got, []string{"folders", "fronts"}) {
		t.Fatalf("lacks %q", got)
	}
	p.Client.last.Store(&Info{V: Version, Emulator: true, Colours: true, Rows: 1 << RowsVersion, Whose: true, Folders: true})
	if p.FoldersNeedRestart(c) || !slices.Equal(p.Client.last.Load().Lacks(), []string{"fronts"}) {
		t.Fatal("a holder with folders and not fronts was called old for folders, or not for fronts")
	}
	p.Client.last.Store(&Info{V: Version, Emulator: true, Colours: true, Rows: 1 << RowsVersion, Folders: true, Fronts: true})
	if got := p.Client.last.Load().Lacks(); !slices.Equal(got, []string{"agents"}) {
		t.Fatalf("a holder that cannot say whose a process is lacks %q", got)
	}
	p.Client.last.Store(&Info{V: Version, Emulator: true, Colours: true, Rows: 1 << RowsVersion, Whose: true, Folders: true, Fronts: true})
	if len(p.Client.last.Load().Lacks()) != 0 {
		t.Fatal("a holder with every ability was called old")
	}
}
