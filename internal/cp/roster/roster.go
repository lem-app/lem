// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The account's roster of browsers, kept for its browsers and machines to read. Every entry is
// signed by a browser on the roster before it, and each reader takes only entries that extend
// what it holds: this service can withhold the latest chain or serve an older one, and can make
// no entry a reader takes. It stores a write only when the chain verifies and extends the one
// stored, so a browser's fault or a removed browser's write cannot replace the account's roster
// for the browsers that read it; a first write needs a session of the account, and a chain it
// starts is believed by no browser or machine that holds another.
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

// Only stored writes count; a stale write (409) costs none.
const WritesPerMinute = 60

const AttemptsPerMinute = 4 * WritesPerMinute

type Service struct {
	db       *store.DB
	now      func() time.Time
	writes   *ratelimit.Window
	attempts *ratelimit.Window
}

func New(db *store.DB, now func() time.Time) *Service {
	return &Service{db: db, now: now, writes: ratelimit.New(WritesPerMinute, time.Minute),
		attempts: ratelimit.New(AttemptsPerMinute, time.Minute)}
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
	if !s.attempts.Allow(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "roster.put.request", MaxBody)
	if !ok {
		return
	}
	req := v.(*wire.RosterPutRequest)
	if s.writes.Exceeded(p.User.ID, s.now()) {
		httpx.Problem(w, "rate_limited")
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
	if v == req.Version && !Extends(had, req.Entries) {
		httpx.Problem(w, "bad_request")
		return
	}
	cur, stored, err := s.db.PutSealed(r.Context(), p.User.ID, "", Slot, int64(req.Version), blob)
	if err != nil {
		httpx.Internal(w, r, err)
		return
	}
	if stored {
		s.writes.Add(p.User.ID, s.now())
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

// Whether next may be stored over stored: it verifies as a chain and, over a stored chain, holds
// that chain's head and extends it, entry by entry, under the same root to a later head. Over an
// empty slot, a chain from its first entry.
func Extends(stored, next []string) bool {
	es, err := parseChain(next)
	if err != nil {
		return false
	}
	head, err := protocol.VerifyRoster(es)
	if err != nil {
		return false
	}
	if len(stored) == 0 {
		return es[0].Seq == 0
	}
	old, err := parseChain(stored)
	if err != nil {
		return false
	}
	was, err := protocol.VerifyRoster(old)
	if err != nil || head.Root != was.Root || head.Seq <= was.Seq {
		return false
	}
	for i, e := range es {
		if e.Seq != was.Seq {
			continue
		}
		if h, err := e.Hash(); err != nil || h != was.Hash {
			return false
		}
		_, err := protocol.ExtendRoster(was, es[i+1:])
		return err == nil
	}
	return false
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
