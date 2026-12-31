// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"errors"
	"hash/fnv"
	"log/slog"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/signing"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// The engine's list is the authority: the control plane can take access
// away on its own, never give it.

const (
	// Past it the next attempt is refused even with the right link.
	InvitationFailures      = 10
	InvitationFailureWindow = 10 * time.Minute
	GuestTypeReauth         = 12 * time.Hour
	// A snapshot may predate the grant of a share confirmed this recently.
	reconcileGrace = 10 * time.Second
	// The activation runs on whether or not the request is still there.
	activateTimeout = 10 * time.Second
	// The engine admits two attachments per person, so one grantee cannot use
	// up the terminal's limit.
	GuestConnectionsPerPerson = 2
)

// Two confirms at once would both send share.grant, and the second's refused
// activation would revoke what the first granted.
func (h *Hub) beginConfirm(id string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	if h.granting[id] {
		return false
	}
	h.granting[id] = true
	return true
}

func (h *Hub) endConfirm(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.granting, id)
}

type confirmHold struct {
	until     time.Time
	machineID string
}

func (h *Hub) hold(id, machineID string, until time.Time) {
	h.mu.Lock()
	defer h.mu.Unlock()
	h.confirming[id] = confirmHold{until: until, machineID: machineID}
}

func (h *Hub) release(id string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	delete(h.confirming, id)
}

func (h *Hub) held() map[string]bool {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	out := make(map[string]bool, len(h.confirming))
	for id, c := range h.confirming {
		if now.Before(c.until) {
			out[id] = true
		}
	}
	return out
}

func (h *Hub) endedHolds() map[string]confirmHold {
	now := time.Now()
	h.mu.Lock()
	defer h.mu.Unlock()
	var out map[string]confirmHold
	for id, c := range h.confirming {
		if now.Before(c.until) || h.granting[id] {
			continue
		}
		delete(h.confirming, id)
		if out == nil {
			out = map[string]confirmHold{}
		}
		out[id] = c
	}
	return out
}

// Without it the grant would stay until the engine's next snapshot.
func (h *Hub) revokeUnactivated(ctx context.Context) {
	for id, c := range h.endedHolds() {
		s, err := h.db.ShareByID(ctx, id)
		if err == nil && s.State == store.ShareActive {
			continue
		}
		if err != nil && !errors.Is(err, store.ErrNotFound) {
			if ctx.Err() == nil {
				slog.Error("cp: share sweep: an ended hold", "share", id, "err", err)
			}
			continue
		}
		h.revokeGrants(c.machineID, []string{id})
	}
}

func (h *Hub) sendGrantRevoke(a *engineSession, ids []string) bool {
	for len(ids) > 0 {
		n := min(len(ids), store.MaxIDsPerCall)
		if !a.p.send(&wire.PolicyRevoke{Envelope: env(), Epoch: a.epoch(), PermitIDs: []string{}, Grants: ids[:n]}) {
			return false
		}
		ids = ids[n:]
	}
	return true
}

// Offline is fine: revoke_pending grants are resent on attach and on every
// snapshot that still lists them.
func (h *Hub) revokeGrants(machineID string, ids []string) {
	if len(ids) == 0 {
		return
	}
	if a := h.engine(machineID); a != nil && a.sharing() {
		h.sendGrantRevoke(a, ids)
	}
}

// Runs before the session is routable. An engine below sharing apps' version
// must hold no app grant; revoking by the control plane's IDs tombstones a
// grant the engine holds without listing it.
func (h *Hub) sendPendingGrantRevocations(ctx context.Context, a *engineSession) {
	if !h.sharing() || !a.sharing() {
		return
	}
	ss, err := h.db.RevokePendingForMachine(ctx, a.machineID)
	if err != nil {
		slog.Error("cp: shares pending revocation", "machine", a.machineID, "err", err)
		return
	}
	ids := shareIDs(ss)
	if !a.appSharing() {
		active, err := h.db.ActiveSharesForMachine(ctx, a.machineID)
		if err != nil {
			slog.Error("cp: shares pending revocation", "machine", a.machineID, "err", err)
		}
		for _, s := range active {
			if s.ResourceKind == store.KindApp {
				ids = append(ids, s.ID)
			}
		}
	}
	h.sendGrantRevoke(a, ids)
}

func shareIDs(ss []store.Share) []string {
	out := make([]string, 0, len(ss))
	for _, s := range ss {
		out = append(out, s.ID)
	}
	return out
}

