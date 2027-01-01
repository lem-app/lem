// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

const Unlimited int64 = -1

const Free = "free"

const MaxGrantDays = 90

const agentViewDefault = true

// Where relay is metered and turn.machines_allowance does not say otherwise.
const MachineRelayBytes = 5_000_000_000

// The wire's u53.
const maxBytes = int64(1) << 53

// 0 allows none: an operator suspends a user's publishing by setting Publications to 0.
type Entitlements struct {
	Plan string

	InvitationsPerDay  int64
	PendingInvitations int64
	ActiveShares       int64
	PeoplePerResource  int64
	GuestConnections   int64

	Publications             int64
	PublicationCreatesPerDay int64
	PublicationMaxLifetime   time.Duration
	VisitorsPerPublication   int64
	VisitorsPerEngine        int64
	VisitorRelayBytes        int64 // per user per UTC month, its own pool
	PeoplePerPublication     int64
	WarningPage              bool
	CustomHostnames          int64 // not enforced yet
	APIAccess                bool  // not enforced yet

	RelayBytes int64 // per UTC month
	// Its own pool, so that a shared app cannot spend what the user's own machines need.
	SharedRelayBytes int64
	// A pool of its own too, so that what machines send each other cannot either.
	MachineRelayBytes int64

	// Never a plan's: only an override turns it off, for one account.
	AgentView bool
}

type Kind int

const (
	Count Kind = iota
	Bytes
	Days
	Switch
)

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
	key("relay", Bytes, "relay to their own machines per UTC month (to cut a user, set relay_shared and relay_machines too)", func(e *Entitlements) *int64 { return &e.RelayBytes }),
	key("relay_shared", Bytes, "relay for what is shared with them per UTC month",
		func(e *Entitlements) *int64 { return &e.SharedRelayBytes }),
	key("relay_machines", Bytes, "relay between their own machines per UTC month",
		func(e *Entitlements) *int64 { return &e.MachineRelayBytes }),
	{Name: agentViewKey, Kind: Switch, Doc: "agent view, on unless turned off for the user (never set by a plan)",
		get: func(e *Entitlements) int64 { return boolInt(e.AgentView) },
		set: func(e *Entitlements, v int64) { e.AgentView = v == 1 }},
}

func (k Key) IsRelay() bool {
	return k.Name == relayKey || k.Name == sharedRelayKey || k.Name == machinesRelayKey
}

func (k Key) IsAgentView() bool { return k.Name == agentViewKey }

func boolInt(b bool) int64 {
	if b {
		return 1
	}
	return 0
}

func KeyByName(name string) (Key, bool) {
	for _, k := range Keys {
		if k.Name == name {
			return k, true
		}
	}
	return Key{}, false
}

func (k Key) Get(e Entitlements) int64 { return k.get(&e) }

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

// Stored is what an override's stored value sets the key to, and false when it sets nothing. One
// the key does not take turns the agent view off, and sets no other key.
func (k Key) Stored(v int64) (int64, bool) {
	if k.Valid(v) {
		return v, true
	}
	return 0, k.IsAgentView()
}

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

		RelayBytes:        relay,
		SharedRelayBytes:  relay,
		MachineRelayBytes: machineRelay(relay),

		AgentView: agentViewDefault,
	}
}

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

		RelayBytes:        relay,
		SharedRelayBytes:  relay,
		MachineRelayBytes: machineRelay(relay),

		AgentView: agentViewDefault,
	}
}

func machineRelay(relay int64) int64 {
	if relay == Unlimited {
		return Unlimited
	}
	return MachineRelayBytes
}

func (e Entitlements) PlanValues() map[string]string {
	out := make(map[string]string, len(Keys)-4)
	for _, k := range Keys {
		switch {
		case k.IsRelay(), k.IsAgentView():
		case k.Kind == Days:
			out[k.Name] = strconv.FormatInt(k.Get(e), 10) // Format's "30d" is for people
		default:
			out[k.Name] = k.Format(k.Get(e))
		}
	}
	return out
}

func KnownPlan(plan string) bool { return plan == Free }

// The relay allowances stay the deployment's turn settings, with their own fail-closed meter.
const (
	relayKey         = "relay"
	sharedRelayKey   = "relay_shared"
	machinesRelayKey = "relay_machines"
	agentViewKey     = "agent_view"
)

