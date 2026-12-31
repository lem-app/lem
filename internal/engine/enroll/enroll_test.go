// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package enroll

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/engine/tlstrust"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// A control plane for the machine's side of the ceremony. It verifies the confirm signature over
// M_confirm rebuilt from its own rows, as the real one must, and it records every request so a
// test can look for the secret in them. answer plays the browser, or a host trying its luck.
type fakeCP struct {
	t   *testing.T
	srv *httptest.Server

	mu        sync.Mutex
	origin    string
	start     *wire.EnrollmentStartRequest
	devicePub []byte
	challenge []byte
	confirms  []wire.EnrollmentConfirmRequest
	sigOK     []bool
	polls     int
	traffic   bytes.Buffer

	startProblem string
	expiresIn    int
	tenant       string
	owner        string
	account      string
	machine      string
	kv           uint32
	ownerReply   *wire.Principal
	answer       func(f *fakeCP) *protocol.LinkReply
}

func newFakeCP(t *testing.T) *fakeCP {
	f := &fakeCP{t: t, tenant: "t_alice", owner: "u_alice", account: "alice@example.com", machine: "m_new"}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/enrollments", f.startH)
	mux.HandleFunc("POST /v1/enrollments/reply", f.reply)
	mux.HandleFunc("POST /v1/enrollments/confirm", f.confirm)
	f.srv = httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		body, _ := io.ReadAll(r.Body)
		f.mu.Lock()
		fmt.Fprintf(&f.traffic, "%s %s\n", r.Method, r.URL.RequestURI())
		for k, v := range r.Header {
			fmt.Fprintf(&f.traffic, "%s: %s\n", k, strings.Join(v, ", "))
		}
		f.traffic.Write(body)
		f.traffic.WriteString("\n")
		f.mu.Unlock()
		r.Body = io.NopCloser(bytes.NewReader(body))
		mux.ServeHTTP(w, r)
	}))
	t.Cleanup(f.srv.Close)
	f.origin = f.srv.URL
	return f
}

func (f *fakeCP) write(w http.ResponseWriter, status int, v any) {
	b, err := wire.Encode(wire.ChanHTTP, v)
	if err != nil {
		f.t.Errorf("fake CP: %v", err)
	}
	w.WriteHeader(status)
	_, _ = w.Write(b)
}

func (f *fakeCP) problem(w http.ResponseWriter, code string) {
	p, _ := wire.NewProblem(code)
	f.write(w, p.Status, p)
}

func (f *fakeCP) startH(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	v, err := wire.Decode(wire.ChanHTTP, "enrollment.start.request", body)
	if err != nil {
		f.problem(w, "bad_request")
		return
	}
	req := v.(*wire.EnrollmentStartRequest)
	pub, _ := protocol.DecodeBase64URL(req.DevicePub)
	f.mu.Lock()
	f.start, f.devicePub, f.challenge = req, pub, bytes.Repeat([]byte{7}, 32)
	f.mu.Unlock()
	if f.startProblem != "" {
		f.problem(w, f.startProblem)
		return
	}
	exp := 600
	if f.expiresIn != 0 {
		exp = f.expiresIn
	}
	f.write(w, http.StatusCreated, wire.EnrollmentStartResponse{
		EnrollmentID: "enr_1", DeviceCode: protocol.EncodeBase64URL(bytes.Repeat([]byte{1}, 32)),
		EnrollChallenge: protocol.EncodeBase64URL(f.challenge), ExpiresIn: exp, Interval: 1,
	})
}

func (f *fakeCP) reply(w http.ResponseWriter, _ *http.Request) {
	f.mu.Lock()
	f.polls++
	answer := f.answer
	f.mu.Unlock()
	var r *protocol.LinkReply
	if answer != nil {
		r = answer(f)
	}
	// Gives up as the real one does at expiry, so a test whose browser refuses ends.
	if r == nil && f.polls > 20 {
		f.problem(w, "not_found")
		return
	}
	if r == nil {
		f.problem(w, "authorization_pending")
		return
	}
	f.write(w, http.StatusOK, wire.LinkReplyResponse{MAC: protocol.EncodeBase64URL(r.MAC), Sealed: protocol.EncodeBase64URL(r.Sealed)})
}

