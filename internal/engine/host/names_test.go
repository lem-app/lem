// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"fmt"
	"net"
	"slices"
	"testing"

	"github.com/lem-app/lem/internal/canary"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What the user calls a terminal or an app is in nothing this engine sends, whichever version the
// control plane chose: one that wanted the names would choose the lowest.
func TestNamesNeverReachTheControlPlane(t *testing.T) {
	parallel(t)
	const first, renamed, app = `canary-payroll-7731 "ü"`, "canary-renamed-90e2", "canary-app-5f1c"
	h := newHarness(t, harnessOpts{real: true})
	id := h.realTerminalNamed(first)
	machine := protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}
	// The refusal says whose name it is.
	if r := h.operate(protocol.ActTerminalCreate, machine, fmt.Sprintf(`{"label":%q,"cols":80,"rows":24}`, first), nil); r.Error == nil || r.Error.Code != "name_taken" {
		t.Fatalf("a second %s: %+v", first, r)
	}
	if r := h.operate(protocol.ActTerminalRename, protocol.Ref{Kind: protocol.KindTerminal, ID: id}, fmt.Sprintf(`{"label":%q}`, renamed), nil); r.State != "succeeded" {
		t.Fatalf("terminal.rename: %+v %+v", r, r.Error)
	}
	ln, err := net.Listen("tcp4", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer ln.Close()
	r := h.operate(protocol.ActAppCreate, machine, fmt.Sprintf(`{"label":%q,"port":%d}`, app, ln.Addr().(*net.TCPAddr).Port), nil)
	if r.State != "succeeded" {
		t.Fatalf("app.create: %+v %+v", r, r.Error)
	}
	h.realShare(id, protocol.RoleTerminalViewer)

	sent := func(when string) {
		t.Helper()
		h.cp.mu.Lock()
		all := bytes.Join(h.cp.received, []byte("\n"))
		h.cp.received = nil
		h.cp.mu.Unlock()
		for _, c := range []string{first, renamed, app} {
			if len(canary.In(map[string][]byte{"": all}, c)) != 0 {
				t.Errorf("%s the engine sent %q", when, c)
			}
		}
	}
	h.stop()
	sent("while the names were given")
	for _, proto := range supportedProto {
		h.cp.mu.Lock()
		h.cp.helloAckProto = proto
		h.cp.mu.Unlock()
		h.start()
		h.expect(func(v any) bool {
			s, ok := v.(*wire.InventorySnapshot)
			return ok && s.V == proto && slices.ContainsFunc(s.Resources, func(it wire.InventoryItem) bool { return it.Ref.ID == r.Target.ID })
		}, fmt.Sprintf("a snapshot at %d", proto))
		h.stop()
		sent(fmt.Sprintf("at version %d", proto))
	}
}
