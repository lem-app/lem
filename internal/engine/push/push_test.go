// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package push

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"math/big"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
)

type sent struct {
	url    string
	header http.Header
	body   []byte
}

// apple stands where the push service does: every request the engine makes for a push comes
// here, whatever host it names.
type apple struct {
	mu     sync.Mutex
	got    []sent
	status int
}

func (a *apple) RoundTrip(r *http.Request) (*http.Response, error) {
	body, _ := io.ReadAll(r.Body)
	a.mu.Lock()
	defer a.mu.Unlock()
	a.got = append(a.got, sent{r.URL.String(), r.Header.Clone(), body})
	status := a.status
	if status == 0 {
		status = http.StatusCreated
	}
	return &http.Response{StatusCode: status, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
}

// memory keeps the engine's files for a test.
type memory struct {
	mu    sync.Mutex
	files map[string][]byte
}

func (m *memory) ReadFile(name string, _ int64) ([]byte, error) {
	m.mu.Lock()
	defer m.mu.Unlock()
	b, ok := m.files[name]
	if !ok {
		return nil, os.ErrNotExist
	}
	return b, nil
}

func (m *memory) WriteFile(name string, data []byte) error {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.files[name] = append([]byte(nil), data...)
	return nil
}

type world struct {
	t     *testing.T
	s     *Service
	apple *apple
	files *memory
	mu    sync.Mutex
	now   time.Time
}

func newWorld(t *testing.T) *world {
	w := &world{t: t, apple: &apple{}, files: &memory{files: map[string][]byte{}}, now: time.Unix(1_800_000_000, 0)}
	w.open()
	return w
}

func (w *world) open() {
	w.s = Open(Options{Files: w.files, Origin: "https://app.lem.test", Transport: w.apple, Now: w.clock})
}

func (w *world) clock() time.Time {
	w.mu.Lock()
	defer w.mu.Unlock()
	return w.now
}

func (w *world) pass(d time.Duration) {
	w.mu.Lock()
	w.now = w.now.Add(d)
	w.mu.Unlock()
}

type phone struct {
	key      *ecdh.PrivateKey
	auth     []byte
	endpoint string
	// The key the page made for this subscription.
	vapid *ecdh.PrivateKey
}

func (w *world) phone(name string) *phone {
	w.t.Helper()
	k, auth := browserKeys(w.t)
	p := &phone{k, auth, "https://web.push.apple.com/" + name, pageKey(w.t)}
	if code := w.s.Subscribe(p.endpoint, k.PublicKey().Bytes(), auth, p.vapid.Bytes()); code != "" {
		w.t.Fatalf("subscribe %s: %s", name, code)
	}
	return p
}

func (w *world) prune() {
	w.s.mu.Lock()
	defer w.s.mu.Unlock()
	w.s.prune(w.clock())
}

func pageKey(t *testing.T) *ecdh.PrivateKey {
	t.Helper()
	k, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return k
}

// claims checks a send's Authorization against the key the page made, and returns the token's
// claims.
func claims(t *testing.T, header string, key *ecdh.PrivateKey) map[string]any {
	t.Helper()
	rest, ok := strings.CutPrefix(header, "vapid t=")
	token, k, ok2 := strings.Cut(rest, ", k=")
	parts := strings.Split(token, ".")
	if !ok || !ok2 || len(parts) != 3 {
		t.Fatalf("authorization %q", header)
	}
	if k != b64.EncodeToString(key.PublicKey().Bytes()) {
		t.Fatalf("the key shown is not the subscription's: %s", k)
	}
	pub := key.PublicKey().Bytes()
	sig, err := b64.DecodeString(parts[2])
	if err != nil || len(sig) != 64 {
		t.Fatalf("signature %q", parts[2])
	}
	sum := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	public := &ecdsa.PublicKey{Curve: elliptic.P256(), X: new(big.Int).SetBytes(pub[1:33]), Y: new(big.Int).SetBytes(pub[33:])}
	if !ecdsa.Verify(public, sum[:], new(big.Int).SetBytes(sig[:32]), new(big.Int).SetBytes(sig[32:])) {
		t.Fatal("the token is not signed with the subscription's key")
	}
	head, _ := b64.DecodeString(parts[0])
	raw, _ := b64.DecodeString(parts[1])
	var c map[string]any
	if string(head) != `{"typ":"JWT","alg":"ES256"}` || json.Unmarshal(raw, &c) != nil {
		t.Fatalf("token %s.%s", head, raw)
	}
	return c
}

// attention is what reached the push service for one word of the hub's.
func (w *world) attention(term, why string) []sent {
	w.s.Attention(term, why)
	w.s.Wait()
	w.apple.mu.Lock()
	defer w.apple.mu.Unlock()
	got := w.apple.got
	w.apple.got = nil
	return got
}

func urls(got []sent) []string {
	out := []string{}
	for _, s := range got {
		out = append(out, s.url)
	}
	sort.Strings(out)
	return out
}

// What leaves the machine: fixed words only the phone can read, the same size whichever they
// are, under the control plane's token, and nothing that names the terminal.
func TestAPushSaysFixedWordsAndNothingOfTheSession(t *testing.T) {
	w := newWorld(t)
	p := w.phone("phone")
	needs := w.attention("trm_SECRETNAME", NeedsYou)
	w.pass(2 * time.Minute)
	done := w.attention("trm_SECRETNAME", Done)
	if len(needs) != 1 || len(done) != 1 {
		t.Fatalf("pushes: %d and %d", len(needs), len(done))
	}
	for want, got := range map[string]sent{
		`{"web_push":8030,"notification":{"title":"Lem","body":"A session needs you","navigate":"https://app.lem.test/workspaces"}}`: needs[0],
		`{"web_push":8030,"notification":{"title":"Lem","body":"A session finished","navigate":"https://app.lem.test/workspaces"}}`:  done[0],
	} {
		if text := string(open(t, p.key, p.auth, got.body)); text != want {
			t.Errorf("the phone reads %s\nwant %s", text, want)
		}
		var names []string
		for name := range got.header {
			names = append(names, name)
		}
		sort.Strings(names)
		if fmt.Sprint(names) != "[Authorization Content-Encoding Content-Type Ttl Urgency]" {
			t.Errorf("headers %v", names)
		}
		// Who sends, to which service, until when, and nothing else: signed with the key the
		// page made, which nobody else holds.
		c := claims(t, got.header.Get("Authorization"), p.vapid)
		exp, _ := c["exp"].(float64)
		if len(c) != 3 || c["aud"] != "https://web.push.apple.com" || c["sub"] != "https://app.lem.test" ||
			int64(exp) <= w.clock().Unix() || int64(exp) > w.clock().Add(2*time.Hour).Unix() {
			t.Errorf("claims %v at %d", c, w.clock().Unix())
		}
		for _, secret := range []string{"SECRETNAME", "needs_you", "needs you", "finished"} {
			if strings.Contains(got.url+fmt.Sprint(got.header)+string(got.body), secret) {
				t.Errorf("the push service is told %q", secret)
			}
		}
	}
	if len(needs[0].body) != len(done[0].body) || needs[0].header.Get("Ttl") != done[0].header.Get("Ttl") {
		t.Fatal("the two messages can be told apart from outside")
	}
	// Anything else the hub might say is no message at all.
	w.pass(time.Hour)
	if got := w.attention("trm_x", "rm -rf /"); len(got) != 0 {
		t.Fatalf("a word of the session's was sent: %v", urls(got))
	}
}

func TestPushRateLimits(t *testing.T) {
	w := newWorld(t)
	w.phone("phone")
	if got := w.attention("trm_a", NeedsYou); len(got) != 1 {
		t.Fatalf("the first: %d", len(got))
	}
	for i := 0; i < 5; i++ {
		w.pass(10 * time.Second)
		if got := w.attention("trm_a", NeedsYou); len(got) != 0 {
			t.Fatalf("a second push for one terminal after %d s", (i+1)*10)
		}
	}
	w.pass(11 * time.Second)
	if got := w.attention("trm_a", Done); len(got) != 1 {
		t.Fatalf("after a minute: %d", len(got))
	}
	// Many terminals: the machine's bound holds, and what is remembered of them stays bounded.
	n := 2
	for i := 0; i < 1000; i++ {
		n += len(w.attention(fmt.Sprintf("trm_%d", i), NeedsYou))
	}
	if n != PerMachine {
		t.Fatalf("%d pushes in ten minutes, want %d", n, PerMachine)
	}
	if len(w.s.terminals) > maxTerminals || len(w.s.recent) > PerMachine {
		t.Fatalf("remembered %d terminals and %d pushes", len(w.s.terminals), len(w.s.recent))
	}
	w.pass(PerMachineWindow + time.Second)
	if got := w.attention("trm_a", NeedsYou); len(got) != 1 {
		t.Fatalf("after the window: %d", len(got))
	}
}

// The push service asks that a token is not made more often than hourly, and takes none past its
// time: one is used for an hour and good for two, and each subscription has its own.
func TestATokenIsMadeAtMostHourlyAndNeverUsedPastItsTime(t *testing.T) {
	w := newWorld(t)
	p, q := w.phone("p"), w.phone("q")
	header := func(term string) map[string]string {
		out := map[string]string{}
		for _, s := range w.attention(term, NeedsYou) {
			out[s.url] = s.header.Get("Authorization")
		}
		return out
	}
	first := header("trm_1")
	if len(first) != 2 || first[p.endpoint] == first[q.endpoint] {
		t.Fatalf("headers %v", first)
	}
	claims(t, first[p.endpoint], p.vapid)
	claims(t, first[q.endpoint], q.vapid)
	w.pass(59 * time.Minute)
	if again := header("trm_2"); again[p.endpoint] != first[p.endpoint] {
		t.Fatal("a new token within the hour")
	}
	w.pass(2 * time.Minute)
	later := header("trm_3")
	if later[p.endpoint] == first[p.endpoint] {
		t.Fatal("a token used past its hour")
	}
	if exp := int64(claims(t, later[p.endpoint], p.vapid)["exp"].(float64)); exp-w.clock().Unix() < 3600 || exp-w.clock().Unix() > 7200 {
		t.Fatalf("a token good for %d s", exp-w.clock().Unix())
	}
	// A key given anew for the same browser is the one signed with from then on.
	p2 := pageKey(t)
	if code := w.s.Subscribe(p.endpoint, p.key.PublicKey().Bytes(), p.auth, p2.Bytes()); code != "" {
		t.Fatal(code)
	}
	w.pass(2 * time.Minute)
	claims(t, header("trm_4")[p.endpoint], p2)
}

// More sends than may run at once: the rest are dropped, never kept for later.
func TestSendsPastTheCapAreDropped(t *testing.T) {
	w := newWorld(t)
	hold := make(chan struct{})
	started := make(chan struct{}, 64)
	w.s = Open(Options{Files: w.files, Origin: "https://app.lem.test", Now: w.clock,
		Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
			started <- struct{}{}
			<-hold
			return &http.Response{StatusCode: http.StatusCreated, Header: http.Header{}, Body: io.NopCloser(strings.NewReader("")), Request: r}, nil
		})})
	for i := 0; i < MaxSubscriptions; i++ {
		w.phone(fmt.Sprintf("p%d", i))
	}
	// Two terminals at once: twice eight sends wanted.
	w.s.Attention("trm_a", NeedsYou)
	w.s.Attention("trm_b", NeedsYou)
	for i := 0; i < maxInFlight; i++ {
		<-started
	}
	select {
	case <-started:
		t.Fatal("more sends at once than the cap")
	case <-time.After(200 * time.Millisecond):
	}
	close(hold)
	w.s.Wait()
	select {
	case <-started:
		t.Fatal("a send past the cap was kept and sent later")
	default:
	}
	if maxInFlight != 8 {
		t.Fatalf("the cap is %d", maxInFlight)
	}
}

