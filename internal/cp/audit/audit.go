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

// Package audit defines the control plane's audit events: a closed set of
// event types, each recorded with identifiers and a fixed reason code only.
// An event has no field that can carry a payload or a secret, and Validate
// refuses anything outside the identifier grammar, so a token or a display
// name cannot reach the log by mistake. The one user-typed text is a
// machine's alias, in its own two fields and only there (Alias,
// PreviousAlias), held to the wire label grammar: a machine confirmed or
// renamed records the name it had then, so the machine notices and the
// trail say what the owner saw at the time, whatever it is called later.
//
// The store implements Recorder; the next task's control channel records
// the machine events listed here through the same interface.
package audit

import (
	"context"
	"fmt"
	"regexp"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// Type is an audit event type.
type Type string

// The events ADR-0002 and ADR-0003 call for. Types the next task emits
// (control channel, connections) are listed so the set stays closed.
const (
	UserCreated          Type = "user.created"
	SignInSucceeded      Type = "session.created"
	SignInFailed         Type = "session.sign_in_failed"
	StepUpSucceeded      Type = "session.step_up"
	StepUpFailed         Type = "session.step_up_failed"
	SessionRevoked       Type = "session.revoked" // sign-out (ADR-0002 §10)
	EnrollmentStarted    Type = "enrollment.started"
	EnrollmentApproved   Type = "enrollment.approved"
	EnrollmentDenied     Type = "enrollment.denied" // the engine's reject: notifies the approver (§6)
	EnrollmentCodeLocked Type = "enrollment.user_code_locked"
	EnrollmentCodeFlood  Type = "enrollment.user_code_flood" // global wrong-code limit passed: alert, slowdown
	EnrollmentStartFlood Type = "enrollment.start_flood"     // global start limit passed: alert, slowdown
	EnrollmentBadConfirm Type = "enrollment.confirm_refused"
	MachineEnrolled      Type = "machine.enrolled"
	MachineKeyReplaced   Type = "machine.key_replaced" // "authorised by NAME, not by the old key" (§11)
	MachineRevoked       Type = "machine.revoked"
	MachineRenamed       Type = "machine.renamed"           // Alias the new name, PreviousAlias the old
	MachineCloneAlert    Type = "machine.clone_or_rollback" // §7.2
	MachineDuplicate     Type = "machine.duplicate_session" // §7.2
	MachineAuthFailed    Type = "machine.auth_failed"       // §7.1
	SigningKeyActivated  Type = "signing_key.activated"
	SigningKeyWithdrawn  Type = "signing_key.withdrawn"   // §11: epoch raised on every machine
	PermitRejectedByHost Type = "permit.rejected_by_host" // §8.3 reason codes
	ConnectionClientErr  Type = "connection.client_error" // §9

	// The sign-up allowlist and the operator's commands (ADR-0006 §7.2, R-2).
	// Entries are named by Entry; an email never reaches the audit table.
	AllowlistAdded   Type = "allowlist.added"      // `admin allow`; Reason "email" or "subject"
	AllowlistRemoved Type = "allowlist.removed"    // `admin disallow`
	AllowlistBound   Type = "allowlist.bound"      // an email entry's first match, bound to that (iss, sub)
	SignUpRefused    Type = "signup.refused"       // a sign-in no entry matches; kept to the newest MaxSignUpRefusals
	UserDisabled     Type = "user.disabled"        // `admin disallow`
	UserEnabled      Type = "user.enabled"         // a disabled user matched by an entry again
	EpochRaised      Type = "machine.epoch_raised" // `admin raise-epochs`, one per machine

	NoticesAcknowledged Type = "user.notices_acknowledged" // the machine-notices banner dismissed (ADR-0007 §3.4)

	// ADR-0010 §8.5's vocabulary, the part ADR-0011 §20 step 1 records.
	// The user whose limits changed is ActorID, as for user.disabled; the
	// Reason is what was set, as code formatted it: "<key>=<value>" for an
	// override ("relay=20GB"), "<key>.cleared" when one is removed,
	// "plan=<plan>" for a plan. The operator's note stays in the row.
	EntitlementSet Type = "entitlement.set" // `admin entitle` (ADR-0011 §10.3)
	// A report stored: its reporter, if a user, is ActorID; its category
	// the Reason. Its text never reaches the audit table.
	ReportReceived Type = "report.received" // ADR-0010 §9, ADR-0011 §12.3
	// The operator placed or lifted a legal hold on a report (`admin
	// hold-report`, ADR-0011 §12.5), in the transaction that changes it:
	// Reason "on=<report id>" or "off=<report id>". No actor: the operator
	// is not a Lem user.
	ReportHeld Type = "report.held"
	// The operator read account data on the admin dashboard (ADR-0012,
	// docs/design/admin.md §7): Reason is the view, the subject is in its
	// usual column (a user's tenant, a machine, an enrollment, an entry).
	// No actor: the operator is not a Lem user.
	AdminViewed Type = "admin.viewed"

	// ADR-0010 §8.5: a share's lifecycle, one event per state change, in
	// the transaction that makes it (internal/cp/store). Each names the
	// grant (GrantID), its resource (ResourceID), its machine and the
	// owner's tenant, and the grantee (GranteeID) once there is one. The
	// actor is whoever acted (the owner, the grantee or invitee), none for
	// what the control plane did on its own (expiry, a machine removed).
	// Reason is the role for invited and granted ("<role>.on_accept" for a
	// grant given on an email invitation's acceptance, ADR-0010 §18, with
	// the owner as actor and the inviting session), the end reason for
	// ended (resource_gone, machine_removed, lost_on_machine, ...), the
	// state reached for expired (invite_expired, expired), and why for a
	// revocation or cancellation the CP made (grantee_disabled).
	ShareInvited   Type = "share.invited"
	ShareAccepted  Type = "share.accepted"
	ShareDeclined  Type = "share.declined"
	ShareCancelled Type = "share.cancelled"
	ShareGranted   Type = "share.granted"
	ShareRevoked   Type = "share.revoked"
	ShareLeft      Type = "share.left"
	ShareExpired   Type = "share.expired"
	ShareEnded     Type = "share.ended"
	// An active share changed without changing who may use what (ADR-0013
	// §9.3): Reason "repin", the owner's Continue sharing of a held app
	// share, with the owner as actor.
	ShareUpdated Type = "share.updated"
	// A grantee's connection under a share: the grantee is the actor.
	ShareConnected Type = "share.connected"
	// Refused invitation attempts (a link or ID that resolves nothing, an
	// invitation for someone else), at most two per user per
	// InvitationFailureWindow: the window's first, and the one that
	// reaches the limit. The user is the actor; Reason is the refusal and
	// the count in the window so far, "not_found=1",
	// "invitation_mismatch=10".
	ShareInvitationRefused Type = "share.invitation_refused"
	// A resource opened in its own tab (ADR-0014 §14): one per successful
	// exchange, with the user as actor, the parent session, machine,
	// resource, the share (GrantID) for a guest, and the network.
	TabOpened Type = "tab.opened"
	// A refused exchange: Reason spent, expired, binding, signature,
	// access or no_record; actor and session are the code's. No path,
	// code, secret, binding, key or token is ever recorded.
	TabExchangeRefused Type = "tab.exchange_refused"
)

// MaxSignUpRefusals is how many signup.refused events the store keeps: any
// account at a provider can cause one, so the oldest go (ADR-0006 §7.2).
const MaxSignUpRefusals = 1000

var known = map[Type]bool{
	UserCreated: true, SignInSucceeded: true, SignInFailed: true, StepUpSucceeded: true,
	StepUpFailed: true, SessionRevoked: true, EnrollmentStarted: true, EnrollmentApproved: true,
	EnrollmentDenied: true, EnrollmentCodeLocked: true, EnrollmentBadConfirm: true,
	EnrollmentCodeFlood: true, EnrollmentStartFlood: true,
	MachineEnrolled: true, MachineKeyReplaced: true, MachineRevoked: true, MachineRenamed: true, MachineCloneAlert: true,
	MachineDuplicate: true, MachineAuthFailed: true, SigningKeyActivated: true,
	SigningKeyWithdrawn: true, PermitRejectedByHost: true, ConnectionClientErr: true,
	AllowlistAdded: true, AllowlistRemoved: true, AllowlistBound: true, SignUpRefused: true,
	UserDisabled: true, UserEnabled: true, EpochRaised: true, NoticesAcknowledged: true,
	EntitlementSet: true, ReportReceived: true, ReportHeld: true, AdminViewed: true,
	ShareInvited: true, ShareAccepted: true, ShareDeclined: true, ShareCancelled: true, ShareGranted: true,
	ShareRevoked: true, ShareLeft: true, ShareExpired: true, ShareEnded: true, ShareConnected: true,
	ShareInvitationRefused: true, ShareUpdated: true, TabOpened: true, TabExchangeRefused: true,
}

// Known reports whether t is one of the closed set of types.
func Known(t Type) bool { return known[t] }

// Types returns every known type, in no particular order.
func Types() []Type {
	out := make([]Type, 0, len(known))
	for t := range known {
		out = append(out, t)
	}
	return out
}

// Event is one audit record. Every field but Type is optional. IDs are the
// CP's own identifiers; Reason is a fixed code chosen by the caller, never
// text from a request; ClientIP is the request's address.
type Event struct {
	Type       Type
	ActorID    string // the user who acted (or approved)
	TenantID   string
	MachineID  string
	Enrollment string
	SessionSID string // the session's sid, never its cookie
	KID        string // a permit-signing key id
	Entry      string // a sign-up allowlist entry's id
	ClientIP   string
	Reason     string
	// Alias is the machine's alias at the event (machine.enrolled,
	// machine.key_replaced, machine.renamed: the new one); PreviousAlias
	// the one a rename replaced. Wire labels, never other text.
	Alias         string
	PreviousAlias string
	// The share events' grant (shr_…), its grantee's user ID and its
	// resource (trm_…): identifiers, as the other IDs.
	GrantID    string
	GranteeID  string
	ResourceID string
}

var (
	idRE = regexp.MustCompile(`^[\x21-\x7e]{1,255}$`)
	// A reason is a fixed code, optionally with one setting's value the
	// code formatted (entitlement.set's "relay=20GB"): letters and digits
	// only after the "=", so no request text fits. At most 64 bytes.
	reasonRE = regexp.MustCompile(`^[a-z0-9_.]+(=[A-Za-z0-9]+)?$`)
	ipRE     = regexp.MustCompile(`^[0-9a-fA-F:.]{1,45}(/[0-9]{1,3})?$`)
)

// Validate refuses unknown types and any field outside its grammar.
func (e Event) Validate() error {
	if !known[e.Type] {
		return fmt.Errorf("audit: unknown event type %q", e.Type)
	}
	for name, v := range map[string]string{
		"actor": e.ActorID, "tenant": e.TenantID, "machine": e.MachineID,
		"enrollment": e.Enrollment, "sid": e.SessionSID, "kid": e.KID, "entry": e.Entry,
		"grant": e.GrantID, "grantee": e.GranteeID, "resource": e.ResourceID,
	} {
		if v != "" && !idRE.MatchString(v) {
			return fmt.Errorf("audit: %s is not an identifier", name)
		}
	}
	if e.Reason != "" && (len(e.Reason) > 64 || !reasonRE.MatchString(e.Reason)) {
		return fmt.Errorf("audit: reason %q is not a fixed code", e.Reason)
	}
	if e.ClientIP != "" && !ipRE.MatchString(e.ClientIP) {
		return fmt.Errorf("audit: client IP is not an address")
	}
	for name, v := range map[string]string{"alias": e.Alias, "previous alias": e.PreviousAlias} {
		if v != "" && wire.ValidLabel(v) != nil {
			return fmt.Errorf("audit: %s is not a label", name)
		}
	}
	return nil
}

// RecordableAlias returns alias when Validate accepts it (a wire label),
// else "". A machine's stored alias may predate today's label grammar (too
// long, or a character labels no longer allow); an event that records
// such an alias as the one a machine had records no alias (NULL) instead
// of failing, so that the re-key or the rename to a valid name that
// carries it still goes through.
func RecordableAlias(alias string) string {
	if wire.ValidLabel(alias) != nil {
		return ""
	}
	return alias
}

// Recorder records audit events.
type Recorder interface {
	Record(ctx context.Context, e Event) error
}
