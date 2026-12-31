// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"log/slog"
	"net/http"
	"time"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/httpx"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (a *engineSession) machines() bool { return a.proto >= wire.VersionMachines }

// machine holds a connection it asked for itself. It has no socket of its own to lose: whatever session
// the machine has when something is to be said is the one that is told.
type machine struct {
	h              *Hub
	c              *conn
	id             string
	keyVersion     uint32
	hostKeyVersion uint32 // of the machine it goes to, which the permit names
	ownerID        string
	tenantID       string
	grant          string
}

func (m *machine) opened() bool { return true }

func (m *machine) openedBy(*browserSession) bool { return false }

func (m *machine) open(*browserSession) {}

func (m *machine) orphan() {}

func (m *machine) orphaned() bool { return false }

func (m *machine) live() bool {
	a := m.h.engines[m.id]
	return a != nil && a.machines() && a.routable()
}

func (m *machine) to() func(msg any) bool {
	return func(msg any) bool {
		a := m.h.engine(m.id)
		if a == nil || !a.machines() {
			return false
		}
		switch x := msg.(type) {
		case *wire.ConnectionOffer:
			m.h.forward(a, m.c, &wire.PeerOffer{Envelope: x.Envelope, CID: x.CID, SDP: x.SDP, HP: x.HP})
			return true
		case *wire.ConnectionICE:
			m.h.forward(a, m.c, &wire.PeerICE{Envelope: x.Envelope, CID: x.CID, Candidate: x.Candidate})
			return true
		case *wire.ConnectionClosed:
			return a.p.send(&wire.PeerClosed{Envelope: x.Envelope, CID: x.CID, Reason: x.Reason})
		case *wire.BrowserConnectionError:
			return a.p.send(&wire.PeerError{Envelope: x.Envelope, CID: x.CID, Code: "rejected"})
		}
		// It met the other machine itself, and sees for itself when that is out of reach.
		return false
	}
}

func (m *machine) is(identity) bool { return false }

func (m *machine) ofSession(string) bool { return false }

func (m *machine) ofTab(func(tabID, jkt string) bool) bool { return false }

func (m *machine) rival(*browserSession) *browserSession { return nil }

func (m *machine) askedBy(machineID string) bool { return m.id == machineID }

func (m *machine) grantedBy(l *accessList, at time.Time) bool {
	return l.allows(m.grant, m.c.resource, m.id, m.keyVersion, at)
}

func (m *machine) allowed(ctx context.Context, h *Hub, c *conn, a *engineSession) bool {
	if a != nil && !a.machines() {
		return false
	}
	h.mu.Lock()
	l := h.access[c.machineID]
	granted, network := m.grantedBy(l, h.now()), l.network(m.grant)
	h.mu.Unlock()
	if !granted || network && a != nil && h.lacks(ctx, a, m.id, m.keyVersion) {
		return false
	}
	t, err := authz.Reach{DB: h.db}.Authorize(ctx, m.id, m.keyVersion, c.machineID)
	if err != nil || t.Machine.KeyVersion != m.hostKeyVersion {
		return false
	}
	held, err := h.db.HeldAsCopy(ctx, m.tenantID, m.id)
	return err == nil && !held
}

func (m *machine) rekeyed(context.Context, *Hub, *conn, *engineSession) bool { return false }

func (m *machine) account() string { return m.ownerID }

func (m *machine) pool(*conn) turn.Pool { return turn.Machines }

func (m *machine) relays(*conn) string { return m.id }

func (m *machine) actor(e audit.Event) audit.Event {
	e.ActorID, e.GrantID = m.id, m.grant
	return e
}

// accessList is what a machine last said of who may reach its services, less what was taken away since.
// It outlives the session that said it, for the connections there are: a new one asks for a list from the
// session it would go to.
type accessList struct {
	from   *engineSession
	rev    string
	grants map[string]wire.MachineGrantItem
	links  []wire.LinkItem
	// The machines connected to its services.
	attached []wire.MachineAttachment
}

