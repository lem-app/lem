// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"crypto/sha256"
	"fmt"
	"slices"
	"strings"
	"testing"
	"time"

	swsp "github.com/lem-app/lem/internal/engine/protocol"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
)

// Planted: on a live connection for the list, a stream of every other type that names a terminal,
// an app or the machine, and the list asked through a terminal, an app or another machine. Each is
// refused as for what does not exist, and the resource side, which here would open any, is not asked.
func TestSessionsListPermitOpensTheListAlone(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	h.res.mu.Lock()
	for _, id := range []string{trmA, appA, testMachine} {
		for _, kind := range []protocol.Kind{protocol.KindTerminal, protocol.KindApp} {
			h.res.exists[protocol.Ref{Kind: kind, ID: id}] = true
		}
	}
	h.res.mu.Unlock()
	b := h.establish(browserOpts{res: testMachine})
	stream := uint32(101)
	refused := func(syn string) {
		t.Helper()
		if _, reset := b.open(stream, syn); reset == nil || reset.Code != "not_found" || reset.Message != "not found" {
			t.Errorf("%s: %+v", syn, reset)
		}
		stream += 2
	}
	for _, id := range []string{trmA, appA, testMachine} {
		for _, syn := range []string{terminalSYN(id), viewSYN(id), fileSYN(id, 1), folderSYN(id), readSYN(id, "a.txt"), listSYN(id, "/"),
			agentSYN(id), setupSYN(id, `,"do":"look"`), openSYN(id),
			strings.Replace(appHTTPSYN("GET", "/"), appA, id, 1), fmt.Sprintf(`{"type":"websocket","resource":%q,"path":"/"}`, id)} {
			refused(syn)
		}
	}
	for _, id := range []string{trmA, appA, "m_other"} {
		refused(sessionsSYN(id))
	}
	refused(fmt.Sprintf(`{"type":"sessions","resource":%q,"v":1,"mode":"control"}`, testMachine))
	if n := h.res.openCount(); n != 0 {
		t.Fatalf("the resource side was asked %d times", n)
	}

	list := b.agentOpen(1, sessionsSYN(testMachine))
	if _, reset := b.open(3, sessionsSYN(testMachine)); reset == nil || reset.Code != "busy" {
		t.Errorf("a second list beside the first: %+v", reset)
	}
	if n := h.res.openCount(); n != 1 {
		t.Errorf("the resource side was asked %d times for one list", n)
	}
	b.send(1, swsp.FlagDAT, []byte("{}\n"))
	if l, ended := list.next(); ended != "invalid_argument" {
		t.Fatalf("what a page sent: %v, %q", l, ended)
	}
	b.agentOpen(5, sessionsSYN(testMachine))
}

// Planted: the machine's list asked for under every other permit.
func TestTheMachinesListNeedsItsOwnPermit(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{cp: sharingCP})
	for name, o := range map[string]browserOpts{
		"the owner's for a terminal": {res: trmA},
		"the owner's for an app":     {res: appA},
		"a guest's who may type":     {res: trmA, permitMut: guestPermit(protocol.ActTerminalAttach)},
	} {
		h.share(protocol.RoleTerminalTypist, time.Hour)
		if _, reset := h.establish(o).open(1, sessionsSYN(testMachine)); reset == nil || reset.Code != "not_found" {
			t.Errorf("%s: %+v", name, reset)
		}
	}
	if n := h.res.openCount(); n != 0 {
		t.Errorf("the resource side was asked %d times", n)
	}
}

// The lists of many pages leave the terminals their room, and are in the engine's whole count.
func TestListConnectionsAreBounded(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{hooks: hooks{maxConns: maxListConns + 2}})
	waiting := func(res string) *browser { return h.newBrowser(browserOpts{res: res, noAnswer: true}) }
	offered := func(b *browser) {
		t.Helper()
		waitFor(t, func() bool { return slices.Contains(h.sent(b.cid), "offer") }, "the offer")
	}
	refused := func(what string, b *browser) {
		t.Helper()
		if e := h.expectConnError(b.cid); e.Reason != "lease" {
			t.Errorf("%s: %+v", what, e)
		}
	}
	for range maxListConns {
		offered(waiting(testMachine))
	}
	refused("one list too many", waiting(testMachine))
	offered(waiting(trmA))
	offered(waiting(trmA))
	refused("a terminal past the whole count", waiting(trmA))
	if maxConns-maxListConns != 48 {
		t.Errorf("%d connections are left to terminals and apps, want 48", maxConns-maxListConns)
	}
}

