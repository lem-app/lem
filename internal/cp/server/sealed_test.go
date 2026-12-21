// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/sealed"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const sealedNames, sealedLayout = "/v1/sealed/names", "/v1/sealed/workspace"

func b64(s string) string { return protocol.EncodeBase64URL([]byte(s)) }

func wraps(ids ...string) []wire.SealedWrap {
	out := []wire.SealedWrap{}
	for _, id := range ids {
		out = append(out, wire.SealedWrap{MachineID: id, Wrap: b64("a wrap for " + id)})
	}
	return out
}

func getSealed(t *testing.T, b wsClient, path string) wire.SealedDocResponse {
	t.Helper()
	got := cptest.Body[wire.SealedDocResponse](t, b.Do(http.MethodGet, path, nil), "sealed_doc.response")
	if got.UserID != b.user || !strings.HasSuffix(path, "/"+got.Doc) {
		t.Fatalf("GET %s as %s: %+v", path, b.user, got)
	}
	return got
}

func putSealed(b wsClient, path string, rev uint64, body string, ws []wire.SealedWrap) *cptest.Response {
	return b.Do(http.MethodPut, path, wire.SealedDocPutRequest{UserID: b.user, Revision: rev, Sealed: b64(body), Wraps: ws})
}

func mustPutSealed(t *testing.T, b wsClient, path string, rev uint64, body string, ws []wire.SealedWrap) uint64 {
	t.Helper()
	r := putSealed(b, path, rev, body, ws)
	if r.Status != http.StatusOK {
		t.Fatalf("PUT %s over %d: %d %s", path, rev, r.Status, r.Body)
	}
	return cptest.Body[wire.SealedDocPutResponse](t, r, "sealed_doc.put.response").Revision
}

func wantSealed(t *testing.T, b wsClient, path string, rev uint64, body string, ws []wire.SealedWrap) {
	t.Helper()
	if got := getSealed(t, b, path); got.Revision != rev || got.Sealed != b64(body) || !reflect.DeepEqual(got.Wraps, ws) {
		t.Fatalf("GET %s: %+v, want revision %d of %q with %v", path, got, rev, body, ws)
	}
}

func TestSealedDocsRoundTripAndConflict(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	wantSealed(t, a, sealedNames, 0, "", wraps())
	mustPutSealed(t, a, sealedNames, 0, "names 1", wraps(m.ID))
	mustPutSealed(t, a, sealedLayout, 0, "layout 1", wraps())

	other := wsSignedIn(t, h, cptest.Alice.Subject)
	wantSealed(t, other, sealedNames, 1, "names 1", wraps(m.ID))
	mustPutSealed(t, other, sealedNames, 1, "names 2", wraps(m.ID))
	for _, rev := range []uint64{0, 1, 3, 1<<53 - 1} {
		r := putSealed(a, sealedNames, rev, "stale", wraps())
		if r.Status != http.StatusConflict || r.Header.Get("Content-Type") != "application/problem+json" {
			t.Fatalf("revision %d over 2: %d %s", rev, r.Status, r.Body)
		}
		c := cptest.Body[wire.SealedDocConflict](t, r, "sealed_doc.conflict")
		if c.Code != "conflict" || c.UserID != a.user || c.Doc != "names" || c.Revision != 2 || c.Sealed != b64("names 2") ||
			!reflect.DeepEqual(c.Wraps, wraps(m.ID)) {
			t.Fatalf("conflict body: %+v", c)
		}
	}
	wantSealed(t, a, sealedNames, 2, "names 2", wraps(m.ID))
	wantSealed(t, a, sealedLayout, 1, "layout 1", wraps())
	// None stored, and a revision named all the same: a conflict that says there is none.
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	r := putSealed(b, sealedNames, 2, "x", wraps())
	if c := cptest.Body[wire.SealedDocConflict](t, r, "sealed_doc.conflict"); r.Status != http.StatusConflict || c.Revision != 0 || c.Sealed != "" {
		t.Fatalf("over nothing: %d %s", r.Status, r.Body)
	}

	if r := a.Do(http.MethodPost, "/v1/machines/"+m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("remove the machine: %d %s", r.Status, r.Body)
	}
	wantSealed(t, a, sealedNames, 3, "names 2", wraps())
	if r := putSealed(a, sealedNames, 3, "names 3", wraps(m.ID)); r.Status != http.StatusNotFound || r.Error() != "not_found" {
		t.Fatalf("a wrap for the removed machine: %d %s", r.Status, r.Body)
	}
}

