// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package approve

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/devicetest"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const machineID = "m_01J00000000000000000000000"

// The control plane as the relay it is, with the browser behind it: the browser holds the
// token's secret, the relay does not.
type relay struct {
	t      *testing.T
	srv    *httptest.Server
	token  string
	link   protocol.LinkSecret
	dev    *devicetest.Device
	name   string
	roster []protocol.RosterEntry

	// What a hostile relay does to the browser's reply before the machine gets it.
	forge func(mac, sealed string) (status int, body []byte)

	mu    sync.Mutex
	hello *wire.LinkHelloRequest
	// What the browser learned of the machine.
	pinned   protocol.MachineKeys
	hostname string
}

func newRelay(t *testing.T, dev *devicetest.Device) *relay {
	var rid, secret [16]byte
	_, _ = rand.Read(rid[:])
	_, _ = rand.Read(secret[:])
	link, err := protocol.NewLinkSecret(rid, secret)
	if err != nil {
		t.Fatal(err)
	}
	f := &relay{t: t, token: protocol.LinkToken(rid, secret), link: link, dev: dev, name: "Firefox on Linux",
		roster: dev.Chain}
	mux := http.NewServeMux()
	mux.HandleFunc("POST /v1/link/hello", f.onHello)
	mux.HandleFunc("POST /v1/link/reply", f.onPoll)
	f.srv = httptest.NewTLSServer(mux)
	t.Cleanup(f.srv.Close)
	return f
}

func (f *relay) problem(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(status)
	p, _ := wire.NewProblem(code)
	b, _ := wire.Encode(wire.ChanHTTP, p)
	_, _ = w.Write(b)
}

func (f *relay) onHello(w http.ResponseWriter, r *http.Request) {
	raw, _ := io.ReadAll(r.Body)
	v, err := wire.Decode(wire.ChanHTTP, "link.hello.request", raw)
	if err != nil {
		f.t.Errorf("hello: %v", err)
		f.problem(w, 400, "bad_request")
		return
	}
	req := v.(*wire.LinkHelloRequest)
	if req.RID != protocol.EncodeBase64URL(f.link.RID[:]) {
		f.problem(w, 404, "not_found")
		return
	}
	f.mu.Lock()
	f.hello = req
	f.mu.Unlock()
	w.WriteHeader(http.StatusNoContent)
}

func (f *relay) onPoll(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	hello := f.hello
	f.mu.Unlock()
	if hello == nil {
		f.problem(w, 400, "authorization_pending")
		return
	}
	keys, _ := protocol.DecodeBase64URL(hello.Keys)
	mac, _ := protocol.DecodeBase64URL(hello.MAC)
	sealed, _ := protocol.DecodeBase64URL(hello.Sealed)
	mk, hostname, err := f.link.OpenMachineHello(protocol.LinkHello{Kind: hello.Kind, Keys: keys, MAC: mac, Sealed: sealed})
	if err != nil {
		f.t.Errorf("the browser refused the machine's hello: %v", err)
		f.problem(w, 404, "not_found")
		return
	}
	f.mu.Lock()
	f.pinned, f.hostname = mk, hostname
	f.mu.Unlock()
	rep, err := f.link.Reply(keys, f.name, f.dev.ID, f.roster)
	if err != nil {
		f.t.Errorf("reply: %v", err)
	}
	m, s := protocol.EncodeBase64URL(rep.MAC), protocol.EncodeBase64URL(rep.Sealed)
	status, body := 200, []byte(nil)
	if f.forge != nil {
		status, body = f.forge(m, s)
	}
	if body == nil {
		body, _ = json.Marshal(map[string]string{"mac": m, "sealed": s})
	}
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write(body)
}

type machine struct {
	dir *devstate.Dir
	key *devstate.DeviceKey
}

func newMachine(t *testing.T, origin string) *machine {
	t.Helper()
	if os.Geteuid() == 0 {
		t.Skip("the state directory checks need a non-root user")
	}
	dir, err := devstate.Open(filepath.Join(t.TempDir(), "lem"))
	if err != nil {
		t.Fatal(err)
	}
	key, err := devstate.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	if err := dir.SaveKey(key); err != nil {
		t.Fatal(err)
	}
	ak, err := devstate.GenerateKey()
	if err != nil {
		t.Fatal(err)
	}
	anchor := ak.Public()
	if err := dir.SaveEnrollment(&devstate.Enrollment{
		CPOrigin: origin, MachineID: machineID, KeyVersion: 3,
		Owner:           devstate.Owner{Iss: origin, Sub: "u_owner", Ten: "t_owner"},
		PermitAnchors:   []devstate.Anchor{{Kid: "k1", Pub: protocol.EncodeBase64URL(anchor[:])}},
		ContinuityToken: protocol.EncodeBase64URL(make([]byte, 32)),
	}); err != nil {
		t.Fatal(err)
	}
	return &machine{dir: dir, key: key}
}

