// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The meeting point for linking a machine to a browser: two opaque messages, one each way, kept
// in memory for ten minutes. Both are authenticated and sealed with a secret that travels only
// from the browser's screen to the machine's terminal, so nothing here can read or forge them;
// the worst this relay can do is lose one.
package link

import (
	"errors"
	"net/http"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/ratelimit"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

const (
	TTL            = 10 * time.Minute
	MaxOpenPerUser = 4
	// The unauthenticated side, per source network: a hello and a poll a second for a few
	// ceremonies at once, and no more.
	EnginePerNetPerMinute = 300
	OpensPerUserPerHour   = 60
	maxBody               = 96 << 10
)

type meeting struct {
	user    string
	expires time.Time
	hello   *wire.LinkHelloResponse
	reply   *wire.LinkReplyResponse

	// A machine being added. enrol: a line's token, opened by user; shown: a link the machine
	// made, opened by the machine itself, user empty until a browser claims it. Kept until it
	// expires, so a second use of the same rid is told "used", not "expired".
	enrol      bool
	shown      bool
	enrollment string
	claim      *wire.LinkClaimResponse
	// The database is being written for this meeting, outside the lock: a start or a claim in
	// flight. Another start or claim of the same rid meanwhile is told it is taken.
	busy bool
}

func (m *meeting) machine() bool { return m.enrol || m.shown }

// Claimer files a machine's enrollment under a user and fixes its machine id: the control
// plane's record, which admits nobody by itself.
type Claimer func(r *http.Request, enrollment string, p auth.Principal, req *wire.LinkClaimRequest) (*wire.LinkClaimResponse, error)

type Handlers struct {
	now        func() time.Time
	trustProxy bool
	engine     *ratelimit.Window
	opens      *ratelimit.Window
	// A recent sign-in, for what gives a machine to an account.
	fresh func(auth.Principal) bool
	claim Claimer

	mu       sync.Mutex
	meetings map[string]*meeting
	// enrollment id -> rid, for the engine, which asks with its enrollment's credential.
	enrollments map[string]string
}

func New(now func() time.Time, trustProxyHeaders bool, fresh func(auth.Principal) bool) *Handlers {
	return &Handlers{
		now: now, trustProxy: trustProxyHeaders, meetings: map[string]*meeting{}, enrollments: map[string]string{},
		engine: ratelimit.New(EnginePerNetPerMinute, time.Minute),
		opens:  ratelimit.New(OpensPerUserPerHour, time.Hour),
		fresh:  fresh,
	}
}

// Set once, before serving: the enrollment side, which owns the database.
func (h *Handlers) SetClaimer(c Claimer) { h.claim = c }

var (
	ErrNotFound = errors.New("link: no such meeting")
	ErrConflict = errors.New("link: already used")
)

// The caller holds h.mu.
func (h *Handlers) live(rid string, now time.Time) *meeting {
	m := h.meetings[rid]
	if m == nil {
		return nil
	}
	if !now.Before(m.expires) {
		h.forget(rid, m)
		return nil
	}
	return m
}

// The caller holds h.mu.
func (h *Handlers) forget(rid string, m *meeting) {
	delete(h.meetings, rid)
	if m.enrollment != "" {
		delete(h.enrollments, m.enrollment)
	}
}

// The caller holds h.mu.
func (h *Handlers) sweep(now time.Time) (open map[string]int) {
	open = map[string]int{}
	for rid, m := range h.meetings {
		if !now.Before(m.expires) {
			h.forget(rid, m)
			continue
		}
		// One answered waits only to say "used": it holds nothing open for its user.
		if m.user != "" && m.reply == nil {
			open[m.user]++
		}
	}
	return open
}

// POST /v1/links
func (h *Handlers) Open(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "link.open.request")
	if !ok {
		return
	}
	req, now := v.(*wire.LinkOpenRequest), h.now()
	rid := req.RID
	// An install line gives a machine to this account: the sign-in must be recent, as for any
	// other way of adding one.
	if req.Enrol && !h.fresh(p) {
		httpx.Problem(w, "reauth_required")
		return
	}
	if !h.opens.Allow(p.User.ID, now) {
		httpx.Problem(w, "rate_limited")
		return
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	open := h.sweep(now)
	// A rid in use is never taken over, by its own user or anyone else.
	if h.meetings[rid] != nil {
		httpx.Problem(w, "conflict")
		return
	}
	if open[p.User.ID] >= MaxOpenPerUser {
		httpx.Problem(w, "limit_reached")
		return
	}
	h.meetings[rid] = &meeting{user: p.User.ID, expires: now.Add(TTL), enrol: req.Enrol}
	w.WriteHeader(http.StatusNoContent)
}

func (h *Handlers) engineAllowed(w http.ResponseWriter, r *http.Request, now time.Time) bool {
	_, netKey := httpx.ClientAddr(r, h.trustProxy)
	if !h.engine.Allow(netKey, now) {
		httpx.Problem(w, "rate_limited")
		return false
	}
	return true
}

// POST /v1/link/hello. No credential: whoever holds the token may speak first, and what it says
// is believed by the browser only if it proves it holds the token's secret.
func (h *Handlers) Hello(w http.ResponseWriter, r *http.Request) {
	now := h.now()
	if !h.engineAllowed(w, r, now) {
		return
	}
	v, ok := httpx.DecodeLimit(w, r, "link.hello.request", maxBody)
	if !ok {
		return
	}
	req := v.(*wire.LinkHelloRequest)
	// A browser speaks on its own route, signed in.
	if req.Kind != protocol.LinkKindMachine {
		httpx.NotFound(w)
		return
	}
	h.hello(w, req, "", now)
}

// POST /v1/links/{rid}/hello. A browser being added to the account: signed in as the user who
// opened rid, on top of holding the token, which is what the other browser believes.
func (h *Handlers) BrowserHello(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.DecodeLimit(w, r, "link.hello.request", maxBody)
	if !ok {
		return
	}
	req := v.(*wire.LinkHelloRequest)
	if req.Kind != protocol.LinkKindBrowser || req.RID != r.PathValue("rid") {
		httpx.NotFound(w)
		return
	}
	h.hello(w, req, p.User.ID, h.now())
}

// user is empty for a machine, which has no session.
func (h *Handlers) hello(w http.ResponseWriter, req *wire.LinkHelloRequest, user string, now time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.live(req.RID, now)
	switch {
	// A machine being added speaks first in its enrollment's start, never here.
	case m == nil || m.machine() || (user != "" && m.user != user):
		httpx.NotFound(w)
	case m.hello != nil:
		httpx.Problem(w, "conflict")
	default:
		m.hello = &wire.LinkHelloResponse{Kind: req.Kind, Keys: req.Keys, MAC: req.MAC, Sealed: req.Sealed}
		w.WriteHeader(http.StatusNoContent)
	}
}

// GET /v1/links/{rid}. Only the user who opened rid: for anyone else it does not exist.
func (h *Handlers) HelloFor(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	h.mu.Lock()
	m := h.live(r.PathValue("rid"), h.now())
	// A link a machine showed is anyone's who has it until one account claims it.
	if m == nil || (m.user != p.User.ID && !(m.shown && m.user == "")) {
		h.mu.Unlock()
		httpx.NotFound(w)
		return
	}
	hello := m.hello
	h.mu.Unlock()
	if hello == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "link.hello.response", hello)
}

