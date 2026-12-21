// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's roster of browsers, kept for its browsers and machines to read. Every entry is
// signed by a browser on the roster before it, and each reader takes only entries that extend
// what it holds: this service can withhold the latest chain or serve an older one, and can make
// no entry a reader takes. It stores a write only when the chain verifies and extends the one
// stored, so a browser's fault or a removed browser's write cannot replace the account's roster
// for the browsers that read it; a first write needs a session of the account, and a chain it
// starts is believed by no browser or machine that holds another. A replace, from a session with a
// fresh sign-in, stores any chain that verifies: a slot holding a chain no browser of the account
// continues, or an empty one under a chain that no longer starts at its first entry, is otherwise
// never written again. It changes what is served, never what a browser or machine takes.
package roster

import (
	"context"
	"encoding/json"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/protocol"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The account's slot.
const Slot = "roster"

// Each machine's latest signed roster head, in the machine's row of the same table. The machine
// signs it with its own key and the browsers verify it against the key they pinned: stored here
// only to be served, so a browser that was closed when a machine answered still sees it.
const AckSlot = "roster-ack"

// The wire contract's max_bytes for roster.put.request.
const MaxBody = 192 << 10

// Stored writes a minute, counted for the browser that signed them and for the session that
// sent them, each on its own: one member of the account cannot spend another's, so a browser
// about to be removed cannot hold its removal back by writing, whichever keys it signs with. A
// stale write (409) costs none.
const WritesPerMinute = 60

// Attempts a minute, counted per session: what one session can cost the service, whatever it
// sends, without spending another session's.
const AttemptsPerMinute = 4 * WritesPerMinute

// Browsers added to an account a minute, whoever writes: each added browser brings its own write
// budget, so this is what bounds how many writers one member can field against a removal. A
// write that removes is never held back by it; one that adds is refused once the account's adds
// in the minute reached it.
const AddsPerMinute = 6

type Service struct {
	db       *store.DB
	now      func() time.Time
	fresh    func(store.Session) bool
	writes   *ratelimit.Window
	attempts *ratelimit.Window
	adds     *ratelimit.Window
}

// fresh: whether a session signed in again recently (the step-up), asked only of a replace.
func New(db *store.DB, now func() time.Time, fresh func(store.Session) bool) *Service {
	return &Service{db: db, now: now, fresh: fresh, writes: ratelimit.New(WritesPerMinute, time.Minute),
		attempts: ratelimit.New(AttemptsPerMinute, time.Minute), adds: ratelimit.New(AddsPerMinute, time.Minute)}
}

// The chain as stored; nil with none.
func Entries(ctx context.Context, db *store.DB, userID string) ([]string, uint64, error) {
	s, err := db.Sealed(ctx, userID, "", Slot)
	if err != nil || s.Version == 0 {
		return nil, 0, err
	}
	var entries []string
	if err := json.Unmarshal(s.Blob, &entries); err != nil {
		return nil, 0, err
	}
	return entries, uint64(s.Version), nil
}

// The latest acknowledgement of each machine the user owns now.
func Acks(ctx context.Context, db *store.DB, userID string) ([]wire.RosterAckItem, error) {
	rows, err := db.SealedOfMachines(ctx, userID, AckSlot)
	if err != nil {
		return nil, err
	}
	out := make([]wire.RosterAckItem, 0, len(rows))
	for _, r := range rows {
		var a wire.RosterAckItem
		// A row that no longer reads is left out, as if the machine had not answered.
		if json.Unmarshal(r.Blob, &a) == nil && a.MachineID == r.MachineID {
			out = append(out, a)
		}
	}
	return out, nil
}

// A machine's acknowledgement, kept for its owner.
func StoreAck(ctx context.Context, db *store.DB, userID string, a wire.RosterAckItem) error {
	b, err := json.Marshal(a)
	if err != nil {
		return err
	}
	return db.SetSealed(ctx, userID, a.MachineID, AckSlot, b)
}

func (s *Service) Get(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	entries, v, err := Entries(r.Context(), s.db, p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	acks, err := Acks(r.Context(), s.db, p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "roster.response", wire.RosterResponse{Version: v, Entries: entries, Acks: acks})
}

func (s *Service) Put(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	if !s.attempts.Allow(p.User.ID+"/"+p.Session.SID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "roster.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.RosterPutRequest)
	if req.Replace && (s.fresh == nil || !s.fresh(p.Session)) {
		httpx.Problem(w, "reauth_required")
		return
	}
	blob, err := json.Marshal(req.Entries)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if len(blob) > store.MaxSealedBlob {
		httpx.Problem(w, "bad_request")
		return
	}
	had, v, err := Entries(r.Context(), s.db, p.User.ID)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	// Judged against the chain the write was made over; a write over another version is a
	// conflict below, without being judged.
	var signer string
	var added int
	account := "a/" + p.User.ID
	session := "s/" + p.User.ID + "/" + p.Session.SID
	if v == req.Version {
		judge := Extends
		if req.Replace {
			judge = replaces
		}
		by, ok := judge(had, req.Entries)
		if !ok {
			httpx.Problem(w, "bad_request")
			return
		}
		signer = "k/" + p.User.ID + "/" + protocol.EncodeBase64URL(by[:])
		added = newMembers(had, req.Entries)
		if s.writes.Exceeded(signer, s.now()) || s.writes.Exceeded(session, s.now()) ||
			(added > 0 && s.adds.Exceeded(account, s.now())) {
			httpx.Problem(w, "rate_limited")
			return
		}
	}
	cur, stored, err := s.db.PutSealed(r.Context(), p.User.ID, "", Slot, int64(req.Version), blob)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if stored {
		s.writes.Add(signer, s.now())
		s.writes.Add(session, s.now())
		for range added {
			s.adds.Add(account, s.now())
		}
		httpx.Reply(w, r, http.StatusOK, "roster.put.response", wire.RosterPutResponse{Version: uint64(cur.Version)})
		return
	}
	// A write over a version an empty slot never had is a conflict with no chain to give back.
	var entries []string
	if cur.Version > 0 {
		if err := json.Unmarshal(cur.Blob, &entries); err != nil {
			httpx.Internal(w, r, err)
			return
		}
	}
	pr, err := wire.NewProblem("conflict")
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	b, err := wire.Encode(wire.ChanHTTP, wire.RosterConflict{Type: pr.Type, Title: pr.Title, Status: pr.Status,
		Code: pr.Code, Version: uint64(cur.Version), Entries: entries})
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.Header().Set("Content-Type", "application/problem+json")
	w.WriteHeader(pr.Status)
	_, _ = w.Write(b)
}

// How many browsers next's head holds that stored's does not: every one, over nothing or over a
// chain that does not verify. Called on a chain already judged to verify.
func newMembers(stored, next []string) int {
	es, err := parseChain(next)
	if err != nil {
		return 0
	}
	head, err := protocol.VerifyRoster(es)
	if err != nil {
		return 0
	}
	var was protocol.RosterHead
	if old, err := parseChain(stored); err == nil && len(old) > 0 {
		was, _ = protocol.VerifyRoster(old)
	}
	n := 0
	for _, m := range head.Members {
		if _, ok := was.Member(m.ID()); !ok {
			n++
		}
	}
	return n
}

// Whether next may replace what is stored: it verifies, from its first entry or a checkpoint.
func replaces(_ []string, next []string) (by protocol.DeviceID, ok bool) {
	es, err := parseChain(next)
	if err != nil {
		return by, false
	}
	if _, err := protocol.VerifyRoster(es); err != nil {
		return by, false
	}
	return es[len(es)-1].By, true
}

// Whether next may be stored over stored: it verifies as a chain and, over a stored chain, holds
// that chain's head and extends it, entry by entry, under the same root to a later head. Over an
// empty slot, a chain from its first entry. by: the member that signed its last entry, verified.
func Extends(stored, next []string) (by protocol.DeviceID, ok bool) {
	es, err := parseChain(next)
	if err != nil {
		return by, false
	}
	head, err := protocol.VerifyRoster(es)
	if err != nil {
		return by, false
	}
	by = es[len(es)-1].By
	if len(stored) == 0 {
		return by, es[0].Seq == 0
	}
	old, err := parseChain(stored)
	if err != nil {
		return by, false
	}
	was, err := protocol.VerifyRoster(old)
	if err != nil || head.Root != was.Root || head.Seq <= was.Seq {
		return by, false
	}
	for i, e := range es {
		if e.Seq != was.Seq {
			continue
		}
		if h, err := e.Hash(); err != nil || h != was.Hash {
			return by, false
		}
		_, err := protocol.ExtendRoster(was, es[i+1:])
		return by, err == nil
	}
	return by, false
}

func parseChain(texts []string) ([]protocol.RosterEntry, error) {
	out := make([]protocol.RosterEntry, 0, len(texts))
	for _, t := range texts {
		e, err := protocol.ParseRosterEntry([]byte(t))
		if err != nil {
			return nil, err
		}
		out = append(out, e)
	}
	return out, nil
}