func (h *Hub) sharesEnded(ctx context.Context, ss []store.Share) {
	if len(ss) == 0 {
		return
	}
	ended := map[string]bool{}
	byMachine := map[string][]string{}
	h.heldMu.Lock()
	for _, s := range ss {
		delete(h.heldSeen, s.ID)
	}
	h.heldMu.Unlock()
	for _, s := range ss {
		ended[s.ID] = true
		if s.RevokePending {
			byMachine[s.MachineID] = append(byMachine[s.MachineID], s.ID)
		}
	}
	for m, ids := range byMachine {
		h.revokeGrants(m, ids)
	}
	h.mu.Lock()
	var cs []*conn
	for _, c := range h.conns {
		if c.shareID != "" && ended[c.shareID] {
			cs = append(cs, c)
		}
	}
	h.mu.Unlock()
	h.revokeConns(ctx, cs, "revoked")
	ids := make([]string, 0, len(ended))
	for id := range ended {
		ids = append(ids, id)
	}
	// The shares have ended, though the request that ended them may be gone.
	h.endTabs(h.db.EndTabsOfShares(context.WithoutCancel(ctx), ids, h.now()))
}

func (h *Hub) guestStillAllowed(ctx context.Context, c *conn, sess store.Session, now time.Time, a *engineSession) bool {
	if !h.sharing() {
		return false
	}
	s, err := h.db.ShareByID(ctx, c.shareID)
	if err != nil || s.State != store.ShareActive || s.NotAfter == nil || !now.Before(*s.NotAfter) ||
		s.GranteeUserID != c.holder.account() || s.OwnerUserID != c.ownerID || s.MachineID != c.machineID {
		return false
	}
	if age := now.Sub(sess.LastAuthAt); s.Role == protocol.RoleTerminalTypist && (age < 0 || age > GuestTypeReauth) {
		return false
	}
	o, err := h.db.UserByID(ctx, c.ownerID)
	if err != nil || !o.Active() {
		return false
	}
	if a != nil && !a.sharing() {
		return false
	}
	if s.ResourceKind == store.KindApp {
		if !h.appSharing() {
			return false
		}
		if a != nil && !a.appSharing() {
			return false
		}
	}
	return true
}

// fresh is false for a snapshot older than the stored view, which marks
// nothing lost.
func (h *Hub) reconcile(ctx context.Context, a *engineSession, snap *wire.InventorySnapshot, fresh bool) {
	if !h.sharing() || !a.sharing() {
		return
	}
	h.mu.Lock()
	if h.engines[a.machineID] == a {
		h.presence[a.machineID] = append([]wire.Attachment{}, snap.AttachedBy...)
	}
	h.mu.Unlock()
	active, err := h.db.ActiveSharesForMachine(ctx, a.machineID)
	if err != nil {
		slog.Error("cp: reconcile", "machine", a.machineID, "err", err)
		return
	}
	pending, err := h.db.RevokePendingForMachine(ctx, a.machineID)
	if err != nil {
		slog.Error("cp: reconcile", "machine", a.machineID, "err", err)
		return
	}
	holding := h.held()
	byID := map[string]store.Share{}
	for _, s := range active {
		byID[s.ID] = s
	}
	// An engine below sharing apps' version cannot admit app guests safely: every
	// app grant it reports is revoked.
	apps := a.appSharing()
	onEngine := map[string]bool{}
	var revoke []string
	for _, g := range snap.Grants {
		if !apps && appID(g.Resource) {
			revoke = append(revoke, g.ID)
			continue
		}
		s, ok := byID[g.ID]
		match := ok && g.Grantee.Kind == "user" && g.Grantee.Sub == s.GranteeUserID && g.Resource == s.ResourceID &&
			g.Role == string(s.Role)
		if match {
			onEngine[g.ID] = true
			if fresh && s.ResourceKind == store.KindApp {
				// Shown on the share, never acted on here: the engine refuses the guests itself.
				held := ""
				l := h.heldLock(s.ID)
				l.Lock()
				if g.Held == wire.HeldListenerChanged {
					held = store.HeldListenerChanged
					h.heldMu.Lock()
					h.heldSeen[s.ID]++
					h.heldMu.Unlock()
				}
				if held != s.Held || held != "" {
					// Written whenever held is reported: a repin's clear may have landed since s
					// was read.
					if _, err := h.db.SetShareHeld(ctx, a.machineID, s.ID, held); err != nil {
						slog.Error("cp: reconcile", "machine", a.machineID, "err", err)
					}
				}
				l.Unlock()
			}
			continue
		}
		if holding[g.ID] {
			onEngine[g.ID] = true
			continue
		}
		revoke = append(revoke, g.ID)
	}
	now := h.now()
	listedResources := map[string]bool{}
	for _, it := range snap.Resources {
		listedResources[it.Ref.ID] = true
	}
	// A degraded engine's empty inventory says nothing of what was deleted.
	var lost, resourceGone []string
	for _, s := range active {
		if !apps && s.ResourceKind == store.KindApp {
			lost = append(lost, s.ID)
			continue
		}
		if onEngine[s.ID] || holding[s.ID] || !fresh || (s.GrantedAt != nil && now.Sub(*s.GrantedAt) < reconcileGrace) {
			continue
		}
		if s.NotAfter != nil && !now.Before(*s.NotAfter) {
			continue
		}
		if s.ResourceKind == store.KindApp && !a.degraded && !listedResources[s.ResourceID] {
			resourceGone = append(resourceGone, s.ID)
			continue
		}
		lost = append(lost, s.ID)
	}
	listed := map[string]bool{}
	for _, g := range snap.Grants {
		listed[g.ID] = true
	}
	var gone []string
	for _, s := range pending {
		if !listed[s.ID] {
			gone = append(gone, s.ID)
		}
	}
	h.sendGrantRevoke(a, revoke)
	for len(gone) > 0 {
		n := min(len(gone), store.MaxIDsPerCall)
		if _, err := h.db.ClearRevokePending(ctx, a.machineID, gone[:n]); err != nil {
			slog.Error("cp: reconcile", "machine", a.machineID, "err", err)
		}
		gone = gone[n:]
	}
	h.endOnMachine(ctx, a.machineID, lost, store.EndLostOnMachine, now)
	h.endOnMachine(ctx, a.machineID, resourceGone, store.EndResourceGone, now)
	a.setReconciled()
}

