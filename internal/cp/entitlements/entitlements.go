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

// Package entitlements is the one lookup of a user's limits (ADR-0011
// §10.3): every "Entitlement" row of ADR-0011 §10.1's limits table, for
// shares and publications alike, and the user's own relay allowance
// (ADR-0006 Appendix C) are read through For, so that an operator's
// override or a future plan changes them without a release. The "Fixed"
// rows of that table are safety rules no plan changes and are not here.
//
// A user's limits are the plan's (users.plan; "free" is the only plan this
// release knows, and a plan it does not know gets the free plan's limits),
// then each override of entitlement_overrides, one limit for one user,
// set with `lem-control admin entitle`.
//
// The free plan's values come from the deployment (ADR-0011 §20 step 2,
// decided 2026-12-04): control.json's "plans" block names every limit of
// plans.free (the hosted service sets ADR-0011 §10.1's figures, FreePlan);
// a deployment with no plans block enforces no sharing or publishing limit
// (Unconfigured: "self-hosted means unlimited"). With a plans block, a
// plan this release does not know gets the configured free plan's limits,
// never unlimited. The relay allowances are never in the plans block: they
// stay what the deployment configures (control.json turn.allowance,
// LEM_TURN_ALLOWANCE in the bundle, for the user's own machines; and
// turn.shared_allowance, LEM_TURN_SHARED_ALLOWANCE, for what is shared with
// the user, by default the same, ADR-0015 §8.4): without turn.allowance,
// relay is unlimited and unmetered, as before.
package entitlements

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"strconv"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/store"
)

// Unlimited is a count or byte limit that does not limit.
const Unlimited int64 = -1

// Free is the only plan this release knows.
const Free = "free"

// MaxGrantDays is ADR-0011 §10.1's fixed "longest grant at the engine":
// no plan or override lets a publication live longer.
const MaxGrantDays = 90

// maxBytes keeps a byte limit within the wire's u53.
const maxBytes = int64(1) << 53

// Entitlements are one user's limits: ADR-0011 §10.1's entitlement rows,
// typed. A count or a byte limit is Unlimited or at least 0 (0 allows
// none: an operator suspends a user's publishing by setting Publications
// to 0, §12.2).
type Entitlements struct {
	// Plan is the user's plan as stored; one this release does not know
	// has the free plan's limits.
	Plan string

	// Shares (ADR-0010).
	InvitationsPerDay  int64 // invitations created, per owner per day
	PendingInvitations int64 // pending invitations sent, per owner
	ActiveShares       int64 // per owner
	PeoplePerResource  int64 // people per shared resource
	GuestConnections   int64 // guest connections at once, per resource

	// Publications (ADR-0011).
	Publications             int64         // active publications
	PublicationCreatesPerDay int64         // per user per day
	PublicationMaxLifetime   time.Duration // the longest a publication may be set to live
	VisitorsPerPublication   int64         // visitors at once, carried in the grant
	VisitorsPerEngine        int64         // visitors at once, per engine
	VisitorRelayBytes        int64         // visitor relay per user per UTC month, its own pool
	PeoplePerPublication     int64         // "specific people"
	WarningPage              bool          // on for link and public publications
	CustomHostnames          int64         // phase 2
	APIAccess                bool          // phase 3: API and webhook access

	// Both.
	RelayBytes int64 // the user's own relay per UTC month (ADR-0006 §3.6)
	// SharedRelayBytes is the user's relay per UTC month for what is shared
	// with them (ADR-0015 §8.4, O-11): its own pool, so that a shared app
	// cannot spend what the user's own machines need.
	SharedRelayBytes int64
}

// Kind is how a key's value is written and checked.
type Kind int

const (
	// Count is a whole number, or unlimited.
	Count Kind = iota
	// Bytes is a byte count (a whole number of MB or GB allowed), or
	// unlimited.
	Bytes
	// Days is a whole number of days, 0 to MaxGrantDays.
	Days
	// Switch is on or off.
	Switch
)

// Key is one overridable limit: its name in entitlement_overrides and in
// `admin entitle`, and the field it sets.
type Key struct {
	Name string
	Kind Kind
	Doc  string
	get  func(*Entitlements) int64
	set  func(*Entitlements, int64)
}

