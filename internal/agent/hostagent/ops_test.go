// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

package hostagent

import (
	"encoding/json"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const createDoc = `{"key":"key-1","kind":"terminal.create","target":{"kind":"machine","id":"m_test"},"args":{"label":"work","cols":80,"rows":24}}`

func (h *harness) operation(doc, permit string) (requestID string) {
	e := env()
	h.session().send(&wire.OperationRequestMsg{Envelope: e, Request: protocol.EncodeBase64URL([]byte(doc)), Permit: permit})
	return e.ID
}

func (h *harness) results(id string, n int) []*wire.OperationResult {
	h.t.Helper()
	var out []*wire.OperationResult
	for len(out) < n {
		out = append(out, h.expect(func(v any) bool {
			m, ok := v.(*wire.OperationResult)
			return ok && m.RequestID == id
		}, "operation.result").(*wire.OperationResult))
	}
	return out
}

// ADR-0002 §8.2, ADR-0004 §9: the request bytes are verified against the
// permit's rqh before parsing, the façade gets the verified document, and
// each state change is relayed with request_id and key and no reason.
func TestOperationIsVerifiedAndRelayed(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	permit := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	id := h.operation(createDoc, permit)
	rs := h.results(id, 2)
	for _, r := range rs {
		if r.Key != "key-1" || r.Reason != "" || r.Error != nil || r.OpID == "" {
			t.Fatalf("%+v", r)
		}
	}
	if rs[0].State != "running" || rs[1].State != "succeeded" {
		t.Fatalf("states %s, %s", rs[0].State, rs[1].State)
	}
	op := <-h.res.opsDone
	if op.Key != "key-1" || op.Kind != protocol.ActTerminalCreate || op.Target != (protocol.Ref{Kind: protocol.KindMachine, ID: testMachine}) ||
		op.TerminalCreate == nil || op.TerminalCreate.Label != "work" || op.RequestHash != protocol.RequestHash([]byte(createDoc)) {
		t.Fatalf("façade got %+v", op)
	}
}

// Refused requests: one uniform not_found error, the audit code only in
// reason, no key before the document was verified, and nothing reaches
// the façade.
func TestOperationRefusals(t *testing.T) {
	h := newHarness(t, harnessOpts{})
	stopDoc := `{"key":"key-2","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trmA + `"},"args":{}}`
	revoked := h.cp.opPermit(t, []byte(stopDoc), "key-2", protocol.ActTerminalStop, trmA, nil)
	h.session().send(&wire.PolicyRevoke{Envelope: env(), Epoch: 0, PermitIDs: []string{jtiOf(t, revoked)}})
	h.barrier()
	used := h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil)
	h.results(h.operation(createDoc, used), 2)
	<-h.res.opsDone

	cases := []struct {
		name, doc, permit, reason string
	}{
		{"hash of another document", createDoc + " ", h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActTerminalCreate, testMachine, nil), "operation"},
		{"replayed permit", createDoc, used, "replay"},
		{"revoked permit", stopDoc, revoked, "revoked"},
		{"key is not opk", createDoc, h.cp.opPermit(t, []byte(createDoc), "key-9", protocol.ActTerminalCreate, testMachine, nil), "operation"},
		{"kind is not act", createDoc, h.cp.opPermit(t, []byte(createDoc), "key-1", protocol.ActAppCreate, testMachine, nil), "operation"},
		{"connection permit", createDoc, func() string { p, _, _ := h.cp.connPermit(t, protocol.Fingerprint{}, trmA, nil); return p }(), "header"},
		{"nonexistent target", `{"key":"k","kind":"terminal.stop","target":{"kind":"terminal","id":"` + trmB[:len(trmB)-1] + `Z"},"args":{}}`,
			h.cp.opPermit(t, []byte(`{"key":"k","kind":"terminal.stop","target":{"kind":"terminal","id":"`+trmB[:len(trmB)-1]+`Z"},"args":{}}`), "k", protocol.ActTerminalStop, trmB[:len(trmB)-1]+"Z", nil), "resource"},
	}
	for _, c := range cases {
		r := h.results(h.operation(c.doc, c.permit), 1)[0]
		if r.State != "failed" || r.Error == nil || *r.Error != *opNotFound || r.Key != "" || r.Reason != c.reason {
			t.Errorf("%s: %+v (error %+v)", c.name, r, r.Error)
		}
	}
	// Verified, but args the contract refuses: the owner learns it, with
	// the key and no reason.
	bad := `{"key":"key-3","kind":"terminal.create","target":{"kind":"machine","id":"m_test"},"args":{"label":"a#b","cols":80,"rows":24}}`
	r := h.results(h.operation(bad, h.cp.opPermit(t, []byte(bad), "key-3", protocol.ActTerminalCreate, testMachine, nil)), 1)[0]
	if r.Error == nil || r.Error.Code != "invalid_argument" || r.Key != "key-3" || r.Reason != "" {
		t.Fatalf("invalid args: %+v", r)
	}
	select {
	case op := <-h.res.opsDone:
		t.Fatalf("a refused operation reached the façade: %+v", op)
	case <-time.After(200 * time.Millisecond):
	}
}

func jtiOf(t *testing.T, permit string) string {
	t.Helper()
	// The fake CP mints random jtis; read it back from the payload segment.
	segs := splitDots(permit)
	raw, err := protocol.DecodeBase64URL(segs[1])
	if err != nil {
		t.Fatal(err)
	}
	m, err := protocol.ParseStrictObject(raw)
	if err != nil {
		t.Fatal(err)
	}
	var jti string
	if err := json.Unmarshal(m["jti"], &jti); err != nil {
		t.Fatal(err)
	}
	return jti
}

func splitDots(s string) []string { return strings.Split(s, ".") }