func (h *Hub) endOnMachine(ctx context.Context, machineID string, ids []string, reason string, now time.Time) {
	for len(ids) > 0 {
		n := min(len(ids), store.MaxIDsPerCall)
		ended, err := h.db.EndActiveOnMachine(ctx, machineID, ids[:n], reason, now)
		if err != nil {
			slog.Error("cp: reconcile", "machine", machineID, "err", err)
		}
		h.sharesEnded(ctx, ended)
		ids = ids[n:]
	}
}

func (h *Hub) sweepShares(ctx context.Context) {
	now := h.now()
	var all []store.Share
	for _, f := range []func(context.Context, time.Time) ([]store.Share, error){
		h.db.Sweep, h.db.EndSharesOfDisabledOwners, h.db.RevokeSharesOfDisabledGrantees, h.db.EndSharesOfRemovedMachines,
	} {
		ss, err := f(ctx, now)
		if err != nil {
			if ctx.Err() == nil {
				slog.Error("cp: share sweep", "err", err)
			}
			continue
		}
		all = append(all, ss...)
	}
	h.sharesEnded(ctx, all)
	if _, err := h.db.ScrubInviteEmails(ctx, now); err != nil && ctx.Err() == nil {
		slog.Error("cp: share sweep", "err", err)
	}
	h.revokeUnactivated(ctx)
}

var (
	errOffline           = errors.New("live: the machine is offline")
	errEngineOutdated    = errors.New("live: the machine's engine does not speak sharing")
	errGrantTimeout      = errors.New("live: no result for share.grant")
	errActivateUnsettled = errors.New("live: the share could not be activated now")
	errConfirmInFlight   = errors.New("live: a confirm of the share is in flight")
)

type grantRefused struct{ code string }

// A machine with Lock on takes no share from the control plane, and nothing is wrong with what is
// shared.
const grantLocked = "locked"

func refusedGrant(res *wire.OperationResult) error {
	switch {
	case res.Lock != "":
		return &grantRefused{code: grantLocked}
	case res.Error != nil:
		return &grantRefused{code: res.Error.Code}
	}
	return &grantRefused{code: "internal"}
}

func (e *grantRefused) Error() string { return "live: share.grant refused: " + e.code }