func (l *accessList) allows(grant, service, machineID string, keyVersion uint32, at time.Time) bool {
	if l == nil {
		return false
	}
	g, ok := l.grants[grant]
	one := g.Grantee.Kind == wire.GranteeMachine && g.Grantee.Machine == machineID && g.Grantee.KeyVersion == keyVersion
	return ok && g.Resource == service && (one || g.Grantee.Kind == wire.GranteeNetwork) && at.UnixMilli() < g.NotAfter
}

func (l *accessList) network(grant string) bool {
	return l != nil && l.grants[grant].Grantee.Kind == wire.GranteeNetwork
}

// takeAccess reads the lists of a's snapshot, whether or not sharing is on.
func (h *Hub) takeAccess(ctx context.Context, a *engineSession, snap *wire.InventorySnapshot) {
	if !a.machines() {
		return
	}
	h.accessWrite.Lock()
	revoked, ok := h.recordAccess(ctx, a, snap)
	h.accessWrite.Unlock()
	if !ok {
		return
	}
	h.sendMachineGrantRevoke(a, revoked)
	h.endUngranted(ctx, a.machineID)
}

// accessWrite is held.
func (h *Hub) recordAccess(ctx context.Context, a *engineSession, snap *wire.InventorySnapshot) (revoked []string, ok bool) {
	if h.engine(a.machineID) != a {
		return nil, false
	}
	l := &accessList{from: a, rev: snap.AccessRev, grants: make(map[string]wire.MachineGrantItem, len(snap.MachineGrants)), links: snap.Links}
	for _, at := range snap.AttachedBy {
		if at.Machine != "" {
			l.attached = append(l.attached, wire.MachineAttachment{Resource: at.Resource, Machine: at.Machine})
		}
	}
	// A degraded engine admits nobody, whatever it lists, and what waits for it goes on waiting.
	if !a.degraded {
		var err error
		if revoked, err = h.db.PutMachineGrants(ctx, a.machineID, snap.MachineGrants, h.now()); err != nil {
			slog.Error("cp: a machine's access", "machine", a.machineID, "err", err)
			return nil, false
		}
		for _, g := range snap.MachineGrants {
			l.grants[g.ID] = g
		}
		for _, id := range revoked {
			delete(l.grants, id)
		}
	}
	h.mu.Lock()
	h.access[a.machineID] = l
	h.mu.Unlock()
	return revoked, true
}

func (h *Hub) endUngranted(ctx context.Context, machineID string) {
	at := h.now()
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.machineID == machineID && !c.holder.grantedBy(h.access[machineID], at) {
			cs = append(cs, c)
		}
	}
	h.mu.Unlock()
	h.revokeConns(ctx, cs, "revoked")
}

func (h *Hub) sendMachineGrantRevoke(a *engineSession, ids []string) {
	if len(ids) > 0 {
		a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: a.epoch(), PermitIDs: []string{}, MachineGrants: ids})
	}
}

// Runs before the session is routable, as sendPendingGrantRevocations does.
func (h *Hub) sendPendingMachineGrantRevocations(ctx context.Context, a *engineSession) {
	if !a.machines() {
		return
	}
	ids, err := h.db.RevokedMachineGrants(ctx, a.machineID)
	if err != nil {
		slog.Error("cp: access of machines pending revocation", "machine", a.machineID, "err", err)
		return
	}
	h.sendMachineGrantRevoke(a, ids)
}

// endAskedBy ends what a machine that is gone had open to others, and has those give up its access.
func (h *Hub) endAskedBy(ctx context.Context, machineID string) {
	h.mu.Lock()
	delete(h.access, machineID)
	var cs []*conn
	for _, c := range h.conns {
		if c.holder.askedBy(machineID) {
			cs = append(cs, c)
		}
	}
	h.mu.Unlock()
	h.revokeConns(ctx, cs, "revoked")
	tell, err := h.db.MachinesToTell(ctx, machineID)
	if err != nil {
		slog.Error("cp: access of a removed machine", "machine", machineID, "err", err)
		return
	}
	for id, grants := range tell {
		if b := h.engine(id); b != nil && b.machines() {
			h.sendMachineGrantRevoke(b, grants)
		}
	}
}

