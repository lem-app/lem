// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

var offersSetup sync.Map // *fakeResources → true

func (r *fakeResources) HasAgentSetup() bool { _, ok := offersSetup.Load(r); return ok }

func (r *fakeResources) AgentSetup(l *protocol.ConnectionLease, ref protocol.Ref, agent, do, digest string) ([]byte, error) {
	r.mu.Lock()
	r.opens = append(r.opens, openCall{ref: ref, kind: "agent-setup"})
	r.mu.Unlock()
	if _, live := l.Grant(); !live || do == "gone" {
		return nil, resource.NotFound()
	}
	return []byte(fmt.Sprintf(`{"state":"not_installed","claude":"%s %s %s %s"}`, agent, do, digest, strings.Repeat("x", 40000))), nil
}

func setupSYN(res, more string) string {
	return fmt.Sprintf(`{"type":"agent-setup","resource":%q%s}`, res, more)
}

func TestAgentSetupStream(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	b := h.establish(browserOpts{res: trmA})
	offers := func(id uint32) bool {
		t.Helper()
		resp, reset := b.open(id, terminalSYN(trmA))
		if reset != nil {
			t.Fatalf("terminal: %+v", reset)
		}
		var reply synReply
		if len(resp.Payload) > 0 && json.Unmarshal(resp.Payload, &reply) != nil {
			t.Fatalf("%q", resp.Payload)
		}
		return reply.AgentSetup
	}
	if offers(1) {
		t.Fatal("offered by an engine that has none")
	}
	offersSetup.Store(h.res, true)
	if !offers(3) {
		t.Fatal("not offered to the owner")
	}
	for id, c := range map[uint32][2]string{
		5: {`,"do":"install","digest":"d1"`, `"claude-code install d1 `},
		7: {`,"agent":"opencode","do":"install","digest":"d1"`, `"opencode install d1 `},
	} {
		if _, reset := b.open(id, setupSYN(trmA, c[0])); reset != nil {
			t.Fatalf("%+v", reset)
		}
		var doc strings.Builder
		for {
			f := b.nextOn(id)
			doc.Write(f.Payload)
			if f.IsFIN() {
				break
			}
		}
		if !strings.Contains(doc.String(), c[1]) || !json.Valid([]byte(doc.String())) {
			t.Fatalf("%.80s", doc.String())
		}
	}
	if _, reset := b.open(9, setupSYN(trmA, `,"do":"gone"`)); reset == nil || reset.Code != "not_found" {
		t.Fatalf("%+v", reset)
	}
	before := h.res.openCount()
	for i, more := range []string{``, `,"do":""`, `,"do":1`, `,"do":"state","digest":""`, `,"do":"state","digest":null`,
		`,"do":"state","mode":"control"`, `,"do":"state","force":true`, `,"do":"state","do":"install"`,
		`,"do":"state","agent":""`, `,"do":"state","agent":null`, `,"do":"state","agent":["opencode"]`} {
		if _, reset := b.open(uint32(11+2*i), setupSYN(trmA, more)); reset == nil {
			t.Fatalf("taken: %s", more)
		}
	}
	if h.res.openCount() != before {
		t.Fatal("a bad SYN reached the resource side")
	}
}

// The resource side is never asked for a guest, one who may type included.
func TestAgentSetupStreamRefusesOthers(t *testing.T) {
	parallel(t)
	for name, c := range map[string]struct {
		role protocol.Role
		mut  func(*protocol.ConnectionClaims)
		syn  string
	}{
		"a guest who may type": {protocol.RoleTerminalTypist, guestPermit(protocol.ActTerminalAttach), terminalSYN(trmA)},
		"a guest who watches":  {protocol.RoleTerminalViewer, guestPermit(protocol.ActTerminalView), viewSYN(trmA)},
	} {
		t.Run(name, func(t *testing.T) {
			h := newHarness(t, harnessOpts{cp: sharingCP})
			offersSetup.Store(h.res, true)
			h.share(c.role, time.Hour)
			g := h.establish(browserOpts{res: trmA, permitMut: c.mut})
			resp, reset := g.open(1, c.syn)
			if reset != nil {
				t.Fatalf("control: %+v", reset)
			}
			if strings.Contains(string(resp.Payload), "agent_setup") {
				t.Fatalf("offered: %s", resp.Payload)
			}
			before := h.res.openCount()
			id := uint32(3)
			for _, agent := range []string{``, `,"agent":"claude-code"`, `,"agent":"opencode"`} {
				for _, do := range []string{`"state"`, `"plan-install"`, `"install","digest":"d"`} {
					if _, reset := g.open(id, setupSYN(trmA, agent+`,"do":`+do)); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
						t.Fatalf("%s %s: %+v", agent, do, reset)
					}
					id += 2
				}
			}
			if h.res.openCount() != before {
				t.Fatal("the resource side was asked")
			}
		})
	}
}
