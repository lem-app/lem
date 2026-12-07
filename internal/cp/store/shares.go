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

package store

import (
	"context"
	"crypto/subtle"
	"database/sql"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/protocol"
)

// Shares (ADR-0010 §5.2, phase 1, migration 14): one terminal shared with
// one Lem user; from migration 16 also one app (ADR-0013, role app.user).
// A share starts as an invitation (invited), is bound to the signed-in
// user who accepts it (accepted), and is access only once the
// owner confirms that user and the engine acknowledges share.grant
// (active). Every other state is final, and every end is final: sharing
// again is a new invitation.
//
//	invited ──Accept──► accepted ──Activate──► active ──► revoked | left | expired | ended
//	   │                   │
//	   ├─DeclineInvitation─► declined ◄─DeclineAcceptance, Leave─┤
//	   ├─Cancel, Revoke────► cancelled ◄─Cancel, Revoke──────────┘
//	   ├─Sweep (7 days)────► invite_expired ◄─Sweep──────────────┘
//	   └─End───────────────► ended ◄─End─────────────────────────┘
//
// Every transition is a compare-and-set on the state it starts from, and
// writes its audit event (ADR-0010 §8.5) in the same transaction. Two
// errors tell its refusals apart for the caller:
//
//   - ErrNotFound: no such share, or one the actor is not a party to
//     (another owner's, another grantee's, an invitation the actor holds
//     no proof for). The caller answers it as the uniform not_found.
//   - ErrConflict: the share exists and the actor may act on it, but it is
//     not in a state the transition starts from (already accepted,
//     cancelled, an invitation past its expiry that Sweep has not reached
//     yet, ...).
//
// The engine's own grant list is the authority (ADR-0010 §6.1). The CP
// never grants from this table alone: Activate records what the engine
// acknowledged, and when an active share ends here its grant is marked
// revoke_pending until the engine's inventory no longer lists it, so that
// the hub sends policy.revoke until it does (RevokePendingForMachine,
// ClearRevokePending).

// ShareState is a share's place in its lifecycle.
type ShareState string

// The states. invited and accepted are pending; active is granted on the
// machine; the rest are final.
const (
	ShareInvited       ShareState = "invited"
	ShareAccepted      ShareState = "accepted"
	ShareActive        ShareState = "active"
	ShareDeclined      ShareState = "declined"
	ShareCancelled     ShareState = "cancelled"
	ShareInviteExpired ShareState = "invite_expired"
	ShareRevoked       ShareState = "revoked"
	ShareLeft          ShareState = "left"
	ShareExpired       ShareState = "expired"
	ShareEnded         ShareState = "ended"
)

// Pending reports invited or accepted: an invitation not yet access.
func (s ShareState) Pending() bool { return s == ShareInvited || s == ShareAccepted }

// Final reports a state no transition leaves.
func (s ShareState) Final() bool { return !s.Pending() && s != ShareActive }

// The reasons a share is ended (state ended), as its end_reason.
const (
	EndResourceGone    = "resource_gone"    // the terminal exited or was stopped, the app was deleted
	EndMachineRemoved  = "machine_removed"  // the machine was removed for good
	EndLostOnMachine   = "lost_on_machine"  // the engine does not hold a grant the CP holds active (reconciliation)
	EndOwnerDisabled   = "owner_disabled"   // the owner's account was disabled
	EndGranteeDisabled = "grantee_disabled" // the grantee's account was disabled
	EndSharingOff      = "sharing_off"      // the operator turned sharing off
)

var endReasons = map[string]bool{
	EndResourceGone: true, EndMachineRemoved: true, EndLostOnMachine: true,
	EndOwnerDisabled: true, EndGranteeDisabled: true, EndSharingOff: true,
}

// Share limits and retention that are fixed rules, not plan limits
// (ADR-0010 §8.2, §9; ADR-0011 §10.1).
const (
	// InvitationLifetime is how long an invitation lives, invited or
	// accepted: the owner confirms within it or it expires.
	InvitationLifetime = 7 * 24 * time.Hour
	// InviteEmailRetention is how long after a share ended its invitation
	// address is kept (ScrubInviteEmails).
	InviteEmailRetention = 30 * 24 * time.Hour
	// SharedEndedShown is how long a grantee's ended shares stay in
	// ListGranteeShares.
	SharedEndedShown = 14 * 24 * time.Hour
	// MaxInvitationsShown is how many invitations addressed to a user's
	// email ListGranteeShares returns: the newest; older ones are dropped.
	MaxInvitationsShown = 20
	// MaxInvitationsPerOwner is how many of those may come from one owner.
	MaxInvitationsPerOwner = 3
	// PersonShownAfterEnd is how long after a share ended its owner still
	// sees who the grantee was (name, provider); after it, only the ID.
	PersonShownAfterEnd = 30 * 24 * time.Hour
	// MaxSharesListed bounds ListOwnerShares and a grantee's own shares in
	// ListGranteeShares: the newest.
	MaxSharesListed = 500
	// Unlimited is the limit value that does not limit (as
	// entitlements.Unlimited).
	Unlimited int64 = -1
)

// ShareMaxLifetime is each role's longest grant (ADR-0010 §8.2, ADR-0013
// §4): Can type 30 days, Can view and Can use 90. The engine enforces the
// same maxima.
var ShareMaxLifetime = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: protocol.MaxShareLifetime,
	protocol.RoleTerminalTypist: 30 * 24 * time.Hour,
	protocol.RoleAppUser:        protocol.MaxShareLifetime,
}

// DefaultShareLifetime is each role's default grant (ADR-0010 §8.2, ADR-0013
// §4): Can type 24 hours, Can view and Can use 7 days.
var DefaultShareLifetime = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: 7 * 24 * time.Hour,
	protocol.RoleTerminalTypist: 24 * time.Hour,
	protocol.RoleAppUser:        7 * 24 * time.Hour,
}

// The resource kinds a share names (ADR-0013 §10.3).
const (
	KindTerminal = "terminal"
	KindApp      = "app"
)

// shareKind is a kind's ID grammar and the roles it takes: the role goes
// with the kind, as the table's CHECK pairs them.
type shareKind struct {
	id    *regexp.Regexp
	roles map[protocol.Role]bool
}

var shareKinds = map[string]shareKind{
	KindTerminal: {terminalIDRE, map[protocol.Role]bool{protocol.RoleTerminalViewer: true, protocol.RoleTerminalTypist: true}},
	KindApp:      {appIDRE, map[protocol.Role]bool{protocol.RoleAppUser: true}},
}

// HeldListenerChanged is an active app share's Held while its engine
// reports that another program serves the app's port (ADR-0013 §5.2; the
// wire's held).
const HeldListenerChanged = "listener_changed"

// Share refusals besides ErrNotFound and ErrConflict.
var (
	// ErrBadShare is a share or a transition's input outside the rules.
	ErrBadShare = errors.New("store: not a valid share")
	// ErrInvitationMismatch is an acceptance by someone the invitation is
	// not for: bound to another address, or the user is its owner
	// (invitation_mismatch, 403).
	ErrInvitationMismatch = errors.New("store: the invitation is for someone else")
	// ErrLimitReached is an invitation past one of the owner's limits
	// (limit_reached, 429).
	ErrLimitReached = errors.New("store: limit reached")
)