func count(f func(*Entitlements) *int64) (func(*Entitlements) int64, func(*Entitlements, int64)) {
	return func(e *Entitlements) int64 { return *f(e) }, func(e *Entitlements, v int64) { *f(e) = v }
}

func key(name string, kind Kind, doc string, f func(*Entitlements) *int64) Key {
	g, s := count(f)
	return Key{Name: name, Kind: kind, Doc: doc, get: g, set: s}
}

// Keys are every overridable limit, in the order of ADR-0011 §10.1.
var Keys = []Key{
	key("invitations_per_day", Count, "invitations created per day",
		func(e *Entitlements) *int64 { return &e.InvitationsPerDay }),
	key("invitations_pending", Count, "pending invitations sent",
		func(e *Entitlements) *int64 { return &e.PendingInvitations }),
	key("shares", Count, "active shares", func(e *Entitlements) *int64 { return &e.ActiveShares }),
	key("people_per_resource", Count, "people per shared resource",
		func(e *Entitlements) *int64 { return &e.PeoplePerResource }),
	key("guest_connections", Count, "guest connections at once per resource",
		func(e *Entitlements) *int64 { return &e.GuestConnections }),
	key("publications", Count, "active publications", func(e *Entitlements) *int64 { return &e.Publications }),
	key("publication_creates_per_day", Count, "publication creates per day",
		func(e *Entitlements) *int64 { return &e.PublicationCreatesPerDay }),
	{Name: "publication_days", Kind: Days, Doc: "longest publication lifetime, in days",
		get: func(e *Entitlements) int64 { return int64(e.PublicationMaxLifetime / (24 * time.Hour)) },
		set: func(e *Entitlements, v int64) { e.PublicationMaxLifetime = time.Duration(v) * 24 * time.Hour }},
	key("visitors_per_publication", Count, "visitors at once per publication",
		func(e *Entitlements) *int64 { return &e.VisitorsPerPublication }),
	key("visitors_per_engine", Count, "visitors at once per engine",
		func(e *Entitlements) *int64 { return &e.VisitorsPerEngine }),
	key("visitor_relay", Bytes, "visitor relay per UTC month",
		func(e *Entitlements) *int64 { return &e.VisitorRelayBytes }),
	key("people_per_publication", Count, "people per publication",
		func(e *Entitlements) *int64 { return &e.PeoplePerPublication }),
	{Name: "warning_page", Kind: Switch, Doc: "warning page on link and public publications",
		get: func(e *Entitlements) int64 { return boolInt(e.WarningPage) },
		set: func(e *Entitlements, v int64) { e.WarningPage = v == 1 }},
	key("custom_hostnames", Count, "custom hostnames", func(e *Entitlements) *int64 { return &e.CustomHostnames }),
	{Name: "api_access", Kind: Switch, Doc: "API and webhook access",
		get: func(e *Entitlements) int64 { return boolInt(e.APIAccess) },
		set: func(e *Entitlements, v int64) { e.APIAccess = v == 1 }},
	key("relay", Bytes, "relay to their own machines per UTC month (to cut a user, set relay_shared too)", func(e *Entitlements) *int64 { return &e.RelayBytes }),
	key("relay_shared", Bytes, "relay for what is shared with them per UTC month",
		func(e *Entitlements) *int64 { return &e.SharedRelayBytes }),
}

// IsRelay reports whether k is one of the relay allowances: set by the
// deployment (turn.allowance, turn.shared_allowance), never by a plan.
func (k Key) IsRelay() bool { return k.Name == relayKey || k.Name == sharedRelayKey }

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

// KeyByName returns the key called name.
func KeyByName(name string) (Key, bool) {
	for _, k := range Keys {
		if k.Name == name {
			return k, true
		}
	}
	return Key{}, false
}

// Get is e's value of k, as an override stores it.
func (k Key) Get(e Entitlements) int64 { return k.get(&e) }

