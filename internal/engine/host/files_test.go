// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// The fake's file: what reached it, and how it ended.
type fakeFile struct {
	mu        sync.Mutex
	name      string
	size      int64
	got       []byte
	committed bool
	aborted   bool
}

func (f *fakeFile) Write(p []byte) error {
	f.mu.Lock()
	defer f.mu.Unlock()
	if int64(len(f.got)+len(p)) > f.size {
		f.aborted = true
		return resource.Errorf(resource.ErrInvalidArgument, "more than the size said", "")
	}
	f.got = append(f.got, p...)
	return nil
}

func (f *fakeFile) Commit() (string, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	if f.aborted || int64(len(f.got)) != f.size {
		f.aborted = true
		return "", resource.Errorf(resource.ErrInvalidArgument, "the file ended short", "")
	}
	f.committed = true
	return "/home/u/" + f.name, nil
}

func (f *fakeFile) Abort() {
	f.mu.Lock()
	defer f.mu.Unlock()
	if !f.committed {
		f.aborted = true
	}
}

func (f *fakeFile) state() (committed, aborted bool, got string) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.committed, f.aborted, string(f.got)
}

var (
	filesMu sync.Mutex
	files   = map[*fakeResources][]*fakeFile{}
)

func (r *fakeResources) OpenFile(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session, into, folder, name string, size int64) (FileWrite, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "file"})
	r.mu.Unlock()
	if _, live := l.Grant(); !live {
		return nil, resource.NotFound()
	}
	if into == "here" && folder != folderIn(session) {
		return nil, resources.ErrFolderChanged
	}
	f := &fakeFile{name: name, size: size}
	filesMu.Lock()
	files[r] = append(files[r], f)
	filesMu.Unlock()
	return f, nil
}

func (r *fakeResources) TerminalFolder(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref, session string) (string, string, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "folder"})
	r.mu.Unlock()
	if _, live := l.Grant(); !live {
		return "", "", resource.NotFound()
	}
	return folderIn(session), "/home/u", nil
}

// folderIn is where the fake's session works, and the fake's terminal for "".
func folderIn(session string) string {
	if session != "" {
		return "/home/u/" + session
	}
	return fakeFolder
}

// Where the fake's terminal works.
const fakeFolder = "/home/u/dev/api"

func (r *fakeResources) lastFile() *fakeFile {
	filesMu.Lock()
	defer filesMu.Unlock()
	fs := files[r]
	if len(fs) == 0 {
		return nil
	}
	return fs[len(fs)-1]
}

// Only a test that asks has the fake's terminals offer files.
var offersFiles sync.Map

func (e *echoTerminal) CarriesFiles() bool {
	_, ok := offersFiles.Load(e.r)
	return ok
}

// Only a test that asks has the fake's terminals wait for the holder's restart.
var wantsRestart sync.Map

func (e *echoTerminal) FilesNeedRestart() bool {
	_, ok := wantsRestart.Load(e.r)
	return ok
}

// Files off only because the holder is old: the owner's reply says its restart brings them,
// and a view's and a guest's say nothing of it.
func TestTerminalReplySaysTheHolderWantsARestart(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	wantsRestart.Store(h.res, true)
	b := h.establish(browserOpts{res: trmA})
	resp, reset := b.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("terminal: %+v", reset)
	}
	var reply synReply
	if err := json.Unmarshal(resp.Payload, &reply); err != nil || reply.Files || !reply.FilesRestart {
		t.Fatalf("the owner's terminal SYN reply %q does not say the holder wants a restart", resp.Payload)
	}
	resp, reset = b.open(2, viewSYN(trmA))
	if reset != nil {
		t.Fatalf("the owner's view: %+v", reset)
	}
	reply = synReply{}
	if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil || reply.FilesRestart {
		t.Fatalf("the owner's view SYN reply %q speaks of the holder", resp.Payload)
	}
	h.share(protocol.RoleTerminalTypist, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
	resp, reset = g.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("typist control: %+v", reset)
	}
	reply = synReply{}
	if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil || reply.FilesRestart {
		t.Fatalf("a guest's terminal SYN reply %q speaks of the holder", resp.Payload)
	}
}

func fileSYN(res string, size int) string {
	return fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":%q,"name":"shot.png","size":%d}`, res, fakeFolder, size)
}

