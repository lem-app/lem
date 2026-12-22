// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Every transition is a compare-and-set on its starting state and writes its audit event in the
// same transaction. The engine's grant list is the authority: an active share ended here stays
// revoke_pending until the engine's inventory no longer lists it.

type ShareState string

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

func (s ShareState) Pending() bool { return s == ShareInvited || s == ShareAccepted }

func (s ShareState) Final() bool { return !s.Pending() && s != ShareActive }

const (
	EndResourceGone    = "resource_gone"
	EndMachineRemoved  = "machine_removed"
	EndLostOnMachine   = "lost_on_machine"
	EndOwnerDisabled   = "owner_disabled"
	EndGranteeDisabled = "grantee_disabled"
	EndSharingOff      = "sharing_off"
)

var endReasons = map[string]bool{
	EndResourceGone: true, EndMachineRemoved: true, EndLostOnMachine: true,
	EndOwnerDisabled: true, EndGranteeDisabled: true, EndSharingOff: true,
}

const (
	InvitationLifetime     = 7 * 24 * time.Hour
	InviteEmailRetention   = 30 * 24 * time.Hour
	SharedEndedShown       = 14 * 24 * time.Hour
	MaxInvitationsShown    = 20
	MaxInvitationsPerOwner = 3
	PersonShownAfterEnd    = 30 * 24 * time.Hour
	MaxSharesListed        = 500
	// Must equal entitlements.Unlimited.
	Unlimited int64 = -1
)

// Must match the engine's maxima.
var ShareMaxLifetime = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: protocol.MaxShareLifetime,
	protocol.RoleTerminalTypist: 30 * 24 * time.Hour,
	protocol.RoleAppUser:        protocol.MaxShareLifetime,
}

var DefaultShareLifetime = map[protocol.Role]time.Duration{
	protocol.RoleTerminalViewer: 7 * 24 * time.Hour,
	protocol.RoleTerminalTypist: 24 * time.Hour,
	protocol.RoleAppUser:        7 * 24 * time.Hour,
}

const (
	KindTerminal = "terminal"
	KindApp      = "app"
)

type shareKind struct {
	id    *regexp.Regexp
	roles map[protocol.Role]bool
}

var shareKinds = map[string]shareKind{
	KindTerminal: {terminalIDRE, map[protocol.Role]bool{protocol.RoleTerminalViewer: true, protocol.RoleTerminalTypist: true}},
	KindApp:      {appIDRE, map[protocol.Role]bool{protocol.RoleAppUser: true}},
}

const HeldListenerChanged = "listener_changed"

var (
	ErrBadShare           = errors.New("store: not a valid share")
	ErrInvitationMismatch = errors.New("store: the invitation is for someone else")
	ErrLimitReached       = errors.New("store: limit reached")
)

const (
	LimitInvitationsPerDay  = "invitations_per_day"
	LimitInvitationsPending = "invitations_pending"
	LimitPeoplePerResource  = "people_per_resource"
)

const LimitActiveShares = "shares"

type LimitError struct{ Limit string }

func (e *LimitError) Error() string        { return "store: limit reached: " + e.Limit }
func (e *LimitError) Is(target error) bool { return target == ErrLimitReached }

type Share struct {
	ID              string
	OwnerUserID     string
	TenantID        string
	MachineID       string
	ResourceID      string
	ResourceKind    string
	Role            protocol.Role
	State           ShareState
	Lifetime        time.Duration
	InviteEmail     string
	InviteSID       string
	OwnerNoticeAt   *time.Time
	GranteeUserID   string
	CreatedAt       time.Time
	InviteExpiresAt time.Time
	AcceptedAt      *time.Time
	GrantedAt       *time.Time
	NotAfter        *time.Time
	EndedAt         *time.Time
	EndReason       string
	RevokePending   bool
	Held            string
	// What the owner calls the resource towards the guests, who have no key to anything sealed, so
	// the control plane reads it as they do. Empty once the share has ended.
	SharedName string
}

type From struct {
	ClientIP   string
	SessionSID string
}

// Unlimited (-1) does not limit, and 0 refuses every invitation.
type InvitationLimits struct {
	PerDay            int64
	Pending           int64
	PeoplePerResource int64
}

