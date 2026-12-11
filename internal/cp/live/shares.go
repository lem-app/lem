// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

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

// Sharing between Lem users, the control plane's live half (ADR-0010 §6):
// the share.grant the owner's confirmation sends (or, for an invitation
// addressed to an email, its acceptance, §18), the revocations that
// take access back (policy.revoke grants), reconciliation with the
// engine's own list on every inventory snapshot, the leases of guest
// connections, and the sweep that ends what expired or lost its owner,
// grantee or machine. The engine's list is the authority: the control
// plane can take access away on its own, never give it.

const (
	// InvitationFailures failed invitation attempts per user in
	// InvitationFailureWindow, and the next is refused even with the right
	// link (ADR-0011 §10.1, S-09).
	InvitationFailures      = 10
	InvitationFailureWindow = 10 * time.Minute
	// GuestTypeReauth: a grantee connects to a "Can type" terminal only
	// with a session that signed in or stepped up this recently (ADR-0010
	// §6.6, S-11).
	GuestTypeReauth = 12 * time.Hour
	// reconcileGrace: a share confirmed this recently is not marked lost
	// when a snapshot lacks it, since the snapshot may predate its grant.
	reconcileGrace = 10 * time.Second
	// activateTimeout bounds a confirm's activation and its re-read once
	// the engine granted, which run on whether or not the request is still
	// there (context.WithoutCancel).
	activateTimeout = 10 * time.Second
	// GuestConnectionsPerPerson is how many guest connections one grantee
	// may hold to one terminal, as the engine admits two attachments per
	// person: so that one grantee cannot use up the terminal's limit.
	GuestConnectionsPerPerson = 2
)

// beginConfirm marks a confirm of the share in flight, false if one is
// already: two confirms at once would both send share.grant, and the
// second's activation, refused, would revoke what the first granted.
// endConfirm ends it. A confirm that timed out has ended (the owner's
// retry may begin), though its hold on the grant stays.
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

// confirmHold is one share's hold: until when, and the machine whose
// engine may hold its grant.
type confirmHold struct {
	until     time.Time
	machineID string
}

// hold protects a share's grant on machineID from reconciliation until
// until.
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

// held is the set of shares held now.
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

// endedHolds forgets the holds past their time and returns them by share
// ID, but for a share a confirm is in flight for again (it holds anew).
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

// revokeUnactivated revokes, at once, the engine grant of each share
// whose hold ended and that is not active: a confirm whose result never
// came, or whose activation failed, and that no retry settled. Without
// it the grant would stay until the engine's next snapshot. A share
// active by then keeps its grant; one the database cannot be read for
// now is left to reconciliation; an engine offline gets the revocation
// from reconciliation when it is back.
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

// sendGrantRevoke sends policy.revoke{grants} on a, at most
// store.MaxIDsPerCall at a time; false if a is closing.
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

// revokeGrants tells the machine's engine to delete grants, if it is
// online at sharing's version. Otherwise nothing is lost: the shares are
// revoke_pending in the database, sent on the next attach and again on
// every snapshot that still lists them (reconcile).
func (h *Hub) revokeGrants(machineID string, ids []string) {
	if len(ids) == 0 {
		return
	}
	if a := h.engine(machineID); a != nil && a.sharing() {
		h.sendGrantRevoke(a, ids)
	}
}

// sendPendingGrantRevocations sends a's machine's revoke_pending grants on
// a before it is routable (authenticate, ahead of attach). On a session
// below sharing apps' version it revokes too every active app share's
// grant of the machine (ADR-0013 §3 F1): such an engine must hold none, and
// they go before anything is routed or extended, not at the first
// snapshot's reconciliation, which ends those shares; and by the control
// plane's IDs, so that a grant the engine holds without listing it is
// tombstoned too.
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

// sharesEnded acts on shares that just stopped admitting anyone: the
// grants still pending revocation are revoked on their engines, and every
// guest connection under them is closed (its permit revoked, its browser
// told).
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
	// Their tab sessions end, share_ended (ADR-0014 §5.3).
	ids := make([]string, 0, len(ended))
	for id := range ended {
		ids = append(ids, id)
	}
	h.endTabs(h.db.EndTabsOfShares(ctx, ids, h.now()))
}

