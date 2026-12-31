// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// Events carry identifiers and fixed reason codes only, so a token or display
// name cannot reach the log; the alias fields are the one user-typed text.
package audit

import (
	"context"
	"fmt"
	"regexp"

	"github.com/lem-app/lem/internal/protocol/wire"
)

type Type string

const (
	UserCreated          Type = "user.created"
	SignInSucceeded      Type = "session.created"
	SignInFailed         Type = "session.sign_in_failed"
	StepUpSucceeded      Type = "session.step_up"
	StepUpFailed         Type = "session.step_up_failed"
	SessionTrusted       Type = "session.trusted"
	SessionUntrusted     Type = "session.untrusted"
	SessionRevoked       Type = "session.revoked"
	EnrollmentStarted    Type = "enrollment.started"
	EnrollmentApproved   Type = "enrollment.approved"
	EnrollmentDenied     Type = "enrollment.denied"
	EnrollmentCodeLocked Type = "enrollment.user_code_locked"
	EnrollmentCodeFlood  Type = "enrollment.user_code_flood"
	EnrollmentStartFlood Type = "enrollment.start_flood"
	EnrollmentBadConfirm Type = "enrollment.confirm_refused"
	MachineEnrolled      Type = "machine.enrolled"
	MachineKeyReplaced   Type = "machine.key_replaced"
	MachineRevoked       Type = "machine.revoked"
	MachineRenamed       Type = "machine.renamed"
	MachineCloneAlert    Type = "machine.clone_or_rollback"
	MachineCopySeen      Type = "machine.copy_seen" // its owner said that it was them
	MachineDuplicate     Type = "machine.duplicate_session"
	MachineAuthFailed    Type = "machine.auth_failed"
	MachineAccessRevoked Type = "machine.access_revoked" // another machine's, to a service on this one
	SigningKeyActivated  Type = "signing_key.activated"
	SigningKeyWithdrawn  Type = "signing_key.withdrawn"
	PermitRejectedByHost Type = "permit.rejected_by_host"
	ConnectionClientErr  Type = "connection.client_error"

	// An email never reaches the audit table.
	AllowlistAdded   Type = "allowlist.added"
	AllowlistRemoved Type = "allowlist.removed"
	AllowlistBound   Type = "allowlist.bound"
	SignUpRefused    Type = "signup.refused"
	UserDisabled     Type = "user.disabled"
	UserEnabled      Type = "user.enabled"
	EpochRaised      Type = "machine.epoch_raised"

	NoticesAcknowledged Type = "user.notices_acknowledged"

	EntitlementSet Type = "entitlement.set"
	ReportReceived Type = "report.received"
	ReportHeld     Type = "report.held"
	AdminViewed    Type = "admin.viewed"

	ShareInvited           Type = "share.invited"
	ShareAccepted          Type = "share.accepted"
	ShareDeclined          Type = "share.declined"
	ShareCancelled         Type = "share.cancelled"
	ShareGranted           Type = "share.granted"
	ShareRevoked           Type = "share.revoked"
	ShareLeft              Type = "share.left"
	ShareExpired           Type = "share.expired"
	ShareEnded             Type = "share.ended"
	ShareUpdated           Type = "share.updated"
	ShareConnected         Type = "share.connected"
	ShareInvitationRefused Type = "share.invitation_refused"
	TabOpened              Type = "tab.opened"
	TabExchangeRefused     Type = "tab.exchange_refused"

	// The reason is the provider's slug; never an email.
	IdentityLinked     Type = "identity.linked"
	IdentityUnlinked   Type = "identity.unlinked"
	IdentityLinkFailed Type = "identity.link_failed"
)

// Any account at a provider can cause one, so the oldest go.
const MaxSignUpRefusals = 1000

var known = map[Type]bool{
	UserCreated: true, SignInSucceeded: true, SignInFailed: true, StepUpSucceeded: true,
	StepUpFailed: true, SessionTrusted: true, SessionUntrusted: true, SessionRevoked: true, EnrollmentStarted: true, EnrollmentApproved: true,
	EnrollmentDenied: true, EnrollmentCodeLocked: true, EnrollmentBadConfirm: true,
	EnrollmentCodeFlood: true, EnrollmentStartFlood: true,
	MachineEnrolled: true, MachineKeyReplaced: true, MachineRevoked: true, MachineRenamed: true, MachineCloneAlert: true, MachineCopySeen: true,
	MachineDuplicate: true, MachineAuthFailed: true, MachineAccessRevoked: true, SigningKeyActivated: true,
	SigningKeyWithdrawn: true, PermitRejectedByHost: true, ConnectionClientErr: true,
	AllowlistAdded: true, AllowlistRemoved: true, AllowlistBound: true, SignUpRefused: true,
	UserDisabled: true, UserEnabled: true, EpochRaised: true, NoticesAcknowledged: true,
	EntitlementSet: true, ReportReceived: true, ReportHeld: true, AdminViewed: true,
	ShareInvited: true, ShareAccepted: true, ShareDeclined: true, ShareCancelled: true, ShareGranted: true,
	ShareRevoked: true, ShareLeft: true, ShareExpired: true, ShareEnded: true, ShareConnected: true,
	ShareInvitationRefused: true, ShareUpdated: true, TabOpened: true, TabExchangeRefused: true,
	IdentityLinked: true, IdentityUnlinked: true, IdentityLinkFailed: true,
}

func Known(t Type) bool { return known[t] }

func Types() []Type {
	out := make([]Type, 0, len(known))
	for t := range known {
		out = append(out, t)
	}
	return out
}

// Reason is a fixed code chosen by the caller, never text from a request.
type Event struct {
	Type          Type
	ActorID       string
	TenantID      string
	MachineID     string
	Enrollment    string
	SessionSID    string // the session's sid, never its cookie
	KID           string
	Entry         string
	ClientIP      string
	Reason        string
	Alias         string
	PreviousAlias string
	GrantID       string
	GranteeID     string
	ResourceID    string
}

var (
	idRE = regexp.MustCompile(`^[\x21-\x7e]{1,255}$`)
	// Letters and digits only after the "=", so no request text fits.
	reasonRE = regexp.MustCompile(`^[a-z0-9_.]+(=[A-Za-z0-9]+)?$`)
	ipRE     = regexp.MustCompile(`^[0-9a-fA-F:.]{1,45}(/[0-9]{1,3})?$`)
)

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

// A stored alias may predate today's label grammar; recording none instead of
// failing lets the re-key or rename that carries it go through.
func RecordableAlias(alias string) string {
	if wire.ValidLabel(alias) != nil {
		return ""
	}
	return alias
}

type Recorder interface {
	Record(ctx context.Context, e Event) error
}
