// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

var lists sync.Map // *fakeResources → the paths asked

// A listing of a size the test can make large: n names of the fake's folder.
var listNames sync.Map // *fakeResources → int

func (r *fakeResources) ListFolder(_ context.Context, l *protocol.ConnectionLease, ref protocol.Ref, path string) ([]byte, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "list"})
	r.mu.Unlock()
	lists.Store(r, path)
	if _, live := l.Grant(); !live {
		return nil, resource.NotFound()
	}
	if path == "/root" {
		return nil, resource.Errorf(resource.ErrPermissionDenied, "no permission to read this folder", "")
	}
	n := 2
	if v, ok := listNames.Load(r); ok {
		n = v.(int)
	}
	var b strings.Builder
	fmt.Fprintf(&b, `{"path":%q,"home":"/home/u","entries":[`, fakeFolder)
	for i := 0; i < n; i++ {
		if i > 0 {
			b.WriteByte(',')
		}
		fmt.Fprintf(&b, `{"name":"f%06d.txt","kind":"file","size":%d,"mtime":1765000000}`, i, i)
	}
	b.WriteString(`],"more":false,"unnamed":0}`)
	return []byte(b.String()), nil
}

func listSYN(res, path string) string {
	if path == "" {
		return fmt.Sprintf(`{"type":"list","resource":%q}`, res)
	}
	return fmt.Sprintf(`{"type":"list","resource":%q,"path":%q}`, res, path)
}

// The owner's listing: an empty SYN, the document as DATs, a FIN. One larger than a DAT comes
// whole across several.
func TestListStreamOwner(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	offersFiles.Store(h.res, true)
	listNames.Store(h.res, 2000)
	b := h.establish(browserOpts{res: trmA})
	resp, reset := b.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("terminal: %+v", reset)
	}
	var reply synReply
	if err := json.Unmarshal(resp.Payload, &reply); err != nil || !reply.List {
		t.Fatalf("the owner's terminal SYN reply %q does not offer listings", resp.Payload)
	}
	resp, reset = b.open(3, listSYN(trmA, ""))
	if reset != nil {
		t.Fatalf("list: %+v", reset)
	}
	if len(resp.Payload) != 0 {
		t.Fatalf("the list's SYN reply %q", resp.Payload)
	}
	var got bytes.Buffer
	for {
		f := b.nextOn(3)
		got.Write(f.Payload)
		if f.IsFIN() {
			break
		}
	}
	var doc struct {
		Path    string
		Entries []struct{ Name string }
	}
	if err := json.Unmarshal(got.Bytes(), &doc); err != nil || doc.Path != fakeFolder || len(doc.Entries) != 2000 {
		t.Fatalf("the listing (%d bytes): %v, %d entries", got.Len(), err, len(doc.Entries))
	}
	if p, _ := lists.Load(h.res); p != "" {
		t.Fatalf("the resource side was asked for %v", p)
	}
	if _, reset := b.open(5, listSYN(trmA, "~")); reset != nil {
		t.Fatalf("home: %+v", reset)
	}
	if p, _ := lists.Load(h.res); p != "~" {
		t.Fatalf("the resource side was asked for %v", p)
	}
	if _, reset := b.open(7, listSYN(trmA, "/root")); reset == nil || reset.Code != "permission_denied" {
		t.Fatalf("a folder without permission: %+v", reset)
	}
}

// A guest who may type lists nothing: the SYN is refused as for a terminal that does not exist,
// before the resource side is asked, and the terminal's SYN reply does not offer listings.
func TestListStreamGuestRefused(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	offersFiles.Store(h.res, true)
	h.share(protocol.RoleTerminalTypist, time.Hour)
	g := h.establish(browserOpts{res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)})
	resp, reset := g.open(1, terminalSYN(trmA))
	if reset != nil {
		t.Fatalf("typist control: %+v", reset)
	}
	var reply synReply
	if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil || reply.List {
		t.Fatalf("a guest's terminal SYN reply %q offers listings", resp.Payload)
	}
	before := h.res.openCount()
	for i, p := range []string{"", "~", "/etc"} {
		if _, reset := g.open(uint32(3+2*i), listSYN(trmA, p)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
			t.Fatalf("a guest's list SYN for %q: %+v", p, reset)
		}
	}
	if h.res.openCount() != before {
		t.Fatal("a guest's list SYN reached the resource side")
	}
}

// Members the list SYN does not have, a mode among them, are refused before the resource side.
func TestListStreamSYNIsStrict(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	before := h.res.openCount()
	for i, syn := range []string{
		fmt.Sprintf(`{"type":"list","resource":%q,"mode":"control"}`, trmA),
		fmt.Sprintf(`{"type":"list","resource":%q,"path":""}`, trmA),
		fmt.Sprintf(`{"type":"list","resource":%q,"path":1}`, trmA),
		fmt.Sprintf(`{"type":"list","resource":%q,"path":null}`, trmA),
		fmt.Sprintf(`{"type":"list","resource":%q,"whole":true}`, trmA),
		fmt.Sprintf(`{"type":"list","resource":%q}`, trmB+"x"),
	} {
		if _, reset := b.open(uint32(2*i+1), syn); reset == nil {
			t.Fatalf("taken: %s", syn)
		}
	}
	if h.res.openCount() != before {
		t.Fatal("a bad SYN reached the resource side")
	}
}