// The limits a LimitError names: the entitlements' keys (ADR-0011
// §10.1; internal/cp/entitlements.Keys), as limit_reached names them.
const (
	LimitInvitationsPerDay  = "invitations_per_day"
	LimitInvitationsPending = "invitations_pending"
	LimitPeoplePerResource  = "people_per_resource"
)

// LimitActiveShares is the owner's active shares, counted by Activate.
const LimitActiveShares = "shares"

// LimitError is ErrLimitReached naming the limit (errors.Is sees
// ErrLimitReached through it).
type LimitError struct{ Limit string }

func (e *LimitError) Error() string        { return "store: limit reached: " + e.Limit }
func (e *LimitError) Is(target error) bool { return target == ErrLimitReached }

// Share is one share as the CP holds it.
type Share struct {
	ID           string // shr_ and a ULID
	OwnerUserID  string
	TenantID     string // the machine's tenant (the owner's personal one)
	MachineID    string
	ResourceID   string // trm_… or app_…
	ResourceKind string // KindTerminal or KindApp
	Role         protocol.Role
	State        ShareState
	// Lifetime is how long the grant lives once confirmed (whole seconds).
	Lifetime time.Duration
	// InviteEmail is the lower-cased address the invitation is bound to;
	// "" for a link-only invitation, and once scrubbed (ScrubInviteEmails).
	InviteEmail string
	// InviteSID is, for an email-bound invitation, the owner's session it
	// was made in (signed in again just before): its acceptance is given
	// under that session while it is live (ADR-0010 §18). "" for a
	// link-only invitation, once the share left accepted (it is read only
	// right after the acceptance), and once scrubbed with the address.
	InviteSID string
	// OwnerNoticeAt is when the share was given on its acceptance, while
	// the owner has not dismissed the notice of it (ADR-0010 §18); nil for
	// a share the owner confirmed, and once dismissed.
	OwnerNoticeAt *time.Time
	// GranteeUserID is the user who accepted (or declined) it; "" before.
	GranteeUserID   string
	CreatedAt       time.Time
	InviteExpiresAt time.Time
	AcceptedAt      *time.Time
	GrantedAt       *time.Time
	NotAfter        *time.Time // CP time; set once active
	EndedAt         *time.Time // set in every final state
	EndReason       string     // set in state ended only
	// RevokePending: the share ended while the engine held its grant, and
	// the engine has not yet reported it gone.
	RevokePending bool
	// Held is HeldListenerChanged while the share is an active app share
	// whose engine reports its grant held (ADR-0013 §5.2); "" otherwise.
	// Every change of state clears it.
	Held string
}

// From is where a request that changes a share came from, for its audit
// event: the client's address and the session. Both are optional.
type From struct {
	ClientIP   string
	SessionSID string
}

// InvitationLimits are the owner's limits CreateInvitation applies in its
// own transaction (ADR-0011 §10.1), as entitlements.For reads them:
// Unlimited (-1) does not limit, and 0 refuses every invitation.
type InvitationLimits struct {
	PerDay            int64 // invitations created in the last 24 hours
	Pending           int64 // invited and accepted
	PeoplePerResource int64 // people invited to or holding the resource
}

// NoInvitationLimits limits nothing (self-hosted, no plans block).
var NoInvitationLimits = InvitationLimits{PerDay: Unlimited, Pending: Unlimited, PeoplePerResource: Unlimited}

// reached reports whether n already uses up limit.
func reached(limit, n int64) bool { return limit != Unlimited && n >= limit }

var (
	terminalIDRE = regexp.MustCompile(`^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	appIDRE      = regexp.MustCompile(`^app_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
)

const shareCols = `id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
	coalesce(invite_email, ''), coalesce(grantee_user_id, ''), created_at, invite_expires_at, accepted_at, granted_at,
	not_after, ended_at, coalesce(end_reason, ''), revoke_pending, coalesce(invite_sid, ''), owner_notice_at,
	coalesce(held, '')`

func scanShare(row rowScanner) (Share, error) {
	var s Share
	var role, state string
	var lifetime, created, expires int64
	var accepted, granted, notAfter, ended, notice sql.NullInt64
	err := row.Scan(&s.ID, &s.OwnerUserID, &s.TenantID, &s.MachineID, &s.ResourceID, &s.ResourceKind, &role, &state,
		&lifetime, &s.InviteEmail, &s.GranteeUserID, &created, &expires, &accepted, &granted, &notAfter, &ended,
		&s.EndReason, &s.RevokePending, &s.InviteSID, &notice, &s.Held)
	if errors.Is(err, sql.ErrNoRows) {
		return Share{}, ErrNotFound
	}
	if err != nil {
		return Share{}, err
	}
	s.Role, s.State = protocol.Role(role), ShareState(state)
	s.Lifetime = time.Duration(lifetime) * time.Second
	s.CreatedAt, s.InviteExpiresAt = fromUnix(created), fromUnix(expires)
	s.AcceptedAt, s.GrantedAt, s.NotAfter, s.EndedAt = nullUnix(accepted), nullUnix(granted), nullUnix(notAfter), nullUnix(ended)
	s.OwnerNoticeAt = nullUnix(notice)
	return s, nil
}

type rowsQueryer interface {
	QueryContext(ctx context.Context, query string, args ...any) (*sql.Rows, error)
}

func queryShares(ctx context.Context, q rowsQueryer, query string, args ...any) ([]Share, error) {
	rows, err := q.QueryContext(ctx, query, args...)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []Share
	for rows.Next() {
		s, err := scanShare(rows)
		if err != nil {
			return nil, err
		}
		out = append(out, s)
	}
	return out, rows.Err()
}

func shareByID(ctx context.Context, q queryer, id string) (Share, error) {
	return scanShare(q.QueryRowContext(ctx, `SELECT `+shareCols+` FROM shares WHERE id = ?`, id))
}

// ShareByID returns the share with this ID, in any state. It checks no
// party: the caller decides who may see it.
func (d *DB) ShareByID(ctx context.Context, id string) (Share, error) {
	return shareByID(ctx, d.db, id)
}

// ShareByTokenHash returns the invitation whose link token hashes to
// tokenHash, only while it is invited and unexpired at now: a spent link
// (accepted, declined, cancelled, expired, ended) resolves nothing,
// ErrNotFound as for a token that never existed.
func (d *DB) ShareByTokenHash(ctx context.Context, tokenHash []byte, now time.Time) (Share, error) {
	if len(tokenHash) != 32 {
		return Share{}, ErrNotFound
	}
	return scanShare(d.db.QueryRowContext(ctx, `SELECT `+shareCols+` FROM shares
		WHERE token_hash = ? AND state = 'invited' AND invite_expires_at > ?`, tokenHash, unix(now)))
}

// NormalizeEmail is how an invitation address is stored and compared:
// lower-cased (Unicode simple lower case, no provider-specific folding,
// ADR-0010 §5.3). It returns "" for anything that is not 3 to 254 bytes of
// UTF-8 with one or more @ and no space or control character.
func NormalizeEmail(email string) string {
	e := strings.ToLower(email)
	if len(e) < 3 || len(e) > 254 || !utf8.ValidString(e) || !strings.Contains(e, "@") {
		return ""
	}
	for _, r := range e {
		if unicode.IsSpace(r) || unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			return ""
		}
	}
	return e
}

