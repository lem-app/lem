// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"bufio"
	"context"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/unix"

	"github.com/lem-app/lem/internal/engine/resources/agent"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// The owner's message may name a picture pasted and a file dropped, as they arrived.
func TestAttachedFilesTheOwnerSent(t *testing.T) {
	parallel(t)
	e, id, _ := fileEnv(t)
	pasted, err := e.put(id, IntoPaste, "shot.png", "png")
	if err != nil {
		t.Fatal(err)
	}
	dropped, err := e.put(id, IntoHere, "notes one.txt", "text")
	if err != nil {
		t.Fatal(err)
	}
	folder, _ := e.shown(id, IntoHere)
	if err := os.MkdirAll(filepath.Join(folder, "src", "deep"), 0o700); err != nil {
		t.Fatal(err)
	}
	inside := filepath.Join(folder, "src", "deep", "main.go")
	if err := os.WriteFile(inside, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	check := e.m.attachments(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "")
	if code := check([]string{pasted, dropped, inside}); code != "" {
		t.Fatalf("the owner's files: %q", code)
	}
}

// Planted: a guest who may type names a file the owner pasted. The agent would read it for them,
// though only the owner may put files on the machine.
func TestAttachedFilesRefusedToAGuest(t *testing.T) {
	parallel(t)
	e, id, _ := fileEnv(t)
	pasted, err := e.put(id, IntoPaste, "shot.png", "png")
	if err != nil {
		t.Fatal(err)
	}
	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	guestTypes(e, shrB, id)
	for name, l := range map[string]*fakeLease{
		"a guest who types":    e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach),
		"the owner by a share": e.guestLease(owner, shrB, trm(id), protocol.ActTerminalAttach),
	} {
		if code := e.m.attachments(l, trm(id), "")([]string{pasted}); code != "unsupported" {
			t.Errorf("%s: %q", name, code)
		}
	}
	// Asked for each action: a permit that is a guest's by now names none.
	l := e.lease(trm(id), protocol.ActTerminalAttach)
	check := e.m.attachments(l, trm(id), "")
	if code := check([]string{pasted}); code != "" {
		t.Fatalf("before: %q", code)
	}
	l.mu.Lock()
	l.g.Principal = guest
	l.mu.Unlock()
	if code := check([]string{pasted}); code != "unsupported" {
		t.Fatalf("after: %q", code)
	}
}

// Planted: paths outside the paste folder and the terminal's folder, out of them by "..", or by a
// link, and what is no file. The agent is handed none of them.
func TestAttachedFilesOnlyFromThePasteFolderAndTheTerminals(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	pasted, err := e.put(id, IntoPaste, "shot.png", "png")
	if err != nil {
		t.Fatal(err)
	}
	// The home folder, the paste folder in it, are outside the folder the terminal works in.
	folder := filepath.Join(home, "work")
	if err := os.Mkdir(folder, 0o700); err != nil {
		t.Fatal(err)
	}
	e.cdInto(id, folder)
	secret := filepath.Join(home, "secret.key")
	write := func(p string) string {
		t.Helper()
		if err := os.WriteFile(p, []byte("k"), 0o600); err != nil {
			t.Fatal(err)
		}
		return p
	}
	write(secret)
	link := func(to, at string) string {
		t.Helper()
		if err := os.Symlink(to, at); err != nil {
			t.Fatal(err)
		}
		return at
	}
	paste := filepath.Dir(pasted)
	if err := os.Mkdir(filepath.Join(folder, "sub"), 0o700); err != nil {
		t.Fatal(err)
	}
	other := t.TempDir()
	check := e.m.attachments(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "")
	for name, p := range map[string]string{
		"a file of the home folder":            secret,
		"a file elsewhere":                     write(filepath.Join(other, "x")),
		"out of the folder by ..":              filepath.Join(folder, "..", filepath.Base(secret)),
		"a link in the folder":                 link(secret, filepath.Join(folder, "key")),
		"a link to a folder in the folder":     filepath.Join(link(home, filepath.Join(folder, "home")), filepath.Base(secret)),
		"a link in the paste folder":           link(secret, filepath.Join(paste, "paste-0.png")),
		"a file of the paste folder not Lem's": write(filepath.Join(paste, "mine.png")),
		"the terminal's folder itself":         folder,
		"a folder in it":                       filepath.Join(folder, "sub"),
		"no such file":                         filepath.Join(folder, "none"),
		"a relative path":                      "shot.png",
		"a name with an escape":                write(filepath.Join(folder, "a\x1b[2Jb")),
	} {
		if code := check([]string{p}); code != "invalid" {
			t.Errorf("%s (%s): %q", name, p, code)
		}
		// One bad among good ones refuses the message.
		if code := check([]string{pasted, p}); code != "invalid" {
			t.Errorf("%s after a good one: %q", name, code)
		}
	}
}