func TestSealedDocsAreTheOwnersAlone(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(wsTerm))
	mustPutSealed(t, a, sealedNames, 0, "alice's names", wraps(m.ID))
	mustPutSealed(t, a, sealedLayout, 0, "alice's layout", wraps(m.ID))

	attack := func(who string) {
		t.Helper()
		for _, path := range []string{sealedNames, sealedLayout} {
			wantSealed(t, b, path, 0, "", wraps())
			// By query and by header the request still speaks for its session alone.
			if r := b.Do(http.MethodGet, path+"?user_id="+a.user, nil); bytes.Contains(r.Body, []byte(b64("alice's"))) || bytes.Contains(r.Body, []byte(m.ID)) {
				t.Fatalf("%s read %s: %s", who, path, r.Body)
			}
			if r := b.DoHeader(http.MethodGet, path, nil, http.Header{cptest.UserHeader: {a.user}}); r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
				t.Fatalf("%s read %s as Alice: %d %s", who, path, r.Status, r.Body)
			}
			r := b.Do(http.MethodPut, path, wire.SealedDocPutRequest{UserID: a.user, Revision: 1, Sealed: b64("forged"), Wraps: wraps()})
			if r.Status != http.StatusForbidden || r.Error() != "user_mismatch" || bytes.Contains(r.Body, []byte("sealed")) {
				t.Fatalf("%s wrote %s as Alice: %d %s", who, path, r.Status, r.Body)
			}
			r = putSealed(b, path, 1, "forged", wraps())
			if c := cptest.Body[wire.SealedDocConflict](t, r, "sealed_doc.conflict"); r.Status != http.StatusConflict || c.Revision != 0 || c.Sealed != "" || len(c.Wraps) != 0 {
				t.Fatalf("%s was shown %s in a conflict: %s", who, path, r.Body)
			}
			// Alice's machine, and one that never was, get the one answer.
			mine := putSealed(b, path, 0, "forged", wraps(m.ID))
			none := putSealed(b, path, 0, "forged", wraps(wsMach))
			if mine.Status != http.StatusNotFound || none.Status != mine.Status || !bytes.Equal(none.Body, mine.Body) {
				t.Fatalf("%s wrapped a key for Alice's machine: %d %s; for none: %d %s", who, mine.Status, mine.Body, none.Status, none.Body)
			}
		}
		wantSealed(t, a, sealedNames, 1, "alice's names", wraps(m.ID))
		wantSealed(t, a, sealedLayout, 1, "alice's layout", wraps(m.ID))
	}
	attack("another user")

	r := a.Do(http.MethodPost, "/v1/shares", map[string]any{"machine_id": m.ID, "resource": wsTerm, "role": "terminal.viewer"})
	if r.Status != http.StatusCreated {
		t.Fatalf("share: %d %s", r.Status, r.Body)
	}
	c := cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response")
	if r := b.Do(http.MethodPost, "/v1/invitations/accept", map[string]string{"token": c.Token}); r.Status != http.StatusOK {
		t.Fatalf("accept: %d %s", r.Status, r.Body)
	}
	attack("an accepted guest")
	now := time.Now().Unix()
	if _, err := h.Core.DB.SQL().Exec(`UPDATE shares SET state = 'active', granted_at = ?, not_after = ? WHERE id = ?`,
		now, now+3600, c.Share.ID); err != nil {
		t.Fatal(err)
	}
	h.Clock.Advance(time.Minute + time.Second)
	attack("an active guest")
}

func TestSealedDocsNeedASessionAndTheOrigin(t *testing.T) {
	h := cptest.New(t)
	anon := wsClient{h.NewBrowser(), "u_01JDX5Q0Z8K3M4N5P6R7S8T9U1"}
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	for _, path := range []string{sealedNames, sealedLayout} {
		if r := anon.Do(http.MethodGet, path, nil); r.Status != http.StatusUnauthorized {
			t.Fatalf("signed-out GET: %d %s", r.Status, r.Body)
		}
		if r := putSealed(anon, path, 0, "x", wraps()); r.Status != http.StatusUnauthorized {
			t.Fatalf("signed-out PUT: %d %s", r.Status, r.Body)
		}
		body := wire.SealedDocPutRequest{UserID: a.user, Sealed: b64("x"), Wraps: wraps()}
		for name, hdr := range map[string]http.Header{
			"no Origin":  {},
			"app origin": {"Origin": {cptest.AppOrigin}},
			"cross-site": {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
		} {
			if r := a.DoHeader(http.MethodPut, path, body, hdr); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
				t.Fatalf("%s: %d %s", name, r.Status, r.Body)
			}
		}
		wantSealed(t, a, path, 0, "", wraps())
	}
	unknown := a.Do(http.MethodGet, "/v1/no-such-endpoint", nil)
	for _, doc := range []string{"other", "Names", "names%2f", "names/x", ""} {
		for _, method := range []string{http.MethodGet, http.MethodPut} {
			r := a.Do(method, "/v1/sealed/"+doc, map[string]any{})
			if r.Status != http.StatusNotFound || !bytes.Equal(r.Body, unknown.Body) {
				t.Errorf("%s document %q: %d %s", method, doc, r.Status, r.Body)
			}
		}
	}
}

