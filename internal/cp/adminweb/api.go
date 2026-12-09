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

package adminweb

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/netip"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/cp/adminview"
	"github.com/lem-app/lem/internal/cp/audit"
	"github.com/lem-app/lem/internal/cp/config"
	"github.com/lem-app/lem/internal/cp/entitlements"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Source is what the admin pages read: queries only. store.Reader, a
// read-only handle, implements it (ADR-0012 §3).
type Source interface {
	Overview(ctx context.Context, now, since time.Time, month string, allowance adminview.Allowances) (adminview.Overview, error)
	Versions(ctx context.Context) ([]adminview.VersionCount, error)
	Users(ctx context.Context, q adminview.UserQuery) ([]adminview.UserRow, int, error)
	User(ctx context.Context, id string, now time.Time) (adminview.UserDetail, error)
	Machines(ctx context.Context, q adminview.MachineQuery) ([]adminview.MachineRow, int, error)
	Machine(ctx context.Context, id string, now time.Time) (adminview.MachineDetail, error)
	Enrollments(ctx context.Context, q adminview.EnrollmentQuery) ([]adminview.EnrollmentRow, int, error)
	Signups(ctx context.Context, now time.Time) (adminview.Signups, error)
	EntryEmail(ctx context.Context, id string) (string, error)
	Relay(ctx context.Context, month string, allowance adminview.Allowances) (adminview.Relay, error)
	Audit(ctx context.Context, q adminview.AuditQuery) ([]adminview.AuditEvent, error)
	Database(ctx context.Context) (adminview.Database, error)
	SigningKeys(ctx context.Context) ([]adminview.SigningKey, error)
	Reports(ctx context.Context, offset, limit int) ([]adminview.ReportRow, int, error)
	ReportText(ctx context.Context, id string) (text, tenantID string, err error)
}

var _ Source = (*store.Reader)(nil)

// View is one read of account data: its name (the audit reason) and its
// subject, in the column audit gives it.
type View struct {
	Name       string
	TenantID   string
	MachineID  string
	Enrollment string
	Entry      string
	// Report is the abuse report whose text was revealed.
	Report string
	// Peer is the uid of the operator's login on the server (SO_PEERCRED
	// through `ssh -L`), set by the handler from the request; "" unknown.
	Peer string
}

// reportInReason is a report id the audit reason can carry as its value.
var reportInReason = regexp.MustCompile(`^[A-Za-z0-9]{1,40}$`)

// Reason is the admin.viewed event's reason, in the audit's grammar
// (`^[a-z0-9_.]+(=[A-Za-z0-9]+)?$`, at most 64 bytes): the view, then
// the operator's uid (`user.uid1000`), then for a revealed report its id
// when the grammar can carry it (`report.uid1000=01JE…`).
func (v View) Reason() string {
	s := v.Name
	if v.Peer != "" {
		s += ".uid" + v.Peer
	}
	if v.Report != "" && reportInReason.MatchString(v.Report) {
		s += "=" + v.Report
	}
	return s
}

// ViewRecorder records an admin.viewed event, and nothing else.
type ViewRecorder interface {
	RecordView(ctx context.Context, v View) error
}

// AuditViews is the ViewRecorder over the audit table: the event's type is
// fixed here, so a handler holding it cannot record anything else.
func AuditViews(rec audit.Recorder) ViewRecorder { return auditViews{rec} }

type auditViews struct{ rec audit.Recorder }

func (a auditViews) RecordView(ctx context.Context, v View) error {
	return a.rec.Record(ctx, audit.Event{Type: audit.AdminViewed, Reason: v.Reason(), TenantID: v.TenantID,
		MachineID: v.MachineID, Enrollment: v.Enrollment, Entry: v.Entry})
}

// LiveCounts is the live side in numbers.
type LiveCounts struct {
	Engines     int `json:"engines"`
	Browsers    int `json:"browsers"`
	Connections int `json:"connections"`
	RelayOnly   int `json:"relay_only"`
	Operations  int `json:"operations"`
}

// RelayState is the relay ledger's state as last evaluated.
type RelayState struct {
	Enabled         bool
	Allowance       int64 // the plan's own (users' own machines)
	SharedAllowance int64 // the plan's shared (what is shared with them)
	FailClosed      string
	Alert           string
	LastReport      time.Time
}

// Live is what the pages read of the running server: counts only.
type Live interface {
	Counts() LiveCounts
	OnlineMachines() []string
	MachineConnections(machineID string) (conns, relayOnly int)
	Relay() RelayState
}

// Options configure Handler.
type Options struct {
	Source  Source
	Views   ViewRecorder
	Live    Live
	Config  *config.Config
	Version string
	Commit  string
	// LatestEngineVersion is "vX.Y.Z" for a release build, else "".
	LatestEngineVersion string
	Started             time.Time
	UIDir               string
	Now                 func() time.Time // nil: time.Now
	// Timeout bounds each request's reads (ADR-0012 §5); 0: DefaultTimeout.
	Timeout time.Duration
}

// DefaultTimeout bounds an admin request's database reads.
const DefaultTimeout = 3 * time.Second

// ViewWindow is how long the same view of the same subject is recorded
// once (docs/design/admin.md §7).
const ViewWindow = 10 * time.Minute

// CommandPrefix is how the operator runs `lem-control admin` on the
// bundle's host (docs/operations/deploy.md).
const CommandPrefix = "sudo /opt/lem/deploy/bin/lem-admin"

// commandArg is an argument a copyable command may carry: none of a
// shell's metacharacters, quotes, spaces or line breaks.
var commandArg = regexp.MustCompile(`^[A-Za-z0-9._:@/+=-]+$`)

// Command is the line the operator copies to run `lem-admin sub args…`
// on the host, each argument in single quotes; "" when any argument has a
// character outside commandArg (an OIDC subject or issuer is the
// provider's text), so that no page ever offers a line a shell would read
// as more than one command. The pages then say why there is none.
func Command(sub string, args ...string) string {
	out := CommandPrefix + " " + sub
	for _, a := range args {
		if !commandArg.MatchString(a) {
			return ""
		}
		out += " '" + strings.ReplaceAll(a, "'", `'\''`) + "'"
	}
	return out
}