// The share is read again under the in-flight mark: s may predate another
// confirm, and without the re-read a second share.grant would renew the grant
// past the recorded not_after.
func (h *Hub) grantShare(ctx context.Context, p auth.Principal, t authz.Target, s store.Share, grantee store.User,
	activeLimit int64, from store.From, on store.OnAccept) (store.Share, error) {
	if f := h.beforeConfirm.Load(); f != nil {
		(*f)(s.ID)
	}
	if !h.beginConfirm(s.ID) {
		return store.Share{}, errConfirmInFlight
	}
	defer h.endConfirm(s.ID)
	cur, err := h.db.ShareByID(ctx, s.ID)
	if err != nil {
		return store.Share{}, err
	}
	if cur.State != store.ShareAccepted || cur.Terms() != s.Terms() || !h.now().Before(cur.InviteExpiresAt) {
		return store.Share{}, store.ErrConflict
	}
	a := h.engine(s.MachineID)
	if a == nil {
		return store.Share{}, errOffline
	}
	if !a.sharing() || (s.ResourceKind == store.KindApp && !a.appSharing()) {
		return store.Share{}, errEngineOutdated
	}
	now := h.now()
	notAfter := now.Add(s.Lifetime).Truncate(time.Second)
	doc := grantDocument(s, grantee, notAfter, false)
	res, err := h.sendGrant(ctx, a, p, t, s, doc, func() {
		h.hold(s.ID, s.MachineID, time.Now().Add(h.t.ShareGrant+h.t.ConfirmHold))
	})
	if errors.Is(err, errOffline) {
		h.release(s.ID)
	}
	if err != nil {
		// On a timeout the hold stays: the grant may have landed, and a retry renews it.
		return store.Share{}, err
	}
	if res.State != "succeeded" {
		// Held for the owner's browser, which proves the share to the machine and confirms again: a
		// snapshot in between would otherwise have the grant taken for a stray and revoked.
		if res.Lock == "" {
			h.release(s.ID)
		}
		return store.Share{}, refusedGrant(res)
	}
	// Runs whether or not the request is still there, so a page closed now does
	// not leave a grant the control plane never recorded.
	rctx := ctx
	if f := h.beforeActivate.Load(); f != nil {
		rctx = (*f)(ctx, s.ID)
	}
	actx, cancel := context.WithTimeout(context.WithoutCancel(rctx), activateTimeout)
	defer cancel()
	act, err := h.db.ActivateOnAccept(actx, s.ID, s.OwnerUserID, s.Terms(), h.now(), notAfter, activeLimit, from, on)
	if err == nil {
		h.release(s.ID)
		return act, nil
	}
	if now, rerr := h.db.ShareByID(actx, s.ID); rerr == nil && now.State == store.ShareActive && now.Terms() == s.Terms() {
		h.release(s.ID)
		return now, nil
	}
	if errors.Is(err, store.ErrConflict) || errors.Is(err, store.ErrBadShare) || errors.Is(err, store.ErrNotFound) ||
		errors.Is(err, store.ErrLimitReached) {
		h.release(s.ID)
		h.revokeGrants(s.MachineID, []string{s.ID})
		return store.Share{}, err
	}
	// The share may yet be activated: the grant stays held for ConfirmHold for the
	// owner's retry; reconciliation revokes it once the hold ends.
	slog.Error("cp: confirm: activation failed after the engine granted", "share", s.ID, "err", err)
	h.hold(s.ID, s.MachineID, time.Now().Add(h.t.ConfirmHold))
	return store.Share{}, errActivateUnsettled
}

// Built from the stored share, never from anything a page sent.
func grantDocument(s store.Share, grantee store.User, notAfter time.Time, repin bool) *wire.ShareGrant {
	// The engine runs it no later than this, on its own clock, however long it was held on the way.
	doc := &wire.ShareGrant{Key: ulidNow(), NotAfter: uint64(time.Now().Add(time.Minute).UnixMilli()), Target: wire.Ref{Kind: s.ResourceKind, ID: s.ResourceID},
		Args: wire.ShareGrantArgs{GrantID: s.ID, Grantee: wire.ShareGrantee{Kind: "user", Sub: grantee.ID},
			Role: string(s.Role), NotAfter: notAfter.UnixMilli(), Repin: repin}}
	if s.ResourceKind == store.KindTerminal {
		doc.Args.Display = wire.SanitizeText(grantee.Name(), 128)
	}
	return doc
}

// The last guard of the version gate, behind grantShare's and repinShare's checks.
// An engine below the sealed version knows no end on a document, and refuses one that has it.
func encodeGrant(proto int, doc *wire.ShareGrant) ([]byte, error) {
	if proto < wire.VersionSealed {
		d := *doc
		d.NotAfter = 0
		doc = &d
	}
	return wire.EncodeOperationAt(proto, doc)
}