// validInvitation checks s as CreateInvitation takes it.
func validInvitation(s Share, tokenHash []byte) error {
	max, ok := ShareMaxLifetime[s.Role]
	kind, known := shareKinds[s.ResourceKind]
	switch {
	case !protocol.ValidShareID(s.ID):
		return fmt.Errorf("%w: id %q", ErrBadShare, s.ID)
	case s.OwnerUserID == "" || s.TenantID == "" || s.MachineID == "":
		return fmt.Errorf("%w: an owner, a tenant and a machine are required", ErrBadShare)
	case !known || !kind.id.MatchString(s.ResourceID):
		return fmt.Errorf("%w: only a terminal or an app is shared", ErrBadShare)
	case !ok || !kind.roles[s.Role]:
		return fmt.Errorf("%w: role %q on a %s", ErrBadShare, s.Role, s.ResourceKind)
	case s.Lifetime < time.Second || s.Lifetime > max || s.Lifetime%time.Second != 0:
		return fmt.Errorf("%w: lifetime %s is not whole seconds of at most %s", ErrBadShare, s.Lifetime, max)
	case s.CreatedAt.IsZero():
		return fmt.Errorf("%w: a time is required", ErrBadShare)
	case len(tokenHash) != 32:
		return fmt.Errorf("%w: the token hash is 32 bytes", ErrBadShare)
	}
	if s.InviteEmail != "" && NormalizeEmail(s.InviteEmail) == "" {
		return fmt.Errorf("%w: not an email address", ErrBadShare)
	}
	if s.InviteSID != "" && (s.InviteEmail == "" || len(s.InviteSID) > 128) {
		return fmt.Errorf("%w: a session is kept only for an invitation bound to an address", ErrBadShare)
	}
	return nil
}