func (m *machine) run(t *testing.T, f *relay, typed string, mut func(*Config)) (Result, string, error) {
	t.Helper()
	var out bytes.Buffer
	c := Config{
		Dir: m.dir, Token: f.token, Hostname: "workbench",
		In: strings.NewReader(typed), Out: &out, Interactive: true,
		HTTP: f.srv.Client(), Sleep: func(ctx context.Context, d time.Duration) error { return ctx.Err() },
	}
	if mut != nil {
		mut(&c)
	}
	res, err := Run(context.Background(), c)
	return res, out.String(), err
}

func (m *machine) head(t *testing.T) (*devstate.Trust, bool) {
	t.Helper()
	tr, err := m.dir.LoadTrust()
	if errors.Is(err, devstate.ErrNotExist) {
		return nil, false
	}
	if err != nil {
		t.Fatal(err)
	}
	return tr, true
}

// The line is all a person runs: the secret in it is what the browser's answer is checked
// against, and the terminal says who was approved, by name and fingerprint, asking nothing.
func TestApprovePinsTheBrowserOfTheLine(t *testing.T) {
	t.Parallel()
	dev := devicetest.New()
	f := newRelay(t, dev)
	m := newMachine(t, f.srv.URL)
	// With no terminal either: a line run by a script that was handed it does the same.
	res, out, err := m.run(t, f, "", func(c *Config) { c.Interactive = false })
	if err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if res.Fingerprint != dev.ID.Fingerprint() || res.Name != "Firefox on Linux" {
		t.Fatalf("approved %+v", res)
	}
	if !strings.Contains(out, "Firefox on Linux ("+dev.ID.Fingerprint()+")") {
		t.Fatalf("the terminal did not show who is approved:\n%s", out)
	}
	tr, ok := m.head(t)
	if !ok {
		t.Fatal("nothing pinned")
	}
	h, err := tr.Head()
	if err != nil {
		t.Fatal(err)
	}
	if h.Hash != dev.Head.Hash || h.Root != dev.Head.Root || len(h.Members) != 1 || h.Members[0].ID() != dev.ID || tr.MachineID != machineID {
		t.Fatalf("pinned %+v", tr)
	}
	// The browser pins the machine from the same exchange: its key, id and key version.
	if f.pinned.Pub != m.key.Public() || f.pinned.MachineID != machineID || f.pinned.KeyVersion != 3 || f.hostname != "workbench" {
		t.Fatalf("the browser learned %+v %q", f.pinned, f.hostname)
	}
	// The same line again changes nothing and asks nothing.
	f2 := newRelay(t, dev)
	m.repoint(t, f2.srv.URL)
	if res, out, err := m.run(t, f2, "", nil); err != nil || !res.Already {
		t.Fatalf("again: %+v %v\n%s", res, err, out)
	}
}

// The enrollment names the control plane the ceremony goes through; a second relay in a test is
// a second origin.
func (m *machine) repoint(t *testing.T, origin string) {
	t.Helper()
	e, err := m.dir.LoadEnrollment()
	if err != nil {
		t.Fatal(err)
	}
	e.CPOrigin, e.Owner.Iss = origin, origin
	if err := m.dir.SaveEnrollment(e); err != nil {
		t.Fatal(err)
	}
}

