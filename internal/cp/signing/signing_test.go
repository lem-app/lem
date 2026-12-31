// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package signing_test

import (
	"context"
	"crypto/ecdh"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"encoding/hex"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/protocol"
)

const origin = "https://app.lem.test"

var now = time.Unix(1_800_000_000, 0)

func setup(t *testing.T) (*store.DB, string) {
	t.Helper()
	dir := t.TempDir()
	db, err := store.Open(context.Background(), filepath.Join(dir, "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	return db, filepath.Join(dir, "permit.key")
}

func TestGenerateThenReload(t *testing.T) {
	db, path := setup(t)
	s, withdrawn, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil || len(withdrawn) != 0 {
		t.Fatal(err, withdrawn)
	}
	fi, err := os.Stat(path)
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("key file mode %v %v", fi.Mode(), err)
	}
	again, withdrawn, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil || len(withdrawn) != 0 || again.KID() != s.KID() {
		t.Fatalf("reload: %v %v %s/%s", err, withdrawn, again.KID(), s.KID())
	}
	anchors := s.Anchors()
	if len(anchors) != 1 || signing.KIDOf(anchors[s.KID()]) != s.KID() {
		t.Fatalf("anchors %v", anchors)
	}
	if _, err := protocol.NewAnchorSet(anchors); err != nil {
		t.Fatalf("the engine would refuse these anchors: %v", err)
	}
	keys, _ := db.SigningKeys(context.Background())
	if len(keys) != 1 || keys[0].KID != s.KID() || keys[0].State != "active" {
		t.Fatalf("metadata %+v", keys)
	}
}

func TestKeyFilePermissions(t *testing.T) {
	db, path := setup(t)
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Fatal(err)
	}
	for _, mode := range []os.FileMode{0o644, 0o640, 0o604, 0o200} {
		if err := os.Chmod(path, mode); err != nil {
			t.Fatal(err)
		}
		if _, _, err := signing.Load(context.Background(), path, origin, db, now); !errors.Is(err, signing.ErrKeyFileMode) {
			t.Errorf("mode %o: %v", mode, err)
		}
	}
	if err := os.Chmod(path, 0o400); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Errorf("mode 0400: %v", err)
	}
	link := path + ".link"
	if err := os.Symlink(path, link); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), link, origin, db, now); !errors.Is(err, signing.ErrKeyFileMode) {
		t.Errorf("symlink: %v", err)
	}
	if err := os.WriteFile(path+".junk", []byte("not a key"), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path+".junk", origin, db, now); err == nil {
		t.Error("garbage key file accepted")
	}
}

func TestMissingKeyOnUsedDatabase(t *testing.T) {
	db, path := setup(t)
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); err != nil {
		t.Fatal(err)
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(context.Background(), path, origin, db, now); !errors.Is(err, signing.ErrKeyFileMissing) {
		t.Fatalf("missing key on a used database: %v", err)
	}
	if _, err := os.Stat(path); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("a key was generated anyway")
	}
}

// The withdrawn kid raises every machine's epoch and can never sign again.
func TestReplacedKeyIsWithdrawn(t *testing.T) {
	ctx := context.Background()
	db, path := setup(t)
	first, _, err := signing.Load(ctx, path, origin, db, now)
	if err != nil {
		t.Fatal(err)
	}
	firstFile, _ := os.ReadFile(path)
	machineWithEpoch(t, db)

	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if err := signing.Generate(path); err != nil {
		t.Fatal(err)
	}
	second, withdrawn, err := signing.Load(ctx, path, origin, db, now)
	if err != nil || len(withdrawn) != 1 || withdrawn[0] != first.KID() || second.KID() == first.KID() {
		t.Fatalf("%v %v", err, withdrawn)
	}
	if _, ok := second.Anchors()[first.KID()]; ok {
		t.Fatal("withdrawn kid is still an anchor")
	}
	var epoch int
	if err := db.SQL().QueryRow(`SELECT policy_epoch FROM machines`).Scan(&epoch); err != nil || epoch != 1 {
		t.Fatalf("epoch %d %v", epoch, err)
	}
	if evs, _ := db.AuditEvents(ctx, audit.SigningKeyWithdrawn); len(evs) != 1 || evs[0].KID != first.KID() {
		t.Fatalf("audit %+v", evs)
	}
	if err := os.WriteFile(path, firstFile, 0o600); err != nil {
		t.Fatal(err)
	}
	if _, _, err := signing.Load(ctx, path, origin, db, now); !errors.Is(err, store.ErrKeyWithdrawn) {
		t.Fatalf("withdrawn key reloaded: %v", err)
	}
}

