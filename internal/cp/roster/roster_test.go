// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package roster

import (
	"bytes"
	"context"
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

var t0 = time.Unix(1_800_000_000, 0).UTC()

type world struct {
	db   *store.DB
	s    *Service
	now  time.Time
	a, b auth.Principal
}

func newWorld(t *testing.T) *world {
	t.Helper()
	db, err := store.Open(context.Background(), filepath.Join(t.TempDir(), "cp.db"))
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { db.Close() })
	w := &world{db: db, now: t0}
	w.s = New(db, func() time.Time { return w.now })
	for i, p := range []*auth.Principal{&w.a, &w.b} {
		id := "u_" + strconv.Itoa(i)
		u, _, _, err := db.SignInUser(context.Background(), store.Identity{Issuer: "https://i.test", Subject: id},
			store.Admission{Open: true}, id, "t_"+id, "Personal", t0)
		if err != nil {
			t.Fatal(err)
		}
		p.User = u
	}
	return w
}

// A browser's chain, grown by real entries: the service stores only a chain that verifies and
// extends the one stored.
type chain struct {
	key     *ecdsa.PrivateKey
	a       [32]byte
	entries []protocol.RosterEntry
	head    protocol.RosterHead
}

func member(t *testing.T) (*ecdsa.PrivateKey, protocol.RosterDevice) {
	t.Helper()
	k, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	b, err := ecdh.P256().GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	pub, _ := k.PublicKey.Bytes()
	return k, protocol.RosterDevice{Sig: [65]byte(pub), Box: [65]byte(b.PublicKey().Bytes())}
}

// A first entry under root; a random root when root is zero.
func newChain(t *testing.T, root [32]byte) *chain {
	t.Helper()
	k, d := member(t)
	if root == ([32]byte{}) {
		_, _ = rand.Read(root[:])
	}
	c := &chain{key: k}
	_, _ = rand.Read(c.a[:])
	e, err := protocol.NewRosterGenesis(rand.Reader, k, d.Box, c.a, root)
	if err != nil {
		t.Fatal(err)
	}
	if c.head, err = protocol.VerifyRoster([]protocol.RosterEntry{e}); err != nil {
		t.Fatal(err)
	}
	c.entries = []protocol.RosterEntry{e}
	return c
}

// c and one more entry signed by its key: a machine pin named id, or the checkpoint due.
func (c *chain) then(t *testing.T, id string) *chain {
	t.Helper()
	var e protocol.RosterEntry
	var err error
	if (c.head.Seq+1)%protocol.RosterCheckpointEvery == 0 {
		e, err = protocol.NewRosterCheckpoint(rand.Reader, c.key, c.head, c.a)
	} else {
		e, err = protocol.NewRosterMachine(rand.Reader, c.key, c.head, protocol.RosterMachinePin{ID: "m_" + id, Key: [32]byte{1}, KeyVersion: 1})
	}
	if err != nil {
		t.Fatal(err)
	}
	return c.with(t, e)
}

func (c *chain) with(t *testing.T, e protocol.RosterEntry) *chain {
	t.Helper()
	head, err := protocol.ExtendRoster(c.head, []protocol.RosterEntry{e})
	if err != nil {
		t.Fatal(err)
	}
	out := *c
	out.entries = protocol.TrimRoster(append(append([]protocol.RosterEntry(nil), c.entries...), e))
	out.head = head
	return &out
}

func (c *chain) texts() []string {
	out := make([]string, len(c.entries))
	for i, e := range c.entries {
		b, err := e.MarshalJSON()
		if err != nil {
			panic(err)
		}
		out[i] = string(b)
	}
	return out
}

// Shaped as entries, and none: what is refused before it is judged as a chain.
func texts(n int, tag string) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = `{"seq":` + strconv.Itoa(i) + `,"t":"` + tag + `"}`
	}
	return out
}

func (w *world) put(p auth.Principal, version uint64, entries []string) *httptest.ResponseRecorder {
	body, _ := json.Marshal(map[string]any{"version": version, "entries": entries})
	return w.putRaw(p, body)
}