// Handler serves the API and the UI under /admin/. It registers GET
// routes only.
type Handler struct {
	o   Options
	mux *http.ServeMux
	ui  *ui

	mu     sync.Mutex
	viewed map[string]time.Time
}

// New returns the handler.
func New(o Options) (*Handler, error) {
	if o.Now == nil {
		o.Now = time.Now
	}
	if o.Timeout <= 0 {
		o.Timeout = DefaultTimeout
	}
	u, err := newUI(o.UIDir)
	if err != nil {
		return nil, err
	}
	h := &Handler{o: o, mux: http.NewServeMux(), ui: u, viewed: map[string]time.Time{}}
	for p, f := range map[string]func(http.ResponseWriter, *http.Request) (any, error){
		"overview":                   h.overview,
		"service":                    h.serviceInfo,
		"users":                      h.users,
		"users/{id}":                 h.user,
		"machines":                   h.machines,
		"machines/{id}":              h.machine,
		"enrollments":                h.enrollments,
		"signups":                    h.signups,
		"signups/entries/{id}/email": h.entryEmail,
		"reports":                    h.reports,
		"reports/{id}/text":          h.reportText,
		"relay":                      h.relay,
		"audit":                      h.audit,
		"system":                     h.system,
	} {
		h.mux.HandleFunc("GET "+APIPrefix+"v1/"+p, h.api(f))
	}
	h.mux.HandleFunc("GET "+APIPrefix, func(w http.ResponseWriter, _ *http.Request) { apiError(w, http.StatusNotFound, "not_found") })
	h.mux.HandleFunc("GET "+UIPrefix, h.ui.serve)
	h.mux.HandleFunc("GET /{$}", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, UIPrefix, http.StatusFound) })
	h.mux.HandleFunc("GET /admin", func(w http.ResponseWriter, r *http.Request) { http.Redirect(w, r, UIPrefix, http.StatusFound) })
	return h, nil
}

// ServeHTTP serves a request the door let through. Every route is a GET
// pattern, so the mux answers any other method 405 (and HEAD as GET).
func (h *Handler) ServeHTTP(w http.ResponseWriter, r *http.Request) {
	SecurityHeaders(w.Header())
	h.mux.ServeHTTP(w, r)
}

type httpError struct {
	status int
	code   string
}

func (e httpError) Error() string { return e.code }

var (
	errBadRequest = httpError{http.StatusBadRequest, "bad_request"}
	errNotFound   = httpError{http.StatusNotFound, "not_found"}
)

func apiError(w http.ResponseWriter, status int, code string) {
	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(status)
	_, _ = w.Write([]byte(`{"error":"` + code + `"}` + "\n"))
}

// api runs f under the request deadline and writes its result as JSON.
func (h *Handler) api(f func(http.ResponseWriter, *http.Request) (any, error)) http.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request) {
		ctx, cancel := context.WithTimeout(r.Context(), h.o.Timeout)
		defer cancel()
		v, err := f(w, r.WithContext(ctx))
		var he httpError
		switch {
		case err == nil:
		case errors.As(err, &he):
			apiError(w, he.status, he.code)
			return
		case errors.Is(err, store.ErrNotFound):
			apiError(w, http.StatusNotFound, "not_found")
			return
		case ctx.Err() != nil:
			apiError(w, http.StatusServiceUnavailable, "timeout")
			return
		default:
			slog.Error("admin: internal error", "path", r.URL.Path, "err", err)
			apiError(w, http.StatusInternalServerError, "internal")
			return
		}
		b, err := json.Marshal(v)
		if err != nil {
			slog.Error("admin: encode", "path", r.URL.Path, "err", err)
			apiError(w, http.StatusInternalServerError, "internal")
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write(append(b, '\n'))
	}
}

// record records a view, once per ViewWindow for the same view and
// subject. A failure to record fails the request: a view of user data is
// never served unaccounted for.
func (h *Handler) record(ctx context.Context, v View) error {
	v.Peer = Peer(ctx)
	key := v.Name + "\x00" + v.TenantID + "\x00" + v.MachineID + "\x00" + v.Enrollment + "\x00" + v.Entry + "\x00" +
		v.Report + "\x00" + v.Peer
	now := h.o.Now()
	h.mu.Lock()
	if t, ok := h.viewed[key]; ok && now.Sub(t) < ViewWindow {
		h.mu.Unlock()
		return nil
	}
	if len(h.viewed) > 4096 {
		for k, t := range h.viewed {
			if now.Sub(t) >= ViewWindow {
				delete(h.viewed, k)
			}
		}
	}
	h.viewed[key] = now
	h.mu.Unlock()
	if err := h.o.Views.RecordView(ctx, v); err != nil {
		h.mu.Lock()
		delete(h.viewed, key)
		h.mu.Unlock()
		return err
	}
	return nil
}

// ---- helpers ----------------------------------------------------------------

func ms(t time.Time) adminview.Ms { return t.UnixMilli() }

var (
	idRE    = regexp.MustCompile(`^[\x21-\x7e]{1,255}$`)
	monthRE = regexp.MustCompile(`^[0-9]{4}-(0[1-9]|1[0-2])$`)
	// searchRE refuses a control or format character in a search.
	searchRE = regexp.MustCompile(`^[^\p{Cc}\p{Cf}]+$`)
	verRE    = regexp.MustCompile(`^(?:lem-|v)?(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})\.(0|[1-9][0-9]{0,8})(?:-rc\.([1-9][0-9]{0,8}))?$`)
)

// maxSearch bounds a list's search text, in bytes: an address's longest.
const maxSearch = 320

// searchable reports whether s is what a list's text search takes: 1 to
// maxSearch bytes of valid UTF-8, with no control or format character, no
// character the display-text rule refuses (wire.ForbiddenText: bidirectional
// controls, separators, invisibles) and no white space but, if spaces (the
// Machines list's search: names have them), U+0020. The Users list's email
// search takes no space: an address has none.
func searchable(s string, spaces bool) bool {
	if s == "" || len(s) > maxSearch || !utf8.ValidString(s) || !searchRE.MatchString(s) {
		return false
	}
	for _, r := range s {
		if wire.ForbiddenText(r) || unicode.IsSpace(r) && (r != ' ' || !spaces) {
			return false
		}
	}
	return true
}

