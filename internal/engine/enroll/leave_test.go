// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package enroll

import (
	"bytes"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"testing"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func leaving(t *testing.T, origin string) *devstate.Dir {
	t.Helper()
	d := testDir(t)
	key, err := devstate.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	pub := key.Public()
	if err := errors.Join(d.SaveKey(key), gate.Join(d, [32]byte{1}, [32]byte{2}), d.SaveEnrollment(&devstate.Enrollment{
		CPOrigin: origin, MachineID: "m_new", KeyVersion: 1, Owner: devstate.Owner{Iss: origin, Sub: "u_alice", Ten: "t_alice"},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
		PermitAnchors:   []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(pub[:])}}})); err != nil {
		t.Fatal(err)
	}
	return d
}

// Only the control plane's yes marks the state as removed, and a request it did not answer is
// told apart from one it refused. Lock's own files are as they were either way.
func TestLeaveSaysWhatBecameOfIt(t *testing.T) {
	answer := func(w http.ResponseWriter, code string) {
		p, _ := wire.NewProblem(code)
		b, _ := wire.Encode(wire.ChanHTTP, p)
		w.WriteHeader(p.Status)
		_, _ = w.Write(b)
	}
	for name, c := range map[string]struct {
		challenge, leave func(w http.ResponseWriter)
		left, unanswered bool
	}{
		"removed":                          {leave: func(w http.ResponseWriter) { w.WriteHeader(http.StatusNoContent) }, left: true},
		"refused":                          {leave: func(w http.ResponseWriter) { answer(w, "access_denied") }},
		"a control plane from before this": {challenge: func(w http.ResponseWriter) { answer(w, "not_found") }},
		"gone before the request":          {challenge: func(http.ResponseWriter) { panic(http.ErrAbortHandler) }},
		"gone before the answer":           {leave: func(http.ResponseWriter) { panic(http.ErrAbortHandler) }, unanswered: true},
	} {
		t.Run(name, func(t *testing.T) {
			mux := http.NewServeMux()
			mux.HandleFunc("POST /v1/machines/m_new/leave/challenge", func(w http.ResponseWriter, _ *http.Request) {
				if c.challenge != nil {
					c.challenge(w)
					return
				}
				b, _ := wire.Encode(wire.ChanHTTP, wire.MachineLeaveChallengeResponse{Challenge: protocol.EncodeBase64URL(make([]byte, 32))})
				_, _ = w.Write(b)
			})
			mux.HandleFunc("POST /v1/machines/m_new/leave", func(w http.ResponseWriter, _ *http.Request) { c.leave(w) })
			srv := httptest.NewTLSServer(mux)
			defer srv.Close()
			d := leaving(t, srv.URL)
			lock, err := os.ReadFile(filepath.Join(d.Path(), gate.File))
			if err != nil {
				t.Fatal(err)
			}
			err = Leave(t.Context(), Config{Dir: d, HTTP: srv.Client()})
			if (err == nil) != c.left || errors.Is(err, ErrUnanswered) != c.unanswered {
				t.Errorf("Leave: %v", err)
			}
			if revoked, err := d.Revoked(); err != nil || revoked != c.left {
				t.Errorf("the state says removed: %v %v", revoked, err)
			}
			if after, err := os.ReadFile(filepath.Join(d.Path(), gate.File)); err != nil || !bytes.Equal(after, lock) {
				t.Errorf("the lock's file changed: %v", err)
			}
		})
	}
}

func TestLeaveWithNobodyThere(t *testing.T) {
	srv := httptest.NewTLSServer(http.NotFoundHandler())
	d := leaving(t, srv.URL)
	srv.Close()
	if err := Leave(t.Context(), Config{Dir: d, HTTP: srv.Client()}); err == nil || errors.Is(err, ErrUnanswered) {
		t.Fatalf("Leave: %v", err)
	}
	if revoked, err := d.Revoked(); err != nil || revoked {
		t.Fatalf("the state says removed: %v %v", revoked, err)
	}
}
