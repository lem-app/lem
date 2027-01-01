// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package server_test

import (
	"bytes"
	"encoding/binary"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"log/slog"
	"net/http"
	"reflect"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/cp/cptest"
	"github.com/lem-app/lem/internal/cp/sealed"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const sealedPath = "/v1/sealed"

// What a browser would send, but for the sealing: the control plane cannot tell.
func sealedBlob(key byte, text string, size int) string {
	b := make([]byte, size)
	copy(b, bytes.Repeat([]byte{key}, 16))
	copy(b[20:], text)
	return protocol.EncodeBase64URL(b)
}

func sealedOf(rev uint64, key byte, text string) *wire.SealedDoc {
	return &wire.SealedDoc{Revision: rev, Sealed: sealedBlob(key, text, 4096)}
}

func rawWrap(kind byte, machine string, keyVersion, epoch uint32, sealed []byte) []byte {
	b := append(binary.BigEndian.AppendUint16([]byte{kind}, uint16(len(machine))), machine...)
	return append(binary.BigEndian.AppendUint32(binary.BigEndian.AppendUint32(b, keyVersion), epoch), sealed...)
}

func rawSet(generation uint32, key byte, count int, wraps ...[]byte) string {
	b := append(binary.BigEndian.AppendUint32(nil, generation), bytes.Repeat([]byte{key}, 16)...)
	return protocol.EncodeBase64URL(append(binary.BigEndian.AppendUint16(b, uint16(count)), slices.Concat(wraps...)...))
}

// The key's number is its generation too.
func wrapSet(key byte, machines ...string) string {
	var ws [][]byte
	for _, m := range machines {
		ws = append(ws, rawWrap(1, m, 1, 1, bytes.Repeat([]byte{key + 100}, 60)))
	}
	return rawSet(uint32(key), key, len(ws), ws...)
}

func getSealed(t *testing.T, b wsClient) wire.SealedResponse {
	t.Helper()
	return cptest.Body[wire.SealedResponse](t, b.Do(http.MethodGet, sealedPath, nil), "sealed.response")
}

func putSealed(b wsClient, names, workspace *wire.SealedDoc, wraps string) *cptest.Response {
	return b.Do(http.MethodPut, sealedPath, wire.SealedPutRequest{UserID: b.user, Names: names, Workspace: workspace, Wraps: wraps})
}

func mustPutSealed(t *testing.T, b wsClient, names, workspace *wire.SealedDoc, wraps string) wire.SealedPutResponse {
	t.Helper()
	r := putSealed(b, names, workspace, wraps)
	if r.Status != http.StatusOK {
		t.Fatalf("PUT: %d %.300s", r.Status, r.Body)
	}
	return cptest.Body[wire.SealedPutResponse](t, r, "sealed.put.response")
}

func wantSealed(t *testing.T, b wsClient, names, workspace *wire.SealedDoc, wraps string, replaced ...uint32) {
	t.Helper()
	want := wire.SealedResponse{UserID: b.user, Names: names, Workspace: workspace, Wraps: wraps, Replaced: replaced}
	if got := getSealed(t, b); !reflect.DeepEqual(got, want) {
		t.Fatalf("stored for %s: %.400s, want %.400s", b.user, fmt.Sprintf("%+v %+v", got, got.Names), fmt.Sprintf("%+v %+v", want, names))
	}
}

func wantConflict(t *testing.T, r *cptest.Response, b wsClient, names, workspace *wire.SealedDoc, wraps string, replaced ...uint32) {
	t.Helper()
	if r.Status != http.StatusConflict || r.Header.Get("Content-Type") != "application/problem+json" {
		t.Fatalf("no conflict: %d %.300s", r.Status, r.Body)
	}
	got := cptest.Body[wire.SealedConflict](t, r, "sealed.conflict")
	if got.Code != "conflict" || got.UserID != b.user || !reflect.DeepEqual(got.Names, names) ||
		!reflect.DeepEqual(got.Workspace, workspace) || got.Wraps != wraps ||
		!slices.Equal(got.Replaced, replaced) {
		t.Fatalf("the conflict shows %.400s", r.Body)
	}
}

func TestSealedRoundTripAndConflict(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	set := wrapSet(1, m.ID)
	wantSealed(t, a, nil, nil, "")
	wantConflict(t, putSealed(a, nil, sealedOf(0, 1, "layout"), ""), a, nil, nil, "")
	if r := mustPutSealed(t, a, sealedOf(0, 1, "names 1"), sealedOf(0, 1, "layout 1"), set); r.NamesRevision != 1 || r.WorkspaceRevision != 1 {
		t.Fatalf("first write %+v", r)
	}
	other := wsSignedIn(t, h, cptest.Alice.Subject)
	wantSealed(t, other, sealedOf(1, 1, "names 1"), sealedOf(1, 1, "layout 1"), set)
	if r := mustPutSealed(t, other, sealedOf(1, 1, "names 2"), nil, set); r.NamesRevision != 2 || r.WorkspaceRevision != 0 {
		t.Fatalf("a write of the names %+v", r)
	}
	names, layout := sealedOf(2, 1, "names 2"), sealedOf(1, 1, "layout 1")
	for _, rev := range []uint64{0, 1, 3, 1<<53 - 1} {
		wantConflict(t, putSealed(a, sealedOf(rev, 1, "stale"), nil, set), a, names, layout, set)
	}
	if r := mustPutSealed(t, a, nil, sealedOf(1, 1, "layout 2"), ""); r.NamesRevision != 0 || r.WorkspaceRevision != 2 {
		t.Fatalf("a write of the layout %+v", r)
	}
	layout = sealedOf(2, 1, "layout 2")

	// A new key takes both at once, or neither.
	wantConflict(t, putSealed(a, sealedOf(2, 2, "names 3"), nil, wrapSet(2, m.ID)), a, names, layout, set)
	set = wrapSet(2, m.ID)
	mustPutSealed(t, a, sealedOf(2, 2, "names 3"), sealedOf(2, 2, "layout 3"), set)
	names, layout = sealedOf(3, 2, "names 3"), sealedOf(3, 2, "layout 3")
	wantConflict(t, putSealed(other, nil, sealedOf(3, 1, "under the old key"), ""), a, names, layout, set, 1)
	old := func(b wsClient, generation string) *cptest.Response {
		return b.Do(http.MethodGet, sealedPath+"/replaced/"+generation, nil)
	}
	want := wire.SealedResponse{UserID: a.user, Names: sealedOf(2, 1, "names 2"), Workspace: sealedOf(2, 1, "layout 2"), Wraps: wrapSet(1, m.ID)}
	if got := cptest.Body[wire.SealedResponse](t, old(a, "1"), "sealed.response"); !reflect.DeepEqual(got, want) {
		t.Fatalf("what was replaced: %.400s", fmt.Sprintf("%+v", got))
	}
	bob := wsSignedIn(t, h, cptest.Bob.Subject)
	discard := func(b wsClient, generation string) *cptest.Response {
		return b.Do(http.MethodPost, sealedPath+"/replaced/"+generation+"/discard", nil)
	}
	for _, r := range []*cptest.Response{old(bob, "1"), discard(bob, "1"), old(a, "2"), discard(a, "2"), old(a, "0"), old(a, "x"),
		old(a, "-1"), old(a, "4294967297"), discard(a, "4294967297")} {
		if r.Status != http.StatusNotFound || r.Error() != "not_found" {
			t.Fatalf("no replaced key of theirs: %d %.200s", r.Status, r.Body)
		}
	}
	if r := a.DoHeader(http.MethodPost, sealedPath+"/replaced/1/discard", nil, http.Header{"Origin": {cptest.AppOrigin}}); r.Status != http.StatusForbidden {
		t.Fatalf("discarded from another origin: %d", r.Status)
	}
	wantSealed(t, a, names, layout, set, 1)
	if r := discard(a, "1"); r.Status != http.StatusNoContent {
		t.Fatalf("discard: %d %s", r.Status, r.Body)
	}
	if r := old(a, "1"); r.Status != http.StatusNotFound {
		t.Fatalf("discarded, and still there: %d", r.Status)
	}

	if r := a.Do(http.MethodPost, "/v1/machines/"+m.ID+"/revoke", nil); r.Status != http.StatusNoContent {
		t.Fatalf("remove the machine: %d %s", r.Status, r.Body)
	}
	wantSealed(t, a, sealedOf(4, 2, "names 3"), layout, wrapSet(2))
	if r := putSealed(a, sealedOf(4, 2, "names 4"), nil, set); r.Status != http.StatusNotFound || r.Error() != "not_found" {
		t.Fatalf("a wrap for the removed machine: %d %s", r.Status, r.Body)
	}
}

// Off, the first question is answered as ever. An account that has sealed goes on so where the switch
// is off, or its next browser would write readable what the others have sealed.
func TestSealedNamesAreAskedForOnlyWhereTurnedOn(t *testing.T) {
	asked := func(b wsClient) bool {
		return cptest.Body[wire.MeResponse](t, b.Do(http.MethodGet, "/v1/me", nil), "me.response").SealedNames
	}
	on := cptest.New(t, func(s *cptest.Setup) { s.Config.SealedNames = true })
	if !asked(wsSignedIn(t, on, cptest.Alice.Subject)) {
		t.Fatal("turned on, and not asked for")
	}
	h := cptest.New(t)
	a, b := wsSignedIn(t, h, cptest.Alice.Subject), wsSignedIn(t, h, cptest.Bob.Subject)
	if r := a.Do(http.MethodGet, "/v1/me", nil); bytes.Contains(r.Body, []byte("sealed")) {
		t.Fatalf("off by default: %s", r.Body)
	}
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	mustPutSealed(t, a, sealedOf(0, 1, "names"), nil, wrapSet(1, m.ID))
	if !asked(a) || !asked(wsSignedIn(t, h, cptest.Alice.Subject)) {
		t.Fatal("an account that has sealed is told to stop")
	}
	if asked(b) {
		t.Fatal("asked of another account")
	}
}

func TestSealedIsTheOwnersAlone(t *testing.T) {
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	ctl := m.Connect(t, h)
	m.Snapshot(t, ctl, 1, cptest.Terminal(wsTerm))
	set := wrapSet(1, m.ID)
	mustPutSealed(t, a, sealedOf(0, 1, "alice's names"), sealedOf(0, 1, "alice's layout"), set)

	attack := func(who string) {
		t.Helper()
		wantSealed(t, b, nil, nil, "")
		// By query and by header the request still speaks for its session alone.
		if r := b.Do(http.MethodGet, sealedPath+"?user_id="+a.user, nil); bytes.Contains(r.Body, []byte("names")) || bytes.Contains(r.Body, []byte("wraps")) {
			t.Fatalf("%s read it: %.300s", who, r.Body)
		}
		if r := b.DoHeader(http.MethodGet, sealedPath, nil, http.Header{cptest.UserHeader: {a.user}}); r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
			t.Fatalf("%s read it as Alice: %d %.300s", who, r.Status, r.Body)
		}
		r := b.Do(http.MethodPut, sealedPath, wire.SealedPutRequest{UserID: a.user, Workspace: sealedOf(1, 1, "forged")})
		if r.Status != http.StatusForbidden || r.Error() != "user_mismatch" {
			t.Fatalf("%s wrote it as Alice: %d %.300s", who, r.Status, r.Body)
		}
		wantConflict(t, putSealed(b, sealedOf(1, 1, "forged"), nil, wrapSet(1)), b, nil, nil, "")
		wantConflict(t, putSealed(b, nil, sealedOf(1, 1, "forged"), ""), b, nil, nil, "")
		// Alice's machine, and one that never was, get the one answer.
		mine := putSealed(b, sealedOf(0, 1, "forged"), nil, set)
		none := putSealed(b, sealedOf(0, 1, "forged"), nil, wrapSet(1, wsMach))
		if mine.Status != http.StatusNotFound || none.Status != mine.Status || !bytes.Equal(none.Body, mine.Body) {
			t.Fatalf("%s wrapped a key for Alice's machine: %d %s; for none: %d %s", who, mine.Status, mine.Body, none.Status, none.Body)
		}
		wantSealed(t, a, sealedOf(1, 1, "alice's names"), sealedOf(1, 1, "alice's layout"), set)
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
	attack("an active guest")
}

func TestSealedNeedsASessionAndTheOrigin(t *testing.T) {
	h := cptest.New(t)
	anon := wsClient{h.NewBrowser(), "u_01JDX5Q0Z8K3M4N5P6R7S8T9U1"}
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	if r := anon.Do(http.MethodGet, sealedPath, nil); r.Status != http.StatusUnauthorized {
		t.Fatalf("signed-out GET: %d %s", r.Status, r.Body)
	}
	if r := putSealed(anon, sealedOf(0, 1, "x"), nil, wrapSet(1)); r.Status != http.StatusUnauthorized {
		t.Fatalf("signed-out PUT: %d %s", r.Status, r.Body)
	}
	body := wire.SealedPutRequest{UserID: a.user, Names: sealedOf(0, 1, "x"), Wraps: wrapSet(1)}
	for name, hdr := range map[string]http.Header{
		"no Origin":  {},
		"app origin": {"Origin": {cptest.AppOrigin}},
		"cross-site": {"Origin": {cptest.Origin}, "Sec-Fetch-Site": {"cross-site"}},
	} {
		if r := a.DoHeader(http.MethodPut, sealedPath, body, hdr); r.Status != http.StatusForbidden || r.Error() != "forbidden_origin" {
			t.Fatalf("%s: %d %s", name, r.Status, r.Body)
		}
	}
	wantSealed(t, a, nil, nil, "")
}

func TestSealedShapesAndSizes(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	id := func(i int) string { return fmt.Sprintf("m_01JDX5Q0Z8K3M4N5P6R7S8%04d", i) }
	many := func(n int) string {
		var ids []string
		for i := range n {
			ids = append(ids, id(i))
		}
		return wrapSet(1, ids...)
	}
	sized := func(rev uint64, size int) *wire.SealedDoc {
		return &wire.SealedDoc{Revision: rev, Sealed: sealedBlob(1, "", size)}
	}
	encode := func(req wire.SealedPutRequest) []byte {
		b, err := json.Marshal(req)
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	key := bytes.Repeat([]byte{7}, 60)
	names := func(d *wire.SealedDoc, set string) []byte {
		return encode(wire.SealedPutRequest{UserID: a.user, Names: d, Wraps: set})
	}
	small, set := sized(0, 4096), wrapSet(1, m.ID)
	var ids []string
	for i := range protocol.MaxWraps + 1 {
		ids = append(ids, fmt.Sprintf("m_%03d", i))
	}
	short := wrapSet(1, ids...)
	var all []string
	for i := range protocol.MaxWraps {
		all = append(all, id(i))
	}
	largest := encode(wire.SealedPutRequest{UserID: a.user, Names: sized(1<<53-1, sealed.MaxNames),
		Workspace: sized(1<<53-1, sealed.MaxWorkspace), Wraps: many(protocol.MaxWraps)})
	if b, err := protocol.DecodeBase64URL(many(protocol.MaxWraps)); err != nil || len(b) != protocol.MaxWrapsLen {
		t.Fatalf("the largest set is %d bytes, the limit %d: %v", len(b), protocol.MaxWrapsLen, err)
	}
	longer := append(slices.Clone(all[:protocol.MaxWraps-1]), all[protocol.MaxWraps-1]+"x")
	if len(largest) > sealed.MaxBody {
		t.Fatalf("the largest request is %d bytes, over the cap of %d", len(largest), sealed.MaxBody)
	}
	for name, c := range map[string]struct {
		body []byte
		code string
	}{
		"the largest there can be, stale":   {largest, "conflict"},
		"padded to the cap":                 {pad(largest, sealed.MaxBody), "conflict"},
		"a byte over the cap":               {pad(largest, sealed.MaxBody+1), "too_large"},
		"names over 128 KiB":                {names(sized(0, 2*sealed.MaxNames), set), "too_large"},
		"names a byte over 128 KiB":         {names(sized(0, sealed.MaxNames+1), set), "bad_request"},
		"a layout of 64 KiB":                {encode(wire.SealedPutRequest{UserID: a.user, Names: small, Workspace: sized(0, 2*sealed.MaxWorkspace), Wraps: set}), "bad_request"},
		"names of 2 KiB":                    {names(sized(0, 2048), set), "bad_request"},
		"names not padded to a size":        {names(sized(0, 5000), set), "bad_request"},
		"names not base64url":               {names(&wire.SealedDoc{Sealed: strings.Repeat("a+b/", 1366)}, set), "bad_request"},
		"names under another key":           {names(sealedOf(0, 2, "x"), set), "bad_request"},
		"a layout under another key":        {encode(wire.SealedPutRequest{UserID: a.user, Names: small, Workspace: sealedOf(0, 2, "x"), Wraps: set}), "bad_request"},
		"names without wraps":               {names(small, ""), "bad_request"},
		"wraps with a layout alone":         {encode(wire.SealedPutRequest{UserID: a.user, Workspace: small, Wraps: set}), "bad_request"},
		"wraps alone":                       {encode(wire.SealedPutRequest{UserID: a.user, Wraps: set}), "bad_request"},
		"nothing to write":                  {encode(wire.SealedPutRequest{UserID: a.user}), "bad_request"},
		"a set of wraps a byte too long":    {names(small, wrapSet(1, longer...)), "bad_request"},
		"201 wraps":                         {names(small, many(protocol.MaxWraps+1)), "bad_request"},
		"201 wraps with short ids":          {names(small, short), "bad_request"},
		"wraps of generation 0":             {names(small, rawSet(0, 1, 0)), "bad_request"},
		"two wraps for one machine":         {names(small, rawSet(1, 1, 2, rawWrap(1, m.ID, 1, 1, key), rawWrap(1, m.ID, 1, 2, key))), "bad_request"},
		"wraps out of order":                {names(small, wrapSet(1, id(2), id(1))), "bad_request"},
		"a wrap for something else":         {names(small, rawSet(1, 1, 1, rawWrap(2, m.ID, 1, 1, key))), "bad_request"},
		"a wrap for no machine":             {names(small, rawSet(1, 1, 1, rawWrap(1, "", 1, 1, key))), "bad_request"},
		"a wrap of key version 0":           {names(small, rawSet(1, 1, 1, rawWrap(1, m.ID, 0, 1, key))), "bad_request"},
		"a wrap of epoch 0":                 {names(small, rawSet(1, 1, 1, rawWrap(1, m.ID, 1, 0, key))), "bad_request"},
		"a wrap cut short":                  {names(small, rawSet(1, 1, 1, rawWrap(1, m.ID, 1, 1, key[1:]))), "bad_request"},
		"bytes after the last wrap":         {names(small, rawSet(1, 1, 1, rawWrap(1, m.ID, 1, 1, key), []byte{0})), "bad_request"},
		"a wrap the count leaves out":       {names(small, rawSet(1, 1, 0, rawWrap(1, m.ID, 1, 1, key))), "bad_request"},
		"a count of more than there are":    {names(small, rawSet(1, 1, 2, rawWrap(1, m.ID, 1, 1, key))), "bad_request"},
		"a machine id longer than the rest": {names(small, rawSet(1, 1, 1, []byte{1, 0xff, 0xff, 'm'})), "bad_request"},
		"a readable name beside it":         {append(names(small, set)[:len(names(small, set))-1], `,"name":"laptop"}`...), "bad_request"},
		"no user":                           {encode(wire.SealedPutRequest{Names: small, Wraps: set}), "bad_request"},
	} {
		r := a.Do(http.MethodPut, sealedPath, c.body)
		code := r.Error()
		if r.Status == http.StatusConflict {
			code = cptest.Body[wire.SealedConflict](t, r, "sealed.conflict").Code
		}
		if code != c.code {
			t.Errorf("%s (%d bytes): %d %.200s, want %s", name, len(c.body), r.Status, r.Body, c.code)
		}
	}
	wantSealed(t, a, nil, nil, "")
	mustPutSealed(t, a, sized(0, sealed.MaxNames), sized(0, sealed.MaxWorkspace), set)
	wantSealed(t, a, sized(1, sealed.MaxNames), sized(1, sealed.MaxWorkspace), set)
}

func TestSealedRateLimited(t *testing.T) {
	h := cptest.New(t)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	b := wsSignedIn(t, h, cptest.Bob.Subject)
	set := wrapSet(1)
	limited := func(what string, r *cptest.Response) {
		t.Helper()
		if r.Status != http.StatusTooManyRequests || r.Error() != "rate_limited" {
			t.Fatalf("%s: %d %.200s", what, r.Status, r.Body)
		}
	}
	mustPutSealed(t, a, sealedOf(0, 1, "names"), nil, set)
	rev := uint64(0)
	for range sealed.WritesPerMinute {
		rev = mustPutSealed(t, a, nil, sealedOf(rev, 1, "layout"), "").WorkspaceRevision
	}
	limited("a stored layout past the limit", putSealed(a, nil, sealedOf(rev, 1, "more"), ""))
	limited("a layout past the limit, beside names", putSealed(a, sealedOf(1, 1, "names"), sealedOf(rev, 1, "more"), set))
	mustPutSealed(t, a, sealedOf(1, 1, "names"), nil, set) // the names' own budget
	mustPutSealed(t, b, sealedOf(0, 1, "bob's"), nil, set)
	h.Clock.Advance(time.Minute + time.Second)

	// Stale writes cost none of the stored ones, and are bounded all the same.
	for range sealed.AttemptsPerMinute - 1 {
		if r := putSealed(a, nil, sealedOf(rev+5, 1, "stale"), ""); r.Status != http.StatusConflict {
			t.Fatalf("a stale write: %d %.200s", r.Status, r.Body)
		}
	}
	rev = mustPutSealed(t, a, nil, sealedOf(rev, 1, "layout"), "").WorkspaceRevision
	limited("an attempt past the limit", putSealed(a, nil, sealedOf(rev, 1, "more"), ""))

	for range sealed.ReadsPerMinute {
		getSealed(t, a)
	}
	limited("a read past the limit", a.Do(http.MethodGet, sealedPath, nil))
	wantSealed(t, b, sealedOf(1, 1, "bob's"), nil, set)
	h.Clock.Advance(time.Minute + time.Second)
	wantSealed(t, a, sealedOf(2, 1, "names"), sealedOf(rev, 1, "layout"), set)
}

// Written, refused, in conflict, read, and with the database failing under it: no log line and no
// audit event holds a document, a wrap or the share's name in any form.
func TestSealedNeverLoggedOrAudited(t *testing.T) {
	var logs syncBuffer
	prev := slog.Default()
	slog.SetDefault(slog.New(slog.NewTextHandler(&logs, &slog.HandlerOptions{Level: slog.LevelDebug})))
	t.Cleanup(func() { slog.SetDefault(prev) })
	h := cptest.New(t, cptest.WithFastTiming, cptest.WithSharing)
	a := wsSignedIn(t, h, cptest.Alice.Subject)
	m := cptest.EnrollMachine(t, a.Browser, h.NewEngine("192.0.2.10"))
	m.Snapshot(t, m.Connect(t, h), 1, cptest.Terminal(wsTerm))
	const doc, name = "canary-document-5f1c", "canary-shared-name-90e2"
	key := bytes.Repeat([]byte("canary-wrap-77aa"), 4)[:60]
	set := rawSet(1, 1, 1, rawWrap(1, m.ID, 1, 1, key))
	mustPutSealed(t, a, sealedOf(0, 1, doc), sealedOf(0, 1, doc), set)
	putSealed(a, sealedOf(7, 1, doc), nil, set)
	putSealed(a, sealedOf(1, 1, doc), nil, rawSet(1, 1, 1, rawWrap(1, wsMach, 1, 1, key)))
	putSealed(a, sealedOf(1, 2, doc), nil, set)
	a.Do(http.MethodPut, sealedPath, wire.SealedPutRequest{UserID: "u_other", Workspace: sealedOf(1, 1, doc)})
	a.Do(http.MethodPut, sealedPath, []byte(`{"names":"`+doc+`"`))
	getSealed(t, a)
	r := a.Do(http.MethodPost, "/v1/shares", map[string]any{"machine_id": m.ID, "resource": wsTerm,
		"role": "terminal.viewer", "shared_name": name})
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
	if _, err := h.Core.DB.SQL().Exec(`ALTER TABLE sealed_docs RENAME TO gone`); err != nil {
		t.Fatal(err)
	}
	for what, r := range map[string]*cptest.Response{"PUT": putSealed(a, sealedOf(2, 1, doc), nil, set),
		"GET": a.Do(http.MethodGet, sealedPath, nil)} {
		if r.Status != http.StatusInternalServerError {
			t.Fatalf("%s with the table gone: %d %.200s", what, r.Status, r.Body)
		}
	}
	if !strings.Contains(logs.String(), "path="+sealedPath) || !strings.Contains(string(events), "share.invited") {
		t.Fatalf("the failures were not logged, or the share not audited:\n%s\n%s", logs.String(), events)
	}
	encodedDoc, encodedWrap := sealedBlob(1, doc, 4096)[:60], set[80:140]
	for _, c := range []string{doc, "canary-wrap-77aa", name} {
		for _, form := range []string{c, hex.EncodeToString([]byte(c)), strings.Trim(fmt.Sprint([]byte(c)), "[]")} {
			if strings.Contains(logs.String(), form) || bytes.Contains(events, []byte(form)) {
				t.Errorf("logged or audited: %s", form)
			}
		}
	}
	for _, form := range []string{encodedDoc, encodedWrap, protocol.EncodeBase64URL([]byte(name))} {
		if strings.Contains(logs.String(), form) || bytes.Contains(events, []byte(form)) {
			t.Errorf("logged or audited: %s", form)
		}
	}
}