// guestStillAllowed is a guest connection's half of stillAllowed: the
// share active and unexpired for this grantee, owner and machine, the
// owner active, sharing on, a (the engine session the caller acts on, when
// there is one) at sharing's version, for "Can type" the grantee's session authenticated within
// GuestTypeReauth, as at mint (S-11), and for an app the deployment's app
// sharing and a at sharing apps' version.
func (h *Hub) guestStillAllowed(ctx context.Context, c *conn, sess store.Session, now time.Time, a *engineSession) bool {
	if !h.sharing() {
		return false
	}
	s, err := h.db.ShareByID(ctx, c.shareID)
	if err != nil || s.State != store.ShareActive || s.NotAfter == nil || !now.Before(*s.NotAfter) ||
		s.GranteeUserID != c.userID || s.OwnerUserID != c.ownerID || s.MachineID != c.machineID {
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
		// An app guest, as at mint: the deployment shares apps, and the
		// engine (when connected) is at sharing apps' version (ADR-0013
		// §7.1, §10.1).
		if !h.appSharing() {
			return false
		}
		if a != nil && !a.appSharing() {
			return false
		}
	}
	return true
}

// reconcile compares a version-2 engine's grants with the control plane's
// shares on every snapshot (ADR-0010 §6.4): every grant the engine holds
// that is not active here is revoked (a revocation made while the machine
// was away, a restored database, a grant the control plane never
// recorded); a share active here that the engine does not hold ended on
// the machine (lost_on_machine: a replaced machine, lost state, a
// restored database), unless it was granted within reconcileGrace or is
// being confirmed now; and a share pending revocation that the engine no
// longer lists is done. Only then are guest connections routed to the
// machine. fresh is false for a snapshot older than the stored view,
// which marks nothing lost.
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
	// An engine below sharing apps' version holds no app grant the control
	// plane gave (it sends none there), and could admit none of its guests
	// with the controls an app needs (ADR-0013 §3 F1, §10.1): every app
	// grant it reports is revoked, whatever the control plane holds, and
	// every active app share of the machine ends lost_on_machine.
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
				// The engine's word on the program pin (ADR-0013 §5.2):
				// shown on the share, never acted on here (the engine
				// refuses the guests itself).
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
					// Written whenever held is reported: a repin's clear
					// may have landed since s was read (repinShare).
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
	// lost end lost_on_machine; resourceGone, resource_gone: an app the
	// engine lists no more (deleted: its grant went with it, ADR-0013
	// §5.1). A terminal's share ends lost_on_machine as before, and so does
	// any share of a degraded engine's (state lost, or newer than it
	// reads): its empty inventory says nothing of what was deleted.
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
			// Past its not_after the engine drops the grant itself: the
			// share expired, and the sweep ends it so.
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

// endOnMachine ends the machine's active shares ids for reason
// (store.EndActiveOnMachine), at most store.MaxIDsPerCall at a time, and
// acts on those it ended.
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

// sweepShares ends what is due (ADR-0010 §6.5, §8.4): invitations and
// shares past their expiry, the shares of owners and grantees the
// operator disabled, those of removed machines; and forgets invitation
// addresses past their retention.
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

// The confirm step's refusals (grantShare).
var (
	errOffline        = errors.New("live: the machine is offline")
	errEngineOutdated = errors.New("live: the machine's engine does not speak sharing")
	errGrantTimeout   = errors.New("live: no result for share.grant")
	// errActivateUnsettled: the engine granted, and recording it failed
	// for a reason that is no refusal (unavailable; a retry settles it).
	errActivateUnsettled = errors.New("live: the share could not be activated now")
	// errConfirmInFlight: another confirm of the share has not finished.
	errConfirmInFlight = errors.New("live: a confirm of the share is in flight")
)

// grantRefused is the engine's refusal of share.grant, with its error code.
type grantRefused struct{ code string }

func (e *grantRefused) Error() string { return "live: share.grant refused: " + e.code }

