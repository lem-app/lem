// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package roster

import (
	"bytes"
	"context"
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

// Shaped as entries: the service checks nothing in them, as its readers verify each.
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
	if rec := w.put(w.a, 0, texts(1, "a")); rec.Code != http.StatusOK {
		t.Fatalf("first write: %d %s", rec.Code, rec.Body)
	}
	if rec := w.put(w.a, 0, texts(2, "b")); rec.Code != http.StatusConflict {
		t.Fatalf("a write over version 0 again: %d", rec.Code)
	} else {
		v, err := wire.Decode(wire.ChanHTTP, "roster.conflict", rec.Body.Bytes())
		c, ok := v.(*wire.RosterConflict)
		if err != nil || !ok {
			t.Fatalf("the conflict: %v %s", err, rec.Body)
		}
		if c.Version != 1 || len(c.Entries) != 1 || c.Entries[0] != texts(1, "a")[0] {
			t.Fatalf("the conflict says %+v", c)
		}
	}
	var wg sync.WaitGroup
	codes := make([]int, 8)
	for i := range codes {
		wg.Add(1)
		go func() {
			defer wg.Done()
			codes[i] = w.put(w.a, 1, texts(2, strconv.Itoa(i))).Code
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
	if won < 0 || got.Version != 2 || strings.Join(got.Entries, "") != strings.Join(texts(2, strconv.Itoa(won)), "") {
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
	w.put(w.a, 0, texts(1, "first"))
	for range WritesPerMinute {
		if rec := w.put(w.a, 0, texts(1, "stale")); rec.Code != http.StatusConflict {
			t.Fatalf("a stale write: %d", rec.Code)
		}
	}
	v := uint64(1)
	for i := 1; i < WritesPerMinute; i++ {
		if rec := w.put(w.a, v, texts(1, strconv.Itoa(i))); rec.Code != http.StatusOK {
			t.Fatalf("write %d of %d: %d %s", i+1, WritesPerMinute, rec.Code, rec.Body)
		}
		v++
	}
	if rec := w.put(w.a, v, texts(1, "over")); problem(t, rec) != "rate_limited" {
		t.Fatalf("a write past %d a minute: %d %s", WritesPerMinute, rec.Code, rec.Body)
	}
	// The other account writes on: the bound is the user's.
	if rec := w.put(w.b, 0, texts(1, "b")); rec.Code != http.StatusOK {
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
	if rec := w.put(w.a, v, texts(1, "later")); rec.Code != http.StatusOK {
		t.Fatalf("a minute later: %d %s", rec.Code, rec.Body)
	}
}

// A session reads and writes its own account's chain and acknowledgements and nobody else's: the
// user is the session's, and no member of a request names another. What a hostile write by one of
// the account's own sessions can do is replace the stored chain with any shaped text; the
// browsers and machines verify every entry and take only what extends what they hold, so that is
// denial (a removal not delivered, a fork or gap reported), never a browser admitted.
func TestOnlyTheAccountsOwnSessions(t *testing.T) {
	w := newWorld(t)
	w.put(w.a, 0, texts(2, "a"))
	if got := w.get(t, w.b); got.Version != 0 || got.Entries != nil {
		t.Fatalf("another account reads %+v", got)
	}
	// b writes over version 1 as if it were a's: its own slot, at version 0, refuses it.
	if rec := w.put(w.b, 1, texts(1, "b")); rec.Code != http.StatusConflict {
		t.Fatalf("b over a's version: %d", rec.Code)
	}
	if got := w.get(t, w.a); got.Version != 1 || strings.Join(got.Entries, "") != strings.Join(texts(2, "a"), "") {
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
