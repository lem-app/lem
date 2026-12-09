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

// Package adminview holds the admin API's shapes (ADR-0012,
// docs/design/admin.md §6): what the read-only store (store.Reader) reads
// and the admin handlers (internal/cp/adminweb) send. Field for field with
// web/dashboard/src/admin/api/types.ts. Times are Unix milliseconds UTC
// (Ms), nil when never; sizes are bytes.
//
// No type here has a field for a secret: no cookie, code, challenge,
// continuity token, hash, permit, handle or key material, and no resource
// name from an inventory. The display name is on UserAccount (the User page)
// and nowhere else. A user's email and a machine's name sit beside the
// user's or machine's id wherever a page shows one (the operator's
// decisions of 2026-12-06), each in a field named for the id it belongs to
// (OwnerEmail beside OwnerUserID, MachineName beside MachineID, ...); ""
// when the user or machine is gone.
package adminview

import "time"

// Ms is a time as Unix milliseconds UTC.
type Ms = int64

// MsOf is t in milliseconds.
func MsOf(t time.Time) Ms { return t.UnixMilli() }

// MsPtr is t in milliseconds, nil for nil.
func MsPtr(t *time.Time) *Ms {
	if t == nil {
		return nil
	}
	m := t.UnixMilli()
	return &m
}

// UserRow is a user in the Users list: ids, counts and the email (the
// operator's decision of 2026-12-06), never the name.
type UserRow struct {
	ID              string `json:"id"`
	Email           string `json:"email"`
	Provider        string `json:"provider"`
	Status          string `json:"status"`
	CreatedMs       Ms     `json:"created_ms"`
	LastSeenMs      *Ms    `json:"last_seen_ms"`
	Machines        int    `json:"machines"`
	SessionsLive    int    `json:"sessions_live"`
	RelayMonthBytes int64  `json:"relay_month_bytes"`
	Plan            string `json:"plan"`
	// Issuer is the user's issuer URL, mapped to Provider by the handler.
	Issuer string `json:"-"`
}

// UserQuery selects users.
type UserQuery struct {
	IDPrefix string // a prefix of the id
	Email    string // a part of an address (lower-cased), or ""
	Status   string // "", active, disabled
	Sort     string // created, last_seen, relay, email
	Desc     bool
	Offset   int
	Limit    int
	Month    string // the relay month counted
	Now      time.Time
}

// UserAccount is the User page's account: the one place with the name.
type UserAccount struct {
	ID            string `json:"id"`
	Provider      string `json:"provider"`
	Issuer        string `json:"issuer"`
	Subject       string `json:"subject"`
	Email         string `json:"email"`
	EmailVerified bool   `json:"email_verified"`
	DisplayName   string `json:"display_name"`
	Status        string `json:"status"`
	CreatedMs     Ms     `json:"created_ms"`
	TenantID      string `json:"tenant_id"`
	Plan          string `json:"plan"` // users.plan (ADR-0011 §10.3)
}

// AllowEntryOfUser is an allowlist entry bound to a user.
type AllowEntryOfUser struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"` // email, subject
	CreatedMs Ms     `json:"created_ms"`
	BoundMs   *Ms    `json:"bound_ms"`
}

// SessionRow is one sign-in session: its sid (an id), never its cookie.
type SessionRow struct {
	SID               string `json:"sid"`
	CreatedMs         Ms     `json:"created_ms"`
	LastSeenMs        Ms     `json:"last_seen_ms"`
	LastAuthMs        Ms     `json:"last_auth_ms"`
	IdleExpiresMs     Ms     `json:"idle_expires_ms"`
	AbsoluteExpiresMs Ms     `json:"absolute_expires_ms"`
	RevokedMs         *Ms    `json:"revoked_ms"`
	Live              bool   `json:"live"`
	Network           string `json:"network"`
	Browser           string `json:"browser"` // the sign-in's browser (sessions' column of it)
}