func sealedBody(user string, rev uint64, blob, wrapList string) []byte {
	return fmt.Appendf(nil, `{"user_id":%q,"revision":%d,"sealed":%q,"wraps":[%s]}`, user, rev, blob, wrapList)
}

func TestSealedDocsSizes(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	one := func(id string, n int) string {
		return fmt.Sprintf(`{"machine_id":%q,"wrap":%q}`, id, protocol.EncodeBase64URL(bytes.Repeat([]byte{0xff}, n)))
	}
	blob := func(n int) string { return protocol.EncodeBase64URL(bytes.Repeat([]byte{0xff}, n)) }
	many := func(n int) string {
		var s []string
		for i := range n {
			s = append(s, one(fmt.Sprintf("m_01JDX5Q0Z8K3M4N5P6R7S8%04d", i), sealed.MaxWrap))
		}
		return strings.Join(s, ",")
	}
	largest := sealedBody(a.user, 1<<53-1, blob(sealed.MaxSealed), many(sealed.MaxWraps))
	if len(largest) > sealed.MaxBody {
		t.Fatalf("the largest request is %d bytes, over the cap of %d", len(largest), sealed.MaxBody)
	}
	for name, c := range map[string]struct {
		body []byte
		code string
	}{
		"the largest there can be, stale": {largest, "conflict"},
		"padded to the cap":               {pad(largest, sealed.MaxBody), "conflict"},
		"a byte over the cap":             {pad(largest, sealed.MaxBody+1), "too_large"},
		"a document over 128 KiB":         {sealedBody(a.user, 0, blob(sealed.MaxSealed+1), ""), "bad_request"},
		"an empty document":               {sealedBody(a.user, 0, "", ""), "bad_request"},
		"a document not base64url":        {sealedBody(a.user, 0, "a+b/", ""), "bad_request"},
		"a document with loose bits":      {sealedBody(a.user, 0, "AB", ""), "bad_request"},
		"a wrap over 256 bytes":           {sealedBody(a.user, 0, "AA", one(m.ID, sealed.MaxWrap+1)), "bad_request"},
		"an empty wrap":                   {sealedBody(a.user, 0, "AA", one(m.ID, 0)), "bad_request"},
		"129 wraps":                       {sealedBody(a.user, 0, "AA", many(sealed.MaxWraps+1)), "bad_request"},
		"two wraps for one machine":       {sealedBody(a.user, 0, "AA", one(m.ID, 9)+","+one(m.ID, 8)), "bad_request"},
		"a wrap for no machine ID":        {sealedBody(a.user, 0, "AA", one("laptop", 9)), "bad_request"},
		"a readable name beside it":       {[]byte(`{"user_id":"` + a.user + `","revision":0,"sealed":"AA","wraps":[],"name":"laptop"}`), "bad_request"},
		"no wraps member":                 {[]byte(`{"user_id":"` + a.user + `","revision":0,"sealed":"AA"}`), "bad_request"},
		"no user":                         {[]byte(`{"revision":0,"sealed":"AA","wraps":[]}`), "bad_request"},
		"a negative revision":             {[]byte(`{"user_id":"` + a.user + `","revision":-1,"sealed":"AA","wraps":[]}`), "bad_request"},
	} {
		r := a.Do(http.MethodPut, sealedNames, c.body)
		code := r.Error()
		if r.Status == http.StatusConflict {
			code = cptest.Body[wire.SealedDocConflict](t, r, "sealed_doc.conflict").Code
		}
		if code != c.code {
			t.Errorf("%s (%d bytes): %d %.200s, want %s", name, len(c.body), r.Status, r.Body, c.code)
		}
	}
	wantSealed(t, a, sealedNames, 0, "", wraps())
	if r := a.Do(http.MethodPut, sealedNames, sealedBody(a.user, 0, blob(sealed.MaxSealed), one(m.ID, sealed.MaxWrap))); r.Status != http.StatusOK {
		t.Fatalf("exactly 128 KiB: %d %.200s", r.Status, r.Body)
	}
	if got := getSealed(t, a, sealedNames); got.Sealed != blob(sealed.MaxSealed) || len(got.Wraps) != 1 {
		t.Fatalf("128 KiB read back as %d characters, %d wraps", len(got.Sealed), len(got.Wraps))
	}
}