// The owner's file: the SYN is answered, the bytes reach the resource side, and the FIN says
// where the file is.
func TestFileStreamOwner(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	offersFiles.Store(h.res, true)
	b := h.establish(browserOpts{res: trmA})
	resp, reset := b.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("terminal: %+v", reset)
	}
	var reply synReply
	if err := json.Unmarshal(resp.Payload, &reply); err != nil || !reply.Files || !reply.FolderChecked {
		t.Fatalf("the owner's terminal SYN reply %q does not offer files, or does not say a drop names its folder", resp.Payload)
	}
	if _, reset := b.open(3, fileSYN(trmA, 10)); reset != nil {
		t.Fatalf("file: %+v", reset)
	}
	b.send(3, swsp.FlagDAT, []byte("hello"))
	b.send(3, swsp.FlagDAT, []byte("world"))
	b.send(3, swsp.FlagFIN, nil)
	fin := b.nextOn(3)
	var end struct {
		Path string `json:"path"`
	}
	if !fin.IsFIN() || json.Unmarshal(fin.Payload, &end) != nil || end.Path != "/home/u/shot.png" {
		t.Fatalf("the end of the file stream: %+v %q", fin, fin.Payload)
	}
	if c, a, got := h.res.lastFile().state(); !c || a || got != "helloworld" {
		t.Fatalf("committed %v aborted %v got %q", c, a, got)
	}
}

func folderSYN(res string) string { return fmt.Sprintf(`{"type":"folder","resource":%q}`, res) }

// Before a drop the page asks where the file would go.
func TestFolderStreamOwner(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, folderSYN(trmA)); reset != nil {
		t.Fatalf("folder: %+v", reset)
	}
	fin := b.nextOn(1)
	var where struct{ Folder, Home string }
	if !fin.IsFIN() || json.Unmarshal(fin.Payload, &where) != nil || where.Folder != "/home/u/dev/api" || where.Home != "/home/u" {
		t.Fatalf("the folder stream's end: %+v %q", fin, fin.Payload)
	}
	if _, reset := b.open(3, fmt.Sprintf(`{"type":"folder","resource":%q,"mode":"control"}`, trmA)); reset == nil {
		t.Fatal("a folder SYN with a mode was taken")
	}
}

// Both streams may name the session the drop is for, by its key: it is told and checked by that
// session's folder.
func TestFileStreamsNameTheSession(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	const key = "fedcba9876543210"
	if _, reset := b.open(1, fmt.Sprintf(`{"type":"folder","resource":%q,"session":%q}`, trmA, key)); reset != nil {
		t.Fatalf("folder: %+v", reset)
	}
	var where struct{ Folder string }
	if fin := b.nextOn(1); json.Unmarshal(fin.Payload, &where) != nil || where.Folder != folderIn(key) {
		t.Fatalf("the session's folder: %q", fin.Payload)
	}
	file := func(folder string) string {
		return fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","session":%q,"folder":%q,"name":"a","size":1}`, trmA, key, folder)
	}
	if _, reset := b.open(3, file(fakeFolder)); reset == nil || reset.Code != "folder_changed" {
		t.Fatalf("a drop on the session for the terminal's folder: %+v", reset)
	}
	if _, reset := b.open(5, file(where.Folder)); reset != nil {
		t.Fatalf("a drop on the session: %+v", reset)
	}
	for i, syn := range []string{
		fmt.Sprintf(`{"type":"folder","resource":%q,"session":""}`, trmA),
		fmt.Sprintf(`{"type":"folder","resource":%q,"session":null}`, trmA),
		fmt.Sprintf(`{"type":"folder","resource":%q,"session":"../../etc"}`, trmA),
		fmt.Sprintf(`{"type":"folder","resource":%q,"folder":"/etc"}`, trmA),
		fmt.Sprintf(`{"type":"folder","resource":%q,"session":%q,"folder":"/etc"}`, trmA, key),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","session":"","folder":%q,"name":"a","size":1}`, trmA, fakeFolder),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","session":%q,"name":"a","size":1}`, trmA, key),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"paste","session":%q,"name":"a","size":1}`, trmA, key),
	} {
		if _, reset := b.open(uint32(2*i+7), syn); reset == nil || reset.Code != "invalid_argument" {
			t.Errorf("%s: %+v", syn, reset)
		}
	}
}