type roundTrip func(*http.Request) (*http.Response, error)

func (f roundTrip) RoundTrip(r *http.Request) (*http.Response, error) { return f(r) }

// counted is an answer's body that never ends, and says how much of it was read.
type counted struct{ n *int }

func (c counted) Read(p []byte) (int, error) { *c.n += len(p); return len(p), nil }
func (c counted) Close() error               { return nil }

func TestAnAnswersBodyIsReadOnlyALittle(t *testing.T) {
	w := newWorld(t)
	read := 0
	w.s = Open(Options{Files: w.files, Origin: "https://app.lem.test", Now: w.clock,
		Transport: roundTrip(func(r *http.Request) (*http.Response, error) {
			return &http.Response{StatusCode: http.StatusCreated, Header: http.Header{}, Body: counted{&read}, Request: r}, nil
		})})
	w.phone("p")
	w.s.Attention("trm_a", NeedsYou)
	w.s.Wait()
	if read == 0 || read > 4<<10 {
		t.Fatalf("%d bytes of the answer were read", read)
	}
}

// A message that cannot be sealed or signed is this machine's failure: the browser's
// subscription is kept.
func TestAFailureToSealOrSignDropsNothing(t *testing.T) {
	w := newWorld(t)
	w.phone("good")
	s := newSender(w.apple)
	k, auth := browserKeys(t)
	for name, sub := range map[string]Subscription{
		"no point":       {Endpoint: "https://web.push.apple.com/x", P256DH: append([]byte{4}, make([]byte, 64)...), Auth: auth},
		"a short secret": {Endpoint: "https://web.push.apple.com/x", P256DH: k.PublicKey().Bytes(), Auth: auth[:3]},
	} {
		if res, _ := s.send(context.Background(), sub, "vapid t=a.b.c, k=k", []byte("{}"), time.Hour); res != Failed {
			t.Errorf("%s: answered %v", name, res)
		}
	}
	if res, _ := s.send(context.Background(), Subscription{Endpoint: "https://web.push.apple.com/x", P256DH: k.PublicKey().Bytes(), Auth: auth},
		"vapid t=a.b.c, k=k", make([]byte, PlainSize+1), time.Hour); res != Failed {
		t.Errorf("too long a message: answered %v", res)
	}
	// A key that went bad on disk: nothing is sent under it, and nothing is forgotten.
	w.s.mu.Lock()
	w.s.subs[0].Key = make([]byte, 32)
	w.s.mu.Unlock()
	if got := w.attention("trm_a", NeedsYou); len(got) != 0 || w.s.Subscriptions() != 1 {
		t.Fatalf("%d sent, %d kept", len(got), w.s.Subscriptions())
	}
}