// Valid reports whether v is a value k takes.
func (k Key) Valid(v int64) bool {
	switch k.Kind {
	case Count:
		return v >= Unlimited && v <= maxBytes
	case Bytes:
		return v >= Unlimited && v <= maxBytes
	case Days:
		return v >= 0 && v <= MaxGrantDays
	case Switch:
		return v == 0 || v == 1
	}
	return false
}

// Parse reads a value of k as the operator writes it: "unlimited" or a
// whole number for a count; "unlimited", 0 or a byte count (bytes, or a
// whole number of MB or GB) for bytes; a whole number of days; on or off.
func (k Key) Parse(s string) (int64, error) {
	bad := func(what string) error { return fmt.Errorf("%s=%q: %s takes %s", k.Name, s, k.Name, what) }
	switch k.Kind {
	case Count:
		if s == "unlimited" {
			return Unlimited, nil
		}
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || !k.Valid(n) || n < 0 {
			return 0, bad("a whole number or unlimited")
		}
		return n, nil
	case Bytes:
		switch s {
		case "unlimited":
			return Unlimited, nil
		case "0":
			return 0, nil
		}
		n, err := config.ParseBytes(s)
		if err != nil {
			return 0, bad("unlimited, 0, or bytes (a whole number, or of MB or GB, as 7GB)")
		}
		return n, nil
	case Days:
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || !k.Valid(n) {
			return 0, bad(fmt.Sprintf("a whole number of days from 0 to %d (the engine's longest grant)", MaxGrantDays))
		}
		return n, nil
	case Switch:
		switch s {
		case "on":
			return 1, nil
		case "off":
			return 0, nil
		}
		return 0, bad("on or off")
	}
	return 0, bad("nothing")
}

// Format writes v as Parse reads it.
func (k Key) Format(v int64) string {
	switch {
	case k.Kind == Switch && v == 1:
		return "on"
	case k.Kind == Switch:
		return "off"
	case v == Unlimited:
		return "unlimited"
	case k.Kind == Days:
		return strconv.FormatInt(v, 10) + "d"
	case k.Kind == Bytes && v > 0 && v%1_000_000_000 == 0:
		return strconv.FormatInt(v/1_000_000_000, 10) + "GB"
	case k.Kind == Bytes && v > 0 && v%1_000_000 == 0:
		return strconv.FormatInt(v/1_000_000, 10) + "MB"
	}
	return strconv.FormatInt(v, 10)
}

// FreePlan is ADR-0011 §10.1's Free column, the figures the hosted
// deployment's plans block sets (internal/cp/config/example.json), with
// the user's own relay at relay (Unlimited when the deployment sets no
// allowance), and the relay for what is shared with the user the same
// (New sets it to turn.shared_allowance when the deployment sets one). A
// deployment's own free plan is its plans block's, or Unconfigured without
// one (New).
func FreePlan(relay int64) Entitlements {
	return Entitlements{
		Plan:               Free,
		InvitationsPerDay:  20,
		PendingInvitations: 20,
		ActiveShares:       25,
		PeoplePerResource:  10,
		GuestConnections:   8,

		Publications:             3,
		PublicationCreatesPerDay: 20,
		PublicationMaxLifetime:   30 * 24 * time.Hour,
		VisitorsPerPublication:   20,
		VisitorsPerEngine:        50,
		VisitorRelayBytes:        5_000_000_000,
		PeoplePerPublication:     10,
		WarningPage:              true,
		CustomHostnames:          1,
		APIAccess:                false,

		RelayBytes:       relay,
		SharedRelayBytes: relay,
	}
}

// Unconfigured is the free plan of a deployment with no plans block
// ("self-hosted means unlimited", ADR-0011 §10.3): every count and byte
// limit of sharing and publishing Unlimited, a publication's lifetime the
// engine's longest grant (MaxGrantDays, a fixed rule no plan lifts), and
// the two switches as on the hosted plan (the warning page on, API access
// off: they are safety defaults, not quantities). relay is the user's own
// relay allowance and that for what is shared with them, as for FreePlan.
func Unconfigured(relay int64) Entitlements {
	return Entitlements{
		Plan:               Free,
		InvitationsPerDay:  Unlimited,
		PendingInvitations: Unlimited,
		ActiveShares:       Unlimited,
		PeoplePerResource:  Unlimited,
		GuestConnections:   Unlimited,

		Publications:             Unlimited,
		PublicationCreatesPerDay: Unlimited,
		PublicationMaxLifetime:   MaxGrantDays * 24 * time.Hour,
		VisitorsPerPublication:   Unlimited,
		VisitorsPerEngine:        Unlimited,
		VisitorRelayBytes:        Unlimited,
		PeoplePerPublication:     Unlimited,
		WarningPage:              true,
		CustomHostnames:          Unlimited,
		APIAccess:                false,

		RelayBytes:       relay,
		SharedRelayBytes: relay,
	}
}