// A file the browser abandons, or sends short, is not kept.
func TestFileStreamCutShort(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	if _, reset := b.open(1, fileSYN(trmA, 10)); reset != nil {
		t.Fatalf("file: %+v", reset)
	}
	b.send(1, swsp.FlagDAT, []byte("hello"))
	b.send(0, swsp.FlagSYN, []byte(`{"type":"stream_reset","stream_id":1,"code":"cancelled","message":"x"}`))
	f := h.res.lastFile()
	if !eventually(waitLong, func() bool { _, a, _ := f.state(); return a }) {
		t.Fatal("a reset file was not abandoned")
	}

	if _, reset := b.open(3, fileSYN(trmA, 10)); reset != nil {
		t.Fatalf("file: %+v", reset)
	}
	b.send(3, swsp.FlagDAT, []byte("short"))
	b.send(3, swsp.FlagFIN, nil)
	f = h.res.lastFile()
	if !eventually(waitLong, func() bool { _, a, _ := f.state(); return a }) {
		t.Fatal("a short file was not abandoned")
	}
	if c, _, _ := f.state(); c {
		t.Fatal("a short file was kept")
	}
}

func eventually(d time.Duration, ok func() bool) bool {
	end := time.Now().Add(d)
	for time.Now().Before(end) {
		if ok() {
			return true
		}
		time.Sleep(10 * time.Millisecond)
	}
	return ok()
}

// A guest who may type gets no files: the SYN is refused as for a terminal that does not exist,
// before the resource side is asked, and the terminal's SYN reply does not offer them.
func TestFileStreamGuestRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	offersFiles.Store(h.res, true)
	h.share(protocol.RoleTerminalTypist, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
	resp, reset := g.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("typist control: %+v", reset)
	}
	// An empty reply offers nothing.
	var reply synReply
	if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil || reply.Files || reply.FolderChecked {
		t.Fatalf("a guest's terminal SYN reply %q offers files", resp.Payload)
	}
	before := h.res.openCount()
	if _, reset := g.open(3, fileSYN(trmA, 1)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("a guest's file SYN: %+v", reset)
	}
	if _, reset := g.open(5, folderSYN(trmA)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
		t.Fatalf("a guest's folder SYN: %+v", reset)
	}
	if h.res.openCount() != before || h.res.lastFile() != nil {
		t.Fatal("a guest's file or folder SYN reached the resource side")
	}
}

// A drop is written only in the folder the page showed: when the terminal has gone elsewhere
// since, the file is refused with a code the page can say so by, and nothing is opened.
func TestFileStreamRefusedWhenTheFolderChanged(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	syn := fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":"/home/u","name":"a","size":1}`, trmA)
	if _, reset := b.open(1, syn); reset == nil || reset.Code != "folder_changed" {
		t.Fatalf("a drop for a folder the terminal left: %+v", reset)
	}
	if h.res.lastFile() != nil {
		t.Fatal("a file was opened for a folder the terminal left")
	}
	paste := fmt.Sprintf(`{"type":"file","resource":%q,"into":"paste","name":"a.png","size":1}`, trmA)
	if _, reset := b.open(3, paste); reset != nil {
		t.Fatalf("a paste, which names no folder: %+v", reset)
	}
}

// Members the file SYN does not have, a mode among them, are refused.
func TestFileStreamSYNIsStrict(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	for i, syn := range []string{
		fmt.Sprintf(`{"type":"file","resource":%q,"mode":"control","into":"here","name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"there","name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","name":"a","size":-1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","name":"a","size":1.5}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","name":"a","size":1,"path":"/etc"}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":"/h","name":"a","size":1}`, trmB+"x"),
		// A drop says the folder it showed, and a paste none; the folder is a path from the root.
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"paste","folder":%q,"name":"a","size":1}`, trmA, fakeFolder),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":"dev/api","name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":1,"name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":"/home/u/../u/dev/api","name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":null,"name":"a","size":1}`, trmA),
		fmt.Sprintf(`{"type":"file","resource":%q,"into":"here","folder":%q,"name":"a","size":1}`, trmA, "/"+strings.Repeat("a", 4096)),
	} {
		if _, reset := b.open(uint32(2*i+1), syn); reset == nil {
			t.Fatalf("taken: %s", syn)
		}
	}
	if h.res.lastFile() != nil {
		t.Fatal("a bad SYN reached the resource side")
	}
}