// UserMachine is one of a user's machines, on the User page.
type UserMachine struct {
	ID            string `json:"id"`
	Alias         string `json:"alias"`
	Status        string `json:"status"`
	Online        bool   `json:"online"`
	EngineVersion string `json:"engine_version"`
	Behind        bool   `json:"behind"`
	EnrolledMs    Ms     `json:"enrolled_ms"`
	LastSeenMs    *Ms    `json:"last_seen_ms"`
}

// MonthBytes is a user's relay month: the bytes of the own pool (their own
// machines) and of the shared pool (what is shared with them).
type MonthBytes struct {
	Month       string `json:"month"`
	Bytes       int64  `json:"bytes"`
	SharedBytes int64  `json:"shared_bytes"`
}

// Allowances are the plan's relay allowances, before any user's override
// (-1 unlimited): Own for users' own machines, Shared for what is shared
// with them (ADR-0015 §8.4).
type Allowances struct {
	Own, Shared int64
}

// Workspace is when a user's workspace was last saved: never its tabs.
type Workspace struct {
	Revision  int64 `json:"revision"`
	UpdatedMs Ms    `json:"updated_ms"`
}

// Override is one limit the operator set for a user
// (entitlement_overrides); the handler formats it with its key.
type Override struct {
	Key   string
	Value int64
	SetAt int64 // Unix seconds
	Note  string
}

// UserDetail is what the store reads for the User page.
type UserDetail struct {
	User      UserAccount
	Overrides []Override
	Entries   []AllowEntryOfUser
	Sessions  []SessionRow
	Machines  []UserMachine
	Relay     []MonthBytes
	Workspace *Workspace
	Events    []AuditEvent
}

// AuditEvent is one audit row. The handlers send Client as the address's
// network (/24, /48), never the address; Alias and PreviousAlias (the
// machine's name at the event) are blank in the audit log, a list, which
// shows the machine's name now (MachineName).
type AuditEvent struct {
	ID            int64  `json:"id"`
	AtMs          Ms     `json:"at_ms"`
	Type          string `json:"type"`
	ActorUserID   string `json:"actor_user_id"`
	ActorEmail    string `json:"actor_email"`
	TenantID      string `json:"tenant_id"`
	MachineID     string `json:"machine_id"`
	MachineName   string `json:"machine_name"`
	EnrollmentID  string `json:"enrollment_id"`
	SessionSID    string `json:"session_sid"`
	KID           string `json:"kid"`
	EntryID       string `json:"entry_id"`
	Client        string `json:"client"`
	Reason        string `json:"reason"`
	Alias         string `json:"alias"`
	PreviousAlias string `json:"previous_alias"`
}

// AuditQuery selects audit events, newest first.
type AuditQuery struct {
	Types      []string // any of these; empty: any type
	NotTypes   []string // none of these
	UserID     string   // acted, or in the user's tenant
	MachineID  string
	Enrollment string
	Since      *time.Time
	Until      *time.Time
	Before     int64 // events with a smaller id; 0: from the newest
	Limit      int
}

// MachineRow is a machine in a list: its name (the alias its owner gave
// it) and its owner's email beside their ids.
type MachineRow struct {
	ID            string `json:"id"`
	Name          string `json:"name"`
	OwnerUserID   string `json:"owner_user_id"`
	OwnerEmail    string `json:"owner_email"`
	Status        string `json:"status"`
	Online        bool   `json:"online"`
	EngineVersion string `json:"engine_version"`
	Behind        bool   `json:"behind"`
	KeyVersion    uint32 `json:"key_version"`
	EnrolledMs    Ms     `json:"enrolled_ms"`
	LastSeenMs    *Ms    `json:"last_seen_ms"`
	RevokedMs     *Ms    `json:"revoked_ms"`
}

// MachineQuery selects machines.
type MachineQuery struct {
	IDPrefix string
	Owner    string
	// Search is a part of the machine's name or of its owner's email
	// (lower-cased), or "".
	Search   string
	Status   string   // "", active, revoked
	Online   *bool    // nil: either
	OnlineIs []string // the machines online now (the hub's), for Online
	Version  string   // exact engine_version; "" any
	Sort     string   // enrolled, last_seen, version, name, owner
	Desc     bool
	Offset   int
	Limit    int
}