// PlanValues is e written as a plans block's plan: every key but the relay
// allowances, each value as the block takes it ("20", "unlimited", "5GB",
// "30", "on").
func (e Entitlements) PlanValues() map[string]string {
	out := make(map[string]string, len(Keys)-2)
	for _, k := range Keys {
		switch {
		case k.IsRelay():
		case k.Kind == Days:
			out[k.Name] = strconv.FormatInt(k.Get(e), 10) // Format's "30d" is for people
		default:
			out[k.Name] = k.Format(k.Get(e))
		}
	}
	return out
}

// KnownPlan reports whether this release knows plan.
func KnownPlan(plan string) bool { return plan == Free }

// relayKey and sharedRelayKey are the keys a plans block may not name: the
// relay allowances stay turn.allowance and turn.shared_allowance (ADR-0006
// Appendix C; ADR-0015 §8.4), with their own fail-closed meter.
const (
	relayKey       = "relay"
	sharedRelayKey = "relay_shared"
)

// parsePlan reads one plan of the plans block onto the deployment's relay
// allowances (relay, shared): every key but the relay allowances named,
// each value one its key takes, nothing else.
func parsePlan(name string, values map[string]string, relay, shared int64) (Entitlements, error) {
	e := Unconfigured(relay)
	e.SharedRelayBytes = shared
	e.Plan = name
	var errs []error
	for k := range values {
		if k == relayKey {
			errs = append(errs, fmt.Errorf("plans.%s.relay: the relay allowance is turn.allowance, not a plan's", name))
		} else if k == sharedRelayKey {
			errs = append(errs, fmt.Errorf("plans.%s.relay_shared: the shared relay allowance is turn.shared_allowance, not a plan's", name))
		} else if _, ok := KeyByName(k); !ok {
			errs = append(errs, fmt.Errorf("plans.%s.%s: no such limit (keys: %s)", name, k, KeyNames()))
		}
	}
	for _, k := range Keys {
		if k.IsRelay() {
			continue
		}
		s, ok := values[k.Name]
		if !ok {
			errs = append(errs, fmt.Errorf("plans.%s.%s is missing: a plan names every limit but relay and relay_shared", name, k.Name))
			continue
		}
		v, err := k.Parse(s)
		if err != nil {
			errs = append(errs, fmt.Errorf("plans.%s.%w", name, err))
			continue
		}
		k.set(&e, v)
	}
	if len(errs) > 0 {
		return Entitlements{}, fmt.Errorf("config: %w", errors.Join(errs...))
	}
	return e, nil
}

// freeOf is the deployment's free plan: the plans block's, or
// Unconfigured without one. The relay for what is shared with a user is
// turn.shared_allowance, or, when the deployment sets none, the same as
// the user's own (turn.allowance).
func freeOf(cfg *config.Config) (Entitlements, error) {
	relay, shared := Unlimited, Unlimited
	if cfg != nil && cfg.TURN.Allowance > 0 {
		relay, shared = cfg.TURN.Allowance, cfg.TURN.Allowance
		if cfg.TURN.SharedAllowance > 0 {
			shared = cfg.TURN.SharedAllowance
		}
	}
	if cfg == nil || cfg.Plans == nil {
		e := Unconfigured(relay)
		e.SharedRelayBytes = shared
		return e, nil
	}
	for name := range cfg.Plans {
		if name != Free {
			return Entitlements{}, fmt.Errorf("config: plans.%s: this release knows one plan, %q", name, Free)
		}
	}
	free, ok := cfg.Plans[Free]
	if !ok {
		return Entitlements{}, fmt.Errorf("config: plans must hold %q", Free)
	}
	return parsePlan(Free, free, relay, shared)
}

