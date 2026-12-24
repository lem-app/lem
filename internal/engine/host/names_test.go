// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"bytes"
	"encoding/json"
	"fmt"
	"net"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/canary"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/lock/locktest"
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
		s := h.expect(func(v any) bool {
			s, ok := v.(*wire.InventorySnapshot)
			return ok && s.V == proto && slices.ContainsFunc(s.Resources, func(it wire.InventoryItem) bool { return it.Ref.ID == r.Target.ID })
		}, fmt.Sprintf("a snapshot at %d", proto)).(*wire.InventorySnapshot)
		h.stop()
		sent(fmt.Sprintf("at version %d", proto))
		if got := h.namesIn(s); proto >= wire.VersionNames != slices.Equal(got, []string{renamed, app}) {
			t.Errorf("at version %d the owner reads %q", proto, got)
		}
	}
}

// What the owner calls a passkey is in nothing the control plane carries, and in nothing it can have by
// asking the machine itself, which it may: with a permit and a key of its own it reads the report.
func TestPasskeyNamesNeverReachTheControlPlane(t *testing.T) {
	parallel(t)
	const first, second = `canary-payroll-7731 "ü"`, "canary-berlin-90e2"
	var logs syncBuffer
	r := newLockRig(t, harnessOpts{logTo: &logs})
	r.names = true
	r.turnOn()
	key := [32]byte{}
	copy(key[:], "canary-names-key-5f1c-0123456789")
	for i, name := range []string{first, second} {
		c := r.lock.Change(r.passkey, locktest.Name(key, i, name))
		take := locktest.Take(r.lock.Head(), c)
		take.NamesKey = protocol.EncodeBase64URL(key[:])
		if rep := r.ask(1, &take); rep.Refused != "" || rep.Reads != lock.Version || rep.NamesKey == "" {
			t.Fatalf("a rename: %+v", rep)
		}
	}
	rep, err := json.Marshal(r.ask(0, nil))
	if err != nil {
		t.Fatal(err)
	}
	seen := map[string][]byte{"its report": rep}
	for i, c := range append([]lock.Signed{r.lock.First}, r.lock.Changes...) {
		seen[fmt.Sprintf("statement %d", i)] = c.Statement
	}
	r.stop()
	r.cp.mu.Lock()
	seen["what the engine sent"] = bytes.Join(r.cp.received, []byte("\n"))
	r.cp.mu.Unlock()
	seen["the engine's log"] = []byte(logs.String())
	for _, c := range []string{first, second, string(key[:])} {
		if in := canary.In(seen, c); len(in) != 0 {
			t.Errorf("%q is in %v", c, in)
		}
	}
	// The search itself finds them where they are.
	file, err := os.ReadFile(filepath.Join(r.dir.Path(), gate.File))
	if err != nil || len(canary.In(map[string][]byte{gate.File: file}, string(key[:]))) != 1 {
		t.Errorf("the names key is not in the machine's own file: %v", err)
	}
	if st, err := gate.Inspect(r.dir, r.cp.owner.Subject); err != nil || st.Called(st.Trust.Passkeys[1]) != second {
		t.Errorf("the machine cannot read the name, so the test looks for nothing: %v", err)
	}
}

func terminalItem(id, label string) wire.InventoryItem {
	attached := 0
	return wire.InventoryItem{Ref: wire.Ref{Kind: "terminal", ID: id}, Label: label, CreatedAt: 1, UpdatedAt: 1, State: "running", Attached: &attached}
}

// The machine's next report, once it holds these.
func (h *harness) report(items ...wire.InventoryItem) *wire.InventorySnapshot {
	h.t.Helper()
	h.res.mu.Lock()
	h.res.items = items
	h.res.seq++
	seq := h.res.seq
	h.res.mu.Unlock()
	h.res.changed <- struct{}{}
	return h.expect(func(v any) bool {
		s, ok := v.(*wire.InventorySnapshot)
		return ok && s.Seq == seq
	}, "the report").(*wire.InventorySnapshot)
}