func (w *world) putRaw(p auth.Principal, body []byte) *httptest.ResponseRecorder {
	r := httptest.NewRequest(http.MethodPut, "/v1/roster", bytes.NewReader(body))
	r.Header.Set("Content-Type", "application/json")
	rec := httptest.NewRecorder()
	w.s.Put(rec, r, p)
	return rec
}

func (w *world) get(t *testing.T, p auth.Principal) wire.RosterResponse {
	t.Helper()
	rec := httptest.NewRecorder()
	w.s.Get(rec, httptest.NewRequest(http.MethodGet, "/v1/roster", nil), p)
	if rec.Code != http.StatusOK {
		t.Fatalf("GET: %d %s", rec.Code, rec.Body)
	}
	v, err := wire.Decode(wire.ChanHTTP, "roster.response", rec.Body.Bytes())
	out, ok := v.(*wire.RosterResponse)
	if err != nil || !ok {
		t.Fatalf("roster.response: %v %s", err, rec.Body)
	}
	return *out
}

func problem(t *testing.T, rec *httptest.ResponseRecorder) string {
	t.Helper()
	var p struct {
		Code string `json:"code"`
	}
	_ = json.Unmarshal(rec.Body.Bytes(), &p)
	return p.Code
}

// A write is stored only over the version its writer read. Of two writers that read the same
// version, one is stored and the other told what is: never a mix, never a lost update.
func TestPutIsCompareAndSwap(t *testing.T) {
	w := newWorld(t)
	first := newChain(t, [32]byte{})
	if rec := w.put(w.a, 0, first.texts()); rec.Code != http.StatusOK {
		t.Fatalf("first write: %d %s", rec.Code, rec.Body)
	}
	if rec := w.put(w.a, 0, first.then(t, "b").texts()); rec.Code != http.StatusConflict {
		t.Fatalf("a write over version 0 again: %d", rec.Code)
	} else {
		v, err := wire.Decode(wire.ChanHTTP, "roster.conflict", rec.Body.Bytes())
		c, ok := v.(*wire.RosterConflict)
		if err != nil || !ok {
			t.Fatalf("the conflict: %v %s", err, rec.Body)
		}
		if c.Version != 1 || len(c.Entries) != 1 || c.Entries[0] != first.texts()[0] {
			t.Fatalf("the conflict says %+v", c)
		}
	}
	var wg sync.WaitGroup
	codes := make([]int, 8)
	next := make([]*chain, len(codes))
	for i := range next {
		next[i] = first.then(t, strconv.Itoa(i))
	}
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = w.put(w.a, 1, next[i].texts()).Code
		}()
	}
	wg.Wait()
	won := -1
	for i, c := range codes {
		switch c {
		case http.StatusOK:
			if won >= 0 {
				t.Fatalf("two writers over version 1 were both stored: %v", codes)
			}
			won = i
		case http.StatusConflict:
		default:
			t.Fatalf("writer %d: %d", i, c)
		}
	}
	got := w.get(t, w.a)
	if won < 0 || got.Version != 2 || strings.Join(got.Entries, "") != strings.Join(next[won].texts(), "") {
		t.Fatalf("stored %+v, winner %d", got, won)
	}
}