func TestSealedDocsRateLimited(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	limited := func(what string, r *cptest.Response) {
		t.Helper()
		if r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
			t.Fatalf("%s: %d %s", what, r.Status, r.Body)
		}
	}
	rev := uint64(0)
	for range sealed.WritesPerMinute {
		rev = mustPutSealed(t, a, sealedNames, rev, "names", wraps())
	}
	limited("a stored write past the limit", putSealed(a, sealedNames, rev, "more", wraps()))
	mustPutSealed(t, a, sealedLayout, 0, "layout", wraps()) // the other document's own budget
	mustPutSealed(t, b, sealedNames, 0, "bob's", wraps())
	h.Clock.Advance(time.Minute + time.Second)

	// Stale writes cost none of the stored ones, and are bounded all the same.
	for range sealed.AttemptsPerMinute - 1 {
		if r := putSealed(a, sealedNames, rev+5, "stale", wraps()); r.Status != http.StatusConflict {
			t.Fatalf("a stale write: %d %s", r.Status, r.Body)
		}
	}
	rev = mustPutSealed(t, a, sealedNames, rev, "names", wraps())
	limited("an attempt past the limit", putSealed(a, sealedNames, rev, "more", wraps()))

	for i := range sealed.ReadsPerMinute {
		getSealed(t, a, []string{sealedNames, sealedLayout}[i%2])
	}
	limited("a read past the limit", a.Do(http.MethodGet, sealedNames, nil))
	wantSealed(t, b, sealedNames, 1, "bob's", wraps())
	h.Clock.Advance(time.Minute + time.Second)
	wantSealed(t, a, sealedNames, rev, "names", wraps())
}

// Written, refused, in conflict, read, and with the database failing under it: no log line and no
// audit event holds the document, a wrap or the share's name in any form.
func TestSealedDocsNeverLoggedOrAudited(t *testing.T) {
	var logs syncBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	m.Snapshot(t, m.Connect(t, h), 1, cptest.Terminal(wsTerm))
	const doc, wrap, name = "canary-document-5f1c", "canary-wrap-77aa", "canary-shared-name-90e2"
	ws := []wire.SealedWrap{{MachineID: m.ID, Wrap: b64(wrap)}}
	mustPutSealed(t, a, sealedNames, 0, doc, ws)
	putSealed(a, sealedNames, 7, doc, ws)
	putSealed(a, sealedNames, 1, doc, append(wraps(wsMach), ws...))
	a.Do(http.MethodPut, sealedNames, sealedBody("u_other", 1, b64(doc), ""))
	a.Do(http.MethodPut, sealedNames, []byte(`{"sealed":"`+doc+`"`))
	getSealed(t, a, sealedNames)
	share := func() *cptest.Response {
		return a.Do(http.MethodPost, "/v1/shares", map[string]any{"machine_id": m.ID, "resource": wsTerm,
			"role": "terminal.viewer", "shared_name": name})
	}
	r := share()
	if r.Status != http.StatusCreated {
		t.Fatalf("share: %d %s", r.Status, r.Body)
	}
	a.Do(http.MethodPost, "/v1/shares/"+cptest.Body[wire.ShareCreateResponse](t, r, "share.create.response").Share.ID+"/revoke", nil)
	a.Do(http.MethodPost, "/v1/machines/"+m.ID+"/revoke", nil)

	audited, err := h.Core.DB.AuditEvents(t.Context(), "")
	if err != nil {
		t.Fatal(err)
	}
	events, err := json.Marshal(audited)
	if err != nil {
		t.Fatal(err)
	}
	for _, q := range []string{`ALTER TABLE sealed_docs RENAME TO gone`, `ALTER TABLE shares RENAME COLUMN shared_name TO gone`} {
		if _, err := h.Core.DB.SQL().Exec(q); err != nil {
			t.Fatal(err)
		}
	}
	for what, r := range map[string]*cptest.Response{"PUT": putSealed(a, sealedNames, 2, doc, ws),
		"GET": a.Do(http.MethodGet, sealedNames, nil)} {
		if r.Status != http.StatusInternalServerError {
			t.Fatalf("%s with the table gone: %d %s", what, r.Status, r.Body)
		}
	}
	if !strings.Contains(logs.String(), "path="+sealedNames) || !strings.Contains(string(events), "share.invited") {
		t.Fatalf("the failures were not logged, or the share not audited:\n%s\n%s", logs.String(), events)
	}
	for _, c := range []string{doc, wrap, name} {
		for _, form := range []string{c, b64(c), hex.EncodeToString([]byte(c)), fmt.Sprint([]byte(c))} {
			if strings.Contains(logs.String(), form) {
				t.Errorf("logged: %s", form)
			}
			if bytes.Contains(events, []byte(form)) {
				t.Errorf("audited: %s", form)
			}
		}
	}
}