// The names as the owner's browser reads them, with the secret the machine has now; "" for one that
// is not there or does not open.
func (h *harness) namesIn(s *wire.InventorySnapshot) []string {
	h.t.Helper()
	acct, b := protocol.Account{CPOrigin: h.cp.origin, ID: h.cp.owner.Subject}, h.binding()
	m := protocol.MachineRef{MachineID: b.MachineID, KeyVersion: b.KeyVersion, Epoch: b.Epoch}
	k, err := h.secret().NameKey(acct, m)
	if err != nil {
		h.t.Fatal(err)
	}
	names, err := k.Names(acct, m)
	if err != nil {
		h.t.Fatal(err)
	}
	out := make([]string, len(s.Resources))
	for i, it := range s.Resources {
		out[i], _ = names.Open(protocol.NameKind(it.Ref.Kind), it.Ref.ID, it.Name)
	}
	return out
}

func TestNamesAreSealedForTheOwner(t *testing.T) {
	parallel(t)
	h := newHarness(t, harnessOpts{})
	yes := true
	app := wire.InventoryItem{Ref: wire.Ref{Kind: "app", ID: appA}, Label: "shop", CreatedAt: 1, UpdatedAt: 1, Published: &yes,
		Upstream: &wire.Upstream{Kind: "loopback", Port: 5173, Family: "v4"}, Reachability: "reachable"}
	first := h.report(terminalItem(trmA, "build"), terminalItem(trmB, "logs"), app)
	if got := h.namesIn(first); !slices.Equal(got, []string{"build", "logs", "shop"}) {
		t.Fatalf("the owner reads %q", got)
	}
	for i, want := range []string{"Terminal", "Terminal", "App"} {
		if got := first.Resources[i].Label; got != want {
			t.Errorf("labelled %q, want %q", got, want)
		}
	}
	// A name is sealed again only when it changed: a key seals so many and no more.
	second := h.report(terminalItem(trmA, "build"), terminalItem(trmB, "traces"), app)
	if got := h.namesIn(second); !slices.Equal(got, []string{"build", "traces", "shop"}) {
		t.Fatalf("after a rename the owner reads %q", got)
	}
	if first.Resources[0].Name != second.Resources[0].Name || first.Resources[2].Name != second.Resources[2].Name {
		t.Error("a name that did not change was sealed again")
	}
	// The same key and the same name after a restart, and nothing is repeated: neither what the names
	// were sealed with nor what came of it.
	h.restart()
	third := h.report(terminalItem(trmA, "build"), terminalItem(trmB, "traces"), app)
	if got := h.namesIn(third); !slices.Equal(got, []string{"build", "traces", "shop"}) {
		t.Fatalf("after a restart the owner reads %q", got)
	}
	nonces := map[string]bool{}
	for _, it := range slices.Concat(first.Resources, second.Resources[1:2], third.Resources) {
		b, err := protocol.DecodeBase64URL(it.Name)
		if err != nil || nonces[string(b[:12])] {
			t.Fatalf("two names were sealed with one nonce: %v %v", it, err)
		}
		nonces[string(b[:12])] = true
	}
	// A name no browser would take keeps nothing else from being reported.
	if got := h.namesIn(h.report(terminalItem(trmA, "a\U000e0002b"), terminalItem(trmB, "traces"))); !slices.Equal(got, []string{"", "traces"}) {
		t.Errorf("beside a name that cannot be sealed the owner reads %q", got)
	}
}

// A new secret that makes no key is not answered with the one before, which it was to end.
func TestNoNameWithoutAKey(t *testing.T) {
	s := newSealedNames("https://lem.test", "u_owner", testMachine, 1)
	items := []wire.InventoryItem{terminalItem(trmA, "build")}
	if err := s.setSecret(protocol.MachineSecret{1}, 1); err != nil {
		t.Fatal(err)
	}
	if s.seal(items); items[0].Name == "" {
		t.Fatal("not sealed")
	}
	if err := s.setSecret(protocol.MachineSecret{2}, 0); err == nil {
		t.Fatal("no secret has epoch 0")
	}
	if s.seal(items); items[0].Name != "" {
		t.Error("sealed under the secret from before")
	}
}