// An origin too long for the one size of a message: found once, at the start, and then nothing
// is kept or tried.
func TestWordsThatDoNotFitTurnPushOff(t *testing.T) {
	w := newWorld(t)
	p := w.phone("p")
	w.s = Open(Options{Files: w.files, Origin: "https://" + strings.Repeat("a", PlainSize) + ".test", Transport: w.apple, Now: w.clock})
	if got := w.attention("trm_a", NeedsYou); len(got) != 0 {
		t.Fatalf("%d sent", len(got))
	}
	if code := w.s.Subscribe(p.endpoint, p.key.PublicKey().Bytes(), p.auth, p.vapid.Bytes()); code != "unsupported" {
		t.Fatalf("subscribe: %q", code)
	}
}

// The same again, as a page gives it on every open, writes nothing; and what the engine
// remembers of terminals is bounded.
func TestGivenAgainWritesNothingAndTerminalsAreBounded(t *testing.T) {
	w := newWorld(t)
	p := w.phone("p")
	before := string(w.files.files[stateFile])
	w.files.files[stateFile] = []byte("untouched")
	if code := w.s.Subscribe(p.endpoint, p.key.PublicKey().Bytes(), p.auth, p.vapid.Bytes()); code != "" || string(w.files.files[stateFile]) != "untouched" {
		t.Fatalf("given again: %q, file %s", code, w.files.files[stateFile])
	}
	w.files.files[stateFile] = []byte(before)
	w.s.mu.Lock()
	defer w.s.mu.Unlock()
	// All within one minute, so nothing remembered grows old: the machine's own bound refuses
	// most, and the map holds no more than its cap whatever is asked.
	now := w.clock()
	for i := 0; i < 4*maxTerminals; i++ {
		w.s.recent = nil
		w.s.allowed(fmt.Sprintf("trm_%d", i), now)
	}
	if len(w.s.terminals) != maxTerminals || maxTerminals != 256 {
		t.Fatalf("%d terminals remembered", len(w.s.terminals))
	}
}