func (f *fakeCP) confirm(w http.ResponseWriter, r *http.Request) {
	body, _ := io.ReadAll(r.Body)
	v, err := wire.Decode(wire.ChanHTTP, "enrollment.confirm.request", body)
	if err != nil {
		f.problem(w, "bad_request")
		return
	}
	req := *v.(*wire.EnrollmentConfirmRequest)
	f.mu.Lock()
	msg, _ := protocol.EnrollConfirm{
		CPOrigin: f.origin, EnrollmentID: "enr_1", DevicePub: [32]byte(f.devicePub),
		EnrollChallenge: [32]byte(f.challenge), Decision: req.Decision, TenantID: f.tenant, OwnerUserID: f.owner,
	}.Encode()
	sig, _ := protocol.DecodeBase64URL(req.Sig)
	ok := protocol.VerifyEd25519(f.devicePub, msg, sig)
	f.confirms = append(f.confirms, req)
	f.sigOK = append(f.sigOK, ok)
	f.mu.Unlock()
	if !ok {
		f.problem(w, "bad_request")
		return
	}
	anchor, _, _ := ed25519.GenerateKey(nil)
	owner := wire.Principal{Iss: f.origin, Sub: f.owner, Ten: f.tenant}
	if f.ownerReply != nil {
		owner = *f.ownerReply
	}
	f.write(w, http.StatusOK, wire.EnrollmentConfirmResponse{
		MachineID: f.machine, KeyVersion: max(f.kv, 1), Owner: owner, Account: f.account,
		ContinuityToken: protocol.EncodeBase64URL(bytes.Repeat([]byte{9}, 32)),
		PermitAnchors:   []wire.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor)}},
	})
}

// The machine's first message as the control plane relays it to a browser.
func (f *fakeCP) hello() (keys []byte, h protocol.LinkHello) {
	f.mu.Lock()
	defer f.mu.Unlock()
	mac, _ := protocol.DecodeBase64URL(f.start.MAC)
	sealed, _ := protocol.DecodeBase64URL(f.start.Sealed)
	keys = append(append([]byte(nil), f.devicePub...), 0, 0, 0, 0, 0, 0)
	return keys, protocol.LinkHello{Kind: protocol.LinkKindMachine, Keys: keys, MAC: mac, Sealed: sealed}
}

// An honest browser holding k: it checks the hello and names the enrollment the claim gave.
func browser(k func() protocol.LinkSecret, e protocol.LinkEnrol) func(f *fakeCP) *protocol.LinkReply {
	return func(f *fakeCP) *protocol.LinkReply {
		keys, h := f.hello()
		mk, name, err := k().OpenMachineHello(h)
		if err != nil || !mk.Enrolling() || name != "box" {
			f.t.Errorf("the browser refused the machine's hello: %v %+v %q", err, mk, name)
			return nil
		}
		r, err := k().EnrolReply(keys, "Firefox on Linux", e)
		if err != nil {
			f.t.Error(err)
			return nil
		}
		return &r
	}
}

func testDir(t *testing.T) *devstate.Dir {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("non-root only")
	}
	d, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	return d
}

func noSleep(ctx context.Context, d time.Duration) error { return ctx.Err() }

var aliceEnrol = protocol.LinkEnrol{MachineID: "m_new", KeyVersion: 1, Owner: "u_alice", Tenant: "t_alice"}

// A line from the dashboard: the token's rid and secret.
func line(t *testing.T) (string, [16]byte, [16]byte) {
	t.Helper()
	var rid, s [16]byte
	copy(rid[:], bytes.Repeat([]byte{0xa1}, 16))
	copy(s[:], bytes.Repeat([]byte{0x5e}, 16))
	return protocol.LinkToken(rid, s), rid, s
}

func (f *fakeCP) config(d *devstate.Dir, out *bytes.Buffer, token string) Config {
	return Config{CPOrigin: f.origin, Dir: d, Hostname: "box", Token: token, Out: out,
		Platform: wire.Platform{OS: "linux", EngineVersion: "0.1.0"}, HTTP: f.srv.Client(), Sleep: noSleep}
}