// grantShare is the owner's confirmation (ADR-0010 §5.2, §6.2), reached
// only through activate: from the owner's confirm, or from an email
// invitation's acceptance under the owner's session that made it
// (giveOnAccept, §18). It mints
// an owner operation permit for share.grant over a document built here
// from the share (never from anything a page sent), sends it to the
// machine's engine at version 2, waits for the result, and only on
// success marks the share active, with the not_after the engine was sent,
// provided its terms are still those of s and the owner holds fewer than
// activeLimit active shares (store.Activate counts them in its own
// transaction; ErrLimitReached), and, given on acceptance (on), that the
// grantee is the one active holder of the invited address. t is the
// owner's MachineOperate decision for the share's machine. One confirm
// per share at a time (errConfirmInFlight). The share is held from
// reconciliation meanwhile. A refusal by the store after the engine
// granted revokes the grant at once, unless the share, read again, is
// active on the same terms (then the engine's grant is the share's).
//
// s was read before the confirm was marked in flight, so another confirm
// may have run to its end since: the share is read again under the mark,
// and one no longer accepted on the same terms is conflict before
// anything is minted or sent. Without it the later confirm sent a second
// share.grant (renewing the grant to its own not_after, past the one
// recorded) and answered 200.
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
		// An app is granted only to an engine at sharing apps' version
		// (ADR-0013 §3 F1): the share stays accepted.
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
		// On a timeout or the request's end the hold stays: the grant may
		// have landed, and a retry renews it.
		return store.Share{}, err
	}
	if res.State != "succeeded" {
		h.release(s.ID)
		code := "internal"
		if res.Error != nil {
			code = res.Error.Code
		}
		return store.Share{}, &grantRefused{code: code}
	}
	// The engine granted: what is left runs whether or not the request is
	// still there, so that a page closed now does not leave a grant the
	// control plane never recorded.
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
		return now, nil // activated by another confirm: the grant is the share's
	}
	if errors.Is(err, store.ErrConflict) || errors.Is(err, store.ErrBadShare) || errors.Is(err, store.ErrNotFound) ||
		errors.Is(err, store.ErrLimitReached) {
		// A real refusal: the engine holds a grant the control plane
		// does not, and never will.
		h.release(s.ID)
		h.revokeGrants(s.MachineID, []string{s.ID})
		return store.Share{}, err
	}
	// A context or database error: the share may yet be activated. The
	// grant stays, held from reconciliation for ConfirmHold, so that the
	// owner's retry (a renewal on the engine) activates it; if none comes,
	// reconciliation revokes it once the hold ends.
	slog.Error("cp: confirm: activation failed after the engine granted", "share", s.ID, "err", err)
	h.hold(s.ID, s.MachineID, time.Now().Add(h.t.ConfirmHold))
	return store.Share{}, errActivateUnsettled
}

// grantDocument is the share.grant the control plane builds from s, which
// it holds (never from anything a page sent): s's grant ID, resource and
// role, grantee to notAfter. display, the grantee's name for the notice in
// a terminal, goes on a terminal's grant only: nothing is drawn inside an
// app. repin is the owner's Continue sharing of an app share (ADR-0013
// §5.2), with the values the engine holds already.
func grantDocument(s store.Share, grantee store.User, notAfter time.Time, repin bool) *wire.ShareGrant {
	doc := &wire.ShareGrant{Key: ulidNow(), Target: wire.Ref{Kind: s.ResourceKind, ID: s.ResourceID},
		Args: wire.ShareGrantArgs{GrantID: s.ID, Grantee: wire.ShareGrantee{Kind: "user", Sub: grantee.ID},
			Role: string(s.Role), NotAfter: notAfter.UnixMilli(), Repin: repin}}
	if s.ResourceKind == store.KindTerminal {
		doc.Args.Display = wire.SanitizeText(grantee.Name(), 128)
	}
	return doc
}

// encodeGrant is the share.grant doc's bytes for a session at proto, or an
// error when that version does not define it: an app's grant, or its
// repin, below sharing apps' version (ADR-0013 §3 F1), and any grant below
// sharing's. The last guard of the version gate, behind grantShare's and
// repinShare's own checks of the session.
func encodeGrant(proto int, doc *wire.ShareGrant) ([]byte, error) {
	return wire.EncodeOperationAt(proto, doc)
}