func TestSubscriptionsAreDroppedWhenGoneOffOrStale(t *testing.T) {
	for status, kept := range map[int]bool{http.StatusGone: false, http.StatusNotFound: false, http.StatusInternalServerError: true,
		http.StatusTooManyRequests: true, http.StatusForbidden: true} {
		w := newWorld(t)
		w.phone("phone")
		w.apple.status = status
		if got := w.attention("trm_a", NeedsYou); len(got) != 1 {
			t.Fatalf("%d: %d requests", status, len(got))
		}
		if (w.s.Subscriptions() == 1) != kept || strings.Contains(string(w.files.files[stateFile]), "/phone") != kept {
			t.Errorf("after %d: %d subscriptions, on disk %s", status, w.s.Subscriptions(), w.files.files[stateFile])
		}
	}

	w := newWorld(t)
	old, used := w.phone("old"), w.phone("used")
	w.pass(60 * 24 * time.Hour)
	w.s.Unsubscribe(old.endpoint)
	if got := urls(w.attention("trm_a", NeedsYou)); len(got) != 1 || got[0] != used.endpoint {
		t.Fatalf("after switching one off: %v", got)
	}
	old = w.phone("old")
	w.pass(31 * 24 * time.Hour)
	// 91 days since "used" was given, 31 since it was last delivered to; "old" is 31 days old.
	if w.prune(); w.s.Subscriptions() != 2 {
		t.Fatalf("%d subscriptions before any is stale", w.s.Subscriptions())
	}
	w.pass(60 * 24 * time.Hour)
	if w.prune(); w.s.Subscriptions() != 0 || strings.Contains(string(w.files.files[stateFile]), "apple") {
		t.Fatalf("%d subscriptions after 90 days with nothing delivered: %s", w.s.Subscriptions(), w.files.files[stateFile])
	}
}