// behind reports an engine version strictly older than latest, both
// release versions (web/dashboard/src/lib/engine-version.ts's rule).
func behind(engine, latest string) bool {
	a, b := verRE.FindStringSubmatch(engine), verRE.FindStringSubmatch(latest)
	if a == nil || b == nil {
		return false
	}
	for i := 1; i <= 4; i++ {
		x, y := rcNum(a[i], i), rcNum(b[i], i)
		if x != y {
			return x < y
		}
	}
	return false
}

func rcNum(s string, i int) int {
	if i == 4 && s == "" {
		return 1 << 30 // a release is newer than its pre-releases
	}
	n, _ := strconv.Atoi(s)
	return n
}

// network is an address's /24 (IPv4) or /48 (IPv6); "" when it is none.
func network(addr string) string {
	if p, err := netip.ParsePrefix(addr); err == nil {
		addr = p.Addr().String()
	}
	a, err := netip.ParseAddr(addr)
	if err != nil {
		return ""
	}
	a = a.Unmap()
	bits := 48
	if a.Is4() {
		bits = 24
	}
	p, _ := a.Prefix(bits)
	return p.String()
}

// networks shows each event's address as its network: no page shows a
// person's address (docs/design/admin.md §8). And it shows the machine's
// names, now and at the event, as names are shown (shownName).
func networks(es []adminview.AuditEvent) []adminview.AuditEvent {
	for i := range es {
		es[i].Client = network(es[i].Client)
		es[i].MachineName = shownName(es[i].MachineName)
		es[i].Alias, es[i].PreviousAlias = shownName(es[i].Alias), shownName(es[i].PreviousAlias)
	}
	return es
}

// networkOf shows an enrollment's start as its network: the store keeps
// the rate limit's key there, which may be the address itself. And it
// shows its machines' names as names are shown (shownName).
func networkOf(e *adminview.EnrollmentRow) *adminview.EnrollmentRow {
	if e != nil {
		e.Network = network(e.Network)
		e.MachineName, e.ReplacesMachineName = shownName(e.MachineName), shownName(e.ReplacesMachineName)
	}
	return e
}

func (h *Handler) provider(issuer string) string {
	for _, i := range h.o.Config.Issuers {
		if i.URL == issuer {
			return i.Slug
		}
	}
	return issuer
}

func (h *Handler) month(t time.Time) string { return store.Month(t) }

func intParam(r *http.Request, name string, def, lo, hi int) (int, error) {
	s := r.URL.Query().Get(name)
	if s == "" {
		return def, nil
	}
	n, err := strconv.Atoi(s)
	if err != nil || n < lo {
		return 0, errBadRequest
	}
	return min(n, hi), nil
}

func idParam(r *http.Request, name string) (string, error) {
	s := r.URL.Query().Get(name)
	if s != "" && !idRE.MatchString(s) {
		return "", errBadRequest
	}
	return s, nil
}

func oneOf(r *http.Request, name string, allowed ...string) (string, error) {
	s := r.URL.Query().Get(name)
	if s == "" {
		return "", nil
	}
	for _, a := range allowed {
		if s == a {
			return s, nil
		}
	}
	return "", errBadRequest
}

func page(r *http.Request) (offset, limit int, err error) {
	if offset, err = intParam(r, "offset", 0, 0, store.MaxOffset); err != nil {
		return
	}
	limit, err = intParam(r, "limit", 50, 1, store.MaxPage)
	return
}

func order(r *http.Request) (bool, error) {
	o, err := oneOf(r, "order", "asc", "desc")
	return o != "asc", err
}

// Paged is a list page.
type Paged[T any] struct {
	NowMs  adminview.Ms `json:"now_ms"`
	Items  []T          `json:"items"`
	Total  int          `json:"total"`
	Offset int          `json:"offset"`
	Limit  int          `json:"limit"`
}

// ---- overview ---------------------------------------------------------------

// Attention is one condition the overview lists first.
type Attention struct {
	Level string `json:"level"`
	Code  string `json:"code"`
	Title string `json:"title"`
	Count int    `json:"count"`
	Link  string `json:"link"`
}

// Meter is the relay meter's state.
type Meter struct {
	State        string        `json:"state"`
	Reason       string        `json:"reason"`
	LastReportMs *adminview.Ms `json:"last_report_ms"`
}

// Service is the control plane itself.
type Service struct {
	PublicOrigin        string       `json:"public_origin"`
	Version             string       `json:"version"`
	Commit              string       `json:"commit"`
	LatestEngineVersion string       `json:"latest_engine_version"`
	StartedMs           adminview.Ms `json:"started_ms"`
	Signup              string       `json:"signup"`
}

func (h *Handler) service() Service {
	return Service{PublicOrigin: h.o.Config.PublicOrigin, Version: h.o.Version, Commit: h.o.Commit,
		LatestEngineVersion: h.o.LatestEngineVersion, StartedMs: ms(h.o.Started), Signup: h.o.Config.SignUp}
}

// serviceInfo is the shell's banner on every page: the service, no account
// data, so not an audited view.
func (h *Handler) serviceInfo(_ http.ResponseWriter, _ *http.Request) (any, error) {
	return map[string]any{"now_ms": ms(h.o.Now()), "service": h.service()}, nil
}

func (h *Handler) meter() Meter {
	s := h.o.Live.Relay()
	m := Meter{State: "off"}
	if !s.Enabled {
		return m
	}
	m.State = "ok"
	switch {
	case s.FailClosed != "":
		m.State, m.Reason = "fail_closed", s.FailClosed
	case s.Alert != "":
		m.State, m.Reason = "alert", s.Alert
	}
	if !s.LastReport.IsZero() {
		t := ms(s.LastReport)
		m.LastReportMs = &t
	}
	return m
}

// projection is month-to-date bytes extended to the whole month, or nil in
// the month's first day (too little to extend).
func projection(now time.Time, bytes int64) *int64 {
	now = now.UTC()
	start := time.Date(now.Year(), now.Month(), 1, 0, 0, 0, 0, time.UTC)
	end := start.AddDate(0, 1, 0)
	elapsed := now.Sub(start)
	if elapsed < 24*time.Hour {
		return nil
	}
	p := int64(float64(bytes) * float64(end.Sub(start)) / float64(elapsed))
	return &p
}