func (h *Hub) peerConnect(ctx context.Context, a *engineSession, m *wire.PeerConnect) bool {
	h.mu.Lock()
	present := h.engines[a.machineID] == a
	own := h.access[a.machineID]
	h.mu.Unlock()
	if !present {
		return true
	}
	if own == nil || own.from != a {
		return false
	}
	refuse := func(code string) bool {
		a.p.send(&wire.PeerError{Envelope: env(), RID: m.RID, Code: code})
		return true
	}
	fail := func(what string, err error) bool {
		slog.Error("cp: a machine's connection", "machine", a.machineID, "at", what, "err", err)
		return refuse("unavailable")
	}
	held, err := h.db.HeldAsCopy(ctx, a.tenantID, a.machineID)
	if err != nil {
		return fail("held", err)
	}
	if held {
		return refuse("held")
	}
	now := time.Now()
	limited := func(wait time.Duration) bool {
		a.p.send(&wire.PeerError{Envelope: env(), RID: m.RID, Code: "limited", Wait: peerWait(wait)})
		return true
	}
	if wait := h.allowPeerConnect(a.machineID, m.Grant, now); wait > 0 {
		return limited(wait)
	}
	t, err := authz.Reach{DB: h.db}.Authorize(ctx, a.machineID, a.keyVersion, m.Machine)
	if errors.Is(err, authz.ErrNotFound) {
		return refuse("not_found")
	}
	if err != nil {
		return fail("authorize", err)
	}
	b, granted := h.machineToAsk(m, a)
	if b == nil {
		return refuse("unavailable")
	}
	if !granted {
		return refuse("not_found")
	}
	owner := t.Machine.OwnerUserID
	state, problem, err := h.relayDecision(ctx, owner, turn.Machines, m.Transport)
	if err != nil {
		return fail("relay", err)
	}
	if problem != "" {
		return refuse("unavailable")
	}
	fp, err := protocol.DecodeBase64URL(m.CNF)
	if err != nil || len(fp) != 32 {
		return false
	}
	issued, err := h.signer.IssueMachineConnection(t, signing.MachineConnectionRequest{Service: m.Resource, Grant: m.Grant,
		FP: protocol.Fingerprint(fp), Transport: protocol.Transport(m.Transport)}, h.now())
	if err != nil {
		return fail("permit", err)
	}
	ice, _, problem, err := h.mintICE(ctx, owner, turn.Machines, a.machineID, m.Transport, state)
	if err != nil {
		return fail("relay", err)
	}
	if problem != "" {
		return limited(h.turn.LimitedFor(owner, a.machineID, turn.Machines))
	}
	c := &conn{cid: issued.CID, jti: issued.PermitID, machineID: m.Machine, transport: m.Transport, ice: ice,
		created: now, extended: now, resource: m.Resource}
	c.holder = &machine{h: h, c: c, id: a.machineID, keyVersion: a.keyVersion,
		hostKeyVersion: t.Machine.KeyVersion, ownerID: owner, tenantID: a.tenantID, grant: m.Grant}
	if f := h.machineMinted.Load(); f != nil {
		(*f)()
	}
	// Under the lock the end of a session looks for its connections under: one from before finds nothing
	// to end, so it is seen here.
	h.mu.Lock()
	ok := h.engines[a.machineID] == a && h.engines[m.Machine] == b && b.routable()
	if ok {
		h.conns[c.cid] = c
	}
	h.mu.Unlock()
	if !ok {
		return refuse("unavailable")
	}
	// Access taken away, a removal, a disabled owner or a hold that looked before then is seen here.
	if !c.holder.allowed(ctx, h, c, b) {
		h.forget(c.cid)
		return refuse("not_found")
	}
	a.p.send(&wire.PeerConnection{Envelope: env(), RID: m.RID, CID: c.cid, Permit: issued.Permit,
		HostKey: wire.PeerHostKey{Alg: protocol.KeyAlgEd25519, Key: protocol.EncodeBase64URL(t.Machine.PublicKey),
			KeyVersion: t.Machine.KeyVersion},
		Transport: m.Transport, ICEServers: ice})
	b.rounds.begin(c.cid, time.Now())
	if !b.p.send(&wire.ConnectionRequest{Envelope: env(), CID: c.cid, Permit: issued.Permit, Transport: m.Transport,
		ICEServers: hostICE(ice, m.Transport)}) && h.forgetIf(c) {
		a.p.send(&wire.PeerError{Envelope: env(), CID: c.cid, Code: "unavailable"})
	}
	return true
}