// CheckConfig refuses a plans block this release cannot apply (a key it
// does not know or that is missing, relay, a value its key does not take,
// a plan other than free): the control plane, and every admin command,
// stop on it at start-up rather than run with limits other than those
// written.
func CheckConfig(cfg *config.Config) error {
	_, err := freeOf(cfg)
	return err
}

// Lookup reads users' entitlements.
type Lookup struct {
	db         *store.DB
	free       Entitlements
	configured bool
}

// New returns the lookup of a deployment: the free plan is the plans
// block's, or Unconfigured without one; its relay allowance is the
// configured turn.allowance, Unlimited when that is absent. An error is
// CheckConfig's.
func New(db *store.DB, cfg *config.Config) (*Lookup, error) {
	free, err := freeOf(cfg)
	if err != nil {
		return nil, err
	}
	return &Lookup{db: db, free: free, configured: cfg != nil && cfg.Plans != nil}, nil
}

// Configured reports whether the deployment configures plans; without,
// sharing and publishing are not limited.
func (l *Lookup) Configured() bool { return l.configured }

// Plan returns the limits of plan, before any override: the free plan's
// for a plan this release does not know.
func (l *Lookup) Plan(plan string) Entitlements {
	e := l.free // the only plan; an unknown one fails closed to it
	e.Plan = plan
	return e
}

// For is userID's entitlements. store.ErrNotFound if there is no such
// user.
func (l *Lookup) For(ctx context.Context, userID string) (Entitlements, error) {
	rows, err := l.db.UserEntitlementRows(ctx, userID)
	if err != nil {
		return Entitlements{}, err
	}
	return l.resolve(rows), nil
}

// ForUsers is the entitlements of each user in ids that exists, by ID, in
// two reads whatever their number.
func (l *Lookup) ForUsers(ctx context.Context, ids []string) (map[string]Entitlements, error) {
	m, err := l.db.EntitlementRowsOf(ctx, ids)
	if err != nil {
		return nil, err
	}
	out := make(map[string]Entitlements, len(m))
	for id, rows := range m {
		out[id] = l.resolve(rows)
	}
	return out, nil
}

// resolve applies the overrides to the plan's limits. An override of a key
// this release does not know is ignored (a later release's); one whose
// value its key does not take (written by hand: the admin command and the
// table's check refuse it) is ignored with a warning, and the plan's value
// stands.
func (l *Lookup) resolve(rows store.EntitlementRows) Entitlements {
	e := l.Plan(rows.Plan)
	for _, o := range rows.Overrides {
		k, ok := KeyByName(o.Key)
		if !ok {
			continue
		}
		if !k.Valid(o.Value) {
			slog.Warn("entitlements: an override's value is not one its key takes; the plan's applies",
				"user_id", o.UserID, "key", o.Key)
			continue
		}
		k.set(&e, o.Value)
	}
	return e
}

// Source is where a user's value of a key comes from, for the operator.
type Source struct {
	Key      Key
	Value    int64
	Override *store.EntitlementOverride // nil: the plan's
}

// Explain is userID's entitlements key by key, each with its source.
func (l *Lookup) Explain(ctx context.Context, userID string) (Entitlements, []Source, error) {
	rows, err := l.db.UserEntitlementRows(ctx, userID)
	if err != nil {
		return Entitlements{}, nil, err
	}
	e := l.resolve(rows)
	out := make([]Source, 0, len(Keys))
	for _, k := range Keys {
		s := Source{Key: k, Value: k.Get(e)}
		for i, o := range rows.Overrides {
			if o.Key == k.Name && k.Valid(o.Value) {
				s.Override = &rows.Overrides[i]
			}
		}
		out = append(out, s)
	}
	return e, out, nil
}

// KeyNames is the keys' names, for a usage line.
func KeyNames() string {
	n := make([]string, len(Keys))
	for i, k := range Keys {
		n[i] = k.Name
	}
	return strings.Join(n, ", ")
}
