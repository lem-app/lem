// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What a page sends a v8 engine: the label and cwd sealed under the machine's labels key.
func (h *harness) operateSealed(kind protocol.Action, target protocol.Ref, private wire.SealedArgs, public string) *wire.OperationResult {
	h.t.Helper()
	k, err := h.dir.LabelsKey()
	if err != nil {
		h.t.Fatal(err)
	}
	key := rand16()
	sealed, err := wire.SealOperationArgs(k, string(kind), target.ID, key, private)
	if err != nil {
		h.t.Fatal(err)
	}
	doc := fmt.Sprintf(`{"key":%q,"kind":%q,"target":{"kind":%q,"id":%q},"args":{"sealed":%q%s}}`, key, kind, target.Kind, target.ID, sealed, public)
	id := h.operation(doc, h.cp.opPermit(h.t, []byte(doc), key, kind, target.ID, nil))
	for {
		r := h.results(id, 1)[0]
		if r.State != "running" && r.State != "queued" && r.State != "accepted" {
			return r
		}
	}
}

// Everything the engine sends the control plane, as the wire carries it. The engine's own log
// stays on the machine and is not looked at.
func (h *harness) everythingSent() string {
	h.mu.Lock()
	defer h.mu.Unlock()
	var b strings.Builder
	for _, v := range h.log {
		j, _ := json.Marshal(v)
		b.Write(j)
		b.WriteByte('\n')
	}
	return b.String()
}

const (
	plantedLabel  = "zq-payroll-7731"
	plantedRename = "zq-payroll-7731-renamed"
	plantedCwd    = "/tmp"
)

func labelsRun(t *testing.T, proto int) (*harness, string) {
	t.Helper()
	h := newHarness(t, harnessOpts{real: true, cp: func(cp *fakeCP) { cp.helloAckProto = proto }})
	machine := protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}
	var r *wire.OperationResult
	if proto >= wire.VersionLabels {
		r = h.operateSealed(protocol.ActTerminalCreate, machine, wire.SealedArgs{Label: plantedLabel, Cwd: plantedCwd}, `,"cols":80,"rows":24`)
	} else {
		r = h.operate(protocol.ActTerminalCreate, machine, fmt.Sprintf(`{"label":%q,"cols":80,"rows":24,"cwd":%q}`, plantedLabel, plantedCwd), nil)
	}
	if r.State != "succeeded" || r.Target == nil {
		t.Fatalf("terminal.create: %+v %+v", r, r.Error)
	}
	id := r.Target.ID
	// A second create of the same name: name_taken, whose message the control plane relays.
	if proto >= wire.VersionLabels {
		r = h.operateSealed(protocol.ActTerminalCreate, machine, wire.SealedArgs{Label: plantedLabel}, `,"cols":80,"rows":24`)
	} else {
		r = h.operate(protocol.ActTerminalCreate, machine, fmt.Sprintf(`{"label":%q,"cols":80,"rows":24}`, plantedLabel), nil)
	}
	if r.Error == nil || r.Error.Code != "name_taken" {
		t.Fatalf("a second %s: %+v", plantedLabel, r)
	}
	trm := protocol.Ref{Kind: protocol.KindTerminal, ID: id}
	if proto >= wire.VersionLabels {
		r = h.operateSealed(protocol.ActTerminalRename, trm, wire.SealedArgs{Label: plantedRename}, "")
	} else {
		r = h.operate(protocol.ActTerminalRename, trm, fmt.Sprintf(`{"label":%q}`, plantedRename), nil)
	}
	if r.State != "succeeded" {
		t.Fatalf("terminal.rename: %+v %+v", r, r.Error)
	}
	// The snapshot after the rename, so every label has been reported.
	h.find(func(v any) bool {
		s, ok := v.(*wire.InventorySnapshot)
		if !ok {
			return false
		}
		for _, it := range s.Resources {
			if it.Ref.ID != id {
				continue
			}
			if it.Label == plantedRename {
				return true
			}
			k, _ := h.dir.LabelsKey()
			if l, err := protocol.OpenName(k, id, it.Name); err == nil && l == plantedRename {
				return true
			}
		}
		return false
	}, "the renamed terminal in a snapshot")
	return h, id
}

// A label never crosses to the control plane in plain, in any message or in the engine's log;
// the control plane gets it only sealed, and that opens with the machine's key to the label.
func TestLabelsNeverReachTheControlPlane(t *testing.T) {
	parallel(t)
	h, id := labelsRun(t, wire.VersionLabels)
	all := h.everythingSent()
	if strings.Contains(all, "zq-payroll") {
		i := strings.Index(all, "zq-payroll")
		t.Fatalf("the label reached the control plane: …%s…", all[max(0, i-200):min(len(all), i+60)])
	}
	if !strings.Contains(all, `"name":"`) {
		t.Fatal("no sealed name sent")
	}
	if id == "" {
		t.Fatal("no terminal")
	}
}

// The detector itself: on a session below 8 the same run sends the label in plain, so the test
// above would see one that leaked.
func TestLabelsPlainBelowEight(t *testing.T) {
	parallel(t)
	h, _ := labelsRun(t, wire.VersionAgentView)
	if all := h.everythingSent(); !strings.Contains(all, plantedRename) || strings.Contains(all, `"name":"`) {
		t.Fatal("below 8 the engine reports labels in plain and no name")
	}
}