var NoInvitationLimits = InvitationLimits{PerDay: Unlimited, Pending: Unlimited, PeoplePerResource: Unlimited}

func reached(limit, n int64) bool { return limit != Unlimited && n >= limit }

var (
	terminalIDRE = regexp.MustCompile(`^trm_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
	appIDRE      = regexp.MustCompile(`^app_[0-7][0-9A-HJKMNP-TV-Z]{25}$`)
)

const shareCols = `id, owner_user_id, tenant_id, machine_id, resource_id, resource_kind, role, state, lifetime,
	coalesce(invite_email, ''), coalesce(grantee_user_id, ''), created_at, invite_expires_at, accepted_at, granted_at,
	not_after, ended_at, coalesce(end_reason, ''), revoke_pending, coalesce(invite_sid, ''), owner_notice_at,
	coalesce(held, ''), coalesce(shared_name, '')`

func scanShare(row rowScanner) (Share, error) {
	var s Share
	var role, state string
	var lifetime, created, expires int64
	var accepted, granted, notAfter, ended, notice sql.NullInt64
	err := row.Scan(&s.ID, &s.OwnerUserID, &s.TenantID, &s.MachineID, &s.ResourceID, &s.ResourceKind, &role, &state,
		&lifetime, &s.InviteEmail, &s.GranteeUserID, &created, &expires, &accepted, &granted, &notAfter, &ended,
		&s.EndReason, &s.RevokePending, &s.InviteSID, &notice, &s.Held, &s.SharedName)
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
	if s.State.Final() {
		// The database clears it, after RETURNING has read the row.
		s.SharedName = ""
	}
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

// It checks no party: the caller decides who may see it.
func (d *DB) ShareByID(ctx context.Context, id string) (Share, error) {
	return shareByID(ctx, d.db, id)
}

// A spent link resolves nothing: ErrNotFound, as for a token that never existed.
func (d *DB) ShareByTokenHash(ctx context.Context, tokenHash []byte, now time.Time) (Share, error) {
	if len(tokenHash) != 32 {
		return Share{}, ErrNotFound
	}
	return scanShare(d.db.QueryRowContext(ctx, `SELECT `+shareCols+` FROM shares
		WHERE token_hash = ? AND state = 'invited' AND invite_expires_at > ?`, tokenHash, unix(now)))
}

// Unicode simple lower case, no provider-specific folding.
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
	if s.SharedName != "" && wire.ValidLabel(s.SharedName) != nil {
		// The name itself stays out of the error, which may be logged.
		return fmt.Errorf("%w: the name is not a label", ErrBadShare)
	}
	if s.InviteSID != "" && (s.InviteEmail == "" || len(s.InviteSID) > 128) {
		return fmt.Errorf("%w: a session is kept only for an invitation bound to an address", ErrBadShare)
	}
	return nil
}

// The link token itself is never stored. Limits are counted in this transaction, so two
// invitations at once cannot both pass a limit only one fits.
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
		// When several are reached, the one the owner can act on first.
		switch {
		case reached(lim.Pending, pending):
			return &LimitError{Limit: LimitInvitationsPending}
		case reached(lim.PerDay, perDay):
			return &LimitError{Limit: LimitInvitationsPerDay}
		case reached(lim.PeoplePerResource, people):
			return &LimitError{Limit: LimitPeoplePerResource}
		}
		if _, err := tx.ExecContext(ctx, `INSERT INTO shares (id, owner_user_id, tenant_id, machine_id, resource_id,
			resource_kind, role, state, lifetime, invite_email, token_hash, created_at, invite_expires_at, invite_sid,
			shared_name) VALUES (?, ?, ?, ?, ?, ?, ?, 'invited', ?, ?, ?, ?, ?, ?, ?)`, s.ID, s.OwnerUserID, s.TenantID, s.MachineID,
			s.ResourceID, s.ResourceKind, string(s.Role), int64(s.Lifetime/time.Second), nullStr(s.InviteEmail),
			tokenHash, unix(s.CreatedAt), unix(s.InviteExpiresAt), nullStr(s.InviteSID),
			nullStr(s.SharedName)); err != nil {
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

func shareEvent(s Share, t audit.Type, actor, reason string, from From) audit.Event {
	return audit.Event{Type: t, ActorID: actor, TenantID: s.TenantID, MachineID: s.MachineID, GrantID: s.ID,
		GranteeID: s.GranteeUserID, ResourceID: s.ResourceID, Reason: reason, ClientIP: from.ClientIP,
		SessionSID: from.SessionSID}
}

type change struct {
	to            ShareState
	event         audit.Type
	actor, reason string
	grantee       string
	acceptedAt    time.Time
	grantedAt     time.Time
	notAfter      time.Time
	endReason     string
	revokePending bool
	noticeAt      time.Time
}

func nullTime(t time.Time) sql.NullInt64 {
	return sql.NullInt64{Int64: unix(t), Valid: !t.IsZero()}
}

// No transition leads to invited, so the link token always goes. The inviting session is kept
// only into accepted, where giveOnAccept reads it once.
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

// Set by tests only: runs between a transition's read and its write.
var shareRace func(ctx context.Context, tx *sql.Tx, id string) error

func raced(ctx context.Context, tx *sql.Tx, id string) error {
	if shareRace == nil {
		return nil
	}
	return shareRace(ctx, tx, id)
}

func (d *DB) transition(ctx context.Context, id string, now time.Time, from From, decide func(s Share) (change, error)) (Share, error) {
	return d.transitionTx(ctx, id, now, from, func(_ *sql.Tx, s Share) (change, error) { return decide(s) })
}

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

// An address-bound invitation is only for a user whose email a trusted provider verified as
// that address, and never for its owner.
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

// Nothing is granted: the owner confirms (Activate).
func (d *DB) Accept(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string, now time.Time, from From) (Share, error) {
	return d.inviteeTransition(ctx, id, tokenHash, user, verifiedEmail, now, from,
		change{to: ShareAccepted, event: audit.ShareAccepted, acceptedAt: now})
}

// The decliner is recorded as the grantee, so the share is theirs to report.
func (d *DB) DeclineInvitation(ctx context.Context, id string, tokenHash []byte, user, verifiedEmail string, now time.Time, from From) (Share, error) {
	return d.inviteeTransition(ctx, id, tokenHash, user, verifiedEmail, now, from,
		change{to: ShareDeclined, event: audit.ShareDeclined})
}

func ownerOnly(s Share, owner string) error {
	if owner == "" || s.OwnerUserID != owner {
		return ErrNotFound
	}
	return nil
}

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

// Decided by the state in this transaction: deciding on an earlier read would let a confirm in
// between turn the decline into a conflict, answered as done while the share stays active.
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

type ShareTerms struct {
	GranteeUserID string
	Role          protocol.Role
	Lifetime      time.Duration
}

func (s Share) Terms() ShareTerms {
	return ShareTerms{GranteeUserID: s.GranteeUserID, Role: s.Role, Lifetime: s.Lifetime}
}

// The limit is counted in this transaction, so two confirms at once cannot both pass it. A refusal
// after the engine acknowledged leaves it holding a grant: the caller sends policy.revoke.
func (d *DB) Activate(ctx context.Context, id, owner string, terms ShareTerms, grantedAt, notAfter time.Time,
	activeLimit int64, from From) (Share, error) {
	return d.ActivateOnAccept(ctx, id, owner, terms, grantedAt, notAfter, activeLimit, from, OnAccept{})
}

// Two accounts holding the address make it ambiguous, so the owner's confirm decides.
type OnAccept struct {
	Holds func(User) bool
}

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

func (d *DB) EmailHolders(ctx context.Context, email string, holds func(User) bool) ([]string, error) {
	return emailHolders(ctx, d.db, email, holds)
}

// SQLite's lower() folds ASCII only, so every non-ASCII address is a candidate and holds decides.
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

func (d *DB) DismissShareNotice(ctx context.Context, id, owner string) error {
	res, err := d.exec(ctx, `UPDATE shares SET owner_notice_at = NULL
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

func revokeChange(s Share, actor, reason string) (change, error) {
	switch {
	case s.State == ShareActive:
		return change{to: ShareRevoked, event: audit.ShareRevoked, actor: actor, reason: reason, revokePending: true}, nil
	case s.State.Pending():
		return change{to: ShareCancelled, event: audit.ShareCancelled, actor: actor, reason: reason}, nil
	}
	return change{}, ErrConflict
}

func (d *DB) Revoke(ctx context.Context, id, owner string, now time.Time, from From) (Share, error) {
	return d.transition(ctx, id, now, from, func(s Share) (change, error) {
		if err := ownerOnly(s, owner); err != nil {
			return change{}, err
		}
		return revokeChange(s, owner, "")
	})
}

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

// Not revoke_pending when the engine can no longer hold the grant: machine removed or grant lost.
func endChange(s Share, reason string) (change, error) {
	if !s.State.Pending() && s.State != ShareActive {
		return change{}, ErrConflict
	}
	pending := s.State == ShareActive && reason != EndMachineRemoved && reason != EndLostOnMachine
	return change{to: ShareEnded, event: audit.ShareEnded, reason: reason, endReason: reason, revokePending: pending}, nil
}

func (d *DB) End(ctx context.Context, id, reason string, now time.Time, from From) (Share, error) {
	if !endReasons[reason] {
		return Share{}, fmt.Errorf("%w: end reason %q", ErrBadShare, reason)
	}
	return d.transition(ctx, id, now, from, func(s Share) (change, error) { return endChange(s, reason) })
}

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

func (d *DB) ScrubInviteEmails(ctx context.Context, now time.Time) (int64, error) {
	res, err := d.exec(ctx, `UPDATE shares SET invite_email = NULL, invite_sid = NULL
		WHERE invite_email IS NOT NULL AND ended_at IS NOT NULL AND ended_at <= ?`, unix(now.Add(-InviteEmailRetention)))
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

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

// Invitations addressed to the user's email are not theirs until accepted, and stay.
func (d *DB) RevokeSharesOfGrantee(ctx context.Context, userID string, now time.Time, from From) ([]Share, error) {
	return d.applyAll(ctx, now, from, func(s Share) (change, bool) {
		c, err := revokeChange(s, "", EndGranteeDisabled)
		return c, err == nil
	}, `SELECT `+shareCols+` FROM shares WHERE grantee_user_id = ? AND state IN ('accepted', 'active') ORDER BY id`, userID)
}

func (d *DB) ActiveSharesOfOwner(ctx context.Context, owner string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE owner_user_id = ? AND state = 'active'
		ORDER BY id`, owner)
}

func (d *DB) ActiveSharesForMachine(ctx context.Context, machineID string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND state = 'active'
		ORDER BY id`, machineID)
}

func (d *DB) RevokePendingForMachine(ctx context.Context, machineID string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE machine_id = ? AND revoke_pending = 1
		ORDER BY id`, machineID)
}

// policy.revoke carries at most 1000.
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

func (d *DB) ClearRevokePending(ctx context.Context, machineID string, ids []string) (int64, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	ph, args, err := idList(ids)
	if err != nil {
		return 0, err
	}
	res, err := d.exec(ctx, `UPDATE shares SET revoke_pending = 0 WHERE machine_id = ? AND revoke_pending = 1
		AND id IN (`+ph+`)`, append([]any{machineID}, args...)...)
	if err != nil {
		return 0, err
	}
	return res.RowsAffected()
}

// Nothing is pending revocation: the engine has no such grant.
func (d *DB) MarkLostOnMachine(ctx context.Context, machineID string, ids []string, now time.Time) ([]Share, error) {
	return d.EndActiveOnMachine(ctx, machineID, ids, EndLostOnMachine, now)
}

// For resource_gone the grant is still marked revoke_pending, so its ID is sent once more and
// tombstoned on the engine.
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

// No audit event: held is the engine's report, not anyone's act.
func (d *DB) SetShareHeld(ctx context.Context, machineID, id, held string) (bool, error) {
	if held != "" && held != HeldListenerChanged {
		return false, fmt.Errorf("%w: held %q", ErrBadShare, held)
	}
	res, err := d.exec(ctx, `UPDATE shares SET held = ? WHERE id = ? AND machine_id = ? AND state = 'active'
		AND resource_kind = 'app' AND held IS NOT ?`, nullStr(held), id, machineID, nullStr(held))
	if err != nil {
		return false, err
	}
	n, err := res.RowsAffected()
	return n > 0, err
}

// The caller passes clearHeld false when a snapshot reported it held since the repin was sent:
// the engine's word stands.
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

// typistConnectedSQL reads from the owner's own shares out, each through its own audit rows:
// never across every owner's connections, which are never trimmed. A share's role never changes.
const typistConnectedSQL = `SELECT s.id FROM shares s WHERE s.owner_user_id = ? AND s.role = 'terminal.typist'
	AND EXISTS (SELECT 1 FROM audit_events a WHERE a.grant_id = s.id AND a.type = ? AND a.reason = ?)`

// typistConnectedOnSQL is typistConnectedSQL for one of the owner's terminals.
const typistConnectedOnSQL = `SELECT EXISTS (SELECT 1 FROM shares s WHERE s.owner_user_id = ? AND s.machine_id = ?
	AND s.resource_id = ? AND s.role = 'terminal.typist'
	AND EXISTS (SELECT 1 FROM audit_events a WHERE a.grant_id = s.id AND a.type = ? AND a.reason = ?))`

// TypistConnectedOn says whether a guest ever connected under a share of the owner's terminal
// while it let them type, as TypistConnected does for each share.
func (d *DB) TypistConnectedOn(ctx context.Context, owner, machineID, resourceID string) (bool, error) {
	var on bool
	err := d.db.QueryRowContext(ctx, typistConnectedOnSQL, owner, machineID, resourceID,
		string(audit.ShareConnected), string(protocol.RoleTerminalTypist)).Scan(&on)
	return on, err
}

// TypistConnected names the owner's shares under which a guest connected while the share let
// them type, from the audit record of each connection the control plane made: that record is
// never trimmed and outlives the share's end, so a guest who typed and was removed still counts.
func (d *DB) TypistConnected(ctx context.Context, owner string) (map[string]bool, error) {
	rows, err := d.db.QueryContext(ctx, typistConnectedSQL,
		owner, string(audit.ShareConnected), string(protocol.RoleTerminalTypist))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	out := map[string]bool{}
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		out[id] = true
	}
	return out, rows.Err()
}

func (d *DB) ListOwnerShares(ctx context.Context, owner string) ([]Share, error) {
	return queryShares(ctx, d.db, `SELECT `+shareCols+` FROM shares WHERE owner_user_id = ?
		ORDER BY created_at DESC, id DESC LIMIT ?`, owner, MaxSharesListed)
}

// At most MaxInvitationsPerOwner from any one owner, so one owner cannot crowd out the others.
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
	err := q.QueryRowContext(ctx, `SELECT count(DISTINCT coalesce('u:' || grantee_user_id, 'e:' || invite_email,
		'i:' || id)) FROM shares WHERE machine_id = ? AND resource_id = ? AND state IN ('invited', 'accepted', 'active')`,
		machineID, resourceID).Scan(&n)
	return n, err
}

func (d *DB) CountInvitationsSince(ctx context.Context, owner string, since time.Time) (int64, error) {
	return countInvitationsSince(ctx, d.db, owner, since)
}

func (d *DB) CountPendingInvitations(ctx context.Context, owner string) (int64, error) {
	return countPending(ctx, d.db, owner)
}

func (d *DB) CountActiveShares(ctx context.Context, owner string) (int64, error) {
	return countActive(ctx, d.db, owner)
}

func countActive(ctx context.Context, q queryer, owner string) (int64, error) {
	var n int64
	err := q.QueryRowContext(ctx, `SELECT count(*) FROM shares WHERE owner_user_id = ? AND state = 'active'`,
		owner).Scan(&n)
	return n, err
}

func (d *DB) CountPeopleOnResource(ctx context.Context, machineID, resourceID string) (int64, error) {
	return countPeople(ctx, d.db, machineID, resourceID)
}

type ShareCounts struct {
	OwnedActive    int64
	ReceivedActive int64
}

func (d *DB) ShareCountsForUser(ctx context.Context, user string) (ShareCounts, error) {
	var c ShareCounts
	err := d.db.QueryRowContext(ctx, `SELECT
		(SELECT count(*) FROM shares WHERE owner_user_id = ? AND state = 'active'),
		(SELECT count(*) FROM shares WHERE grantee_user_id = ? AND state = 'active')`, user, user).
		Scan(&c.OwnedActive, &c.ReceivedActive)
	return c, err
}

// Anyone else, and a wrong or spent link, gets false exactly as for a share that does not
// exist. Nothing is spent.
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