// Lock asks of a list what it asks of a terminal: planted are a browser with no pass, one whose
// pass ended, a proof for another act or resource, and a tab's pass for a terminal.
func TestLockedMachineListsNothingWithoutAPass(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	list := func(shown func(*browser, string) string) browserOpts {
		return browserOpts{res: testMachine, lock: shown}
	}
	before := r.establish(list(knows))
	before.agentOpen(1, sessionsSYN(testMachine))
	r.turnOn()
	r.closedFor(before, "pass_required")
	asked := r.res.openCount()

	r.refused("the control plane's permit alone", list(nil), "")
	r.refused("a browser with no pass", list(knows), "pass_required")
	r.refused("a proof to type", list(r.proves(r.browser, func(p *lock.ConnectionProof) { p.Action = string(protocol.ActTerminalAttach) })), "pass_required")
	r.refused("a proof for a terminal", list(r.proves(r.browser, func(p *lock.ConnectionProof) { p.Resource = trmA })), "pass_required")
	id := lock.MachineIdentity{Machine: r.machine(), Key: r.key.Public()}
	tab := r.lock.Delegate(r.browser, id, trmA, string(protocol.ActTerminalAttach))
	r.refused("a terminal's tab", list(func(b *browser, offer string) string {
		host, _ := protocol.ParseSDPFingerprint(offer)
		return r.shown(tab.Connection(lock.ConnectionProof{ConnectionID: b.cid, PermitHash: sha256.Sum256([]byte(b.permit)),
			HostFingerprint: host, BrowserFingerprint: b.fp}))
	}), "pass_required")

	second := locktest.NewBrowser()
	r.lock.Grant(r.other, second, r.now(), 10*time.Minute)
	theirs := r.establish(list(r.proves(second, nil)))
	theirs.agentOpen(1, sessionsSYN(testMachine))
	r.ahead.Store(int64(10 * time.Minute))
	r.clock.Advance(time.Minute)
	r.closedFor(theirs, "pass_ended")
	r.refused("a pass that is over", list(r.proves(second, nil)), "pass_ended")

	mine := r.establish(list(r.proves(r.browser, nil)))
	mine.agentOpen(1, sessionsSYN(testMachine))
	r.change(r.passkey, locktest.NewEpoch)
	r.closedFor(mine, "pass_required")
	if n := r.res.openCount() - asked; n != 2 {
		t.Errorf("%d lists were opened on the locked machine, want the two with a pass", n)
	}
}

// From a helper in a terminal to a page that names no terminal. The list outlives the terminal, and
// ends with the account's switch.
func TestSessionsListPermitEndToEnd(t *testing.T) {
	parallel(t)
	var own syncBuffer
	h := newAgentHarness(t, &own)
	id := h.realTerminal()
	page := h.establish(browserOpts{res: testMachine}).agentOpen(1, sessionsSYN(testMachine))
	rows := func(n int) []any {
		t.Helper()
		for {
			l, ended := page.next()
			if ended != "" {
				t.Fatalf("the list ended: %s", ended)
			}
			if got := l["sessions"].([]any); len(got) == n {
				return got
			}
		}
	}
	rows(0)
	h.agentIn(id, "here")
	if r := rows(1)[0].(map[string]any); r["terminal"] != id || r["folder"] != "/here" {
		t.Fatalf("the session: %v", r)
	}
	if r := h.operate(protocol.ActTerminalStop, protocol.Ref{Kind: protocol.KindTerminal, ID: id}, `{}`, nil); r.State != "succeeded" {
		t.Fatalf("terminal.stop: %+v", r)
	}
	rows(0)
	if l := own.String(); !strings.Contains(l, "resource "+testMachine+" action sessions.list: admitted") {
		t.Errorf("the log: %s", l)
	}
	h.agentView(false)
	for ended := ""; ended == ""; {
		if _, ended = page.next(); ended != "" && ended != "not_found" {
			t.Fatalf("switched off: %s", ended)
		}
	}
}

// Planted behind the verifier, which gives neither lease: another account's, under no share, and a
// guest's to list. The router asks for itself whose it is.
func TestTheRouterRefusesWhoeverTheVerifierLetThrough(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	lease := func(res string) *protocol.ConnectionLease {
		t.Helper()
		b := h.establish(browserOpts{res: res})
		h.engine.mu.Lock()
		defer h.engine.mu.Unlock()
		return h.engine.conns[b.cid].lease
	}
	theirs := h.cp.owner
	theirs.Subject = "u_other"
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{CPOrigin: h.cp.origin, MachineID: testMachine, KeyVersion: 1, Owner: theirs,
		Policy: h.engine.cfg.Policy, Resources: h.res.Exists, Secret: protocol.MachineSecret{1}, SecretEpoch: 1, Clock: h.clock})
	if err != nil {
		t.Fatal(err)
	}
	of := func(v *protocol.PermitVerifier) *Engine { return &Engine{cfg: h.engine.cfg, verifier: v} }
	for _, c := range []struct{ res, syn string }{{trmA, terminalSYN(trmA)}, {appA, appHTTPSYN("GET", "/")}, {testMachine, sessionsSYN(testMachine)}} {
		l := lease(c.res)
		if _, _, _, r := (&hostConn{a: of(h.engine.verifier), lease: l}).admitSteps([]byte(c.syn)); r != nil {
			t.Fatalf("the owner's %s: %+v", c.syn, r)
		}
		if _, _, _, r := (&hostConn{a: of(v), lease: l}).admitSteps([]byte(c.syn)); r != refuseNotFound {
			t.Errorf("another account's %s: %+v", c.syn, r)
		}
	}
	if _, _, _, r := (&hostConn{a: of(h.engine.verifier), lease: lease(testMachine), asGuest: true}).admitSteps([]byte(sessionsSYN(testMachine))); r != refuseNotFound {
		t.Errorf("a guest's list: %+v", r)
	}
}