func machineWithEpoch(t *testing.T, db *store.DB) {
	t.Helper()
	ctx := context.Background()
	u, tn, _, err := db.SignInUser(ctx, store.Identity{Issuer: "https://i.test", Subject: "s"}, store.Admission{Open: true}, "u_1", "t_1", "Personal", now)
	if err != nil {
		t.Fatal(err)
	}
	pub := token.Random(32)
	h := func(s string) []byte { x := sha256.Sum256([]byte(s)); return x[:] }
	if err := db.CreateEnrollment(ctx, store.Enrollment{
		ID: "e_1", DeviceCodeHash: h("d"), UserCodeHash: h("u"), DevicePub: pub, EnrollChallenge: h("c"),
		StartIP: "192.0.2.1", StartNet: "192.0.2.1", PollInterval: 5 * time.Second, CreatedAt: now, ExpiresAt: now.Add(time.Hour),
	}, 3, audit.Event{Type: audit.EnrollmentStarted}); err != nil {
		t.Fatal(err)
	}
	if err := db.ApproveEnrollment(ctx, store.Approval{EnrollmentID: "e_1", TenantID: tn.ID, ApproverUserID: u.ID, Alias: "m", Now: now},
		audit.Event{Type: audit.EnrollmentApproved}); err != nil {
		t.Fatal(err)
	}
	if _, err := db.ConfirmEnrollment(ctx, store.Confirmation{EnrollmentID: "e_1", NewMachineID: "m_1", Now: now}); err != nil {
		t.Fatal(err)
	}
}

type policy struct{}

func (policy) PolicyEpochMax() uint64 { return 0 }
func (policy) Revoked(string) bool    { return false }
func resources(protocol.Ref) bool     { return true }

const term = "trm_01JABCDEFGHJKMNPQRSTVWXYZ0"

