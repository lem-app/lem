// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live_test

import (
	"crypto/ed25519"
	"crypto/x509"
	"encoding/pem"
	"net/http"
	"net/url"
	"path/filepath"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/live"
	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/enroll"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func leavePath(id string) string { return "/v1/machines/" + id + "/leave" }

func leaveChallenge(t *testing.T, a *cptest.Engine, id string) string {
	t.Helper()
	return cptest.Body[wire.MachineLeaveChallengeResponse](t, a.Post(leavePath(id)+"/challenge", nil), "machine.leave.challenge.response").Challenge
}

func leaveBody(t *testing.T, key ed25519.PrivateKey, id string, version uint32, challenge string) wire.MachineLeaveRequest {
	t.Helper()
	c, err := protocol.DecodeBase64URL(challenge)
	if err != nil {
		t.Fatal(err)
	}
	msg, err := protocol.MachineLeave{CPOrigin: cptest.Origin, MachineID: id, KeyVersion: version, Challenge: [32]byte(c)}.Encode()
	if err != nil {
		t.Fatal(err)
	}
	return wire.MachineLeaveRequest{Challenge: challenge, Sig: protocol.EncodeBase64URL(ed25519.Sign(key, msg))}
}

func statusOf(t *testing.T, h *cptest.Harness, id string) string {
	t.Helper()
	m, err := h.Core.DB.MachineByID(t.Context(), id)
	if err != nil {
		t.Fatal(err)
	}
	return m.Status
}

// As the machine's own client asks it, down to the state directory it leaves behind.
func TestAMachineLeavesItsAccount(t *testing.T) {
	parallel(t)
	w := setup(t)
	a := w.h.NewEngine("192.0.2.11")
	dir, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.MarshalPKCS8PrivateKey(a.Priv)
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.WriteFile(devstate.KeyFile, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der})); err != nil {
		t.Fatal(err)
	}
	m := cptest.EnrollMachine(t, w.b, a)
	_, tenant, user := w.b.Me()
	if err := dir.SaveEnrollment(&devstate.Enrollment{CPOrigin: cptest.Origin, MachineID: m.ID, KeyVersion: m.KeyVersion,
		Owner: devstate.Owner{Iss: cptest.Origin, Sub: user, Ten: tenant}, ContinuityToken: m.ContinuityToken,
		PermitAnchors: []devstate.Anchor{{Kid: "k", Pub: protocol.EncodeBase64URL(a.Pub)}}}); err != nil {
		t.Fatal(err)
	}
	ctl := m.Connect(t, w.h)
	if err := enroll.Leave(t.Context(), enroll.Config{Dir: dir, HTTP: &http.Client{Transport: toHarness{w.h}}}); err != nil {
		t.Fatal(err)
	}
	if revoked, err := dir.Revoked(); err != nil || !revoked {
		t.Fatalf("the state directory does not say removed: %v", err)
	}
	if code := ctl.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("its session closed with %d, want 4010", code)
	}
	s := w.h.DialControl(a.IP, true)
	s.Send(m.AuthResponse(t, cptest.Expect[wire.AuthChallenge](t, s, wait), a.Priv))
	if code := s.CloseCode(wait); code != wire.CloseRevoked {
		t.Fatalf("an engine with the old key: closed with %d, want 4010", code)
	}
	ml := cptest.Body[wire.MachineListResponse](t, w.b.Do(http.MethodGet, "/v1/machines", nil), "machine.list.response")
	for _, x := range ml.Machines {
		if want := map[string]string{m.ID: "revoked", w.m.ID: "active"}[x.MachineID]; x.Status != want {
			t.Errorf("%s is %s, want %s", x.MachineID, x.Status, want)
		}
	}
	evs, err := w.h.Core.DB.AuditEvents(t.Context(), audit.MachineRevoked)
	if err != nil || len(evs) != 1 || evs[0].MachineID != m.ID || evs[0].Reason != "machine" || evs[0].ActorID != "" {
		t.Fatalf("audit %+v %v", evs, err)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// Every request that is not the machine's own word, now, that it leaves.
func TestNobodyElseMakesAMachineLeave(t *testing.T) {
	parallel(t)
	w := setup(t)
	other := cptest.EnrollMachine(t, w.b, w.h.NewEngine("192.0.2.11"))
	fresh := func() string { return leaveChallenge(t, w.m.A, w.m.ID) }
	challenge := fresh()
	auth := w.m.AuthResponse(t, &wire.AuthChallenge{Challenge: challenge}, w.m.A.Priv)
	for name, body := range map[string]wire.MachineLeaveRequest{
		"another machine of the account, for this one": leaveBody(t, other.A.Priv, w.m.ID, 1, fresh()),
		"another machine's own request, sent here":     leaveBody(t, other.A.Priv, other.ID, 1, leaveChallenge(t, other.A, other.ID)),
		"this machine's key over the other's challenge": leaveBody(t, w.m.A.Priv, w.m.ID, 1,
			leaveChallenge(t, other.A, other.ID)),
		"this machine's key, naming the other": leaveBody(t, w.m.A.Priv, other.ID, 1, fresh()),
		"another key version":                  leaveBody(t, w.m.A.Priv, w.m.ID, 2, fresh()),
		"a challenge nobody issued":            leaveBody(t, w.m.A.Priv, w.m.ID, 1, cptest.RandomB64(32)),
		"no signature of the machine's at all": {Challenge: fresh(), Sig: cptest.RandomB64(64)},
		"the signature that opens its session": {Challenge: challenge, Sig: auth.Sig},
	} {
		if r := w.m.A.Post(leavePath(w.m.ID), body); r.Status != http.StatusBadRequest || r.Error() != "access_denied" {
			t.Errorf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	old := leaveBody(t, w.m.A.Priv, w.m.ID, 1, fresh())
	w.h.Clock.Advance(live.LeaveChallengeTTL)
	if r := w.m.A.Post(leavePath(w.m.ID), old); r.Error() != "access_denied" {
		t.Errorf("a request kept past its minute: %d %s", r.Status, r.Body)
	}
	none := leaveBody(t, w.m.A.Priv, "m_01J00000000000000000000000", 1, leaveChallenge(t, w.m.A, "m_01J00000000000000000000000"))
	if r := w.m.A.Post(leavePath("m_01J00000000000000000000000"), none); r.Status != http.StatusBadRequest || r.Error() != "access_denied" {
		t.Errorf("a machine that does not exist: %d %s", r.Status, r.Body)
	}
	if a, b := statusOf(t, w.h, w.m.ID), statusOf(t, w.h, other.ID); a != "active" || b != "active" {
		t.Fatalf("this machine is %s, the other %s", a, b)
	}
	w.ctl.Quiet(200 * time.Millisecond)
}

// A session, a guest's or the owner's own, is no machine's key.
func TestNoSessionMakesAMachineLeave(t *testing.T) {
	parallel(t)
	w := sharingSetup(t, false)
	w.snap(item(w.give(w.bob, trm, "terminal.typist")))
	challenge := leaveChallenge(t, w.m.A, w.m.ID)
	for who, b := range map[string]*cptest.Browser{"a guest who may type": w.bob, "the owner": w.alice} {
		r := b.Do(http.MethodPost, leavePath(w.m.ID), wire.MachineLeaveRequest{Challenge: challenge, Sig: cptest.RandomB64(64)})
		if r.Status != http.StatusBadRequest || r.Error() != "access_denied" {
			t.Errorf("%s: %d %s", who, r.Status, r.Body)
		}
	}
	if s := statusOf(t, w.h, w.m.ID); s != "active" {
		t.Fatalf("the machine is %s", s)
	}
}

func TestLeavingTwiceChangesNothingMore(t *testing.T) {
	parallel(t)
	w := setup(t)
	body := leaveBody(t, w.m.A.Priv, w.m.ID, 1, leaveChallenge(t, w.m.A, w.m.ID))
	for range 2 {
		if r := w.m.A.Post(leavePath(w.m.ID), body); r.Status != http.StatusNoContent {
			t.Fatalf("%d %s", r.Status, r.Body)
		}
	}
	if m, err := w.h.Core.DB.MachineByID(t.Context(), w.m.ID); err != nil || m.PolicyEpoch != 1 || audits(t, w, audit.MachineRevoked) != 1 {
		t.Fatalf("%+v %v", m, err)
	}
}

func TestLeaveIsLimitedAsSignInsOfMachinesAre(t *testing.T) {
	parallel(t)
	w := setup(t)
	a := w.h.NewEngine("192.0.2.77")
	refused := false
	for range live.AuthsPerNetPerMin + 1 {
		refused = a.Post(leavePath(w.m.ID)+"/challenge", nil).Status == http.StatusTooManyRequests
	}
	if !refused {
		t.Fatal("no limit on challenges")
	}
	if r := a.Post(leavePath(w.m.ID), wire.MachineLeaveRequest{Challenge: cptest.RandomB64(32), Sig: cptest.RandomB64(64)}); r.Status != http.StatusTooManyRequests {
		t.Fatalf("the request itself, past the limit: %d %s", r.Status, r.Body)
	}
}

// Carries the client's requests for the public origin to the harness.
type toHarness struct{ h *cptest.Harness }

func (x toHarness) RoundTrip(r *http.Request) (*http.Response, error) {
	at, err := url.Parse(x.h.CP.URL)
	if err != nil {
		return nil, err
	}
	out := r.Clone(r.Context())
	out.Host, out.URL.Scheme, out.URL.Host = cptest.Host, at.Scheme, at.Host
	return x.h.CP.Client().Transport.RoundTrip(out)
}