func (h *Handler) budget() *int64 {
	if h.o.Config.Admin.RelayBudget <= 0 {
		return nil
	}
	b := h.o.Config.Admin.RelayBudget
	return &b
}

// securityTypes are the events the Security group and the overview's
// security condition count.
var securityTypes = []string{
	string(audit.EnrollmentCodeLocked), string(audit.EnrollmentCodeFlood), string(audit.EnrollmentStartFlood),
	string(audit.EnrollmentBadConfirm), string(audit.MachineCloneAlert), string(audit.MachineDuplicate),
	string(audit.PermitRejectedByHost),
}

var windows = map[string]time.Duration{"24h": 24 * time.Hour, "7d": 7 * 24 * time.Hour, "30d": 30 * 24 * time.Hour}

var windowWords = map[string]string{"24h": "in the last 24 hours", "7d": "in the last 7 days", "30d": "in the last 30 days"}

func plural(n int, one, many string) string {
	if n == 1 {
		return "1 " + one
	}
	return strconv.Itoa(n) + " " + many
}

func (h *Handler) overview(_ http.ResponseWriter, r *http.Request) (any, error) {
	win, err := oneOf(r, "window", "24h", "7d", "30d")
	if err != nil {
		return nil, err
	}
	if win == "" {
		win = "24h"
	}
	ctx, now := r.Context(), h.o.Now().UTC()
	rs := h.o.Live.Relay()
	month := h.month(now)
	o, err := h.o.Source.Overview(ctx, now, now.Add(-windows[win]), month, h.planRelay(rs))
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, View{Name: "overview"}); err != nil {
		return nil, err
	}
	online := map[string]bool{}
	for _, id := range h.o.Live.OnlineMachines() {
		online[id] = true
	}
	behindN := 0
	for _, v := range o.Versions {
		if behind(v.Version, h.o.LatestEngineVersion) {
			behindN += v.Count
		}
	}
	live := h.o.Live.Counts()
	meter := h.meter()
	var proj *int64
	if rs.Enabled {
		proj = projection(now, o.RelayMonth)
	}
	words := windowWords[win]
	var att []Attention
	add := func(level, code, title string, n int, link string) {
		att = append(att, Attention{Level: level, Code: code, Title: title, Count: n, Link: link})
	}
	if meter.State == "fail_closed" {
		add("critical", "relay_fail_closed", "Relay is refused to everyone: "+meter.Reason, 1, "/admin/relay")
	}
	if meter.State == "alert" {
		add("warning", "relay_alert", "Relay alert: "+meter.Reason, 1, "/admin/relay")
	}
	if b := h.budget(); b != nil && proj != nil && *proj > *b {
		add("warning", "relay_over_budget", "This month's relay is projected past its budget", 1, "/admin/relay")
	}
	if o.RelayOver > 0 {
		add("warning", "users_over_allowance", plural(o.RelayOver, "user has", "users have")+" used a whole relay allowance (own machines or shared with them) this month", o.RelayOver, "/admin/relay")
	}
	if n := o.EventCounts[string(audit.SigningKeyWithdrawn)]; n > 0 {
		add("warning", "signing_key_withdrawn", plural(n, "permit-signing key was", "permit-signing keys were")+" withdrawn "+words, n, "/admin/system")
	}
	sec := 0
	for _, t := range securityTypes {
		sec += o.EventCounts[t]
	}
	if sec > 0 {
		add("warning", "security_events", plural(sec, "security event", "security events")+" "+words+" (floods, locked codes, cloned keys, refused permits)", sec, "/admin/audit?group=security")
	}
	if n := o.EventCounts[string(audit.MachineAuthFailed)]; n > 0 {
		level := "info"
		if n >= 10 {
			level = "warning"
		}
		add(level, "machine_auth_failed", plural(n, "machine sign-in", "machine sign-ins")+" failed "+words, n, "/admin/audit?type=machine.auth_failed")
	}
	if o.RelayNear > 0 {
		add("info", "users_near_allowance", plural(o.RelayNear, "user has", "users have")+" used over 80% of a relay allowance this month", o.RelayNear, "/admin/relay")
	}
	if n := o.EventCounts[string(audit.SignInFailed)]; n > 0 {
		add("info", "sign_in_failed", plural(n, "sign-in", "sign-ins")+" failed "+words, n, "/admin/audit?type=session.sign_in_failed")
	}
	// Only an allowlist refuses sign-ups or waits on an entry: with sign-up
	// open, neither says anything the operator can act on.
	if h.o.Config.SignUp == config.SignUpAllowlist {
		if n := o.EventCounts[string(audit.SignUpRefused)]; n > 0 {
			add("info", "signups_refused", plural(n, "sign-up was", "sign-ups were")+" refused "+words+": someone may be waiting to be allowed", n, "/admin/signups")
		}
		if o.InvitedNotSignedIn > 0 {
			add("info", "invited_not_signed_in", plural(o.InvitedNotSignedIn, "allowed email address has", "allowed email addresses have")+" not signed in after 7 days", o.InvitedNotSignedIn, "/admin/signups")
		}
	}
	if n := o.EnrollmentsNotPolling + o.EventCounts[string(audit.EnrollmentDenied)]; n > 0 {
		add("info", "enrollments_stuck", plural(n, "enrollment", "enrollments")+" stopped polling or were denied "+words, n, "/admin/enrollments")
	}
	if o.ReportsInWindow > 0 {
		add("warning", "reports_received", plural(o.ReportsInWindow, "abuse report", "abuse reports")+" received "+words, o.ReportsInWindow, "/admin/reports")
	}
	if behindN > 0 {
		add("info", "machines_behind", plural(behindN, "machine runs", "machines run")+" an engine older than "+h.o.LatestEngineVersion, behindN, "/admin/machines")
	}
	rank := map[string]int{"critical": 0, "warning": 1, "info": 2}
	sort.SliceStable(att, func(i, j int) bool { return rank[att[i].Level] < rank[att[j].Level] })
	if att == nil {
		att = []Attention{}
	}
	onlineActive := len(online)
	type relayOut struct {
		Enabled              bool   `json:"enabled"`
		AllowanceBytes       int64  `json:"allowance_bytes"`
		SharedAllowanceBytes int64  `json:"shared_allowance_bytes"`
		BudgetBytes          *int64 `json:"budget_bytes"`
		Month                string `json:"month"`
		MonthBytes           int64  `json:"month_bytes"`
		ProjectedBytes       *int64 `json:"projected_bytes"`
		UsersOver            int    `json:"users_over"`
		UsersNear            int    `json:"users_near"`
		Meter                Meter  `json:"meter"`
	}
	return map[string]any{
		"now_ms":    ms(now),
		"window":    win,
		"service":   h.service(),
		"attention": att,
		"users": map[string]int{"total": o.UsersTotal, "active": o.UsersActive, "disabled": o.UsersDisabled,
			"new_in_window": o.UsersNew, "signed_in_in_window": o.UsersSignedIn},
		"machines": map[string]int{"active": o.MachinesActive, "online": onlineActive, "removed": o.MachinesRemoved,
			"enrolled_in_window": o.MachinesEnrolled, "behind": behindN},
		"live": live,
		"relay": relayOut{Enabled: rs.Enabled, AllowanceBytes: rs.Allowance, SharedAllowanceBytes: rs.SharedAllowance,
			BudgetBytes: h.budget(), Month: month,
			MonthBytes: o.RelayMonth, ProjectedBytes: proj, UsersOver: o.RelayOver, UsersNear: o.RelayNear, Meter: meter},
		"enrollments":      map[string]int{"pending": o.EnrollmentsPending, "denied_in_window": o.EventCounts[string(audit.EnrollmentDenied)]},
		"signups":          map[string]int{"refused_in_window": o.EventCounts[string(audit.SignUpRefused)]},
		"reports":          map[string]int{"in_window": o.ReportsInWindow, "total": o.ReportsTotal},
		"daily":            o.Daily,
		"events_truncated": o.Truncated,
	}, nil
}