// VersionCount is how many active machines run a version.
type VersionCount struct {
	Version string `json:"version"`
	Count   int    `json:"count"`
}

// MachineIdentity is the Machine page's machine.
type MachineIdentity struct {
	MachineRow
	TenantID     string `json:"tenant_id"`
	PolicyEpoch  uint64 `json:"policy_epoch"`
	Fingerprint  string `json:"fingerprint"`
	EnrollmentID string `json:"enrollment_id"`
	PublicKey    []byte `json:"-"`
}

// MachineKey is one key a machine held.
type MachineKey struct {
	Version     uint32 `json:"version"`
	Fingerprint string `json:"fingerprint"`
	State       string `json:"state"`
	AddedMs     Ms     `json:"added_ms"`
	PublicKey   []byte `json:"-"`
}

// Inventory is a machine's resources as counts only.
type Inventory struct {
	UpdatedMs Ms             `json:"updated_ms"`
	Seq       uint64         `json:"seq"`
	Terminals map[string]int `json:"terminals"`
	Apps      map[string]int `json:"apps"`
	Unknown   int            `json:"unknown"`
}

// MachineDetail is what the store reads for the Machine page.
type MachineDetail struct {
	Machine    MachineIdentity
	Keys       []MachineKey
	Enrollment *EnrollmentRow
	Inventory  *Inventory
	Events     []AuditEvent
}

// EnrollmentRow is an enrollment: no hostname, address or code.
type EnrollmentRow struct {
	ID                  string `json:"id"`
	Status              string `json:"status"`
	Expired             bool   `json:"expired"`
	NotPolling          bool   `json:"not_polling"`
	OS                  string `json:"os"`
	EngineVersion       string `json:"engine_version"`
	Network             string `json:"network"`
	CreatedMs           Ms     `json:"created_ms"`
	ExpiresMs           Ms     `json:"expires_ms"`
	ApprovedMs          *Ms    `json:"approved_ms"`
	ConsumedMs          *Ms    `json:"consumed_ms"`
	LastPollMs          *Ms    `json:"last_poll_ms"`
	ApproverUserID      string `json:"approver_user_id"`
	ApproverEmail       string `json:"approver_email"`
	MachineID           string `json:"machine_id"`
	MachineName         string `json:"machine_name"`
	ReplacesMachineID   string `json:"replaces_machine_id"`
	ReplacesMachineName string `json:"replaces_machine_name"`
}

// EnrollmentQuery selects enrollments, newest first.
type EnrollmentQuery struct {
	Status string
	ID     string
	Offset int
	Limit  int
	Now    time.Time
}

// AllowEntry is an allowlist entry in the Sign-ups list: never the
// entry's own email (an invited person's address, shown one entry at a
// time); the email of the user it is bound to, beside UserID.
type AllowEntry struct {
	ID            string `json:"id"`
	Provider      string `json:"provider"`
	Kind          string `json:"kind"`
	Subject       string `json:"subject"`
	UserID        string `json:"user_id"`
	UserEmail     string `json:"user_email"`
	UserStatus    string `json:"user_status"`
	CreatedMs     Ms     `json:"created_ms"`
	BoundMs       *Ms    `json:"bound_ms"`
	RemoveCommand string `json:"remove_command"`
	Issuer        string `json:"-"`
	HasEmail      bool   `json:"-"`
}

// Refusal is a refused sign-up: when, and from which network.
type Refusal struct {
	ID      int64  `json:"id"`
	AtMs    Ms     `json:"at_ms"`
	Network string `json:"network"`
}

// SignupUser is a user as the Sign-ups page lists them: one no allowlist
// entry admits, one of the newest, or a disabled one.
type SignupUser struct {
	UserID    string `json:"user_id"`
	UserEmail string `json:"user_email"`
	Provider  string `json:"provider"`
	Status    string `json:"status"`
	CreatedMs Ms     `json:"created_ms"`
	Issuer    string `json:"-"`
}