// Claims come from the decision and the authenticated principal, never from
// the request.
func TestPermitsVerifyOnTheHost(t *testing.T) {
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	c := cptest.Enroll(t, b, h.NewEngine("192.0.2.1"))
	p := b.Principal()
	ctx := context.Background()
	s := h.Core.Signer
	clock := protocol.SystemClock()
	km := protocol.MachineSecret{1}
	v, err := protocol.NewPermitVerifier(protocol.VerifierConfig{
		CPOrigin: cptest.Origin, MachineID: c.MachineID, KeyVersion: c.KeyVersion,
		Owner:  protocol.Principal{Issuer: cptest.Origin, Subject: p.User.ID, Tenant: p.Tenant.ID},
		Policy: policy{}, Resources: resources, Clock: clock, Secret: km, SecretEpoch: 1,
	})
	if err != nil {
		t.Fatal(err)
	}
	anchors, err := protocol.NewAnchorSet(s.Anchors())
	if err != nil {
		t.Fatal(err)
	}
	now := h.Clock.Now()
	v.SetSession(protocol.Session{Anchors: anchors, CPTime: protocol.NewCPTime(now, clock.Now())})

	op, err := h.Core.Authz.Authorize(ctx, p, authz.MachineOperate, authz.Machine(c.MachineID))
	if err != nil {
		t.Fatal(err)
	}
	ob := v.Binding()
	req, err := km.SealRequest(ob, fmt.Appendf(nil, `{"key":"op-1","not_after":%d,"kind":"terminal.create","target":{"kind":"machine","id":"`+c.MachineID+`"},"args":{"label":"x","cols":80,"rows":24}}`,
		time.Now().Add(time.Minute).UnixMilli()))
	if err != nil {
		t.Fatal(err)
	}
	for _, act := range []protocol.Action{protocol.ActTerminalCreate, protocol.ActTerminalStop, protocol.ActAppDiscover} {
		if _, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{Resource: c.MachineID, Action: act, OpKey: "op-1", Request: req}, now); err == nil {
			t.Fatalf("a permit named %s", act)
		}
	}
	issued, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{
		Resource: c.MachineID, Action: protocol.ActMachineOperate, OpKey: "op-1", Request: req,
	}, now)
	if err != nil {
		t.Fatal(err)
	}
	vop, err := v.VerifyOperationRequest([]byte(issued.Permit), req)
	if err != nil {
		t.Fatalf("host refused the CP's operation permit: %v", err)
	}
	if g := vop.Grant(); g.PermitID != issued.PermitID || g.Principal.Subject != p.User.ID || g.Machine != c.MachineID {
		t.Fatalf("grant %+v", g)
	}

	// The clear update is minted only for an engine below the sealed version: one that verifies
	// here takes no such permit, so it cannot carry an operation past the sealing.
	clear := []byte(`{"key":"u","kind":"machine.update","target":{"kind":"machine","id":"` + c.MachineID + `"},"args":{"version":"0.2.3"}}`)
	up, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{Resource: c.MachineID, Action: protocol.ActMachineUpdate, OpKey: "u", Request: clear}, now)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := v.VerifyOperationRequest([]byte(up.Permit), clear); err == nil {
		t.Fatal("the sealed engine took a machine.update permit")
	}
	if _, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{Resource: term, Action: protocol.ActMachineUpdate, OpKey: "u", Request: clear}, now); err == nil {
		t.Fatal("a machine.update permit for a terminal")
	}

	// A request for the machine's secret: the permit binds the browser's one-time key and nothing
	// else, and is refused for any other act or with sealed bytes beside the key.
	priv, _ := ecdh.P256().GenerateKey(rand.Reader)
	epk := priv.PublicKey().Bytes()
	for name, bad := range map[string]signing.OperationRequest{
		"another act":                        {Resource: c.MachineID, Action: protocol.ActTerminalCreate, OpKey: "s", SecretKey: epk},
		"with a request":                     {Resource: c.MachineID, Action: protocol.ActMachineOperate, OpKey: "s", SecretKey: epk, Request: req},
		"a short key":                        {Resource: c.MachineID, Action: protocol.ActMachineOperate, OpKey: "s", SecretKey: epk[:64]},
		"for a restart":                      {Resource: c.MachineID, Action: protocol.ActMachineOperateRecent, OpKey: "s", SecretKey: epk},
		"for a restart, with a lock.request": {Resource: c.MachineID, Action: protocol.ActMachineOperateRecent, OpKey: "s", Lock: append(slices.Clone(epk), 0, 0, 0, 0)},
	} {
		if _, err := s.IssueOperation(ctx, p, op, bad, now); err == nil {
			t.Errorf("a secret permit %s", name)
		}
	}
	sp, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{Resource: c.MachineID, Action: protocol.ActMachineOperate, OpKey: "s", SecretKey: epk}, now)
	if err != nil {
		t.Fatal(err)
	}
	if err := v.VerifySecretRequest([]byte(sp.Permit), epk); err != nil {
		t.Fatalf("host refused the CP's secret permit: %v", err)
	}

	conn, err := h.Core.Authz.Authorize(ctx, p, authz.MachineConnect, authz.Machine(c.MachineID))
	if err != nil {
		t.Fatal(err)
	}
	var fp protocol.Fingerprint
	fp[0] = 1
	ci, err := s.IssueConnection(ctx, p, conn, signing.ConnectionRequest{Resource: term, Action: protocol.ActTerminalAttach, BrowserFP: fp}, now)
	if err != nil {
		t.Fatal(err)
	}
	lease, err := v.VerifyConnection([]byte(ci.Permit), protocol.ConnBinding{CID: ci.CID, LocalFP: fp})
	if err != nil {
		t.Fatalf("host refused the CP's connection permit: %v", err)
	}
	lease.Close()
	li, err := s.IssueConnection(ctx, p, conn, signing.ConnectionRequest{Resource: c.MachineID, Action: protocol.ActSessionsList, BrowserFP: fp}, now)
	if err != nil {
		t.Fatal(err)
	}
	if lease, err = v.VerifyConnection([]byte(li.Permit), protocol.ConnBinding{CID: li.CID, LocalFP: fp}); err != nil {
		t.Fatalf("host refused the CP's permit to list: %v", err)
	}
	lease.Close()

	bob := h.NewBrowser()
	bob.Login("idp", cptest.Bob.Subject)
	bp := bob.Principal()
	// The same user signed in a second time: another session, which must
	// not reuse the first session's decision.
	again := h.NewBrowser()
	again.Login("idp", cptest.Alice.Subject)
	ap := again.Principal()
	if ap.User.ID != p.User.ID || ap.Session.SID == p.Session.SID {
		t.Fatalf("second sign-in: %+v / %+v", ap.Session, p.Session)
	}
	connReq := signing.ConnectionRequest{Resource: term, Action: protocol.ActTerminalAttach, BrowserFP: fp}
	cases := map[string]func() error{
		"forged target": func() error {
			_, err := s.IssueConnection(ctx, p, authz.Target{Tenant: conn.Tenant, Machine: conn.Machine}, connReq, now)
			return err
		},
		"operate decision for a connection": func() error {
			_, err := s.IssueConnection(ctx, p, op, connReq, now)
			return err
		},
		"operation action in a connection permit": func() error {
			_, err := s.IssueConnection(ctx, p, conn, signing.ConnectionRequest{Resource: c.MachineID, Action: protocol.ActTerminalCreate, BrowserFP: fp}, now)
			return err
		},
		"an operation for another machine": func() error {
			_, err := s.IssueOperation(ctx, p, op, signing.OperationRequest{Resource: "m_2", Action: protocol.ActMachineOperate, OpKey: "k", Request: req}, now)
			return err
		},
		"bad resource grammar": func() error {
			_, err := s.IssueConnection(ctx, p, conn, signing.ConnectionRequest{Resource: "trm_*", Action: protocol.ActTerminalAttach, BrowserFP: fp}, now)
			return err
		},
		// A principal built from request input, with a decision made for
		// the real owner.
		"hand-built principal": func() error {
			forged := auth.Principal{User: store.User{ID: p.User.ID, Status: "active"}, Tenant: p.Tenant, Session: p.Session}
			_, err := s.IssueConnection(ctx, forged, conn, connReq, now)
			return err
		},
		"Alice's decision with Bob's principal": func() error {
			_, err := s.IssueConnection(ctx, bp, conn, connReq, now)
			return err
		},
		"one session's decision with another session of the same user": func() error {
			_, err := s.IssueConnection(ctx, ap, conn, connReq, now)
			return err
		},
		"one session's operate decision with another session": func() error {
			_, err := s.IssueOperation(ctx, ap, op, signing.OperationRequest{Resource: c.MachineID,
				Action: protocol.ActMachineOperate, OpKey: "op-1", Request: req}, now)
			return err
		},
	}
	for name, f := range cases {
		if f() == nil {
			t.Errorf("%s: issued", name)
		}
	}
	// Refused by the signer itself, before the permit's own rules would.
	for name, r := range map[string]struct {
		p   auth.Principal
		res string
		act protocol.Action
	}{
		"the list of a terminal":        {p, term, protocol.ActSessionsList},
		"the list of another machine":   {p, "m_2", protocol.ActSessionsList},
		"the list of nothing":           {p, "", protocol.ActSessionsList},
		"the list by another account":   {bp, c.MachineID, protocol.ActSessionsList},
		"a terminal's act, the machine": {p, c.MachineID, protocol.ActTerminalAttach},
		"an app's act, the machine":     {p, c.MachineID, protocol.ActAppOpen},
	} {
		if _, err := s.IssueConnection(ctx, r.p, conn, signing.ConnectionRequest{Resource: r.res, Action: r.act, BrowserFP: fp}, now); !errors.Is(err, signing.ErrNotAllowed) {
			t.Errorf("%s: %v", name, err)
		}
	}
	// The session must be live at issue time, not only when the decision
	// was made.
	if resp := b.Do("POST", "/auth/logout", nil); resp.Status != 204 {
		t.Fatalf("logout: %d", resp.Status)
	}
	if _, err := s.IssueConnection(ctx, p, conn, connReq, h.Clock.Now()); err == nil {
		t.Error("issued for a signed-out session")
	}
}