// The body, the chain and the rate are bounded: what a hostile session of the account can cost the
// service is bounded, and a conflict costs no stored write.
func TestPutBounds(t *testing.T) {
	w := newWorld(t)
	big := `{"pad":"` + strings.Repeat("x", 16000) + `"}`
	for name, c := range map[string]struct {
		body []byte
		code string
	}{
		"a body over the contract's":  {bytes.Repeat([]byte(" "), MaxBody+1), "too_large"},
		"more than 64 entries":        {mustJSON(map[string]any{"version": 0, "entries": texts(65, "x")}), "bad_request"},
		"an entry over 16 KiB":        {mustJSON(map[string]any{"version": 0, "entries": []string{`{"pad":"` + strings.Repeat("x", 16400) + `"}`}}), "bad_request"},
		"a chain over 128 KiB stored": {mustJSON(map[string]any{"version": 0, "entries": repeat(big, 9)}), "bad_request"},
		"no entries":                  {mustJSON(map[string]any{"version": 0, "entries": []string{}}), "bad_request"},
		"not an entry":                {mustJSON(map[string]any{"version": 0, "entries": []string{"[1]"}}), "bad_request"},
	} {
		rec := w.putRaw(w.a, c.body)
		if got := problem(t, rec); got != c.code {
			t.Errorf("%s: %d %s, want %s", name, rec.Code, got, c.code)
		}
	}
	if got := w.get(t, w.a); got.Version != 0 {
		t.Fatalf("a refused write was stored: %+v", got)
	}
	// Conflicts count as attempts only.
	c := newChain(t, [32]byte{})
	w.put(w.a, 0, c.texts())
	for range WritesPerMinute {
		if rec := w.put(w.a, 0, texts(1, "stale")); rec.Code != http.StatusConflict {
			t.Fatalf("a stale write: %d", rec.Code)
		}
	}
	v := uint64(1)
	for i := 1; i < WritesPerMinute; i++ {
		c = c.then(t, strconv.Itoa(i))
		if rec := w.put(w.a, v, c.texts()); rec.Code != http.StatusOK {
			t.Fatalf("write %d of %d: %d %s", i+1, WritesPerMinute, rec.Code, rec.Body)
		}
		v++
	}
	if rec := w.put(w.a, v, texts(1, "over")); problem(t, rec) != "rate_limited" {
		t.Fatalf("a write past %d a minute: %d %s", WritesPerMinute, rec.Code, rec.Body)
	}
	// The other account writes on: the bound is the user's.
	if rec := w.put(w.b, 0, newChain(t, [32]byte{}).texts()); rec.Code != http.StatusOK {
		t.Fatalf("another account: %d", rec.Code)
	}
	// Attempts are bounded too, conflicts included.
	w.now = w.now.Add(2 * time.Minute)
	for i := 0; i < AttemptsPerMinute-WritesPerMinute-1; i++ {
		w.put(w.b, 0, texts(1, "stale"))
	}
	n := 0
	for ; n < 2*WritesPerMinute; n++ {
		if problem(t, w.put(w.b, 0, texts(1, "stale"))) == "rate_limited" {
			break
		}
	}
	if n == 2*WritesPerMinute {
		t.Fatalf("no bound on attempts")
	}
	// A minute on, writes are taken again.
	w.now = w.now.Add(2 * time.Minute)
	if rec := w.put(w.a, v, c.then(t, "later").texts()); rec.Code != http.StatusOK {
		t.Fatalf("a minute later: %d %s", rec.Code, rec.Body)
	}
}

// A session reads and writes its own account's chain and acknowledgements and nobody else's: the
// user is the session's, and no member of a request names another.
func TestOnlyTheAccountsOwnSessions(t *testing.T) {
	w := newWorld(t)
	own := newChain(t, [32]byte{}).then(t, "a")
	w.put(w.a, 0, own.texts())
	if got := w.get(t, w.b); got.Version != 0 || got.Entries != nil {
		t.Fatalf("another account reads %+v", got)
	}
	// b writes over version 1 as if it were a's: its own slot, at version 0, refuses it.
	if rec := w.put(w.b, 1, texts(1, "b")); rec.Code != http.StatusConflict {
		t.Fatalf("b over a's version: %d", rec.Code)
	}
	if got := w.get(t, w.a); got.Version != 1 || strings.Join(got.Entries, "") != strings.Join(own.texts(), "") {
		t.Fatalf("a's chain after b's write: %+v", got)
	}
	// A machine's acknowledgement is its owner's alone, and only while it owns the machine.
	if err := StoreAck(context.Background(), w.db, w.a.User.ID, wire.RosterAckItem{MachineID: "m_x", RS: 1, RH: "h", KV: 1, Sig: "s"}); err != nil {
		t.Fatal(err)
	}
	for _, p := range []auth.Principal{w.a, w.b} {
		if got := w.get(t, p); len(got.Acks) != 0 {
			t.Fatalf("an acknowledgement of a machine nobody owns is served: %+v", got.Acks)
		}
	}
}