// The machine's secret is replaced when Lock goes on, and when it is turned off at the machine. Nothing else changes then,
// so the names must come again by themselves, and under the new one.
func TestNamesFollowTheSecret(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	before := r.report(terminalItem(trmA, "build"))
	opens := func(when string) {
		t.Helper()
		r.find(func(v any) bool {
			s, ok := v.(*wire.InventorySnapshot)
			return ok && slices.Equal(r.namesIn(s), []string{"build"})
		}, "the names "+when)
	}
	r.turnOn()
	if got := r.namesIn(before); got[0] != "" {
		t.Fatalf("the secret is the one from before: %q", got)
	}
	opens("once Lock is on")
	locked := r.secret()
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	// The machine looks at the disk when somebody asks it for something.
	m, _ := r.secretRequest(nil)
	r.session().send(m)
	if r.secretResult(m.ID); r.secret() == locked {
		t.Fatal("Lock turned off at the machine left the secret as it was")
	}
	opens("once Lock is turned off at the machine")
}

// A browser reads the names once it has their key, and the control plane takes what a machine sends in
// the order it came: the names go first, or the browser reads those it can no longer open.
func TestNamesGoBeforeTheirKey(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.report(terminalItem(trmA, "build"))
	r.res.mu.Lock()
	r.res.slow = 200 * time.Millisecond
	r.res.mu.Unlock()
	asks := func(when string, m *wire.SecretRequestMsg) {
		t.Helper()
		r.session().send(m)
		if a := r.secretResult(m.ID); a.Sealed == "" {
			t.Fatalf("%s: no secret: %+v", when, a)
		}
		r.mu.Lock()
		log := slices.Clone(r.log)
		r.mu.Unlock()
		for _, v := range log {
			if s, ok := v.(*wire.InventorySnapshot); ok && slices.Equal(r.namesIn(s), []string{"build"}) {
				return
			}
			if a, ok := v.(*wire.SecretResult); ok && a.RequestID == m.ID {
				t.Errorf("%s the key came before the names it opens", when)
				return
			}
		}
	}
	r.turnOn()
	m, priv := r.secretRequest(nil)
	m.Lock = r.shown(r.lock.Secret(r.browser, lock.SecretProof{Machine: r.machine(), Head: r.lock.Head(),
		RequestHash: protocol.SecretRequestHash(priv.PublicKey().Bytes())}))
	asks("with Lock turned on", m)
	if err := gate.Forget(r.dir); err != nil {
		t.Fatal(err)
	}
	m, _ = r.secretRequest(nil)
	asks("with Lock turned off at the machine", m)
}

// A machine whose secret was lost makes another, of the same epoch.
func TestNamesOfAnotherSecretWithTheSameEpoch(t *testing.T) {
	s := newSealedNames("https://lem.test", "u_owner", testMachine, 1)
	under := func(b byte) *protocol.Names {
		t.Helper()
		if err := s.setSecret(protocol.MachineSecret{b}, 1); err != nil {
			t.Fatal(err)
		}
		if s.seal([]wire.InventoryItem{terminalItem(trmA, "build")}) != s.current() {
			t.Fatal("not sealed under the secret now")
		}
		return s.current()
	}
	if under(1) == under(2) {
		t.Error("the names sealed under one secret pass for those of the other")
	}
}