// b is nil where the machine has no session that could be asked, and has said who may ask.
func (h *Hub) machineToAsk(m *wire.PeerConnect, a *engineSession) (b *engineSession, granted bool) {
	h.mu.Lock()
	defer h.mu.Unlock()
	b, l := h.engines[m.Machine], h.access[m.Machine]
	if b == nil || !b.routable() || !b.machines() || l == nil || l.from != b {
		return nil, false
	}
	return b, l.allows(m.Grant, m.Resource, a.machineID, a.keyVersion, h.now())
}

// A machine asks as often as a browser may, and a request either limit refuses is counted in neither.
func (h *Hub) allowPeerConnect(machineID, grant string, now time.Time) (wait time.Duration) {
	one, all := machineID+"/"+grant, machineID+"/"+string(turn.Machines)
	h.connectSpend.Lock()
	defer h.connectSpend.Unlock()
	if wait = max(h.connectsResource.FreeIn(one, now), h.connectsMachine.FreeIn(all, now)); wait > 0 {
		return wait
	}
	h.connectsResource.Add(one, now)
	h.connectsMachine.Add(all, now)
	return 0
}

const maxPeerWait = 300

func peerWait(d time.Duration) int {
	return int(min(max((d+time.Second-1)/time.Second, 1), maxPeerWait))
}

func (h *Hub) askedConn(a *engineSession, cid string) *conn {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	if c == nil || !c.holder.askedBy(a.machineID) || h.engines[a.machineID] != a {
		return nil
	}
	return c
}

func (h *Hub) peerAnswer(a *engineSession, m *wire.PeerAnswer) {
	if c := h.askedConn(a, m.CID); c != nil && h.take(&c.answers, MaxSDPPerCID) {
		if b := h.engine(c.machineID); b != nil && b.machines() {
			h.forward(b, c, &wire.ConnectionAnswer{Envelope: env(), CID: m.CID, SDP: m.SDP, Peer: m.Peer})
		}
	}
}

func (h *Hub) peerICE(a *engineSession, m *wire.PeerICE) {
	if c := h.askedConn(a, m.CID); c != nil && h.take(&c.browserICE, MaxICEPerCID) && isCandidate(m.Candidate) {
		if b := h.engine(c.machineID); b != nil {
			h.forward(b, c, &wire.ConnectionICE{Envelope: env(), CID: m.CID, Candidate: m.Candidate})
		}
	}
}

func (h *Hub) peerClosed(a *engineSession, m *wire.PeerClosed) {
	if c := h.askedConn(a, m.CID); c != nil && h.forgetIf(c) {
		h.revokePermits(c.machineID, []string{c.jti})
	}
}