// ---- users ------------------------------------------------------------------

func (h *Handler) users(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	var uq adminview.UserQuery
	var err error
	if uq.IDPrefix, err = idParam(r, "q"); err != nil {
		return nil, err
	}
	if e := q.Get("email"); e != "" {
		if !searchable(e, false) {
			return nil, errBadRequest
		}
		uq.Email = store.NormalEmail(e)
	}
	if uq.Status, err = oneOf(r, "status", "active", "disabled"); err != nil {
		return nil, err
	}
	if uq.Sort, err = oneOf(r, "sort", "created", "last_seen", "relay", "email"); err != nil {
		return nil, err
	}
	if uq.Desc, err = order(r); err != nil {
		return nil, err
	}
	if uq.Offset, uq.Limit, err = page(r); err != nil {
		return nil, err
	}
	now := h.o.Now().UTC()
	uq.Now, uq.Month = now, h.month(now)
	items, total, err := h.o.Source.Users(r.Context(), uq)
	if err != nil {
		return nil, err
	}
	view := "users"
	if uq.Email != "" {
		view = "user_search"
	}
	if err := h.record(r.Context(), View{Name: view}); err != nil {
		return nil, err
	}
	for i := range items {
		items[i].Provider = h.provider(items[i].Issuer)
	}
	return Paged[adminview.UserRow]{NowMs: ms(now), Items: items, Total: total, Offset: uq.Offset, Limit: uq.Limit}, nil
}

func (h *Handler) user(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !idRE.MatchString(id) {
		return nil, errNotFound
	}
	now := h.o.Now().UTC()
	d, err := h.o.Source.User(r.Context(), id, now)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "user", TenantID: d.User.TenantID}); err != nil {
		return nil, err
	}
	d.User.Provider = h.provider(d.User.Issuer)
	online := map[string]bool{}
	for _, m := range h.o.Live.OnlineMachines() {
		online[m] = true
	}
	for i := range d.Machines {
		m := &d.Machines[i]
		m.Alias = shownName(m.Alias)
		m.Online = m.Status == "active" && online[m.ID]
		m.Behind = m.Status == "active" && behind(m.EngineVersion, h.o.LatestEngineVersion)
	}
	rs := h.o.Live.Relay()
	limits, relayOwn, relayShared := h.limits(d.Overrides)
	if !rs.Enabled {
		relayOwn, relayShared = entitlements.Unlimited, entitlements.Unlimited // no meter: nothing is counted against them
	}
	return map[string]any{
		"now_ms":           ms(now),
		"user":             d.User,
		"signup":           h.o.Config.SignUp,
		"allow_entries":    d.Entries,
		"disallow_command": Command("disallow", d.User.Provider, d.User.Issuer, d.User.Subject),
		"limits":           limits,
		"entitle_command":  Command("entitle", d.User.ID),
		"sessions":         d.Sessions,
		"machines":         d.Machines,
		"relay": map[string]any{"enabled": rs.Enabled, "allowance_bytes": relayOwn, "shared_allowance_bytes": relayShared,
			"months": d.Relay},
		"workspace": d.Workspace,
		"events":    networks(d.Events),
	}, nil
}

// ---- machines ---------------------------------------------------------------

func (h *Handler) machines(_ http.ResponseWriter, r *http.Request) (any, error) {
	var mq adminview.MachineQuery
	var err error
	if mq.IDPrefix, err = idParam(r, "q"); err != nil {
		return nil, err
	}
	if mq.Owner, err = idParam(r, "owner"); err != nil {
		return nil, err
	}
	if mq.Status, err = oneOf(r, "status", "active", "revoked"); err != nil {
		return nil, err
	}
	switch r.URL.Query().Get("online") {
	case "":
	case "1", "true":
		t := true
		mq.Online = &t
	case "0", "false":
		f := false
		mq.Online = &f
	default:
		return nil, errBadRequest
	}
	if s := r.URL.Query().Get("search"); s != "" {
		if !searchable(s, true) {
			return nil, errBadRequest
		}
		mq.Search = store.NormalEmail(s)
	}
	mq.Version = r.URL.Query().Get("version")
	if mq.Version != "" && !regexp.MustCompile(`^[\x20-\x7e]{1,64}$`).MatchString(mq.Version) {
		return nil, errBadRequest
	}
	if mq.Sort, err = oneOf(r, "sort", "enrolled", "last_seen", "version", "name", "owner"); err != nil {
		return nil, err
	}
	if mq.Desc, err = order(r); err != nil {
		return nil, err
	}
	if mq.Offset, mq.Limit, err = page(r); err != nil {
		return nil, err
	}
	mq.OnlineIs = h.o.Live.OnlineMachines()
	online := map[string]bool{}
	for _, id := range mq.OnlineIs {
		online[id] = true
	}
	ctx := r.Context()
	items, total, err := h.o.Source.Machines(ctx, mq)
	if err != nil {
		return nil, err
	}
	versions, err := h.o.Source.Versions(ctx)
	if err != nil {
		return nil, err
	}
	view := "machines"
	if mq.Search != "" {
		view = "machine_search"
	}
	if err := h.record(ctx, View{Name: view}); err != nil {
		return nil, err
	}
	for i := range items {
		m := &items[i]
		m.Name = shownName(m.Name)
		m.Online = m.Status == "active" && online[m.ID]
		m.Behind = m.Status == "active" && behind(m.EngineVersion, h.o.LatestEngineVersion)
	}
	return struct {
		Paged[adminview.MachineRow]
		Versions            []adminview.VersionCount `json:"versions"`
		LatestEngineVersion string                   `json:"latest_engine_version"`
	}{Paged[adminview.MachineRow]{NowMs: ms(h.o.Now()), Items: items, Total: total, Offset: mq.Offset, Limit: mq.Limit},
		versions, h.o.LatestEngineVersion}, nil
}