func TestSubscribeRefusesWhatCannotBeSentTo(t *testing.T) {
	w := newWorld(t)
	k, auth := browserKeys(t)
	pub := k.PublicKey().Bytes()
	key := pageKey(t).Bytes()
	for name, code := range map[string]string{
		"another host":   w.s.Subscribe("https://metadata.internal/latest", pub, auth, key),
		"an address":     w.s.Subscribe("https://192.168.1.1/admin", pub, auth, key),
		"another apple":  w.s.Subscribe("https://api.push.apple.com/a", pub, auth, key),
		"no point":       w.s.Subscribe("https://web.push.apple.com/a", append([]byte{4}, make([]byte, 64)...), auth, key),
		"a short secret": w.s.Subscribe("https://web.push.apple.com/a", pub, auth[:15], key),
		"no key":         w.s.Subscribe("https://web.push.apple.com/a", pub, auth, nil),
		"a zero key":     w.s.Subscribe("https://web.push.apple.com/a", pub, auth, make([]byte, 32)),
		"a short key":    w.s.Subscribe("https://web.push.apple.com/a", pub, auth, key[:31]),
		"a long key":     w.s.Subscribe("https://web.push.apple.com/a", pub, auth, append([]byte{0}, key...)),
		// The curve's order and what is past it are no keys.
		"the order":      w.s.Subscribe("https://web.push.apple.com/a", pub, auth, elliptic.P256().Params().N.Bytes()),
		"past the order": w.s.Subscribe("https://web.push.apple.com/a", pub, auth, bytes.Repeat([]byte{0xff}, 32)),
	} {
		if code != "invalid" {
			t.Errorf("%s: %q", name, code)
		}
	}
	if w.s.Subscriptions() != 0 || len(w.files.files) != 0 {
		t.Fatalf("kept %d, wrote %v", w.s.Subscriptions(), w.files.files)
	}
}