// POST /v1/links/{rid}/reply
func (h *Handlers) Reply(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.DecodeLimit(w, r, "link.reply.request", maxBody)
	if !ok {
		return
	}
	req := v.(*wire.LinkReplyRequest)
	h.mu.Lock()
	defer h.mu.Unlock()
	m := h.live(r.PathValue("rid"), h.now())
	switch {
	case m == nil || m.user != p.User.ID:
		httpx.NotFound(w)
	// A machine being added is answered only once its enrollment is filed and its id fixed.
	case m.hello == nil || m.reply != nil || (m.machine() && m.claim == nil):
		httpx.Problem(w, "conflict")
	default:
		m.reply = &wire.LinkReplyResponse{MAC: req.MAC, Sealed: req.Sealed}
		w.WriteHeader(http.StatusNoContent)
	}
}

// GET /v1/links/{rid}/reply. The browser being added asks for the reply to its hello: 204 until
// there is one. Given once, to a session of the user who opened rid, and rid is forgotten with it.
func (h *Handlers) BrowserReplyFor(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	rid := r.PathValue("rid")
	h.mu.Lock()
	m := h.live(rid, h.now())
	if m == nil || m.user != p.User.ID || m.hello == nil || m.hello.Kind != protocol.LinkKindBrowser {
		h.mu.Unlock()
		httpx.NotFound(w)
		return
	}
	reply := m.reply
	if reply != nil {
		delete(h.meetings, rid)
	}
	h.mu.Unlock()
	if reply == nil {
		w.WriteHeader(http.StatusNoContent)
		return
	}
	httpx.Reply(w, r, http.StatusOK, "link.reply.response", reply)
}