// CreateInvitation stores a new invitation and records share.invited (the
// owner as actor, the role as reason), in one transaction. s carries the
// ID, owner, tenant, machine, resource (KindTerminal with a terminal role,
// or KindApp with app.user), role, lifetime, creation time and, for an
// email-bound invitation, the address
// (stored lower-cased) and the owner's session it is made in (InviteSID,
// ADR-0010 §18; optional); every other field is set here: state invited,
// InviteExpiresAt CreatedAt + InvitationLifetime. tokenHash is the SHA-256
// of the link token (32 random bytes): the token itself is never stored.
//
// Refusals: ErrBadShare (s outside the rules), ErrNotFound (the machine
// is not the owner's active machine in that tenant), ErrLimitReached (one
// of lim, counted in this transaction so two invitations at once cannot
// both pass a limit only one fits), ErrConflict (the ID or the token hash
// is taken).
func (d *DB) CreateInvitation(ctx context.Context, s Share, tokenHash []byte, lim InvitationLimits, from From) (Share, error) {
	if err := validInvitation(s, tokenHash); err != nil {
		return Share{}, err
	}
	s.InviteEmail = NormalizeEmail(s.InviteEmail)
	s.State, s.GranteeUserID, s.EndReason, s.RevokePending = ShareInvited, "", "", false
	s.AcceptedAt, s.GrantedAt, s.NotAfter, s.EndedAt = nil, nil, nil, nil
	s.CreatedAt = fromUnix(unix(s.CreatedAt))
	s.InviteExpiresAt = s.CreatedAt.Add(InvitationLifetime)
	err := d.tx(ctx, func(tx *sql.Tx) error {
		var n int
		if err := tx.QueryRowContext(ctx, `SELECT count(*) FROM machines WHERE id = ? AND owner_user_id = ?
			AND tenant_id = ? AND status = 'active'`, s.MachineID, s.OwnerUserID, s.TenantID).Scan(&n); err != nil {
			return err
		}
		if n != 1 {
			return ErrNotFound
		}
		perDay, err := countInvitationsSince(ctx, tx, s.OwnerUserID, s.CreatedAt.Add(-24*time.Hour))
		if err != nil {
			return err
		}
		pending, err := countPending(ctx, tx, s.OwnerUserID)
		if err != nil {
			return err
		}
		people, err := countPeople(ctx, tx, s.MachineID, s.ResourceID)
		if err != nil {
			return err
		}
		// When several are reached, the one the owner can act on first:
		// a pending invitation cancelled frees a place at once.
		switch {
		case reached(lim.Pending, pending):
			return &LimitError{Limit: LimitInvitationsPending}
		case reached(lim.PerDay, perDay):
			return &LimitError{Limit: LimitInvitationsPerDay}
		case reached(lim.PeoplePerResource, people):
			return &LimitError{Limit: LimitPeoplePerResource}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id,
			resource_kind, role, state, lifetime, invite_email, token_hash, created_at, invite_expires_at, invite_sid)
			VALUES (?, ?, ?, ?, ?, ?, ?, 'invited', ?, ?, ?, ?, ?, ?)`, s.ID, s.OwnerUserID, s.TenantID, s.MachineID,
			s.ResourceID, s.ResourceKind, string(s.Role), int64(s.Lifetime/time.Second), nullStr(s.InviteEmail),
			tokenHash, unix(s.CreatedAt), unix(s.InviteExpiresAt), nullStr(s.InviteSID)); err != nil {
			if isUniqueViolation(err) {
				return ErrConflict
			}
			return err
		}
		return insertAudit(ctx, tx, s.CreatedAt, shareEvent(s, audit.ShareInvited, s.OwnerUserID, string(s.Role), from))
	})
	if err != nil {
		return Share{}, err
	}
	return s, nil
}

// shareEvent is the audit event of a share's transition.
func shareEvent(s Share, t audit.Type, actor, reason string, from From) audit.Event {
	return audit.Event{Type: t, ActorID: actor, TenantID: s.TenantID, MachineID: s.MachineID, GrantID: s.ID,
		GranteeID: s.GranteeUserID, ResourceID: s.ResourceID, Reason: reason, ClientIP: from.ClientIP,
		SessionSID: from.SessionSID}
}

// change is one transition of one share.
type change struct {
	to            ShareState
	event         audit.Type
	actor, reason string
	grantee       string    // binds the grantee when set
	acceptedAt    time.Time // set when not zero
	grantedAt     time.Time // set when not zero
	notAfter      time.Time // set when not zero
	endReason     string
	revokePending bool
	noticeAt      time.Time // owner_notice_at, set when not zero
}

func nullTime(t time.Time) sql.NullInt64 {
	return sql.NullInt64{Int64: unix(t), Valid: !t.IsZero()}
}

// apply moves s, as read in tx, to c.to: a compare-and-set on s's state,
// then the audit event. The link token goes with every transition (no
// transition leads to invited), and ended_at is set exactly in a final
// state. The inviting session (invite_sid) is kept only into accepted,
// where giveOnAccept reads it once; any other state clears it. Held goes
// with every transition: only an active share is ever held, and none
// enters active held.
// ErrConflict if the state moved since s was read.
func apply(ctx context.Context, tx *sql.Tx, s Share, c change, now time.Time, from From) (Share, error) {
	var ended sql.NullInt64
	if c.to.Final() {
		ended = sql.NullInt64{Int64: unix(now), Valid: true}
	}
	out, err := scanShare(tx.QueryRowContext(ctx, `UPDATE shares SET state = ?, token_hash = NULL,
		grantee_user_id = coalesce(?, grantee_user_id), accepted_at = coalesce(?, accepted_at),
		granted_at = coalesce(?, granted_at), not_after = coalesce(?, not_after),
		ended_at = ?, end_reason = ?, revoke_pending = ?,
		invite_sid = CASE WHEN ? THEN invite_sid END, owner_notice_at = coalesce(?, owner_notice_at),
		held = NULL WHERE id = ? AND state = ? RETURNING `+shareCols,
		string(c.to), nullStr(c.grantee), nullTime(c.acceptedAt), nullTime(c.grantedAt), nullTime(c.notAfter),
		ended, nullStr(c.endReason), c.revokePending, c.to == ShareAccepted, nullTime(c.noticeAt),
		s.ID, string(s.State)))
	if errors.Is(err, ErrNotFound) {
		return Share{}, ErrConflict
	}
	if err != nil {
		return Share{}, err
	}
	if err := insertAudit(ctx, tx, now, shareEvent(out, c.event, c.actor, c.reason, from)); err != nil {
		return Share{}, err
	}
	return out, nil
}

// shareRace, set by tests only, runs between a transition's read of the
// share and its write, as another writer's change would land there.
var shareRace func(ctx context.Context, tx *sql.Tx, id string) error

func raced(ctx context.Context, tx *sql.Tx, id string) error {
	if shareRace == nil {
		return nil
	}
	return shareRace(ctx, tx, id)
}

// transition reads the share in a transaction, lets decide choose the
// change (or refuse), and applies it.
func (d *DB) transition(ctx context.Context, id string, now time.Time, from From, decide func(s Share) (change, error)) (Share, error) {
	return d.transitionTx(ctx, id, now, from, func(_ *sql.Tx, s Share) (change, error) { return decide(s) })
}

// transitionTx is transition with decide given the transaction, to count
// what it decides by in it.
func (d *DB) transitionTx(ctx context.Context, id string, now time.Time, from From,
	decide func(tx *sql.Tx, s Share) (change, error)) (Share, error) {
	var out Share
	err := d.tx(ctx, func(tx *sql.Tx) error {
		s, err := shareByID(ctx, tx, id)
		if err != nil {
			return err
		}
		c, err := decide(tx, s)
		if err != nil {
			return err
		}
		if err := raced(ctx, tx, s.ID); err != nil {
			return err
		}
		out, err = apply(ctx, tx, s, c, now, from)
		return err
	})
	if err != nil {
		return Share{}, err
	}
	return out, nil
}

// invitationProof checks that user may act on the invitation s as its
// invitee: with its link (tokenHash, the link token's hash), or, for an
// invitation bound to an address, without it. Either way, an invitation
// bound to an address is only for a user whose verified email at an
// email-trusted provider (verifiedEmail; "" if none) is that address, and
// never for its owner. Without the link, an invitation the user is not
// shown (link-only, or another address) is ErrNotFound; with it, one for
// someone else is ErrInvitationMismatch.
func invitationProof(s Share, withLink bool, user, verifiedEmail string) error {
	if s.OwnerUserID == user {
		return ErrInvitationMismatch
	}
	email := NormalizeEmail(verifiedEmail)
	bound := s.InviteEmail != ""
	switch {
	case !withLink && (!bound || email != s.InviteEmail):
		return ErrNotFound
	case bound && email != s.InviteEmail:
		return ErrInvitationMismatch
	}
	return nil
}

// tokenMatches reports whether the invitation row id holds tokenHash
// (compared in constant time; a spent link holds none).
func tokenMatches(ctx context.Context, q queryer, id string, tokenHash []byte) (bool, error) {
	var stored []byte
	err := q.QueryRowContext(ctx, `SELECT token_hash FROM shares WHERE id = ?`, id).Scan(&stored)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	return len(stored) == 32 && subtle.ConstantTimeCompare(stored, tokenHash) == 1, nil
}

// inviteeTransition is Accept's and DeclineInvitation's common part: the
// invitation must be invited and unexpired at now, and the user must hold
// the proof invitationProof asks for.
func (d *DB) inviteeTransition(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string,
	now time.Time, from From, c change) (Share, error) {
	if user == "" {
		return Share{}, ErrNotFound
	}
	var out Share
	err := d.tx(ctx, func(tx *sql.Tx) error {
		s, err := shareByID(ctx, tx, id)
		if err != nil {
			return err
		}
		if tokenHash != nil {
			ok, err := tokenMatches(ctx, tx, id, tokenHash)
			if err != nil {
				return err
			}
			if !ok {
				// A spent or wrong link names nothing.
				return ErrNotFound
			}
		}
		if err := invitationProof(s, tokenHash != nil, user, verifiedEmail); err != nil {
			return err
		}
		if s.State != ShareInvited || !now.Before(s.InviteExpiresAt) {
			return ErrConflict
		}
		c.actor, c.grantee = user, user
		if err := raced(ctx, tx, s.ID); err != nil {
			return err
		}
		out, err = apply(ctx, tx, s, c, now, from)
		return err
	})
	if err != nil {
		return Share{}, err
	}
	return out, nil
}

// Accept binds the invitation to user (ADR-0010 §5.2): accepted, the
// grantee set, the link spent, accepted_at now, share.accepted recorded.
// Nothing is granted: the owner confirms (Activate). tokenHash is the
// link token's hash when the user came with the link, nil when they
// accept an invitation addressed to them (ListGranteeShares); see
// invitationProof for who may. verifiedEmail is the user's email only if
// an email-trusted provider verified it, else "".
//
// Refusals: ErrNotFound (no such invitation, a wrong or spent link, or
// one the user is not shown), ErrInvitationMismatch (for another address,
// or the user's own), ErrConflict (not invited any more, or past its
// expiry).
func (d *DB) Accept(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string, now time.Time, from From) (Share, error) {
	return d.inviteeTransition(ctx, id, tokenHash, user, verifiedEmail, now, from,
		change{to: ShareAccepted, event: audit.ShareAccepted, acceptedAt: now})
}

// DeclineInvitation is the invitee's Decline (ADR-0010 §8.1): declined,
// the link spent, the decliner recorded as the grantee (so that the
// share is theirs to report and shows in their history). The same proof
// and refusals as Accept.
func (d *DB) DeclineInvitation(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string, now time.Time, from From) (Share, error) {
	return d.inviteeTransition(ctx, id, tokenHash, user, verifiedEmail, now, from,
		change{to: ShareDeclined, event: audit.ShareDeclined})
}

// ownerOnly refuses anyone but s's owner as ErrNotFound.
func ownerOnly(s Share, owner string) error {
	if owner == "" || s.OwnerUserID != owner {
		return ErrNotFound
	}
	return nil
}

// DeclineAcceptance is the owner's Decline on the confirm screen: an
// accepted share becomes declined (share.declined, the owner as actor).
// ErrNotFound for anyone but the owner; ErrConflict unless accepted.
func (d *DB) DeclineAcceptance(ctx context.Context, id, owner string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		if s.State != ShareAccepted {
			return change{}, ErrConflict
		}
		return change{to: ShareDeclined, event: audit.ShareDeclined, actor: owner}, nil
	})
}

// StopSharing is the owner's end of a share from her list, decided in one
// transaction by the state it is in then: an accepted share is declined
// (share.declined), an active one revoked with its grant pending
// revocation (share.revoked), an invited one cancelled (share.cancelled).
// Deciding on a state read before (accepted, say) would let a confirm
// that activates the share in between turn the decline into a conflict,
// answered as done while the share stays active. ErrNotFound for anyone
// but the owner; ErrConflict once final.
func (d *DB) StopSharing(ctx context.Context, id, owner string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		if s.State == ShareAccepted {
			return change{to: ShareDeclined, event: audit.ShareDeclined, actor: owner}, nil
		}
		return revokeChange(s, owner, "")
	})
}

// Cancel is the owner withdrawing an invitation, invited or accepted:
// cancelled (share.cancelled). ErrNotFound for anyone but the owner;
// ErrConflict from any other state.
func (d *DB) Cancel(ctx context.Context, id, owner string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		if !s.State.Pending() {
			return change{}, ErrConflict
		}
		return change{to: ShareCancelled, event: audit.ShareCancelled, actor: owner}, nil
	})
}

// ShareTerms is what the owner confirms (ADR-0010 §5.2): the account that
// accepted, the role and the grant's lifetime, as the confirm screen
// showed them.
type ShareTerms struct {
	GranteeUserID string
	Role          protocol.Role
	Lifetime      time.Duration
}

// Terms is s's terms as they stand.
func (s Share) Terms() ShareTerms {
	return ShareTerms{GranteeUserID: s.GranteeUserID, Role: s.Role, Lifetime: s.Lifetime}
}

// Activate records the owner's confirmation once the engine acknowledged
// share.grant (ADR-0010 §5.2): an accepted share becomes active, granted
// at grantedAt until notAfter (CP time), share.granted recorded with the
// role. The share must still have the terms the engine was sent (terms:
// grantee, role, lifetime), read in this transaction (ErrConflict
// otherwise). notAfter must be after grantedAt and at most the share's
// lifetime after it (ErrBadShare); the invitation must not have expired at
// grantedAt (ErrConflict, as for any state but accepted). ErrNotFound for
// anyone but the owner. ErrLimitReached (LimitActiveShares) when the
// owner holds activeLimit active shares already, counted in this
// transaction, so that confirms of two shares at once cannot both pass a
// limit only one fits (Unlimited: none).
//
// A refusal after the engine acknowledged the grant leaves the engine
// holding a grant the CP does not: the caller sends policy.revoke for it.
func (d *DB) Activate(ctx context.Context, id, owner string, terms ShareTerms, grantedAt, notAfter time.Time,
	activeLimit int64, from From) (Share, error) {
	return d.ActivateOnAccept(ctx, id, owner, terms, grantedAt, notAfter, activeLimit, from, OnAccept{})
}

// OnAccept is what an activation given on an email invitation's
// acceptance (ADR-0010 §18) checks besides Activate's rules, in the same
// transaction: Holds reports whether a user holds the invitation's address
// as the binding compares it (a verified email at a provider trusted for
// email); the activation is refused (ErrConflict) unless the grantee is
// the one active user that does. Two accounts with the address (two
// providers, or a former holder) make "that address's account" ambiguous,
// and the owner's confirm, which shows which account it is, decides. The
// zero value is the owner's confirm: no such check, and no notice.
type OnAccept struct {
	Holds func(User) bool
}

// ActivateOnAccept is Activate for a share given on its acceptance (on's
// Holds set): the sole-holder check above, the audit reason
// "<role>.on_accept", and the owner's notice raised (owner_notice_at).
func (d *DB) ActivateOnAccept(ctx context.Context, id, owner string, terms ShareTerms, grantedAt, notAfter time.Time,
	activeLimit int64, from From, on OnAccept) (Share, error) {
	return d.transitionTx(ctx, id, grantedAt, from, func(tx *sql.Tx, s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		if s.State != ShareAccepted || !grantedAt.Before(s.InviteExpiresAt) || terms.GranteeUserID == "" ||
			s.Terms() != terms {
			return change{}, ErrConflict
		}
		if !notAfter.After(grantedAt) || notAfter.Sub(grantedAt) > s.Lifetime {
			return change{}, fmt.Errorf("%w: not_after must be within the share's lifetime of the grant", ErrBadShare)
		}
		n, err := countActive(ctx, tx, owner)
		if err != nil {
			return change{}, err
		}
		if reached(activeLimit, n) {
			return change{}, &LimitError{Limit: LimitActiveShares}
		}
		c := change{to: ShareActive, event: audit.ShareGranted, actor: owner, reason: string(s.Role),
			grantedAt: grantedAt, notAfter: notAfter}
		if on.Holds == nil {
			return c, nil
		}
		holders, err := emailHolders(ctx, tx, s.InviteEmail, on.Holds)
		if err != nil {
			return change{}, err
		}
		if s.InviteEmail == "" || len(holders) != 1 || holders[0] != s.GranteeUserID {
			return change{}, ErrConflict
		}
		c.reason, c.noticeAt = string(s.Role)+".on_accept", grantedAt
		return c, nil
	})
}

// EmailHolders is the active users that hold email as holds compares it
// (ADR-0010 §18), by ID.
func (d *DB) EmailHolders(ctx context.Context, email string, holds func(User) bool) ([]string, error) {
	return emailHolders(ctx, d.db, email, holds)
}

// emailHolders reads the candidates in SQL (the address in ASCII case, and
// every stored address with a character outside printable ASCII, which
// SQLite's lower() does not fold as Go's does) and lets holds decide each.
func emailHolders(ctx context.Context, q rowsQueryer, email string, holds func(User) bool) ([]string, error) {
	if email == "" {
		return nil, nil
	}
	rows, err := q.QueryContext(ctx, `SELECT `+userCols+` FROM users
		WHERE status = 'active' AND email_verified = 1 AND (lower(email) = lower(?) OR email GLOB '*[^ -~]*')`, email)
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var out []string
	for rows.Next() {
		var u User
		var created int64
		if err := rows.Scan(&u.ID, &u.Issuer, &u.Subject, &u.Email, &u.EmailVerified, &u.DisplayName, &u.Status, &created); err != nil {
			return nil, err
		}
		u.CreatedAt = fromUnix(created)
		if holds(u) {
			out = append(out, u.ID)
		}
	}
	return out, rows.Err()
}

// DismissShareNotice clears the owner's notice that share id was given on
// its acceptance (ADR-0010 §18). ErrNotFound for anyone but its owner,
// and for a share that has none.
func (d *DB) DismissShareNotice(ctx context.Context, id, owner string) error {
	res, err := d.db.ExecContext(ctx, `UPDATE shares SET owner_notice_at = NULL
		WHERE id = ? AND owner_user_id = ? AND owner_notice_at IS NOT NULL`, id, owner)
	if err != nil {
		return err
	}
	if n, err := res.RowsAffected(); err != nil || n == 0 {
		if err == nil {
			err = ErrNotFound
		}
		return err
	}
	return nil
}

// revokeChange is the owner's (or the CP's) end of s: an active share is
// revoked with its grant pending revocation on the engine, a pending one
// cancelled.
func revokeChange(s Share, actor, reason string) (change, error) {
	switch {
	case s.State == ShareActive:
		return change{to: ShareRevoked, event: audit.ShareRevoked, actor: actor, reason: reason, revokePending: true}, nil
	case s.State.Pending():
		return change{to: ShareCancelled, event: audit.ShareCancelled, actor: actor, reason: reason}, nil
	}
	return change{}, ErrConflict
}

// Revoke is the owner's Stop sharing (ADR-0010 §8.1): an active share is
// revoked (share.revoked) and its grant marked revoke_pending, so that the
// hub sends policy.revoke now or when the machine reconnects; an invited
// or accepted one is cancelled (share.cancelled). ErrNotFound for anyone
// but the owner; ErrConflict once final (the caller treats a repeat as
// done).
func (d *DB) Revoke(ctx context.Context, id, owner string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		return revokeChange(s, owner, "")
	})
}

// Leave is the grantee's Leave (ADR-0010 §8.1): an active share becomes
// left (share.left) with its grant pending revocation; an accepted one
// declined (share.declined). ErrNotFound for anyone but the grantee;
// ErrConflict from any other state.
func (d *DB) Leave(ctx context.Context, id, grantee string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if grantee == "" || s.GranteeUserID != grantee {
			return change{}, ErrNotFound
		}
		switch s.State {
		case ShareActive:
			return change{to: ShareLeft, event: audit.ShareLeft, actor: grantee, revokePending: true}, nil
		case ShareAccepted:
			return change{to: ShareDeclined, event: audit.ShareDeclined, actor: grantee}, nil
		}
		return change{}, ErrConflict
	})
}

// endChange ends s for reason: ended, share.ended with the reason, no
// actor (the CP's own doing). An active share's grant is marked
// revoke_pending, except when the engine cannot hold it any more: the
// machine is removed (it never reconnects) or the engine lost it.
func endChange(s Share, reason string) (change, error) {
	if !s.State.Pending() && s.State != ShareActive {
		return change{}, ErrConflict
	}
	pending := s.State == ShareActive && reason != EndMachineRemoved && reason != EndLostOnMachine
	return change{to: ShareEnded, event: audit.ShareEnded, reason: reason, endReason: reason, revokePending: pending}, nil
}

// End ends one share, pending or active, for reason (one of the End…
// reasons): its resource is gone, sharing was turned off, ... (ADR-0010
// §8.4). ErrBadShare for an unknown reason; ErrConflict once final.
func (d *DB) End(ctx context.Context, id, reason string, now time.Time, from From) (Share, error) {
	if !endReasons[reason] {
		return Share{}, fmt.Errorf("%w: end reason %q", ErrBadShare, reason)
	}
	return d.transition(ctx, id, now, from, func(s Share) (change, error) { return endChange(s, reason) })
}

// applyAll applies decide to each share query selects, in one
// transaction, and returns those that changed.
func (d *DB) applyAll(ctx context.Context, now time.Time, from From, decide func(s Share) (change, bool),
	query string, args ...any) ([]Share, error) {
	var out []Share
	err := d.tx(ctx, func(tx *sql.Tx) error {
		out = nil
		ss, err := queryShares(ctx, tx, query, args...)
		if err != nil {
			return err
		}
		for _, s := range ss {
			c, ok := decide(s)
			if !ok {
				continue
			}
			n, err := apply(ctx, tx, s, c, now, from)
			if err != nil {
				return err
			}
			out = append(out, n)
		}
		return nil
	})
	if err != nil {
		return nil, err
	}
	return out, nil
}

// Sweep expires what is due at now, and returns the shares it changed so
// that the hub can act on them: an invitation (invited, or accepted and
// not confirmed) at its InviteExpiresAt becomes invite_expired; an active
// share at its NotAfter becomes expired, its grant pending revocation
// (the engine also ends it on its own at not_after). Each records
// share.expired with the state reached as reason.
func (d *DB) Sweep(ctx context.Context, now time.Time) ([]Share, error) {
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		if s.State == ShareActive {
			return change{to: ShareExpired, event: audit.ShareExpired, reason: string(ShareExpired), revokePending: true}, true
		}
		return change{to: ShareInviteExpired, event: audit.ShareExpired, reason: string(ShareInviteExpired)}, true
	}, `SELECT `+shareCols+` FROM shares WHERE state IN ('invited', 'accepted') AND invite_expires_at <= ?
		UNION ALL SELECT `+shareCols+` FROM shares WHERE state = 'active' AND not_after <= ?
		ORDER BY 1`, unix(now), unix(now))
}

// ScrubInviteEmails forgets the address of every invitation that ended
// InviteEmailRetention or longer before now (ADR-0010 §9: delete the
// address 30 days after an invitation ends), and the session it was made
// in with it, and returns how many. A pending or active share keeps both.
func (d *DB) ScrubInviteEmails(ctx context.Context, now time.Time) (int64, error) {
	res, err := d.db.ExecContext(ctx, `UPDATE shares SET invite_email = NULL, invite_sid = NULL
		WHERE invite_email IS NOT NULL AND ended_at IS NOT NULL AND ended_at <= ?`, unix(now.Add(-InviteEmailRetention)))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// EndSharesForMachine ends every pending and active share on the machine
// for reason (EndMachineRemoved when it is removed for good: its grants
// are then not marked revoke_pending, as it never reconnects), and
// returns them.
func (d *DB) EndSharesForMachine(ctx context.Context, machineID, reason string, now time.Time, from From) ([]Share, error) {
	if !endReasons[reason] {
		return nil, fmt.Errorf("%w: end reason %q", ErrBadShare, reason)
	}
	return d.applyAll(ctx, now, from, func(s Share) (change, bool) {
		c, err := endChange(s, reason)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND state IN ('invited', 'accepted', 'active') ORDER BY id`,
		machineID)
}

// RevokeSharesOfGrantee ends the shares a disabled user holds or accepted
// (ADR-0010 §8.4: "its grants revoked"): active ones are revoked with
// their grants pending revocation, accepted ones cancelled, each with the
// reason grantee_disabled and no actor. Invitations addressed to the
// user's email are not theirs until accepted, and stay. It returns the
// shares it changed.
func (d *DB) RevokeSharesOfGrantee(ctx context.Context, userID string, now time.Time, from From) ([]Share, error) {
	return d.applyAll(ctx, now, from, func(s Share) (change, bool) {
		c, err := revokeChange(s, "", EndGranteeDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE grantee_user_id = ? AND state IN ('accepted', 'active') ORDER BY id`, userID)
}

// ActiveSharesOfOwner returns the owner's active shares: what the hub
// suspends while the owner is disabled (ADR-0010 §8.4; no state change:
// it refuses their permits and revokes their grants on the engines).
func (d *DB) ActiveSharesOfOwner(ctx context.Context, owner string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE owner_user_id = ? AND state = 'active'
		ORDER BY id`, owner)
}

// ActiveSharesForMachine returns the machine's active shares: what
// reconciliation on hello compares with the engine's grants (ADR-0010
// §6.4).
func (d *DB) ActiveSharesForMachine(ctx context.Context, machineID string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND state = 'active'
		ORDER BY id`, machineID)
}

// RevokePendingForMachine returns the machine's shares whose grants the
// engine has not yet reported gone: their IDs go in policy.revoke grants.
func (d *DB) RevokePendingForMachine(ctx context.Context, machineID string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND revoke_pending = 1
		ORDER BY id`, machineID)
}

// MaxIDsPerCall bounds the IDs ClearRevokePending and MarkLostOnMachine
// take at once (policy.revoke carries at most 1000).
const MaxIDsPerCall = 1000

func idList(ids []string) (string, []any, error) {
	if len(ids) > MaxIDsPerCall {
		return "", nil, fmt.Errorf("%w: at most %d IDs at once", ErrBadShare, MaxIDsPerCall)
	}
	args := make([]any, 0, len(ids))
	for _, id := range ids {
		args = append(args, id)
	}
	return strings.TrimSuffix(strings.Repeat("?,", len(ids)), ","), args, nil
}

// ClearRevokePending clears revoke_pending on the named shares of the
// machine, once its engine's inventory no longer lists them, and returns
// how many it cleared. A share of another machine is never touched.
func (d *DB) ClearRevokePending(ctx context.Context, machineID string, ids []string) (int64, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	ph, args, err := idList(ids)
	if err != nil {
		return 0, err
	}
	res, err := d.db.ExecContext(ctx, `UPDATE shares SET revoke_pending = 0 WHERE machine_id = ? AND revoke_pending = 1
		AND id IN (`+ph+`)`, append([]any{machineID}, args...)...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// MarkLostOnMachine ends the named active shares of the machine as
// lost_on_machine: the CP holds them active, its engine does not (a
// replaced machine, lost state, a restored database; ADR-0010 §6.4).
// Nothing is pending revocation: the engine has no such grant. Shares of
// another machine, or not active, are left alone. It returns those it
// ended.
func (d *DB) MarkLostOnMachine(ctx context.Context, machineID string, ids []string, now time.Time) ([]Share, error) {
	return d.EndActiveOnMachine(ctx, machineID, ids, EndLostOnMachine, now)
}

// EndActiveOnMachine is MarkLostOnMachine for reason: lost_on_machine, or
// resource_gone when the engine's inventory no longer lists the share's
// resource (an app deleted, ADR-0013 §5.1). The engine holds no such grant
// either way; for resource_gone the grant is still marked revoke_pending,
// so that its ID is sent once more and tombstoned on the engine.
func (d *DB) EndActiveOnMachine(ctx context.Context, machineID string, ids []string, reason string, now time.Time) ([]Share, error) {
	if len(ids) == 0 {
		return nil, nil
	}
	if reason != EndLostOnMachine && reason != EndResourceGone {
		return nil, fmt.Errorf("%w: end reason %q on the machine", ErrBadShare, reason)
	}
	ph, args, err := idList(ids)
	if err != nil {
		return nil, err
	}
	return d.applyAll(ctx, now, From{}, func(s Share) (change, bool) {
		c, err := endChange(s, reason)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND state = 'active' AND id IN (`+ph+`) ORDER BY id`,
		append([]any{machineID}, args...)...)
}

// SetShareHeld records what the machine's engine reports of an active app
// share's grant (ADR-0013 §5.2): held is HeldListenerChanged, or "" when
// the grant is not held. Only an active app share of that machine is
// changed, and only when the value differs; it reports whether it was.
// No audit event: held is the engine's report, not anyone's act.
func (d *DB) SetShareHeld(ctx context.Context, machineID, id, held string) (bool, error) {
	if held != "" && held != HeldListenerChanged {
		return false, fmt.Errorf("%w: held %q", ErrBadShare, held)
	}
	res, err := d.db.ExecContext(ctx, `UPDATE shares SET held = ? WHERE id = ? AND machine_id = ? AND state = 'active'
		AND resource_kind = 'app' AND held IS NOT ?`, nullStr(held), id, machineID, nullStr(held))
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// Repinned records the owner's Continue sharing of an active app share
// once its engine pinned the program that serves the port now (ADR-0013
// §5.2, share.grant with repin): with clearHeld, held is cleared at once,
// without waiting for the engine's next snapshot (the caller passes false
// when a snapshot reported it held since the repin was sent, and the
// engine's word stands); share.updated is recorded with the reason
// "repin" and the owner as actor either way. ErrNotFound for anyone but
// the owner; ErrConflict unless the share is an active app share.
func (d *DB) Repinned(ctx context.Context, id, owner string, now time.Time, from From, clearHeld bool) (Share, error) {
	var out Share
	err := d.tx(ctx, func(tx *sql.Tx) error {
		s, err := shareByID(ctx, tx, id)
		if err != nil {
			return err
		}
		if err := ownerOnly(s, owner); err != nil {
			return err
		}
		if s.State != ShareActive || s.ResourceKind != KindApp {
			return ErrConflict
		}
		out, err = scanShare(tx.QueryRowContext(ctx, `UPDATE shares SET held = CASE WHEN ? THEN NULL ELSE held END
			WHERE id = ? AND state = 'active' RETURNING `+shareCols, clearHeld, s.ID))
		if errors.Is(err, ErrNotFound) {
			return ErrConflict
		}
		if err != nil {
			return err
		}
		return insertAudit(ctx, tx, now, shareEvent(out, audit.ShareUpdated, owner, "repin", from))
	})
	if err != nil {
		return Share{}, err
	}
	return out, nil
}

// ListOwnerShares returns the shares owner made, in every state (history
// included), newest first, at most MaxSharesListed.
func (d *DB) ListOwnerShares(ctx context.Context, owner string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE owner_user_id = ?
		ORDER BY created_at DESC, id DESC LIMIT ?`, owner, MaxSharesListed)
}

// ListGranteeShares is Shared with me (ADR-0010 §6.4, §8.3), newest
// first: the shares user accepted or holds, those of theirs that ended
// in the last SharedEndedShown (at most MaxSharesListed in all), and the
// newest MaxInvitationsShown invitations addressed to verifiedEmail,
// still invited and unexpired at now and not the user's own, at most
// MaxInvitationsPerOwner of them from any one owner, so that one owner
// cannot crowd out the others (ADR-0010 §9). invitations is how many such
// invitations there are in all, shown or not. verifiedEmail is the user's
// email only if an email-trusted provider verified it; "" lists no
// invitations.
func (d *DB) ListGranteeShares(ctx context.Context, user, verifiedEmail string, now time.Time) (shares []Share, invitations int64, err error) {
	own, err := queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE grantee_user_id = ?
		AND (state IN ('accepted', 'active') OR ended_at >= ?) ORDER BY created_at DESC, id DESC LIMIT ?`,
		user, unix(now.Add(-SharedEndedShown)), MaxSharesListed)
	if err != nil {
		return nil, 0, err
	}
	if email := NormalizeEmail(verifiedEmail); email != "" {
		const addressed = `FROM shares WHERE invite_email = ? AND state = 'invited' AND invite_expires_at > ?
			AND owner_user_id <> ?`
		inv, err := queryShares(ctx, d.db, `SELECT `+shareCols+` FROM (SELECT *, row_number() OVER
			(PARTITION BY owner_user_id ORDER BY created_at DESC, id DESC) AS owner_rank `+addressed+`)
			WHERE owner_rank <= ? ORDER BY created_at DESC, id DESC LIMIT ?`,
			email, unix(now), user, MaxInvitationsPerOwner, MaxInvitationsShown)
		if err != nil {
			return nil, 0, err
		}
		if err := d.db.QueryRowContext(ctx, `SELECT count(*) `+addressed, email, unix(now), user).Scan(&invitations); err != nil {
			return nil, 0, err
		}
		own = append(own, inv...)
	}
	sort.SliceStable(own, func(i, j int) bool {
		if !own[i].CreatedAt.Equal(own[j].CreatedAt) {
			return own[i].CreatedAt.After(own[j].CreatedAt)
		}
		return own[i].ID > own[j].ID
	})
	return own, invitations, nil
}

func countInvitationsSince(ctx context.Context, q queryer, owner string, since time.Time) (int64, error) {
	var n int64
	err := q.QueryRowContext(ctx, `SELECT count(*) FROM shares WHERE owner_user_id = ? AND created_at >= ?`,
		owner, unix(since)).Scan(&n)
	return n, err
}

func countPending(ctx context.Context, q queryer, owner string) (int64, error) {
	var n int64
	err := q.QueryRowContext(ctx, `SELECT count(*) FROM shares WHERE owner_user_id = ?
		AND state IN ('invited', 'accepted')`, owner).Scan(&n)
	return n, err
}

func countPeople(ctx context.Context, q queryer, machineID, resourceID string) (int64, error) {
	var n int64
	// A person is a grantee, else the address an invitation is bound to,
	// else the invitation itself (a link-only one, whoever takes it).
	err := q.QueryRowContext(ctx, `SELECT count(DISTINCT coalesce('u:' || grantee_user_id, 'e:' || invite_email,
		'i:' || id)) FROM shares WHERE machine_id = ? AND resource_id = ? AND state IN ('invited', 'accepted', 'active')`,
		machineID, resourceID).Scan(&n)
	return n, err
}

// CountInvitationsSince is how many invitations owner created at or
// after since (ADR-0011 §10.1: invitations created, a day).
func (d *DB) CountInvitationsSince(ctx context.Context, owner string, since time.Time) (int64, error) {
	return countInvitationsSince(ctx, d.db, owner, since)
}

// CountPendingInvitations is how many of owner's invitations are pending
// (invited or accepted).
func (d *DB) CountPendingInvitations(ctx context.Context, owner string) (int64, error) {
	return countPending(ctx, d.db, owner)
}

// CountActiveShares is how many of owner's shares are active.
func (d *DB) CountActiveShares(ctx context.Context, owner string) (int64, error) {
	return countActive(ctx, d.db, owner)
}

func countActive(ctx context.Context, q queryer, owner string) (int64, error) {
	var n int64
	err := q.QueryRowContext(ctx, `SELECT count(*) FROM shares WHERE owner_user_id = ? AND state = 'active'`,
		owner).Scan(&n)
	return n, err
}

// CountPeopleOnResource is how many people are invited to or hold the
// resource on the machine (invited, accepted or active), each counted
// once: a grantee by user, an email-bound invitation by its address, a
// link-only invitation as one.
func (d *DB) CountPeopleOnResource(ctx context.Context, machineID, resourceID string) (int64, error) {
	return countPeople(ctx, d.db, machineID, resourceID)
}

// ShareCounts is a user's active shares, both ways.
type ShareCounts struct {
	OwnedActive    int64 // shares the user made, active
	ReceivedActive int64 // shares the user holds, active
}

// ShareCountsForUser is the user's active shares made and held (the admin
// pages).
func (d *DB) ShareCountsForUser(ctx context.Context, user string) (ShareCounts, error) {
	var c ShareCounts
	err := d.db.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM shares WHERE owner_user_id = ? AND state = 'active'),
		(SELECT count(*) FROM shares WHERE grantee_user_id = ? AND state = 'active')`, user, user).
		Scan(&c.OwnedActive, &c.ReceivedActive)
	return c, err
}

// ShareReportable reports whether user may report the share grantID
// (ADR-0010 §9: a report on an invitation or a share): it exists and the
// user is its owner, its grantee (who accepted or declined it), or, while
// it is invited, its invitee: the one it is addressed to (verifiedEmail,
// as for Accept; "" for none), or, while it is also unexpired at now, one
// holding its link (tokenHash, the link token's hash; nil for none) who
// could accept it with that link (invitationProof: never its owner, and
// for an invitation bound to an address only that address). Anyone else,
// and a link that is wrong, spent, expired or another invitation's, gets
// false, exactly as for a share that does not exist. The link is compared
// with the stored hash in constant time, and nothing is spent.
func (d *DB) ShareReportable(ctx context.Context, grantID, user, verifiedEmail string, tokenHash []byte, now time.Time) (bool, error) {
	if user == "" || !protocol.ValidShareID(grantID) {
		return false, nil
	}
	s, err := d.ShareByID(ctx, grantID)
	if errors.Is(err, ErrNotFound) {
		return false, nil
	}
	if err != nil {
		return false, err
	}
	email := NormalizeEmail(verifiedEmail)
	switch {
	case s.OwnerUserID == user || s.GranteeUserID == user:
		return true, nil
	case s.State != ShareInvited:
		return false, nil
	case s.InviteEmail != "" && email == s.InviteEmail:
		return true, nil
	case tokenHash == nil || !now.Before(s.InviteExpiresAt):
		return false, nil
	}
	ok, err := tokenMatches(ctx, d.db, s.ID, tokenHash)
	if err != nil || !ok {
		return false, err
	}
	return invitationProof(s, true, user, verifiedEmail) == nil, nil
}