func TestALineEnrolls(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	token, rid, s := line(t)
	f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, aliceEnrol)
	var out bytes.Buffer
	res, err := Run(context.Background(), f.config(d, &out, token))
	if err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	if f.start.Shown || f.start.RID != protocol.EncodeBase64URL(rid[:]) || !f.sigOK[0] || f.confirms[0].Decision != "accept" {
		t.Fatalf("start %+v confirms %+v", f.start, f.confirms)
	}
	got, err := d.LoadEnrollment()
	if err != nil || got.MachineID != "m_new" || got.Owner.Sub != "u_alice" || got.Owner.Ten != "t_alice" {
		t.Fatalf("persisted %+v %v", got, err)
	}
	// The machine admits its owner on the control plane's word; nothing about the browser is kept.
	if _, err := os.Stat(filepath.Join(d.Path(), "trust.json")); !os.IsNotExist(err) {
		t.Fatalf("a browser list was written: %v", err)
	}
	want := []string{"Added to Lem by Firefox on Linux, account alice@example.com, as the service reports it.",
		"Lock is not on for this machine.",
		"Not you? Take this machine back at once: lem uninstall --purge-state"}
	if strings.Join(res.Lines(), "\n") != strings.Join(want, "\n") {
		t.Fatalf("lines %q", res.Lines())
	}
	if _, err := os.Stat(filepath.Join(d.Path(), state.FileName)); err != nil {
		t.Fatal("no state.json for the new machine")
	}
	if _, err := Run(context.Background(), f.config(d, &out, token)); !errors.Is(err, ErrAlreadyEnrolled) {
		t.Fatalf("second enrollment: %v", err)
	}
}

// The account a machine was in before knows its secret. Enrolled again in the same directory, the
// machine has another.
func TestAnEnrollmentGetsANewMachineSecret(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	old, _, err := d.MachineSecret()
	if err != nil {
		t.Fatal(err)
	}
	// Its lock too, which would shut the new account out.
	for name, b := range map[string]string{gate.File: "{", "lock.exists": "1\n"} {
		if err := d.WriteFile(name, []byte(b)); err != nil {
			t.Fatal(err)
		}
	}
	token, rid, s := line(t)
	f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, aliceEnrol)
	var out bytes.Buffer
	if _, err := Run(context.Background(), f.config(d, &out, token)); err != nil {
		t.Fatalf("%v\n%s", err, out.String())
	}
	if got, _, err := d.MachineSecret(); err != nil || got == old {
		t.Fatalf("the secret of the enrollment before is still this machine's (%v)", err)
	}
	if st, err := gate.Inspect(d, "u_any"); err != nil || st.On {
		t.Fatalf("the lock of the enrollment before is still this machine's (%v)", err)
	}
}

// The secret is the whole defence: it must never reach the control plane, in any form.
func TestTheSecretNeverReachesTheHost(t *testing.T) {
	for _, shown := range []bool{false, true} {
		t.Run(fmt.Sprintf("shown=%v", shown), func(t *testing.T) {
			f := newFakeCP(t)
			d := testDir(t)
			var tty bytes.Buffer
			token, rid, s := line(t)
			c := f.config(d, &bytes.Buffer{}, token)
			k := func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }
			if shown {
				c.Token, c.TTY, c.Rand = "", &tty, bytes.NewReader(append(rid[:], s[:]...))
				k = func() protocol.LinkSecret { k, _ := protocol.NewShownLinkSecret(rid, s); return k }
			}
			f.answer = browser(k, aliceEnrol)
			if _, err := Run(context.Background(), c); err != nil {
				t.Fatal(err)
			}
			traffic := f.traffic.String()
			for _, form := range []string{protocol.EncodeBase64URL(s[:]), hex.EncodeToString(s[:]), string(s[:]),
				strings.TrimPrefix(token, "lem1_"), protocol.EncodeBase64URL(append(rid[:], s[:]...))} {
				if strings.Contains(traffic, form) {
					t.Fatalf("the secret (%q) went to the control plane:\n%s", form, traffic)
				}
			}
		})
	}
}