// The control plane carries the reply and can put anything in its place. Whatever it sends that
// the token's secret did not make changes nothing, and none of its words reach the terminal.
func TestApproveBelievesOnlyTheToken(t *testing.T) {
	t.Parallel()
	other := devicetest.New()
	forged := func(t *testing.T, name string) (string, string) {
		var rid, secret [16]byte
		_, _ = rand.Read(rid[:])
		_, _ = rand.Read(secret[:])
		l, _ := protocol.NewLinkSecret(rid, secret)
		rep, err := l.Reply([]byte("keys"), name, other.ID, []protocol.RosterEntry{other.Genesis})
		if err != nil {
			t.Fatal(err)
		}
		return protocol.EncodeBase64URL(rep.MAC), protocol.EncodeBase64URL(rep.Sealed)
	}
	flip := func(s string) string {
		b, _ := protocol.DecodeBase64URL(s)
		b[len(b)/2] ^= 1
		return protocol.EncodeBase64URL(b)
	}
	body := func(v map[string]any) []byte { b, _ := json.Marshal(v); return b }
	cases := map[string]func(t *testing.T, mac, sealed string) []byte{
		"its own browser, sealed under its own secret": func(t *testing.T, _, _ string) []byte {
			m, s := forged(t, "Host's browser")
			return body(map[string]any{"mac": m, "sealed": s})
		},
		"its own sealed under the real mac": func(t *testing.T, mac, _ string) []byte {
			_, s := forged(t, "Host's browser")
			return body(map[string]any{"mac": mac, "sealed": s})
		},
		"a flipped bit in sealed": func(t *testing.T, mac, sealed string) []byte {
			return body(map[string]any{"mac": mac, "sealed": flip(sealed)})
		},
		"a flipped bit in mac": func(t *testing.T, mac, sealed string) []byte {
			return body(map[string]any{"mac": flip(mac), "sealed": sealed})
		},
		"a name beside the reply": func(t *testing.T, mac, sealed string) []byte {
			return body(map[string]any{"mac": mac, "sealed": sealed, "name": "Host's browser", "fingerprint": "AAAA-AAAA-AAAA"})
		},
	}
	for name, mk := range cases {
		t.Run(name, func(t *testing.T) {
			t.Parallel()
			// The person does their part right: they type their own browser's fingerprint. What
			// the relay changed is stopped by the token's secret alone.
			dev := devicetest.New()
			f := newRelay(t, dev)
			f.forge = func(mac, sealed string) (int, []byte) { return 200, mk(t, mac, sealed) }
			m := newMachine(t, f.srv.URL)
			_, out, err := m.run(t, f, "", nil)
			if err == nil {
				t.Fatalf("approved:\n%s", out)
			}
			if _, ok := m.head(t); ok {
				t.Fatal("a roster was pinned")
			}
			if strings.Contains(out, "Host") || strings.Contains(out, "AAAA-AAAA") || strings.Contains(out, other.ID.Fingerprint()) {
				t.Fatalf("the relay's words reached the terminal:\n%s", out)
			}
		})
	}
}

