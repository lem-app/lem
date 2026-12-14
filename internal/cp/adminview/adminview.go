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

// Field for field with web/dashboard/src/admin/api/types.ts.
// No type here may hold a secret; the display name is on UserAccount only.
package adminview

import "time"

type Ms = int64

func MsOf(t time.Time) Ms { return t.UnixMilli() }

func MsPtr(t *time.Time) *Ms {
	if t == nil {
		return nil
	}
	m := t.UnixMilli()
	return &m
}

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
	Issuer          string `json:"-"`
}

type UserQuery struct {
	IDPrefix string
	Email    string
	Status   string
	Sort     string
	Desc     bool
	Offset   int
	Limit    int
	Month    string
	Now      time.Time
}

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
	Plan          string `json:"plan"`
}

type AllowEntryOfUser struct {
	ID        string `json:"id"`
	Kind      string `json:"kind"`
	CreatedMs Ms     `json:"created_ms"`
	BoundMs   *Ms    `json:"bound_ms"`
}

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
	Browser           string `json:"browser"`
}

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

type MonthBytes struct {
	Month       string `json:"month"`
	Bytes       int64  `json:"bytes"`
	SharedBytes int64  `json:"shared_bytes"`
}

// -1 is unlimited.
type Allowances struct {
	Own, Shared int64
}

type Workspace struct {
	Revision  int64 `json:"revision"`
	UpdatedMs Ms    `json:"updated_ms"`
}

type Override struct {
	Key   string
	Value int64
	SetAt int64
	Note  string
}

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

// Handlers send Client as the address's network (/24, /48), never the address.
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

type AuditQuery struct {
	Types      []string
	NotTypes   []string
	UserID     string
	MachineID  string
	Enrollment string
	Since      *time.Time
	Until      *time.Time
	Before     int64
	Limit      int
}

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

type MachineQuery struct {
	IDPrefix string
	Owner    string
	Search   string
	Status   string
	Online   *bool
	OnlineIs []string
	Version  string
	Sort     string
	Desc     bool
	Offset   int
	Limit    int
}

type VersionCount struct {
	Version string `json:"version"`
	Count   int    `json:"count"`
}

type MachineIdentity struct {
	MachineRow
	TenantID     string `json:"tenant_id"`
	PolicyEpoch  uint64 `json:"policy_epoch"`
	Fingerprint  string `json:"fingerprint"`
	EnrollmentID string `json:"enrollment_id"`
	PublicKey    []byte `json:"-"`
}

type MachineKey struct {
	Version     uint32 `json:"version"`
	Fingerprint string `json:"fingerprint"`
	State       string `json:"state"`
	AddedMs     Ms     `json:"added_ms"`
	PublicKey   []byte `json:"-"`
}

type Inventory struct {
	UpdatedMs Ms             `json:"updated_ms"`
	Seq       uint64         `json:"seq"`
	Terminals map[string]int `json:"terminals"`
	Apps      map[string]int `json:"apps"`
	Unknown   int            `json:"unknown"`
}

type MachineDetail struct {
	Machine    MachineIdentity
	Keys       []MachineKey
	Enrollment *EnrollmentRow
	Inventory  *Inventory
	Events     []AuditEvent
}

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

type EnrollmentQuery struct {
	Status string
	ID     string
	Offset int
	Limit  int
	Now    time.Time
}

// Never the entry's own email: an invited person's address is shown one entry at a time.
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

type Refusal struct {
	ID      int64  `json:"id"`
	AtMs    Ms     `json:"at_ms"`
	Network string `json:"network"`
}

type SignupUser struct {
	UserID    string `json:"user_id"`
	UserEmail string `json:"user_email"`
	Provider  string `json:"provider"`
	Status    string `json:"status"`
	CreatedMs Ms     `json:"created_ms"`
	Issuer    string `json:"-"`
}

type Signups struct {
	Entries          []AllowEntry
	EntriesTruncated bool
	Recent           []Refusal
	In24h, In7d      int
	WithoutEntry     []SignupUser
	RecentUsers      []SignupUser
	DisabledUsers    []SignupUser
}

type RelayTotal struct {
	Month string `json:"month"`
	Bytes int64  `json:"bytes"`
	Users int    `json:"users"`
}

type RelayUser struct {
	UserID         string  `json:"user_id"`
	UserEmail      string  `json:"user_email"`
	Pool           string  `json:"pool"`
	Bytes          int64   `json:"bytes"`
	Share          float64 `json:"share"`
	AllowanceBytes int64   `json:"allowance_bytes"`
	Overridden     bool    `json:"overridden"`
}

type MeterStream struct {
	Boot   string `json:"boot"`
	Seq    int64  `json:"seq"`
	SeenMs Ms     `json:"seen_ms"`
}

type Relay struct {
	Months           []string
	MonthBytes       int64
	MonthSharedBytes int64
	Totals           []RelayTotal
	Users            []RelayUser
	UsersMore        bool
	Streams          []MeterStream
	Over, Near       int
	ActiveUsers      int
	MonthQueried     string
}

type Overview struct {
	UsersTotal, UsersActive, UsersDisabled, UsersNew, UsersSignedIn int
	MachinesActive, MachinesRemoved, MachinesEnrolled               int
	Versions                                                        []VersionCount
	EnrollmentsPending, EnrollmentsNotPolling                       int
	InvitedNotSignedIn                                              int
	EventCounts                                                     map[string]int
	Truncated                                                       bool
	Daily                                                           []Daily
	RelayMonth                                                      int64
	RelayOver                                                       int
	RelayNear                                                       int
	ReportsInWindow, ReportsTotal                                   int
}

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

type Daily struct {
	Day              string `json:"day"`
	NewUsers         int    `json:"new_users"`
	SignIns          int    `json:"sign_ins"`
	MachinesEnrolled int    `json:"machines_enrolled"`
}

type Migration struct {
	Version   int    `json:"version"`
	Name      string `json:"name"`
	AppliedMs Ms     `json:"applied_ms"`
}

type SigningKey struct {
	KID         string `json:"kid"`
	State       string `json:"state"`
	CreatedMs   Ms     `json:"created_ms"`
	WithdrawnMs *Ms    `json:"withdrawn_ms"`
}

type Database struct {
	SchemaVersion int            `json:"schema_version"`
	SizeBytes     int64          `json:"size_bytes"`
	Migrations    []Migration    `json:"migrations"`
	Counts        map[string]int `json:"counts"`
}