// A host that answers in the browser's place has no secret: its reply does not check out, and the
// machine enrolls nothing, whether it names its own account or the right one.
func TestTheHostCannotAnswerForTheBrowser(t *testing.T) {
	for name, forge := range map[string]func(f *fakeCP) *protocol.LinkReply{
		"a reply under a secret of its own": func(f *fakeCP) *protocol.LinkReply {
			var rid, s [16]byte
			k, _ := protocol.NewLinkSecret(rid, s)
			keys, _ := f.hello()
			r, _ := k.EnrolReply(keys, "Firefox on Linux", protocol.LinkEnrol{MachineID: "m_new", KeyVersion: 1, Owner: "u_mallory", Tenant: "t_mallory"})
			return &r
		},
		"the browser's reply with its enrolment swapped": func(f *fakeCP) *protocol.LinkReply {
			_, rid, s := line(t)
			k, _ := protocol.NewLinkSecret(rid, s)
			keys, _ := f.hello()
			r, _ := k.EnrolReply(keys, "Firefox on Linux", aliceEnrol)
			r.Sealed[len(r.Sealed)-1] ^= 1
			return &r
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeCP(t)
			d := testDir(t)
			token, _, _ := line(t)
			f.answer = forge
			if _, err := Run(context.Background(), f.config(d, &bytes.Buffer{}, token)); !errors.Is(err, ErrTampered) {
				t.Fatalf("forged reply: %v", err)
			}
			if len(f.confirms) != 0 {
				t.Fatal("the machine confirmed an enrollment the browser never named")
			}
			if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
				t.Fatal("enrollment persisted")
			}
		})
	}
}

// The control plane confirms what it likes; the machine keeps only what the browser named.
func TestAConfirmationOtherThanTheBrowserNamedIsRefused(t *testing.T) {
	for name, set := range map[string]func(f *fakeCP){
		"another machine id":  func(f *fakeCP) { f.machine = "m_other" },
		"another key version": func(f *fakeCP) { f.kv = 2 },
		"another owner":       func(f *fakeCP) { f.ownerReply = &wire.Principal{Iss: f.origin, Sub: "u_mallory", Ten: "t_alice"} },
		"another issuer": func(f *fakeCP) {
			f.ownerReply = &wire.Principal{Iss: "https://evil.test", Sub: "u_alice", Ten: "t_alice"}
		},
	} {
		t.Run(name, func(t *testing.T) {
			f := newFakeCP(t)
			set(f)
			d := testDir(t)
			token, rid, s := line(t)
			f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, aliceEnrol)
			if _, err := Run(context.Background(), f.config(d, &bytes.Buffer{}, token)); !errors.Is(err, ErrMismatch) {
				t.Fatalf("%v", err)
			}
			if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
				t.Fatal("enrollment persisted")
			}
		})
	}
}

// A hostname with format characters goes without them: the browser would refuse it, and its
// person would read another name.
func TestHostnameLosesFormatCharacters(t *testing.T) {
	f := newFakeCP(t)
	token, rid, s := line(t)
	f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, aliceEnrol)
	c := f.config(testDir(t), &bytes.Buffer{}, token)
	c.Hostname = "b\u202eo\u2066x"
	if _, err := Run(context.Background(), c); err != nil {
		t.Fatal(err)
	}
}

// A new machine's key version is 1, even when the browser and the control plane agree on
// another: a higher one is a replacement, which an install line never makes.
func TestANewMachineIsKeyVersionOne(t *testing.T) {
	f := newFakeCP(t)
	f.kv = 2
	d := testDir(t)
	token, rid, s := line(t)
	e := aliceEnrol
	e.KeyVersion = 2
	f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, e)
	if _, err := Run(context.Background(), f.config(d, &bytes.Buffer{}, token)); !errors.Is(err, ErrMismatch) {
		t.Fatalf("key version 2: %v", err)
	}
	if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
		t.Fatal("enrollment persisted")
	}
}