// sendGrant mints an owner operation permit for the share.grant doc (on
// s's resource, under p and its MachineOperate decision t), sends it on a,
// and waits up to Timing.ShareGrant for the engine's final result. The
// document is encoded at a's control version (wire.EncodeOperationAt):
// one that version does not define, an app's grant or repin below sharing
// apps' version (ADR-0013 §3 F1), is refused here and never sent. before,
// if set, runs once the permit is minted, before anything is sent. A send
// that fails is errOffline; no result in time is errGrantTimeout, and the
// request's end its error, both with the permit revoked.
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

// Repin's refusals besides the confirm's.
var (
	// errNotHeld: the share is not an active, unexpired app share that is
	// held, so there is nothing to continue (conflict).
	errNotHeld = errors.New("live: the share is not a held app share")
)

// repinShare is the owner's Continue sharing of a held app share
// (ADR-0013 §5.2; share.repin.request): share.grant with repin, built from
// the share the control plane holds (its grant ID, grantee, resource,
// role and not_after, so it never renews or shortens it), to the
// machine's engine at sharing apps' version only; on success held is
// cleared at once and share.updated recorded. It runs as a confirm does:
// one confirm or repin per share at a time (errConfirmInFlight), and the
// share read again under that mark. A repin adds no grant, so nothing is
// held from reconciliation. t is p's MachineOperate decision for the
// share's machine.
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
		code := "internal"
		if res.Error != nil {
			code = res.Error.Code
		}
		return store.Share{}, &grantRefused{code: code}
	}
	// The engine pinned: recorded whether or not the request is still
	// there. held is cleared unless a snapshot reported it held since the
	// repin was sent: the engine may have held it again after applying the
	// repin, and its word stands until its next snapshot (fail closed: the
	// guests stay refused, and the owner may continue sharing again).
	rctx, cancel := context.WithTimeout(context.WithoutCancel(ctx), activateTimeout)
	defer cancel()
	// The share's held lock, not the hub's, across the write: no snapshot
	// of this share is recorded between the check and the clear.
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

// heldLock is the lock that orders share id's record of held by
// reconciliation with a repin's clear of it (Hub.heldLocks).
func (h *Hub) heldLock(id string) *sync.Mutex {
	f := fnv.New32a()
	_, _ = f.Write([]byte(id))
	return &h.heldLocks[f.Sum32()%uint32(len(h.heldLocks))]
}

// guestConnections counts the guest connections to one resource that
// hold a place under the owner's GuestConnections limit at wall (all),
// and those of them that are user's (own, under
// GuestConnectionsPerPerson): those opened (connection.open), and those
// created within GuestOpenGrace that may still be. A connection created
// and never opened stops counting after the grace, so that a grantee
// cannot fill the terminal's limit with connections that do nothing; open
// checks both limits again among the opened ones (guestOpenRefused), so
// that connections created after the grace cannot all be opened past
// them. An orphan (its socket gone, ADR-0017) holds no place, as before
// orphans were kept: its page reconnects in its stead, or takes it back.
func (h *Hub) guestConnections(machineID, resource, user string, wall time.Time) (all, own int64) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.conns {
		if c.shareID != "" && c.machineID == machineID && c.resource == resource && !c.orphan &&
			(c.browser != nil || wall.Sub(c.created) < h.t.GuestOpenGrace) {
			all++
			if c.userID == user {
				own++
			}
		}
	}
	return all, own
}

// guestOpenRefused reports whether opening c would pass its owner's
// GuestConnections limit among the opened guest connections to its
// resource. h.mu is held.
func (h *Hub) guestOpenRefused(c *conn) bool {
	if c.shareID == "" {
		return false
	}
	var n, own int64
	for _, o := range h.conns {
		if o != c && o.shareID != "" && o.browser != nil && !o.orphan && o.machineID == c.machineID && o.resource == c.resource {
			n++
			if o.userID == c.userID {
				own++
			}
		}
	}
	return own >= GuestConnectionsPerPerson || over(c.guestLimit, n)
}
