// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// The meeting point for linking a machine to a browser: two opaque messages, one each way, kept
// in memory for ten minutes. Both are authenticated and sealed with a secret that travels only
// from the browser's screen to the machine's terminal, so nothing here can read or forge them;
// the worst this relay can do is lose one.
package link

import (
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
}

type Handlers struct {
	now        func() time.Time
	trustProxy bool
	engine     *ratelimit.Window
	opens      *ratelimit.Window

	mu       sync.Mutex
	meetings map[string]*meeting
}

func New(now func() time.Time, trustProxyHeaders bool) *Handlers {
	return &Handlers{
		now: now, trustProxy: trustProxyHeaders, meetings: map[string]*meeting{},
		engine: ratelimit.New(EnginePerNetPerMinute, time.Minute),
		opens:  ratelimit.New(OpensPerUserPerHour, time.Hour),
	}
}

// The caller holds h.mu.
func (h *Handlers) live(rid string, now time.Time) *meeting {
	m := h.meetings[rid]
	if m == nil {
		return nil
	}
	if !now.Before(m.expires) {
		delete(h.meetings, rid)
		return nil
	}
	return m
}

// The caller holds h.mu.
func (h *Handlers) sweep(now time.Time) (open map[string]int) {
	open = map[string]int{}
	for rid, m := range h.meetings {
		if !now.Before(m.expires) {
			delete(h.meetings, rid)
			continue
		}
		open[m.user]++
	}
	return open
}

// POST /v1/links
func (h *Handlers) Open(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	v, ok := httpx.Decode(w, r, "link.open.request")
	if !ok {
		return
	}
	rid, now := v.(*wire.LinkOpenRequest).RID, h.now()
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
	h.meetings[rid] = &meeting{user: p.User.ID, expires: now.Add(TTL)}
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
	case m == nil || (user != "" && m.user != user):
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
	if m == nil || m.user != p.User.ID {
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
	case m.hello == nil || m.reply != nil:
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
	// A reply to a browser is for that browser's session, not for whoever knows rid.
	if m == nil || (m.hello != nil && m.hello.Kind != protocol.LinkKindMachine) {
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