// Through the whole way a page's action goes, with a plugin linked that takes files: a guest's
// message with files is refused and the plugin hears nothing of it, and only the owner's page is
// told that the session takes files.
func TestAttachedFilesAGuestSendsReachNoPlugin(t *testing.T) {
	parallel(t)
	e, id, _ := fileEnv(t)
	e.m.cfg.AgentView = func() bool { return true }
	pasted, err := e.put(id, IntoPaste, "shot.png", "png")
	if err != nil {
		t.Fatal(err)
	}
	dir, err := os.MkdirTemp("", "ag")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(dir) })
	sock := filepath.Join(dir, "run", "agent.sock")
	ctx, cancel := context.WithCancel(context.Background())
	served := make(chan error, 1)
	go func() {
		served <- agent.Serve(ctx, agent.Config{Hub: e.m.agents, Socket: sock, Logf: t.Logf,
			Terminal: func(context.Context, int) (string, error) { return id, nil }})
	}()
	t.Cleanup(func() { cancel(); <-served })
	var c net.Conn
	if !eventually(10*time.Second, func() bool { c, err = net.Dial("unix", sock); return err == nil }) {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = c.Close() })
	in := bufio.NewReader(c)
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	say := func(l string) { _, _ = c.Write([]byte(l + "\n")) }
	say(`{"t":"hello","v":1}`)
	if l, _ := in.ReadString('\n'); strings.TrimSpace(l) != `{"t":"linked"}` {
		t.Fatalf("hello was answered %q", l)
	}
	say(`{"t":"begin","conv":1,"can":["send","queue","attach"],"session":{"agent":"claude-code","version":"2","id":"s1","cwd":"/w"}}`)
	say(`{"t":"live"}`)

	if e.grantShare(shrB, id, guest.Subject, protocol.RoleTerminalTypist, time.Hour, "Grace").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	guestTypes(e, shrB, id)
	open := func(l *fakeLease) (*AgentPage, map[string]any) {
		t.Helper()
		var p *AgentPage
		var st map[string]any
		if !eventually(10*time.Second, func() bool {
			if p != nil {
				p.Close()
			}
			if p, err = e.m.openAgent(l, trm(id), "", "", 0); err != nil {
				t.Fatal(err)
			}
			b, _ := p.Next()
			st = nil
			_ = json.Unmarshal(b, &st)
			return st["session"] != nil
		}) {
			t.Fatal("the session was never shown")
		}
		t.Cleanup(p.Close)
		for {
			b, err := p.Next()
			var m map[string]any
			if err != nil || json.Unmarshal(b, &m) != nil || m["kind"] == "ready" {
				break
			}
		}
		return p, st
	}
	owner, st := open(e.lease(trm(id), protocol.ActTerminalAttach))
	if fmt.Sprint(st["can"]) != "[send queue attach]" {
		t.Fatalf("the owner's page was told %v", st["can"])
	}
	g, st := open(e.guestLease(guest, shrB, trm(id), protocol.ActTerminalAttach))
	if fmt.Sprint(st["can"]) != "[send queue]" {
		t.Fatalf("the guest's page was told %v", st["can"])
	}
	line, _ := json.Marshal(map[string]any{"do": "send", "id": "guest-files-1", "epoch": st["epoch"], "text": "x", "files": []string{pasted}})
	if err := g.Do(line); err != nil {
		t.Fatal(err)
	}
	// What the plugin hears in the next moments, besides the link's own keep-alives.
	_ = c.SetReadDeadline(time.Now().Add(2 * time.Second))
	for {
		l, err := in.ReadString('\n')
		if err != nil {
			break
		}
		if strings.Contains(l, "guest-files-1") {
			t.Fatalf("the plugin was handed the guest's files: %s", l)
		}
	}
	in = bufio.NewReader(c)
	_ = c.SetReadDeadline(time.Now().Add(10 * time.Second))
	b, err := g.Next()
	if err != nil || !strings.Contains(string(b), `"re":"guest-files-1"`) || !strings.Contains(string(b), `"code":"unsupported"`) {
		t.Fatalf("the guest was answered %s, %v", b, err)
	}
	// The owner's goes through: the first line the plugin hears is the owner's, not the guest's.
	line, _ = json.Marshal(map[string]any{"do": "send", "id": "owner-files-1", "epoch": st["epoch"], "text": "y", "files": []string{pasted}})
	if err := owner.Do(line); err != nil {
		t.Fatal(err)
	}
	for {
		l, err := in.ReadString('\n')
		if err != nil {
			t.Fatal(err)
		}
		if strings.Contains(l, `"t":"alive"`) {
			continue
		}
		if !strings.Contains(l, `"owner-files-1"`) || strings.Contains(l, "guest-files-1") {
			t.Fatalf("the plugin heard %s", l)
		}
		break
	}
}