func (h *Handler) machine(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !idRE.MatchString(id) {
		return nil, errNotFound
	}
	now := h.o.Now().UTC()
	d, err := h.o.Source.Machine(r.Context(), id, now)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "machine", MachineID: d.Machine.ID, TenantID: d.Machine.TenantID}); err != nil {
		return nil, err
	}
	m := &d.Machine
	m.Name = shownName(m.Name)
	online := m.Status == "active"
	if online {
		online = false
		for _, o := range h.o.Live.OnlineMachines() {
			online = online || o == m.ID
		}
	}
	m.Online = online
	m.Behind = m.Status == "active" && behind(m.EngineVersion, h.o.LatestEngineVersion)
	conns, relayOnly := h.o.Live.MachineConnections(m.ID)
	return map[string]any{
		"now_ms":         ms(now),
		"machine":        m,
		"keys":           d.Keys,
		"enrollment":     networkOf(d.Enrollment),
		"inventory":      d.Inventory,
		"live":           map[string]any{"online": online, "connections": conns, "relay_only": relayOnly},
		"revoke_command": Command("revoke-machine", m.ID),
		"events":         networks(d.Events),
	}, nil
}

// ---- enrollments ------------------------------------------------------------

func (h *Handler) enrollments(_ http.ResponseWriter, r *http.Request) (any, error) {
	var eq adminview.EnrollmentQuery
	var err error
	if eq.Status, err = oneOf(r, "status", "pending", "approved", "confirmed", "denied"); err != nil {
		return nil, err
	}
	if eq.ID, err = idParam(r, "id"); err != nil {
		return nil, err
	}
	if eq.Offset, eq.Limit, err = page(r); err != nil {
		return nil, err
	}
	eq.Now = h.o.Now().UTC()
	items, total, err := h.o.Source.Enrollments(r.Context(), eq)
	if err != nil {
		return nil, err
	}
	for i := range items {
		networkOf(&items[i])
	}
	if err := h.record(r.Context(), View{Name: "enrollments", Enrollment: eq.ID}); err != nil {
		return nil, err
	}
	return struct {
		Paged[adminview.EnrollmentRow]
		RetentionS int64 `json:"retention_s"`
	}{Paged[adminview.EnrollmentRow]{NowMs: ms(eq.Now), Items: items, Total: total, Offset: eq.Offset, Limit: eq.Limit},
		int64(store.EnrollmentRetention / time.Second)}, nil
}

// ---- sign-ups ---------------------------------------------------------------

// Provider is a configured sign-in provider, without its secret.
type Provider struct {
	Slug         string `json:"slug"`
	DisplayName  string `json:"display_name"`
	Issuer       string `json:"issuer"`
	Kind         string `json:"kind"`
	EmailTrusted bool   `json:"email_trusted"`
}

func (h *Handler) providers() []Provider {
	out := []Provider{}
	for _, i := range h.o.Config.Issuers {
		kind := i.Kind
		if kind == "" {
			kind = config.KindOIDC
		}
		out = append(out, Provider{Slug: i.Slug, DisplayName: i.DisplayName, Issuer: i.URL, Kind: kind, EmailTrusted: i.EmailVerifiedTrusted})
	}
	return out
}

func (h *Handler) signups(_ http.ResponseWriter, r *http.Request) (any, error) {
	now := h.o.Now().UTC()
	s, err := h.o.Source.Signups(r.Context(), now)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "signups"}); err != nil {
		return nil, err
	}
	for i := range s.Entries {
		e := &s.Entries[i]
		e.Provider = h.provider(e.Issuer)
		if e.Subject != "" {
			e.RemoveCommand = Command("disallow", e.Provider, e.Issuer, e.Subject)
		} else if c := Command("disallow", e.Provider); c != "" {
			e.RemoveCommand = c + " <email>"
		}
	}
	for _, us := range [][]adminview.SignupUser{s.WithoutEntry, s.RecentUsers, s.DisabledUsers} {
		for i := range us {
			us[i].Provider = h.provider(us[i].Issuer)
		}
	}
	for i := range s.Recent {
		s.Recent[i].Network = network(s.Recent[i].Network)
	}
	return map[string]any{
		"now_ms":            ms(now),
		"mode":              h.o.Config.SignUp,
		"providers":         h.providers(),
		"entries":           s.Entries,
		"entries_truncated": s.EntriesTruncated,
		"refused":           map[string]any{"recent": s.Recent, "in_24h": s.In24h, "in_7d": s.In7d, "kept_max": audit.MaxSignUpRefusals},
		"without_entry":     s.WithoutEntry,
		"recent_users":      s.RecentUsers,
		"disabled_users":    s.DisabledUsers,
	}, nil
}

func (h *Handler) entryEmail(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !idRE.MatchString(id) {
		return nil, errNotFound
	}
	e, err := h.o.Source.EntryEmail(r.Context(), id)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "signup_email", Entry: id}); err != nil {
		return nil, err
	}
	return map[string]any{"now_ms": ms(h.o.Now()), "email": e}, nil
}

// ---- relay ------------------------------------------------------------------