func parsePlan(name string, values map[string]string, relay, shared, machines int64) (Entitlements, error) {
	e := Unconfigured(relay)
	e.SharedRelayBytes, e.MachineRelayBytes = shared, machines
	e.Plan = name
	var errs []error
	for k := range values {
		if k == relayKey {
			errs = append(errs, fmt.Errorf("plans.%s.relay: the relay allowance is turn.allowance, not a plan's", name))
		} else if k == sharedRelayKey {
			errs = append(errs, fmt.Errorf("plans.%s.relay_shared: the shared relay allowance is turn.shared_allowance, not a plan's", name))
		} else if k == machinesRelayKey {
			errs = append(errs, fmt.Errorf("plans.%s.relay_machines: the machines' relay allowance is turn.machines_allowance, not a plan's", name))
		} else if k == agentViewKey {
			errs = append(errs, fmt.Errorf("plans.%s.agent_view: it is set per user (admin entitle), not by a plan", name))
		} else if _, ok := KeyByName(k); !ok {
			errs = append(errs, fmt.Errorf("plans.%s.%s: no such limit (keys: %s)", name, k, KeyNames()))
		}
	}
	for _, k := range Keys {
		if k.IsRelay() || k.IsAgentView() {
			continue
		}
		s, ok := values[k.Name]
		if !ok {
			errs = append(errs, fmt.Errorf("plans.%s.%s is missing: a plan names every limit but relay, relay_shared, relay_machines and agent_view", name, k.Name))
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

func freeOf(cfg *config.Config) (Entitlements, error) {
	relay, shared := Unlimited, Unlimited
	if cfg != nil && cfg.TURN.Allowance > 0 {
		relay, shared = cfg.TURN.Allowance, cfg.TURN.Allowance
		if cfg.TURN.SharedAllowance > 0 {
			shared = cfg.TURN.SharedAllowance
		}
	}
	machines := machineRelay(relay)
	if cfg != nil && cfg.TURN.MachinesAllowance > 0 {
		machines = cfg.TURN.MachinesAllowance
	}
	if cfg == nil || cfg.Plans == nil {
		e := Unconfigured(relay)
		e.SharedRelayBytes, e.MachineRelayBytes = shared, machines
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
	return parsePlan(Free, free, relay, shared, machines)
}

// Refused at start-up rather than run with limits other than those written.
func CheckConfig(cfg *config.Config) error {
	_, err := freeOf(cfg)
	return err
}

type Lookup struct {
	db         *store.DB
	free       Entitlements
	configured bool
}

func New(db *store.DB, cfg *config.Config) (*Lookup, error) {
	free, err := freeOf(cfg)
	if err != nil {
		return nil, err
	}
	return &Lookup{db: db, free: free, configured: cfg != nil && cfg.Plans != nil}, nil
}

func (l *Lookup) Configured() bool { return l.configured }

func (l *Lookup) Plan(plan string) Entitlements {
	e := l.free // the only plan; an unknown one fails closed to it
	e.Plan = plan
	return e
}

func (l *Lookup) For(ctx context.Context, userID string) (Entitlements, error) {
	rows, err := l.db.UserEntitlementRows(ctx, userID)
	if err != nil {
		return Entitlements{}, err
	}
	return l.resolve(rows), nil
}

// The one answer to whether the agent view is on for an account. Off when it cannot be read: a
// failed read must neither turn it back on where it was turned off nor fail the sign-in or
// connection that asked.
func (l *Lookup) AgentView(ctx context.Context, userID string) bool {
	if l == nil {
		return false
	}
	e, err := l.For(ctx, userID)
	if err != nil {
		if ctx.Err() == nil {
			slog.Warn("entitlements: agent view not read; off", "user_id", userID, "err", err)
		}
		return false
	}
	return e.AgentView
}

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

// An override of a key this release does not know is a later release's and ignored; one with
// a value its key does not take is warned of, and Stored says what it does.
func (l *Lookup) resolve(rows store.EntitlementRows) Entitlements {
	e := l.Plan(rows.Plan)
	for _, o := range rows.Overrides {
		k, ok := KeyByName(o.Key)
		if !ok {
			continue
		}
		if v, ok := k.Stored(o.Value); ok {
			k.set(&e, v)
		}
		if !k.Valid(o.Value) {
			slog.Warn("entitlements: an override's value is not one its key takes",
				"user_id", o.UserID, "key", o.Key, "applies", k.Format(k.Get(e)))
		}
	}
	return e
}

type Source struct {
	Key      Key
	Value    int64
	Override *store.EntitlementOverride
}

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
			if _, ok := k.Stored(o.Value); ok && o.Key == k.Name {
				s.Override = &rows.Overrides[i]
			}
		}
		out = append(out, s)
	}
	return e, out, nil
}

func KeyNames() string {
	n := make([]string, len(Keys))
	for i, k := range Keys {
		n[i] = k.Name
	}
	return strings.Join(n, ", ")
}