func TestSubscriptionsAreBoundedAndOnePerBrowser(t *testing.T) {
	w := newWorld(t)
	first := w.phone("p0")
	w.phone("p0")
	if w.s.Subscriptions() != 1 {
		t.Fatalf("one browser twice: %d", w.s.Subscriptions())
	}
	for i := 1; i < MaxSubscriptions+5; i++ {
		w.pass(time.Second)
		w.phone(fmt.Sprintf("p%d", i))
	}
	if w.s.Subscriptions() != MaxSubscriptions {
		t.Fatalf("%d subscriptions", w.s.Subscriptions())
	}
	if strings.Contains(string(w.files.files[stateFile]), first.endpoint+`"`) {
		t.Fatal("the oldest was kept and a newer one refused")
	}
	// A file with more than the bound, or with what the rule refuses, is not taken whole.
	raw := `{"subscriptions":[{"endpoint":"https://evil.example/a","p256dh":"BA==","auth":"AA=="}`
	for i := 0; i < 3*MaxSubscriptions; i++ {
		raw += fmt.Sprintf(`,{"endpoint":"https://web.push.apple.com/f%d","p256dh":"%s","auth":"%s","key":"%s","added":%d}`, i,
			b64std(first.key.PublicKey().Bytes()), b64std(first.auth), b64std(first.vapid.Bytes()), w.clock().Unix())
	}
	w.files.files[stateFile] = []byte(raw + "]}")
	w.open()
	if w.s.Subscriptions() != MaxSubscriptions {
		t.Fatalf("%d subscriptions read", w.s.Subscriptions())
	}
	for _, kept := range w.s.subs {
		if !strings.HasPrefix(kept.Endpoint, "https://web.push.apple.com/") {
			t.Fatalf("read from the file and kept: %s", kept.Endpoint)
		}
	}
	for _, u := range urls(w.attention("trm_a", NeedsYou)) {
		if !strings.HasPrefix(u, "https://web.push.apple.com/") {
			t.Fatalf("the engine called %s", u)
		}
	}
}

// What the engine keeps of a browser is the engine's user's alone to read, and comes back
// after a restart.
func TestSubscriptionsAreKeptForTheUserAlone(t *testing.T) {
	path := filepath.Join(t.TempDir(), "state")
	dir, err := devstate.Open(path)
	if err != nil {
		t.Fatal(err)
	}
	s := Open(Options{Files: dir})
	k, auth := browserKeys(t)
	if code := s.Subscribe("https://web.push.apple.com/a", k.PublicKey().Bytes(), auth, pageKey(t).Bytes()); code != "" {
		t.Fatal(code)
	}
	fi, err := os.Stat(filepath.Join(path, stateFile))
	if err != nil || fi.Mode().Perm() != 0o600 {
		t.Fatalf("the file: %v %v", fi, err)
	}
	if again := Open(Options{Files: dir}); again.Subscriptions() != 1 {
		t.Fatalf("%d subscriptions after a restart", again.Subscriptions())
	}
}

// A header signed for a subscription is kept no longer than the subscription, however it went:
// stale, or making room for a ninth.
func TestNoTokenOutlivesItsSubscription(t *testing.T) {
	w := newWorld(t)
	for i := 0; i < MaxSubscriptions; i++ {
		w.pass(time.Second)
		w.phone(fmt.Sprintf("p%d", i))
	}
	check := func(when string) {
		t.Helper()
		w.s.mu.Lock()
		defer w.s.mu.Unlock()
		kept := map[string]bool{}
		for _, sub := range w.s.subs {
			kept[sub.Endpoint] = true
		}
		for endpoint := range w.s.tokens {
			if !kept[endpoint] {
				t.Fatalf("%s: a token is held for %s, which is gone", when, endpoint)
			}
		}
	}
	w.apple.status = http.StatusInternalServerError
	if got := w.attention("trm_a", NeedsYou); len(got) != MaxSubscriptions || len(w.s.tokens) != MaxSubscriptions {
		t.Fatalf("%d sends, %d tokens", len(got), len(w.s.tokens))
	}
	w.phone("ninth")
	check("after a ninth made room")
	w.pass(Stale - time.Hour)
	w.phone("late")
	w.pass(2 * time.Hour)
	w.prune()
	if w.s.Subscriptions() != 1 {
		t.Fatalf("%d subscriptions after the rest went stale", w.s.Subscriptions())
	}
	check("after the stale went")
}