func (h *Handler) relay(_ http.ResponseWriter, r *http.Request) (any, error) {
	now := h.o.Now().UTC()
	month := r.URL.Query().Get("month")
	if month == "" {
		month = h.month(now)
	} else if !monthRE.MatchString(month) {
		return nil, errBadRequest
	}
	rs := h.o.Live.Relay()
	rel, err := h.o.Source.Relay(r.Context(), month, h.planRelay(rs))
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "relay"}); err != nil {
		return nil, err
	}
	var proj *int64
	if rs.Enabled && month == h.month(now) {
		proj = projection(now, rel.MonthBytes)
	}
	live := h.o.Live.Counts()
	return map[string]any{
		"now_ms":                 ms(now),
		"enabled":                rs.Enabled,
		"allowance_bytes":        rs.Allowance,
		"shared_allowance_bytes": rs.SharedAllowance,
		"budget_bytes":           h.budget(),
		"month":                  month,
		"months":                 rel.Months,
		"month_bytes":            rel.MonthBytes,
		"month_shared_bytes":     rel.MonthSharedBytes,
		"projected_bytes":        proj,
		"totals":                 rel.Totals,
		"users":                  rel.Users,
		"users_truncated":        rel.UsersMore,
		"meter": struct {
			Meter
			Streams []adminview.MeterStream `json:"streams"`
		}{h.meter(), rel.Streams},
		"live": map[string]int{"connections": live.Connections, "relay_only": live.RelayOnly},
	}, nil
}

// ---- audit ------------------------------------------------------------------

// Group is a named set of audit types.
type Group struct {
	ID    string `json:"id"`
	Label string `json:"label"`
}

var groups = []Group{
	{"", "All but admin views"}, {"signin", "Sign-in"}, {"accounts", "Accounts and sign-up"}, {"enrollment", "Enrollment"},
	{"machines", "Machines"}, {"security", "Security"}, {"admin", "Admin views"}, {"all", "Everything"},
}

func groupTypes(g string) (in, notIn []string, ok bool) {
	var prefix []string
	switch g {
	case "":
		return nil, []string{string(audit.AdminViewed)}, true
	case "all":
		return nil, nil, true
	case "admin":
		return []string{string(audit.AdminViewed)}, nil, true
	case "security":
		return append(append([]string{}, securityTypes...), string(audit.MachineAuthFailed), string(audit.SigningKeyActivated),
			string(audit.SigningKeyWithdrawn), string(audit.ConnectionClientErr)), nil, true
	case "signin":
		prefix = []string{"session."}
	case "accounts":
		prefix = []string{"user.", "allowlist.", "signup.", "entitlement.", "report."}
	case "enrollment":
		prefix = []string{"enrollment."}
	case "machines":
		prefix = []string{"machine."}
	default:
		return nil, nil, false
	}
	for _, t := range audit.Types() {
		for _, p := range prefix {
			if strings.HasPrefix(string(t), p) {
				in = append(in, string(t))
			}
		}
	}
	sort.Strings(in)
	return in, nil, true
}

func (h *Handler) audit(_ http.ResponseWriter, r *http.Request) (any, error) {
	q := r.URL.Query()
	var aq adminview.AuditQuery
	in, notIn, ok := groupTypes(q.Get("group"))
	if !ok {
		return nil, errBadRequest
	}
	aq.Types, aq.NotTypes = in, notIn
	if t := q.Get("type"); t != "" {
		if !audit.Known(audit.Type(t)) {
			return nil, errBadRequest
		}
		aq.Types, aq.NotTypes = []string{t}, nil
	}
	var err error
	if aq.UserID, err = idParam(r, "user"); err != nil {
		return nil, err
	}
	if aq.MachineID, err = idParam(r, "machine"); err != nil {
		return nil, err
	}
	if aq.Enrollment, err = idParam(r, "enrollment"); err != nil {
		return nil, err
	}
	for name, dst := range map[string]**time.Time{"since_ms": &aq.Since, "until_ms": &aq.Until} {
		if s := q.Get(name); s != "" {
			n, err := strconv.ParseInt(s, 10, 64)
			if err != nil || n < 0 || n > 1<<50 {
				return nil, errBadRequest
			}
			t := time.UnixMilli(n)
			*dst = &t
		}
	}
	if s := q.Get("before"); s != "" {
		n, err := strconv.ParseInt(s, 10, 64)
		if err != nil || n < 1 {
			return nil, errBadRequest
		}
		aq.Before = n
	}
	if aq.Limit, err = intParam(r, "limit", 50, 1, store.MaxPage); err != nil {
		return nil, err
	}
	items, err := h.o.Source.Audit(r.Context(), aq)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "audit"}); err != nil {
		return nil, err
	}
	// The log is a list: an address as its network; the machine's name now
	// (machine_name), not its names at the event (those on the user's and
	// machine's pages).
	for i := range networks(items) {
		items[i].Alias, items[i].PreviousAlias = "", ""
	}
	var next *int64
	if len(items) == aq.Limit {
		n := items[len(items)-1].ID
		next = &n
	}
	types := make([]string, 0)
	for _, t := range audit.Types() {
		types = append(types, string(t))
	}
	sort.Strings(types)
	return map[string]any{"now_ms": ms(h.o.Now()), "items": items, "next_before": next, "types": types, "groups": groups}, nil
}

// ---- system -----------------------------------------------------------------

// Redacted is what the System page says it never shows.
var Redacted = []string{
	"sign-in provider client secrets",
	"the TURN shared secret and the relay meter's key",
	"the permit-signing private key (only its kid and state are shown)",
	"session cookies and their hashes",
	"enrollment device and user codes, their hashes and challenges",
	"machine continuity tokens and their hashes",
	"sign-ins in progress (PKCE verifier, state, nonce)",
	"permits, relay handles",
	"what machines' terminals and apps are called and show",
	"workspace tabs",
}