// Whoever is refused the secret has the machine report nothing, though its names are due.
func TestNoNamesForWhoeverIsRefusedTheSecret(t *testing.T) {
	parallel(t)
	r := newLockRig(t, harnessOpts{})
	r.report(terminalItem(trmA, "build"))
	r.turnOn()
	r.find(func(v any) bool {
		s, ok := v.(*wire.InventorySnapshot)
		return ok && slices.Equal(r.namesIn(s), []string{"build"})
	}, "the names once Lock is on")
	c := r.engine.session()
	c.snapMu.Lock()
	c.named = nil
	c.snapMu.Unlock()
	reports := func() (n int) {
		r.mu.Lock()
		defer r.mu.Unlock()
		for _, v := range r.log {
			if _, ok := v.(*wire.InventorySnapshot); ok {
				n++
			}
		}
		return n
	}
	before := reports()
	noPass, _ := r.secretRequest(nil)
	guest, _ := r.secretRequest(func(c *protocol.OperationClaims) { c.Subject = guestSub })
	for what, m := range map[string]*wire.SecretRequestMsg{"no pass": noPass, "a guest": guest} {
		r.session().send(m)
		if a := r.secretResult(m.ID); a.Sealed != "" || a.Reason == "" {
			t.Errorf("%s: %+v", what, a)
		}
		if n := reports(); n != before {
			t.Errorf("%s: refused, with %d reports", what, n-before)
		}
	}
	m, priv := r.secretRequest(nil)
	m.Lock = r.shown(r.lock.Secret(r.browser, lock.SecretProof{Machine: r.machine(), Head: r.lock.Head(),
		RequestHash: protocol.SecretRequestHash(priv.PublicKey().Bytes())}))
	r.session().send(m)
	if a := r.secretResult(m.ID); a.Sealed == "" || reports() != before+1 {
		t.Errorf("with its proof: %+v and %d reports, want one", a, reports()-before)
	}
}

func TestNamesFitTheReport(t *testing.T) {
	parallel(t)
	var logs syncBuffer
	h := newHarness(t, harnessOpts{logTo: &logs})
	const all = 1000
	// So many, with some of them a byte longer.
	items := func(n, longer int) []wire.InventoryItem {
		ten := 10
		out := make([]wire.InventoryItem, n)
		for i := range out {
			out[i] = terminalItem(fmt.Sprintf("trm_01J%023d", i), fmt.Sprintf("work %d", i))
			out[i].CreatedAt, out[i].UpdatedAt = 1766000000000, 1766000000000+int64(n-i)
			if i < longer {
				out[i].Attached = &ten
			}
		}
		// The last in the list was left alone longest; these two were not, and ended.
		for _, i := range []int{7, 5} {
			out[i].State = "exited"
		}
		return out
	}
	unnamed := func(n, longer int) (out []int) {
		t.Helper()
		for i, name := range h.namesIn(h.report(items(n, longer)...)) {
			if name == "" {
				out = append(out, i)
			}
		}
		h.cp.mu.Lock()
		defer h.cp.mu.Unlock()
		// What came is a message the control plane takes, and no name went that had room.
		if size := len(h.cp.received[len(h.cp.received)-1]); size > maxControlBytes || len(out) > 0 && size+133 <= maxControlBytes {
			t.Errorf("%d resources, %d without a name: %d bytes", n, len(out), size)
		}
		return out
	}
	// The most that all fit, and by how many bytes.
	one, _ := json.Marshal(h.report(items(400, 0)...))
	two, _ := json.Marshal(h.report(items(401, 0)...))
	each := len(two) - len(one)
	most, room := 400+(maxControlBytes-len(one))/each, (maxControlBytes-len(one))%each
	if most >= all {
		t.Fatalf("%d fit: nothing here is at the limit", most)
	}
	if got := unnamed(most, room); len(got) != 0 {
		t.Errorf("%d fit to the byte, and %v have no name", most, got)
	}
	if got := unnamed(most, room+1); !slices.Equal(got, []int{7}) {
		t.Errorf("a byte too many: %v have no name, want the one that ended first", got)
	}
	// The two that ended, the longest ago first, and then the longest unchanged.
	order := func(n int) []int {
		out := []int{7, 5}
		for i := n - 1; i >= 0; i-- {
			if i != 5 && i != 7 {
				out = append(out, i)
			}
		}
		return out
	}
	var got []int
	for _, n := range []int{most + 1, all} {
		got = unnamed(n, 0)
		want := slices.Sorted(slices.Values(order(n)[:len(got)]))
		if len(got) == 0 || !slices.Equal(got, want) {
			t.Errorf("%d resources: %v have no name, want %v", n, got, want)
		}
	}
	if want := fmt.Sprintf("inventory: %d of %d names left off", len(got), all); !strings.Contains(logs.String(), want) {
		t.Errorf("the machine's log does not say %q", want)
	}
}