func TestScreenHalf(t *testing.T) {
	load := func() *signing.FileSigner {
		db, path := setup(t)
		s, _, err := signing.Load(context.Background(), path, origin, db, now)
		if err != nil {
			t.Fatal(err)
		}
		return s
	}
	half := func(s *signing.FileSigner, sid string) string {
		b, err := s.ScreenHalf(sid)
		if err != nil || len(b) != 32 {
			t.Fatalf("%d bytes, %v", len(b), err)
		}
		return string(b)
	}
	s := load()
	one := half(s, "sid-1")
	if half(s, "sid-1") != one {
		t.Error("the same session's half changed")
	}
	if half(s, "sid-2") == one {
		t.Error("two sessions have one half")
	}
	if half(load(), "sid-1") == one {
		t.Error("another permit key gives the same half: it follows from the session's sid alone")
	}

	// The label keeps it apart from anything else that is ever derived from the permit key.
	seed := make([]byte, ed25519.SeedSize)
	for i := range seed {
		seed[i] = byte(i)
	}
	der, err := x509.MarshalPKCS8PrivateKey(ed25519.NewKeyFromSeed(seed))
	if err != nil {
		t.Fatal(err)
	}
	db, path := setup(t)
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), 0o600); err != nil {
		t.Fatal(err)
	}
	known, _, err := signing.Load(context.Background(), path, origin, db, now)
	if err != nil {
		t.Fatal(err)
	}
	// RFC 5869's HKDF-SHA-256 of 00 01 … 1f, no salt, info "lem-screen-half-v1" 00 "sid-1".
	if got := hex.EncodeToString([]byte(half(known, "sid-1"))); got != "8008aff14c48520a276e54e16ebed8c6617184a92f72c9b394622ad80433bb93" {
		t.Errorf("a known key's half is %s", got)
	}
}