func (h *Handler) system(_ http.ResponseWriter, r *http.Request) (any, error) {
	ctx := r.Context()
	db, err := h.o.Source.Database(ctx)
	if err != nil {
		return nil, err
	}
	keys, err := h.o.Source.SigningKeys(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.record(ctx, View{Name: "system"}); err != nil {
		return nil, err
	}
	c := h.o.Config
	urls := c.TURN.URLs
	if urls == nil {
		urls = []string{}
	}
	return map[string]any{
		"now_ms":  ms(h.o.Now()),
		"service": h.service(),
		"config": map[string]any{
			"public_origin":        c.PublicOrigin,
			"origin_suffix":        c.OriginSuffix,
			"origin_port":          c.OriginPort,
			"signup":               c.SignUp,
			"session_idle_s":       int64(c.SessionIdle / time.Second),
			"session_absolute_s":   int64(c.SessionAbsolute / time.Second),
			"reauth_window_s":      int64(c.ReauthWindow / time.Second),
			"trust_proxy_headers":  c.TrustProxyHeaders,
			"log_level":            c.LogLevel,
			"turn_urls":            urls,
			"turn_ttl_s":           int64(c.TURN.TTL / time.Second),
			"turn_allowance_bytes": c.TURN.Allowance,
			// the shared pool's (ADR-0015 §8.4): unset, the same as the own
			"turn_shared_allowance_bytes": sharedAllowance(c.TURN),
			"relay_budget_bytes":          h.budget(),
			"providers":                   h.providers(),
		},
		"redacted":     Redacted,
		"database":     db,
		"signing_keys": keys,
		"live":         h.o.Live.Counts(),
	}, nil
}

// ---- entitlements and reports -----------------------------------------------

// planRelay is the plan's relay allowances the store compares usage with:
// Unlimited when the deployment does not meter relay.
func (h *Handler) planRelay(rs RelayState) adminview.Allowances {
	if !rs.Enabled {
		return adminview.Allowances{Own: entitlements.Unlimited, Shared: entitlements.Unlimited}
	}
	e := h.freePlan()
	return adminview.Allowances{Own: e.RelayBytes, Shared: e.SharedRelayBytes}
}

// freePlan is the free plan's limits in this deployment, as
// entitlements.New computes them, without its lookup (which reads through
// the writable database).
func (h *Handler) freePlan() entitlements.Entitlements {
	relay := entitlements.Unlimited
	if h.o.Config.TURN.Allowance > 0 {
		relay = h.o.Config.TURN.Allowance
	}
	e := entitlements.FreePlan(relay)
	if h.o.Config.TURN.Allowance > 0 && h.o.Config.TURN.SharedAllowance > 0 {
		e.SharedRelayBytes = h.o.Config.TURN.SharedAllowance
	}
	return e
}

// Limit is one of a user's limits, as `lem-control admin entitle` shows it.
type Limit struct {
	Key        string        `json:"key"`
	Doc        string        `json:"doc"`
	Value      string        `json:"value"`
	Overridden bool          `json:"overridden"`
	SetMs      *adminview.Ms `json:"set_ms"`
	Note       string        `json:"note"`
}

// limits resolves a user's limits as entitlements.Lookup does: the plan's
// (a plan this release does not know has the free plan's), then each
// override of a known key with a value it takes. It returns them key by
// key and the user's two relay allowances, own and shared.
func (h *Handler) limits(overrides []adminview.Override) ([]Limit, int64, int64) {
	e := h.freePlan()
	relay, shared := e.RelayBytes, e.SharedRelayBytes
	out := make([]Limit, 0, len(entitlements.Keys))
	for _, k := range entitlements.Keys {
		l := Limit{Key: k.Name, Doc: k.Doc, Value: k.Format(k.Get(e))}
		for _, o := range overrides {
			if o.Key != k.Name || !k.Valid(o.Value) {
				continue
			}
			t := adminview.Ms(o.SetAt * 1000)
			l.Overridden, l.Note, l.SetMs, l.Value = true, o.Note, &t, k.Format(o.Value)
			switch k.Name {
			case "relay":
				relay = o.Value
			case "relay_shared":
				shared = o.Value
			}
		}
		out = append(out, l)
	}
	return out, relay, shared
}

func (h *Handler) reports(_ http.ResponseWriter, r *http.Request) (any, error) {
	offset, limit, err := page(r)
	if err != nil {
		return nil, err
	}
	items, total, err := h.o.Source.Reports(r.Context(), offset, limit)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "reports"}); err != nil {
		return nil, err
	}
	return struct {
		Paged[adminview.ReportRow]
		Reasons []string `json:"reasons"`
	}{Paged[adminview.ReportRow]{NowMs: ms(h.o.Now()), Items: items, Total: total, Offset: offset, Limit: limit},
		store.ReportReasons}, nil
}

func (h *Handler) reportText(_ http.ResponseWriter, r *http.Request) (any, error) {
	id := r.PathValue("id")
	if !idRE.MatchString(id) {
		return nil, errNotFound
	}
	text, tenant, err := h.o.Source.ReportText(r.Context(), id)
	if err != nil {
		return nil, err
	}
	if err := h.record(r.Context(), View{Name: "report", TenantID: tenant, Report: id}); err != nil {
		return nil, err
	}
	return map[string]any{"now_ms": ms(h.o.Now()), "text": printable(text)}, nil
}

// printable keeps a reporter's words as given but for what could disguise
// them on the page: every character the wire's display-text rule refuses
// (controls, bidirectional controls, line and paragraph separators,
// invisible characters, tags, noncharacters; wire.ForbiddenText) but
// newline and tab, each shown as U+FFFD, as is invalid UTF-8.
func printable(s string) string { return replaced(s, "\n\t") }

// shownName is a machine's name as a page shows it, now or at an event: a
// stored name may predate today's label grammar (audit.go), so it is made
// printable as a report's text is, a newline and a tab replaced too.
func shownName(s string) string { return replaced(s, "") }

// replaced is s with each character the display-text rule refuses but
// those in keep, and invalid UTF-8, as U+FFFD.
func replaced(s, keep string) string {
	return strings.Map(func(r rune) rune {
		if wire.ForbiddenText(r) && !strings.ContainsRune(keep, r) {
			return unicode.ReplacementChar
		}
		return r
	}, strings.ToValidUTF8(s, "\uFFFD"))
}

// sharedAllowance is the deployment's allowance for what is shared with
// users (ADR-0015 \u00A78.4): its own setting, or, unset, the own allowance.
func sharedAllowance(t config.TURN) int64 {
	if t.Allowance > 0 && t.SharedAllowance > 0 {
		return t.SharedAllowance
	}
	return t.Allowance
}