// Planted: what is no file, a link put where a folder of Lem's was, and a character that hides
// what a path is.
func TestAttachedFilesNoFifoNoLinkedPasteFolder(t *testing.T) {
	parallel(t)
	e, id, home := fileEnv(t)
	pasted, err := e.put(id, IntoPaste, "shot.png", "png")
	if err != nil {
		t.Fatal(err)
	}
	folder, _ := e.shown(id, IntoHere)
	check := e.m.attachments(e.lease(trm(id), protocol.ActTerminalAttach), trm(id), "")
	fifo := filepath.Join(folder, "pipe")
	if err := unix.Mkfifo(fifo, 0o600); err != nil {
		t.Fatal(err)
	}
	hidden := filepath.Join(folder, "a\u202eb.txt")
	if err := os.WriteFile(hidden, nil, 0o600); err != nil {
		t.Fatal(err)
	}
	for name, p := range map[string]string{"a fifo": fifo, "a format character": hidden} {
		if code := check([]string{p}); code != "invalid" {
			t.Errorf("%s: %q", name, code)
		}
	}
	// A hard link is the file itself, which the user could name anyway: it is taken.
	hard := filepath.Join(folder, "hard.png")
	if err := os.Link(pasted, hard); err != nil {
		t.Fatal(err)
	}
	if code := check([]string{hard}); code != "" {
		t.Errorf("a hard link: %q", code)
	}
	// The paste folder, or the folder of Lem's above it, swapped for a link elsewhere.
	elsewhere := t.TempDir()
	for _, step := range []string{filepath.Join(".lem", "pasted"), ".lem"} {
		at := filepath.Join(home, step)
		if err := os.Rename(at, at+".was"); err != nil {
			t.Fatal(err)
		}
		if err := os.MkdirAll(filepath.Join(elsewhere, "pasted"), 0o700); err != nil {
			t.Fatal(err)
		}
		target := elsewhere
		if step != ".lem" {
			target = filepath.Join(elsewhere, "pasted")
		}
		if err := os.WriteFile(filepath.Join(elsewhere, "pasted", filepath.Base(pasted)), []byte("x"), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := os.Symlink(target, at); err != nil {
			t.Fatal(err)
		}
		if code := check([]string{pasted}); code != "invalid" {
			t.Errorf("%s a link: %q", step, code)
		}
		_ = os.Remove(at)
		if err := os.Rename(at+".was", at); err != nil {
			t.Fatal(err)
		}
	}
}