func mustJSON(v any) []byte {
	b, err := json.Marshal(v)
	if err != nil {
		panic(err)
	}
	return b
}

func repeat(s string, n int) []string {
	out := make([]string, n)
	for i := range out {
		out[i] = s
	}
	return out
}

// Over a stored chain, a write is stored only when it holds that chain's head and extends it under
// the same root, entry by entry, each signed by a member at its place: a session of the account,
// a removed browser among them, cannot replace the account's roster with another, an older one,
// a rival branch, or one that does not check. A first write is a chain from its first entry.
func TestPutStoresOnlyAnExtension(t *testing.T) {
	w := newWorld(t)
	owner := newChain(t, [32]byte{})
	thief, b := member(t)
	added, err := protocol.NewRosterAdd(rand.Reader, owner.key, owner.head, b, owner.a)
	if err != nil {
		t.Fatal(err)
	}
	withB := owner.with(t, added)
	// What b signs while still a member, and the host keeps: a rival entry at the removal's place.
	rivalEntry, err := protocol.NewRosterMachine(rand.Reader, thief, withB.head, protocol.RosterMachinePin{ID: "m_rival", Key: [32]byte{1}, KeyVersion: 1})
	if err != nil {
		t.Fatal(err)
	}
	rival := withB.with(t, rivalEntry)
	rm, err := protocol.NewRosterRemove(rand.Reader, owner.key, withB.head, b, [32]byte{2})
	if err != nil {
		t.Fatal(err)
	}
	removed := withB.with(t, rm)
	tampered := removed.texts()
	tampered[len(tampered)-1] = strings.Replace(tampered[len(tampered)-1], `"epoch":1`, `"epoch":2`, 1)

	if rec := w.put(w.a, 0, tampered); problem(t, rec) != "bad_request" {
		t.Fatalf("a first write that does not check: %d %s", rec.Code, rec.Body)
	}
	if rec := w.put(w.a, 0, withB.texts()); rec.Code != http.StatusOK {
		t.Fatalf("the first write: %d %s", rec.Code, rec.Body)
	}
	if rec := w.put(w.a, 1, removed.texts()); rec.Code != http.StatusOK {
		t.Fatalf("the removal: %d %s", rec.Code, rec.Body)
	}
	forged := newChain(t, owner.head.Root).then(t, "forged")
	// b, removed, signs on after its removal: a member's place it no longer has.
	late, err := protocol.NewRosterMachine(rand.Reader, thief, removed.head, protocol.RosterMachinePin{ID: "m_late", Key: [32]byte{1}, KeyVersion: 1})
	if err != nil {
		t.Fatal(err)
	}
	lateText, err := late.MarshalJSON()
	if err != nil {
		t.Fatal(err)
	}
	after := string(lateText)
	for name, next := range map[string][]string{
		"another root":                     newChain(t, [32]byte{}).then(t, "x").then(t, "y").then(t, "z").texts(),
		"a first entry the host made":      forged.then(t, "more").then(t, "more2").texts(),
		"the same chain":                   removed.texts(),
		"an older chain":                   withB.texts(),
		"a rival entry at the removal":     rival.texts(),
		"the rival grown past the removal": rival.then(t, "past").texts(),
		"an entry that does not check":     tampered,
		"the removed browser's own entry":  append(removed.texts(), after),
	} {
		if rec := w.put(w.a, 2, next); problem(t, rec) != "bad_request" {
			t.Errorf("%s: %d %s", name, rec.Code, rec.Body)
		}
	}
	if got := w.get(t, w.a); got.Version != 2 || strings.Join(got.Entries, "") != strings.Join(removed.texts(), "") {
		t.Fatalf("stored %+v", got)
	}
	if rec := w.put(w.a, 2, removed.then(t, "next").texts()); rec.Code != http.StatusOK {
		t.Fatalf("an honest extension: %d %s", rec.Code, rec.Body)
	}
}