// Signups is what the store reads for the Sign-ups page.
type Signups struct {
	Entries          []AllowEntry
	EntriesTruncated bool
	Recent           []Refusal
	In24h, In7d      int
	WithoutEntry     []SignupUser
	// RecentUsers are the newest 50 users, entry or not; DisabledUsers the
	// newest 500 disabled ones.
	RecentUsers   []SignupUser
	DisabledUsers []SignupUser
}

// RelayTotal is one month's relayed bytes over every user.
type RelayTotal struct {
	Month string `json:"month"`
	Bytes int64  `json:"bytes"`
	Users int    `json:"users"`
}

// RelayUser is one user's bytes of one pool in a month.
type RelayUser struct {
	UserID    string  `json:"user_id"`
	UserEmail string  `json:"user_email"`
	Pool      string  `json:"pool"` // "own" or "shared"
	Bytes     int64   `json:"bytes"`
	Share     float64 `json:"share"` // of the user's allowance of the pool; 0 when unlimited
	// AllowanceBytes is the user's allowance of the pool (-1 unlimited);
	// Overridden when the operator set it.
	AllowanceBytes int64 `json:"allowance_bytes"`
	Overridden     bool  `json:"overridden"`
}

// MeterStream is one coturn process's report stream.
type MeterStream struct {
	Boot   string `json:"boot"` // a prefix of the boot id
	Seq    int64  `json:"seq"`
	SeenMs Ms     `json:"seen_ms"`
}

// Relay is what the store reads for the Relay page.
type Relay struct {
	Months           []string
	MonthBytes       int64 // both pools
	MonthSharedBytes int64 // the shared pool's part of MonthBytes
	Totals           []RelayTotal
	Users            []RelayUser
	UsersMore        bool
	Streams          []MeterStream
	Over, Near       int // users with a pool over (near) its allowance, each once
	ActiveUsers      int
	MonthQueried     string
}

// Overview is what the store reads for the Overview page.
type Overview struct {
	UsersTotal, UsersActive, UsersDisabled, UsersNew, UsersSignedIn int
	MachinesActive, MachinesRemoved, MachinesEnrolled               int
	Versions                                                        []VersionCount
	EnrollmentsPending, EnrollmentsNotPolling                       int
	InvitedNotSignedIn                                              int
	// EventCounts are the audit events in the window by type, over the
	// newest MaxEventScan events; Truncated when the window reaches past them.
	EventCounts map[string]int
	Truncated   bool
	Daily       []Daily
	RelayMonth  int64
	RelayOver   int
	RelayNear   int
	// Reports received in the window, and kept in all.
	ReportsInWindow, ReportsTotal int
}

// ReportRow is an abuse report without its text (ADR-0010 §9).
type ReportRow struct {
	ID             string `json:"id"`
	CreatedMs      Ms     `json:"created_ms"`
	Reason         string `json:"reason"`
	ReporterUserID string `json:"reporter_user_id"`
	ReporterEmail  string `json:"reporter_email"`
	SubjectUserID  string `json:"subject_user_id"`
	SubjectEmail   string `json:"subject_email"`
	SubjectGrantID string `json:"subject_grant_id"`
	TextBytes      int    `json:"text_bytes"`
}

// Daily is one UTC day's counts.
type Daily struct {
	Day              string `json:"day"`
	NewUsers         int    `json:"new_users"`
	SignIns          int    `json:"sign_ins"`
	MachinesEnrolled int    `json:"machines_enrolled"`
}

// Migration is one applied schema step.
type Migration struct {
	Version   int    `json:"version"`
	Name      string `json:"name"`
	AppliedMs Ms     `json:"applied_ms"`
}

// SigningKey is a permit-signing key's public state.
type SigningKey struct {
	KID         string `json:"kid"`
	State       string `json:"state"`
	CreatedMs   Ms     `json:"created_ms"`
	WithdrawnMs *Ms    `json:"withdrawn_ms"`
}

// Database is the System page's database.
type Database struct {
	SchemaVersion int            `json:"schema_version"`
	SizeBytes     int64          `json:"size_bytes"`
	Migrations    []Migration    `json:"migrations"`
	Counts        map[string]int `json:"counts"`
}