func (h *Hub) sendGrant(ctx context.Context, a *engineSession, p auth.Principal, t authz.Target, s store.Share,
	doc *wire.ShareGrant, before func()) (*wire.OperationResult, error) {
	raw, err := encodeGrant(a.proto, doc)
	if err != nil {
		return nil, err
	}
	issued, err := h.signer.IssueOperation(ctx, p, t, signing.OperationRequest{Resource: s.ResourceID,
		Action: protocol.ActShareGrant, OpKey: doc.Key, Request: raw}, h.now())
	if err != nil {
		return nil, err
	}
	if before != nil {
		before()
	}
	requestID := ulidNow()
	o := &op{requestID: requestID, machineID: s.MachineID, key: doc.Key, jti: issued.PermitID, sid: p.Session.SID,
		wait: make(chan *wire.OperationResult, 1)}
	h.addOp(o)
	if !a.p.send(&wire.OperationRequestMsg{Envelope: wire.Envelope{ID: requestID},
		Request: protocol.EncodeBase64URL(raw), Permit: issued.Permit}) {
		h.dropOp(o)
		return nil, errOffline
	}
	timer := time.NewTimer(h.t.ShareGrant)
	defer timer.Stop()
	select {
	case res := <-o.wait:
		return res, nil
	case <-timer.C:
		h.dropOp(o)
		h.revokePermits(s.MachineID, []string{issued.PermitID})
		return nil, errGrantTimeout
	case <-ctx.Done():
		h.dropOp(o)
		h.revokePermits(s.MachineID, []string{issued.PermitID})
		return nil, ctx.Err()
	}
}

var (
	errNotHeld = errors.New("live: the share is not a held app share")
)

func (h *Hub) repinShare(ctx context.Context, p auth.Principal, t authz.Target, s store.Share, from store.From) (store.Share, error) {
	if !h.beginConfirm(s.ID) {
		return store.Share{}, errConfirmInFlight
	}
	defer h.endConfirm(s.ID)
	cur, err := h.db.ShareByID(ctx, s.ID)
	if err != nil {
		return store.Share{}, err
	}
	now := h.now()
	if cur.OwnerUserID != p.User.ID || cur.ResourceKind != store.KindApp || cur.State != store.ShareActive ||
		cur.Held == "" || cur.NotAfter == nil || !now.Before(*cur.NotAfter) {
		return store.Share{}, errNotHeld
	}
	grantee, err := h.db.UserByID(ctx, cur.GranteeUserID)
	if err != nil || !grantee.Active() {
		return store.Share{}, errNotHeld
	}
	a := h.engine(cur.MachineID)
	if a == nil {
		return store.Share{}, errOffline
	}
	if !a.appSharing() {
		return store.Share{}, errEngineOutdated
	}
	h.heldMu.Lock()
	seen := h.heldSeen[cur.ID]
	h.heldMu.Unlock()
	res, err := h.sendGrant(ctx, a, p, t, cur, grantDocument(cur, grantee, *cur.NotAfter, true), nil)
	if err != nil {
		return store.Share{}, err
	}
	if res.State != "succeeded" {
		return store.Share{}, refusedGrant(res)
	}
	// held is cleared unless a snapshot reported it held since the repin was
	// sent (fail closed: the guests stay refused).
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), activateTimeout)
	defer cancel()
	// The share's held lock, not the hub's, across the write: no snapshot of this
	// share is recorded between the check and the clear.
	l := h.heldLock(cur.ID)
	l.Lock()
	defer l.Unlock()
	h.heldMu.Lock()
	clearHeld := h.heldSeen[cur.ID] == seen
	if clearHeld {
		delete(h.heldSeen, cur.ID)
	}
	h.heldMu.Unlock()
	return h.db.Repinned(rctx, cur.ID, p.User.ID, h.now(), from, clearHeld)
}

func (h *Hub) heldLock(id string) *sync.Mutex {
	f := fnv.New32a()
	_, _ = f.Write([]byte(id))
	return &h.heldLocks[f.Sum32()%uint32(len(h.heldLocks))]
}

// A connection created and never opened stops counting after GuestOpenGrace,
// so a grantee cannot fill the limit with idle connections; open checks again
// among the opened ones.
func (h *Hub) guestConnections(machineID, resource, user string, wall time.Time) (all, own int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.conns {
		if c.shareID != "" && c.machineID == machineID && c.resource == resource && !c.holder.orphaned() &&
			(c.holder.opened() || wall.Sub(c.created) < h.t.GuestOpenGrace) {
			all++
			if c.holder.account() == user {
				own++
			}
		}
	}
	return all, own
}

// h.mu is held.
func (h *Hub) guestOpenRefused(c *conn) bool {
	if c.shareID == "" {
		return false
	}
	var n, own int64
	for _, o := range h.conns {
		if o != c && o.shareID != "" && o.holder.opened() && !o.holder.orphaned() && o.machineID == c.machineID && o.resource == c.resource {
			n++
			if o.holder.account() == c.holder.account() {
				own++
			}
		}
	}
	return own >= GuestConnectionsPerPerson || over(c.guestLimit, n)
}