func TestStartRefusals(t *testing.T) {
	for code, want := range map[string]error{"conflict": ErrUsed, "not_found": ErrExpired} {
		f := newFakeCP(t)
		f.startProblem = code
		token, _, _ := line(t)
		if _, err := Run(context.Background(), f.config(testDir(t), &bytes.Buffer{}, token)); !errors.Is(err, want) {
			t.Errorf("%s: %v, want %v", code, err, want)
		}
	}
	f := newFakeCP(t)
	if _, err := Run(context.Background(), f.config(testDir(t), &bytes.Buffer{}, "lem1_short")); !errors.Is(err, ErrToken) || f.start != nil {
		t.Fatalf("a bad token: %v", err)
	}
}

// Without a terminal there is nobody to show the link to, and nothing is printed anywhere.
func TestAShownLinkNeedsATerminal(t *testing.T) {
	f := newFakeCP(t)
	var out bytes.Buffer
	if _, err := Run(context.Background(), f.config(testDir(t), &out, "")); !errors.Is(err, ErrNeedTTY) {
		t.Fatalf("%v", err)
	}
	if out.Len() != 0 || f.start != nil {
		t.Fatalf("printed %q, started %v", out.String(), f.start != nil)
	}
}

// The link and its QR code go to the terminal, under the warning, and nowhere else.
func TestAShownLink(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	var out, tty bytes.Buffer
	c := f.config(d, &out, "")
	c.TTY = &tty
	var rid, s [16]byte
	c.Rand = bytes.NewReader(append(bytes.Repeat([]byte{3}, 16), bytes.Repeat([]byte{4}, 16)...))
	copy(rid[:], bytes.Repeat([]byte{3}, 16))
	copy(s[:], bytes.Repeat([]byte{4}, 16))
	f.answer = func(f *fakeCP) *protocol.LinkReply {
		// The browser has only what the terminal showed.
		m := regexp.MustCompile(`/add#k=([A-Za-z0-9_-]{43})`).FindStringSubmatch(tty.String())
		if m == nil {
			f.t.Error("no link on the terminal")
			return nil
		}
		raw, _ := protocol.DecodeBase64URL(m[1])
		return browser(func() protocol.LinkSecret {
			k, _ := protocol.NewShownLinkSecret([16]byte(raw[:16]), [16]byte(raw[16:]))
			return k
		}, aliceEnrol)(f)
	}
	if _, err := Run(context.Background(), c); err != nil {
		t.Fatal(err)
	}
	link := protocol.ShownLink(f.origin, rid, s)
	shown := tty.String()
	if !strings.Contains(shown, ShownWarning+"\n\n    "+link+"\n") || !strings.Contains(shown, "▀") || !f.start.Shown {
		t.Fatalf("terminal:\n%s", shown)
	}
	if strings.Contains(out.String(), "#k=") {
		t.Fatalf("the link went to the output:\n%s", out.String())
	}
	// The token's keys do not open a shown link's messages: one secret is never both.
	k, _ := protocol.NewLinkSecret(rid, s)
	if _, _, err := k.OpenMachineHello(func() protocol.LinkHello { _, h := f.hello(); return h }()); err == nil {
		t.Fatal("a shown link's hello opened under a token's keys")
	}
}

// A person compares the code on the terminal with the one on the page, which makes it of the key in the hello
// it checked. Another machine in this one's place, even one that holds the secret, has another key and so
// another code.
func TestTheTerminalShowsTheCodeOfThisMachinesKey(t *testing.T) {
	for _, shown := range []bool{false, true} {
		t.Run(fmt.Sprintf("shown=%v", shown), func(t *testing.T) {
			token, rid, s := line(t)
			run := func() (printed, onPage string) {
				f := newFakeCP(t)
				var out, tty bytes.Buffer
				c := f.config(testDir(t), &out, token)
				screen, link := &out, protocol.NewLinkSecret
				if shown {
					c.Token, c.TTY, c.Rand = "", &tty, bytes.NewReader(append(rid[:], s[:]...))
					screen, link = &tty, protocol.NewShownLinkSecret
				}
				f.answer = browser(func() protocol.LinkSecret { k, _ := link(rid, s); return k }, aliceEnrol)
				if _, err := Run(context.Background(), c); err != nil {
					t.Fatal(err)
				}
				m := regexp.MustCompile(`(?m)^Code: ([A-Z2-7]{4}-[A-Z2-7]{4})$`).FindStringSubmatch(screen.String())
				if m == nil {
					t.Fatalf("no code on the terminal:\n%s", screen)
				}
				k, _ := link(rid, s)
				_, hello := f.hello()
				keys, _, err := k.OpenMachineHello(hello)
				if err != nil {
					t.Fatal(err)
				}
				code, err := protocol.ShortCode(keys.Pub[:])
				if err != nil {
					t.Fatal(err)
				}
				return m[1], code
			}
			mine, page := run()
			if mine != page {
				t.Fatalf("the terminal shows %s, the page %s", mine, page)
			}
			if _, swapped := run(); swapped == mine {
				t.Fatalf("a machine swapped in under the same secret has the same code, %s", mine)
			}
		})
	}
}