// POST /v1/link/reply. Given once, and rid is forgotten with it.
func (h *Handlers) ReplyFor(w http.ResponseWriter, r *http.Request) {
	now := h.now()
	if !h.engineAllowed(w, r, now) {
		return
	}
	v, ok := httpx.Decode(w, r, "link.reply.poll.request")
	if !ok {
		return
	}
	rid := v.(*wire.LinkReplyPollRequest).RID
	h.mu.Lock()
	m := h.live(rid, now)
	// A reply to a browser is for that browser's session, not for whoever knows rid; one to a
	// machine being added, for the holder of that enrollment's credential.
	if m == nil || m.machine() || (m.hello != nil && m.hello.Kind != protocol.LinkKindMachine) {
		h.mu.Unlock()
		httpx.NotFound(w)
		return
	}
	reply := m.reply
	if reply != nil {
		delete(h.meetings, rid)
	}
	h.mu.Unlock()
	if reply == nil {
		httpx.Problem(w, "authorization_pending")
		return
	}
	httpx.Reply(w, r, http.StatusOK, "link.reply.response", reply)
}

// EngineAllowed applies the per-network limit of the unauthenticated side.
func (h *Handlers) EngineAllowed(w http.ResponseWriter, r *http.Request) bool {
	return h.engineAllowed(w, r, h.now())
}

// StartMachine records a machine's first message for rid and files it as enrollment, which
// create makes. A line's rid (shown false) must be open for enrollment and unused; a link's
// (shown true) must be new. Returns when the ceremony expires.
func (h *Handlers) StartMachine(rid string, shown bool, hello wire.LinkHelloResponse, create func(expires time.Time) (string, error)) (time.Time, error) {
	now := h.now()
	h.mu.Lock()
	h.sweep(now)
	m := h.live(rid, now)
	switch {
	case shown && m != nil:
		h.mu.Unlock()
		return time.Time{}, ErrConflict
	case shown:
		m = &meeting{expires: now.Add(TTL), shown: true}
		h.meetings[rid] = m
	case m == nil || !m.enrol:
		h.mu.Unlock()
		return time.Time{}, ErrNotFound
	case m.hello != nil || m.busy:
		h.mu.Unlock()
		return time.Time{}, ErrConflict
	}
	m.busy = true
	expires := m.expires
	h.mu.Unlock()

	// The database write, without holding up every other rid: the meeting is held by busy, and
	// the store's unique rid is the arbiter besides.
	id, err := create(expires)

	h.mu.Lock()
	defer h.mu.Unlock()
	m.busy = false
	if err != nil {
		if shown && h.meetings[rid] == m {
			delete(h.meetings, rid)
		}
		return time.Time{}, err
	}
	m.hello, m.enrollment = &hello, id
	h.enrollments[id] = rid
	return expires, nil
}

// MachineReply is the browser's reply for an enrollment, or nil while there is none.
func (h *Handlers) MachineReply(enrollment string) (*wire.LinkReplyResponse, error) {
	h.mu.Lock()
	defer h.mu.Unlock()
	rid, ok := h.enrollments[enrollment]
	if !ok {
		return nil, ErrNotFound
	}
	m := h.live(rid, h.now())
	if m == nil {
		return nil, ErrNotFound
	}
	return m.reply, nil
}

// POST /v1/links/{rid}/claim. A browser that checked a machine's first message files the
// machine under its account. A line's rid is its opener's only; a shown link's goes to the first
// account that claims it, with a recent sign-in, and any other is then told it is taken.
func (h *Handlers) Claim(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "link.claim.request")
	if !ok {
		return
	}
	req := v.(*wire.LinkClaimRequest)
	rid := r.PathValue("rid")
	h.mu.Lock()
	m := h.live(rid, h.now())
	switch {
	case m == nil || !m.machine() || m.hello == nil:
		h.mu.Unlock()
		httpx.NotFound(w)
		return
	case m.enrol && m.user != p.User.ID:
		h.mu.Unlock()
		httpx.NotFound(w)
		return
	case m.shown && m.user != "" && m.user != p.User.ID:
		h.mu.Unlock()
		httpx.Problem(w, "conflict")
		return
	case m.claim != nil:
		res := m.claim
		h.mu.Unlock()
		httpx.Reply(w, r, http.StatusOK, "link.claim.response", res)
		return
	case m.busy:
		h.mu.Unlock()
		httpx.Problem(w, "conflict")
		return
	case m.shown && !h.fresh(p):
		h.mu.Unlock()
		httpx.Problem(w, "reauth_required")
		return
	}
	m.busy = true
	enrollment := m.enrollment
	h.mu.Unlock()

	// The database write, without holding up every other rid.
	res, err := h.claim(r, enrollment, p, req)

	h.mu.Lock()
	m.busy = false
	if err == nil {
		m.user, m.claim = p.User.ID, res
	}
	h.mu.Unlock()
	switch {
	case errors.Is(err, ErrNotFound):
		httpx.NotFound(w)
	case errors.Is(err, ErrConflict):
		httpx.Problem(w, "conflict")
	case err != nil:
		httpx.Internal(w, r, err)
	default:
		httpx.Reply(w, r, http.StatusOK, "link.claim.response", res)
	}
}