// A decision about one machine asking for another mints one kind of permit, and no other decision mints it.
func TestAMachinesPermitIsForAServiceAlone(t *testing.T) {
	const svc, grant = "svc_01JABCDEFGHJKMNPQRSTVWXYZ0", "mgr_01JABCDEFGHJKMNPQRSTVWXYZ0"
	h := cptest.New(t)
	b := h.NewBrowser()
	b.Login("idp", cptest.Alice.Subject)
	from := cptest.Enroll(t, b, h.NewEngine("192.0.2.1")).MachineID
	to := cptest.Enroll(t, b, h.NewEngine("192.0.2.2")).MachineID
	p, ctx, s, now := b.Principal(), context.Background(), h.Core.Signer, h.Clock.Now()
	may, err := authz.Reach{DB: h.Core.DB}.Authorize(ctx, from, 1, to)
	if err != nil {
		t.Fatal(err)
	}
	good := signing.MachineConnectionRequest{Service: svc, Grant: grant, FP: protocol.Fingerprint{1}, Transport: protocol.TransportAuto}
	is, err := s.IssueMachineConnection(may, good, now)
	if err != nil {
		t.Fatal(err)
	}
	payload, err := protocol.DecodeBase64URL(strings.Split(is.Permit, ".")[1])
	if err != nil {
		t.Fatal(err)
	}
	var c protocol.ConnectionClaims
	if err := json.Unmarshal(payload, &c); err != nil {
		t.Fatal(err)
	}
	if c.Version != protocol.PermitVersionMachine || c.Action != protocol.ActServiceConnect || c.Resource != svc || c.Grant != grant ||
		c.RequesterMachine != from || c.RequesterKeyVersion != 1 || c.SessionID != "" || c.Subject != p.User.ID ||
		c.MachineID() != to || c.CID != is.CID || c.PermitID != is.PermitID || c.Expires-c.IssuedAt != 60 {
		t.Fatalf("claims %+v", c)
	}
	for name, change := range map[string]func(*signing.MachineConnectionRequest){
		"a terminal":         func(r *signing.MachineConnectionRequest) { r.Service = term },
		"the machine":        func(r *signing.MachineConnectionRequest) { r.Service = to },
		"a share":            func(r *signing.MachineConnectionRequest) { r.Grant = "shr_01JABCDEFGHJKMNPQRSTVWXYZ0" },
		"no grant":           func(r *signing.MachineConnectionRequest) { r.Grant = "" },
		"a transport unread": func(r *signing.MachineConnectionRequest) { r.Transport = "carrier" },
	} {
		r := good
		change(&r)
		if _, err := s.IssueMachineConnection(may, r, now); err == nil {
			t.Errorf("%s: issued", name)
		}
	}
	connect, err := h.Core.Authz.Authorize(ctx, p, authz.MachineConnect, authz.Machine(to))
	if err != nil {
		t.Fatal(err)
	}
	for name, tg := range map[string]authz.Target{
		"a person's decision": connect,
		"a decision made up":  {Tenant: may.Tenant, Machine: may.Machine, Requester: may.Requester},
	} {
		if _, err := s.IssueMachineConnection(tg, good, now); !errors.Is(err, signing.ErrNotAllowed) {
			t.Errorf("%s: %v", name, err)
		}
	}
	if _, err := s.IssueConnection(ctx, p, may, signing.ConnectionRequest{Resource: term, Action: protocol.ActTerminalAttach}, now); !errors.Is(err, signing.ErrNotAllowed) {
		t.Errorf("a terminal, by a machine's decision: %v", err)
	}
	if _, err := s.IssueConnection(ctx, p, connect, signing.ConnectionRequest{Resource: svc, Action: protocol.ActServiceConnect}, now); !errors.Is(err, signing.ErrNotAllowed) {
		t.Errorf("a service, by a person's decision: %v", err)
	}
}