func (h *Hub) peerRestart(ctx context.Context, a *engineSession, cid string) {
	refuse := func(reason string) {
		logRestart(cid, "refused", reason)
		a.p.send(&wire.PeerError{Envelope: env(), CID: cid, Code: "rejected"})
	}
	now := time.Now()
	h.mu.Lock()
	c := h.conns[cid]
	ok := c != nil && c.holder.askedBy(a.machineID) && h.engines[a.machineID] == a && h.mayRestart(c, now)
	if ok {
		c.restarting, c.restartAt = true, now
	}
	h.mu.Unlock()
	if !ok {
		refuse("gate")
		return
	}
	h.restartOn(ctx, c, a.p, func() {}, func(ice []wire.ICEServer) any {
		return &wire.PeerRestart{Envelope: env(), CID: cid, ICEServers: ice}
	}, refuse)
}

func (h *Hub) revokeMachineGrant(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	id, grant := r.PathValue("machine_id"), r.PathValue("grant_id")
	ev, ok := h.operated(w, r, p, id, "machine.grant.revoke.request")
	if !ok {
		return
	}
	ctx := r.Context()
	h.accessWrite.Lock()
	err := h.db.RevokeMachineGrant(ctx, id, grant, h.now(), ev)
	if err == nil {
		h.mu.Lock()
		if l := h.access[id]; l != nil {
			delete(l.grants, grant)
		}
		h.mu.Unlock()
	}
	h.accessWrite.Unlock()
	switch {
	case errors.Is(err, store.ErrNotFound):
		httpx.NotFound(w)
		return
	case err != nil:
		httpx.Internal(w, r, err)
		return
	}
	if b := h.engine(id); b != nil && b.machines() {
		h.sendMachineGrantRevoke(b, []string{grant})
	}
	h.endUngranted(ctx, id)
	w.WriteHeader(http.StatusNoContent)
}

func (h *Hub) copySeen(w http.ResponseWriter, r *http.Request, p auth.Principal) {
	id := r.PathValue("machine_id")
	ev, ok := h.operated(w, r, p, id, "machine.copy_seen.request")
	if !ok {
		return
	}
	// It lets the machine ask to reach the others again: a stolen cookie alone must not do it.
	if !h.fresh(p.Session) {
		httpx.Problem(w, "reauth_required")
		return
	}
	if err := h.db.CopySeen(r.Context(), id, h.now(), ev); err != nil {
		httpx.Internal(w, r, err)
		return
	}
	w.WriteHeader(http.StatusNoContent)
}

// operated is the start of an act on one's own machine that has no body, and the record it leaves.
func (h *Hub) operated(w http.ResponseWriter, r *http.Request, p auth.Principal, machineID, name string) (audit.Event, bool) {
	if !httpx.EmptyBody(w, r, name) {
		return audit.Event{}, false
	}
	t, err := h.az.Authorize(r.Context(), p, authz.MachineOperate, authz.Machine(machineID))
	if errors.Is(err, authz.ErrNotFound) {
		httpx.NotFound(w)
		return audit.Event{}, false
	}
	if err != nil {
		httpx.Internal(w, r, err)
		return audit.Event{}, false
	}
	ip, _ := httpx.ClientAddr(r, h.cfg.TrustProxyHeaders)
	return audit.Event{ActorID: p.User.ID, TenantID: t.Tenant.ID, SessionSID: p.Session.SID, ClientIP: ip}, true
}

// between adds what there is between the owner's machines, for a page that asks for it: one loaded before
// there was any refuses the whole list over a kind or a member it does not know.
func (h *Hub) between(ctx context.Context, res *wire.ResourceListResponse) error {
	if a := h.engine(res.MachineID); a != nil && !a.machines() {
		return nil
	}
	gs, err := h.db.MachineGrants(ctx, res.MachineID)
	if err != nil {
		return err
	}
	for _, g := range gs {
		res.MachineGrants = append(res.MachineGrants, wire.ListedMachineGrant{MachineGrantItem: g.MachineGrantItem, Ending: g.Revoked})
	}
	h.mu.Lock()
	defer h.mu.Unlock()
	if l := h.access[res.MachineID]; l != nil {
		res.AccessRev, res.Links, res.Attached = l.rev, l.links, l.attached
	}
	return nil
}