func TestPollingStopsAtExpiry(t *testing.T) {
	f := newFakeCP(t)
	f.expiresIn = 3
	token, _, _ := line(t)
	c := f.config(testDir(t), &bytes.Buffer{}, token)
	now := time.Unix(0, 0)
	c.Now = func() time.Time { return now }
	c.Sleep = func(context.Context, time.Duration) error { now = now.Add(time.Second); return nil }
	if _, err := Run(context.Background(), c); !errors.Is(err, ErrTimeout) || f.polls > 4 {
		t.Fatalf("%v after %d polls", err, f.polls)
	}
}

// The engine would refuse to start in a revoked directory anyway.
func TestRevokedStateDirectoryIsRefused(t *testing.T) {
	f := newFakeCP(t)
	d := testDir(t)
	if err := d.MarkRevoked(); err != nil {
		t.Fatal(err)
	}
	token, _, _ := line(t)
	if _, err := Run(context.Background(), f.config(d, &bytes.Buffer{}, token)); !errors.Is(err, ErrRevokedState) || f.start != nil {
		t.Fatalf("enrollment into a revoked directory: %v", err)
	}
}

func TestUntrustedCPRefused(t *testing.T) {
	f := newFakeCP(t)
	t.Setenv(tlstrust.CAFileEnv, "")
	token, rid, s := line(t)
	f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, aliceEnrol)
	c := f.config(testDir(t), &bytes.Buffer{}, token)
	c.HTTP = nil // the production client: system roots only
	if _, err := Run(context.Background(), c); err == nil || f.start != nil {
		t.Fatalf("untrusted CP: %v", err)
	}
	ca := filepath.Join(t.TempDir(), "ca.pem")
	if err := os.WriteFile(ca, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: f.srv.Certificate().Raw}), 0o600); err != nil {
		t.Fatal(err)
	}
	t.Setenv(tlstrust.CAFileEnv, ca)
	if _, err := Run(context.Background(), c); err != nil {
		t.Fatal(err)
	}
}

// With Lock on, the browser that adds a machine names the lock, and there is no moment at which the
// machine is enrolled without it.
func TestAnEnrollmentWithALock(t *testing.T) {
	enrol := aliceEnrol
	enrol.Lock = &protocol.LinkLock{ID: [32]byte{1}, Head: [32]byte{2}}
	run := func(d *devstate.Dir) error {
		f := newFakeCP(t)
		token, rid, s := line(t)
		f.answer = browser(func() protocol.LinkSecret { k, _ := protocol.NewLinkSecret(rid, s); return k }, enrol)
		res, err := Run(context.Background(), f.config(d, &bytes.Buffer{}, token))
		if err == nil && !slices.Contains(res.Lines(), "Lock is on for this machine.") {
			t.Errorf("the terminal says %q", res.Lines())
		}
		return err
	}
	d := testDir(t)
	if err := run(d); err != nil {
		t.Fatal(err)
	}
	if st, err := gate.Inspect(d, "u_alice"); err != nil || !st.Joining || !st.On {
		t.Errorf("the lock was not taken up: %+v %v", st, err)
	}
	d = testDir(t)
	if err := os.Mkdir(filepath.Join(d.Path(), gate.File+".tmp"), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := run(d); err == nil {
		t.Error("enrolled without the lock it was given")
	}
	if _, err := d.LoadEnrollment(); !errors.Is(err, devstate.ErrNotExist) {
		t.Errorf("an enrollment without its lock is on disk: %v", err)
	}
}
