// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"net/http"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A share.grant goes in the clear under its own act at every version that shares. At the sealed
// version it carries an end on the wall clock, which bounds how long a copy of it could be
// replayed; an older engine's schema has no such member, so it gets none.
func TestShareGrantEnd(t *testing.T) {
	parallel(t)
	for name, proto := range map[string]int{"sealed": wire.VersionRestart, "app sharing": wire.VersionAppSharing} {
		w := appSetup(t, proto, false)
		sv, tok := w.invite(trm, "terminal.viewer", "")
		w.accept(w.bob, tok)
		before := time.Now()
		done := make(chan *cptest.Response, 1)
		go func() { done <- w.alice.Do(http.MethodPost, "/v1/shares/"+sv.ID+"/confirm", w.terms(sv.ID)) }()
		req := cptest.Expect[wire.OperationRequestMsg](t, w.ctl, wait)
		doc := grantDoc(t, req)
		if c := claims(t, req.Permit); c["act"] != string(protocol.ActShareGrant) || c["res"] != trm {
			t.Fatalf("%s: permit %v", name, c)
		}
		if proto == wire.VersionAppSharing {
			if doc.NotAfter != 0 {
				t.Fatalf("%s: an end sent to an engine that cannot read one: %d", name, doc.NotAfter)
			}
		} else {
			end := time.UnixMilli(int64(doc.NotAfter))
			if end.Before(before) || end.After(time.Now().Add(protocol.OpMaxLife)) {
				t.Fatalf("%s: the grant ends at %v", name, end)
			}
		}
		res := succeeded(doc)
		res.Envelope, res.RequestID = cptest.Env(), req.ID
		w.ctl.Send(res)
		if r := <-done; r.Status != http.StatusOK {
			t.Fatalf("%s: confirm: %d %s", name, r.Status, r.Body)
		}
	}
}