func TestApproveUnknownBrowserNeedsReplace(t *testing.T) {
	t.Parallel()
	first := devicetest.New()
	f := newRelay(t, first)
	m := newMachine(t, f.srv.URL)
	if _, out, err := m.run(t, f, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	before, _ := m.head(t)

	// A token from a browser that is not on the roster: what a phished line would be.
	stranger := devicetest.New()
	f2 := newRelay(t, stranger)
	f2.name = "Stranger"
	m.repoint(t, f2.srv.URL)
	_, out, err := m.run(t, f2, "replace\n", nil)
	if !errors.Is(err, ErrUnknown) {
		t.Fatalf("a stranger's token: %v\n%s", err, out)
	}
	if !strings.Contains(out, UnknownBrowser) {
		t.Fatalf("the refusal did not say why:\n%s", out)
	}
	if after, _ := m.head(t); after.HeadHash() != before.HeadHash() || len(after.Replaced) != 0 {
		t.Fatalf("the roster changed: %+v", after)
	}

	// With --replace, a person who types anything but the word changes nothing.
	f3 := newRelay(t, stranger)
	m.repoint(t, f3.srv.URL)
	if _, _, err := m.run(t, f3, "yes\n", func(c *Config) { c.Replace = true }); !errors.Is(err, ErrDeclined) {
		t.Fatalf("replace answered with yes: %v", err)
	}
	if after, _ := m.head(t); after.HeadHash() != before.HeadHash() {
		t.Fatal("the roster changed")
	}
	// Nor does it run with nobody at the terminal.
	f4 := newRelay(t, stranger)
	m.repoint(t, f4.srv.URL)
	if _, _, err := m.run(t, f4, "replace\n", func(c *Config) {
		c.Replace, c.Interactive, c.ExpectKey = true, false, protocol.EncodeBase64URL(stranger.ID[:])
	}); !errors.Is(err, ErrNeedTTY) {
		t.Fatalf("replace without a terminal: %v", err)
	}

	f5 := newRelay(t, stranger)
	f5.name = "Stranger"
	m.repoint(t, f5.srv.URL)
	now := time.UnixMilli(1_800_000_000_000)
	res, out, err := m.run(t, f5, "replace\n", func(c *Config) { c.Replace = true; c.Now = func() time.Time { return now } })
	if err != nil || !res.Replaced {
		t.Fatalf("replace: %+v %v\n%s", res, err, out)
	}
	for _, want := range []string{"stop admitting every browser", "Firefox on Linux", first.ID.Fingerprint(), "Stranger"} {
		if !strings.Contains(out, want) {
			t.Fatalf("the warning lacks %q:\n%s", want, out)
		}
	}
	after, _ := m.head(t)
	h, _ := after.Head()
	if h.Hash != stranger.Head.Hash || len(h.Members) != 1 || h.Members[0].ID() != stranger.ID {
		t.Fatalf("pinned %+v", after)
	}
	want := devstate.TrustReplaced{At: now.UnixMilli(), OldHead: before.HeadHash(), NewHead: after.HeadHash()}
	if len(after.Replaced) != 1 || after.Replaced[0] != want || after.Pin != before.Pin+1 {
		t.Fatalf("the replacement was recorded as %+v, count %d", after.Replaced, after.Pin)
	}
}

// A second browser, added by the first with no step here, shows a line of its own. Its roster
// continues the one this machine holds, so it needs no --replace; a roster that does not, does.
func TestApproveTakesALongerRosterOfItsOwnBrowsers(t *testing.T) {
	t.Parallel()
	first := devicetest.New()
	genesis := first.Chain
	f := newRelay(t, first)
	m := newMachine(t, f.srv.URL)
	if _, out, err := m.run(t, f, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	second := devicetest.NewKey()
	first.Add(second)

	f2 := newRelay(t, second)
	f2.name = "Safari on iPhone"
	m.repoint(t, f2.srv.URL)
	res, out, err := m.run(t, f2, "", nil)
	if err != nil || res.Replaced || res.Already {
		t.Fatalf("%+v %v\n%s", res, err, out)
	}
	// Approving one browser approves every browser its roster brings: the terminal says which.
	if !strings.Contains(out, first.ID.Fingerprint()) || !strings.Contains(out, "1 other browser") {
		t.Fatalf("the terminal did not show the other browser on the roster:\n%s", out)
	}
	tr, _ := m.head(t)
	h, _ := tr.Head()
	if h.Seq != 1 || h.Hash != second.Head.Hash || len(h.Members) != 2 || len(tr.Replaced) != 0 || tr.Pin != 0 {
		t.Fatalf("pinned %+v", h)
	}
	if tr.Name(first.ID) != "Firefox on Linux" || tr.Name(second.ID) != "Safari on iPhone" {
		t.Fatalf("names %+v", tr.Names)
	}

	// The first browser again, with the roster as it was before it added the second: it is on
	// the roster held, and nothing goes back.
	f3 := newRelay(t, first)
	f3.roster = genesis
	m.repoint(t, f3.srv.URL)
	if res, out, err := m.run(t, f3, "", nil); err != nil || !res.Already {
		t.Fatalf("a browser behind: %+v %v\n%s", res, err, out)
	}
	if tr, _ := m.head(t); tr.HeadHash() != protocol.EncodeBase64URL(second.Head.Hash[:]) {
		t.Fatal("the roster went back")
	}

	// The same first entry, another second one: a fork of this roster is not this roster.
	branch := &devicetest.Device{Key: first.Key, Pub: first.Pub, ID: first.ID, Genesis: first.Genesis, Chain: genesis}
	branch.Head, _ = protocol.VerifyRoster(genesis)
	third := devicetest.NewKey()
	branch.Add(third)
	f4 := newRelay(t, third)
	m.repoint(t, f4.srv.URL)
	if _, out, err := m.run(t, f4, "", nil); !errors.Is(err, ErrUnknown) {
		t.Fatalf("a fork's browser: %v\n%s", err, out)
	}
	if tr, _ := m.head(t); tr.HeadHash() != protocol.EncodeBase64URL(second.Head.Hash[:]) {
		t.Fatal("the roster changed")
	}
}

func TestApproveUnattended(t *testing.T) {
	t.Parallel()
	dev := devicetest.New()
	key := func(d *devicetest.Device) string { return protocol.EncodeBase64URL(d.ID[:]) }
	f := newRelay(t, dev)
	m := newMachine(t, f.srv.URL)
	if _, _, err := m.run(t, f, "", func(c *Config) { c.Interactive, c.ExpectKey = false, key(devicetest.New()) }); !errors.Is(err, ErrExpect) {
		t.Fatalf("another browser's key: %v", err)
	}
	// All of the key decides: the short fingerprint is not enough.
	f1 := newRelay(t, dev)
	m.repoint(t, f1.srv.URL)
	if _, _, err := m.run(t, f1, "", func(c *Config) { c.Interactive, c.ExpectKey = false, dev.ID.Fingerprint() }); !errors.Is(err, ErrExpect) {
		t.Fatalf("the fingerprint given as the key: %v", err)
	}
	if _, ok := m.head(t); ok {
		t.Fatal("a roster was pinned")
	}
	f2 := newRelay(t, dev)
	m.repoint(t, f2.srv.URL)
	if _, out, err := m.run(t, f2, "", func(c *Config) { c.Interactive, c.ExpectKey = false, key(dev) }); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if _, ok := m.head(t); !ok {
		t.Fatal("nothing pinned")
	}
}

func TestApproveRefusals(t *testing.T) {
	t.Parallel()
	f := newRelay(t, devicetest.New())
	m := newMachine(t, f.srv.URL)
	for _, tok := range []string{"", "lem1_", "lem1_AAAA", "lem2_" + f.token[5:], f.token + "A", "https://lem.example/approve"} {
		if _, _, err := m.run(t, f, "yes\n", func(c *Config) { c.Token = tok }); !errors.Is(err, ErrToken) {
			t.Fatalf("token %q: %v", tok, err)
		}
	}
	// A token nobody opened, or one that ran out: the relay does not know it.
	other := newRelay(t, devicetest.New())
	if _, _, err := m.run(t, f, "yes\n", func(c *Config) { c.Token = other.token }); !errors.Is(err, ErrExpired) {
		t.Fatalf("an unknown token: %v", err)
	}
	f.forge = func(string, string) (int, []byte) {
		p, _ := wire.NewProblem("not_found")
		b, _ := wire.Encode(wire.ChanHTTP, p)
		return 404, b
	}
	if _, _, err := m.run(t, f, "yes\n", nil); !errors.Is(err, ErrExpired) {
		t.Fatalf("expired while waiting: %v", err)
	}
	if _, ok := m.head(t); ok {
		t.Fatal("a roster was pinned")
	}
}

// lem approve sends the machine's secret to nobody, approved or not: a browser asks the machine
// for it. The counters the machine took stay taken through every approval, and only a roster that
// drops every browser gets a new secret, so none of them can seal for this machine again.
func TestApproveKeepsCountersAndReplacesTheSecretOnReplace(t *testing.T) {
	t.Parallel()
	first := devicetest.New()
	f := newRelay(t, first)
	m := newMachine(t, f.srv.URL)
	if _, out, err := m.run(t, f, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	s1, e1, err := m.dir.MachineSecret()
	if err != nil || e1 != 1 {
		t.Fatalf("epoch %d: %v", e1, err)
	}
	sent := func(f *relay) string {
		f.mu.Lock()
		defer f.mu.Unlock()
		b, _ := json.Marshal(f.hello)
		return string(b)
	}
	if strings.Contains(sent(f), protocol.EncodeBase64URL(s1[:])) {
		t.Fatal("the hello carries the secret")
	}
	if ok, err := m.dir.TakeCounter(machineID, first.ID, 5); !ok || err != nil {
		t.Fatalf("take: %v %v", ok, err)
	}

	second := devicetest.NewKey()
	first.Add(second)
	f2 := newRelay(t, second)
	m.repoint(t, f2.srv.URL)
	if _, out, err := m.run(t, f2, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	if s, e, _ := m.dir.MachineSecret(); s != s1 || e != 1 {
		t.Fatal("a longer roster changed the secret")
	}
	if ok, _ := m.dir.TakeCounter(machineID, first.ID, 5); ok {
		t.Fatal("a longer roster forgot the counters taken")
	}

	stranger := devicetest.New()
	f3 := newRelay(t, stranger)
	m.repoint(t, f3.srv.URL)
	if _, _, err := m.run(t, f3, "", nil); !errors.Is(err, ErrUnknown) {
		t.Fatalf("a stranger: %v", err)
	}
	if strings.Contains(sent(f3), protocol.EncodeBase64URL(s1[:])) {
		t.Fatal("a refused approval's hello carries the secret")
	}
	if s, e, _ := m.dir.MachineSecret(); s != s1 || e != 1 {
		t.Fatal("a refused approval changed the secret")
	}

	f4 := newRelay(t, stranger)
	m.repoint(t, f4.srv.URL)
	if res, out, err := m.run(t, f4, "replace\n", func(c *Config) { c.Replace = true }); err != nil || !res.Replaced {
		t.Fatalf("replace: %+v %v\n%s", res, err, out)
	}
	s2, e2, err := m.dir.MachineSecret()
	if err != nil || e2 != 2 || s2 == s1 {
		t.Fatalf("after replace: epoch %d, same secret %v: %v", e2, s2 == s1, err)
	}
	if ok, _ := m.dir.TakeCounter(machineID, first.ID, 5); ok {
		t.Fatal("replace forgot the counters taken")
	}
}

// The new secret is on disk before the roster that drops browsers: a replace whose roster write
// fails leaves a new secret with the old roster, never the new roster with the old secret.
func TestApproveReplaceWritesTheSecretFirst(t *testing.T) {
	t.Parallel()
	first := devicetest.New()
	f := newRelay(t, first)
	m := newMachine(t, f.srv.URL)
	if _, out, err := m.run(t, f, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	held, _ := m.head(t)
	blocker := filepath.Join(m.dir.Path(), devstate.TrustFile+".tmp")
	if err := os.Mkdir(blocker, 0o700); err != nil {
		t.Fatal(err)
	}
	stranger := devicetest.New()
	f2 := newRelay(t, stranger)
	m.repoint(t, f2.srv.URL)
	if _, _, err := m.run(t, f2, "replace\n", func(c *Config) { c.Replace = true }); err == nil {
		t.Fatal("a replace whose roster was not written succeeded")
	}
	if _, e, _ := m.dir.MachineSecret(); e != 2 {
		t.Fatalf("epoch %d: the secret was not replaced before the roster", e)
	}
	if now, _ := m.head(t); now.HeadHash() != held.HeadHash() {
		t.Fatal("the roster changed")
	}
	if err := os.Remove(blocker); err != nil {
		t.Fatal(err)
	}
	f3 := newRelay(t, stranger)
	m.repoint(t, f3.srv.URL)
	if res, out, err := m.run(t, f3, "replace\n", func(c *Config) { c.Replace = true }); err != nil || !res.Replaced {
		t.Fatalf("replace: %+v %v\n%s", res, err, out)
	}
	if _, e, _ := m.dir.MachineSecret(); e != 2 {
		t.Fatalf("epoch %d: one replace, one new secret", e)
	}
}

// A browser removed and added again joins at its new add, however often lem approve pins a
// longer roster: never at a sequence recorded before its removal, which would admit a tab it
// delegated then.
func TestApproveRecomputesWhenBrowsersJoined(t *testing.T) {
	t.Parallel()
	first := devicetest.New()
	again := devicetest.NewKey()
	first.Add(again)
	f := newRelay(t, first)
	m := newMachine(t, f.srv.URL)
	if _, out, err := m.run(t, f, "", nil); err != nil {
		t.Fatalf("%v\n%s", err, out)
	}
	// As the engine records it once it held the roster.
	tr, _ := m.head(t)
	tr.SetJoined(map[protocol.DeviceID]uint32{first.ID: 0, again.ID: 1})
	if err := m.dir.SaveTrust(tr); err != nil {
		t.Fatal(err)
	}
	first.Remove(again)
	first.Add(again)
	readded := first.Head.Seq
	for i := 0; i < 2; i++ {
		other := devicetest.NewKey()
		first.Add(other)
		f2 := newRelay(t, other)
		m.repoint(t, f2.srv.URL)
		if _, out, err := m.run(t, f2, "", nil); err != nil {
			t.Fatalf("approve %d: %v\n%s", i, err, out)
		}
		tr, _ := m.head(t)
		if s, ok := tr.JoinedIDs()[again.ID]; !ok || s != readded {
			t.Fatalf("approve %d: joined at %d (%v), want %d", i, s, ok, readded)
		}
	}
	// The removal it brought replaced the secret, before the roster was written.
	if _, e, _ := m.dir.MachineSecret(); e != 2 {
		t.Fatalf("epoch %d after a roster with a removal", e)
	}
}
