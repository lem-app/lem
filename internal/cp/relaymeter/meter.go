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

// Package relaymeter is the relay meter, `lem-control relay-meter`
// (ADR-0006 Appendix C.2-C.6): beside coturn, in its network namespace, it
// reads coturn's log file, maps each session to the relay handle its
// "allocation new" line names, adds every usage line of a mapped session
// to that handle, and reports the totals to the control plane every
// Interval, signed and numbered, until acknowledged. The CP answers with
// the handles of users over their allowance; the meter ends their sessions
// over coturn's CLI, and every new one as soon as it appears. With no
// acknowledged report for StaleAfter it ends every mapped session: a meter
// that cannot report cannot let anyone relay unmetered.
package relaymeter

import (
	"bytes"
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"io/fs"
	"log/slog"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"time"

	"github.com/lem-app/lem/internal/cp/relay"
)

// Config is the meter's configuration.
type Config struct {
	LogPath    string // coturn's log-file, read only
	StatePath  string // the meter's state, written atomically, 0600
	StatusPath string // "ok" or "warn <reason>": the TURN host's self-check reads it
	ReportURL  string // https://<app host>/v1/relay/report
	Realm      string // coturn's realm
	// Key is K_m, the report key (turn.MeterKey of the TURN secret, made
	// on the operator's workstation): the meter never holds the secret,
	// which would let it mint relay credentials (review relay-allowance-1
	// N-1).
	Key     []byte
	CLIAddr string // coturn's CLI, 127.0.0.1:5766
	// CLIPassword is coturn's cli-password (its own secret file, ADR-0006
	// §6, which only coturn and the meter read).
	CLIPassword string
	// RelayIPsFile names the file coturn's entrypoint writes at every
	// start with the relay-ip and external-ip it gave coturn, one address
	// a line: a peer there is another allocation on this server. The meter
	// takes coturn's own word rather than a flag of its own, so the two can
	// never disagree (review relay-allowance-4 N-a): an address coturn does
	// not have would let traffic from it go uncharged. Missing or empty: no
	// peer is internal, and a byte between two allocations here is charged
	// twice (over, never under). Re-read at every step.
	RelayIPsFile string
	HTTP         *http.Client
	Now          func() time.Time
	// Poll is how often the log is read (and new over sessions ended);
	// Interval how often a report is cut. Zero means 1 s and relay.Interval.
	Poll, Interval time.Duration
}

// state is what the meter persists at every report it cuts, and at every
// acknowledgement: the log position and session map as of the last cut
// report, so a restarted meter reads on from there and counts nothing
// twice and nothing not at all.
type state struct {
	Inode    uint64            `json:"inode"`
	Offset   int64             `json:"offset"`
	Boot     string            `json:"boot"`
	Seq      int64             `json:"seq"`
	Sessions map[string]string `json:"sessions"` // session → username
	Peers    map[string]int    `json:"peers"`    // session → peersInternal or peersExternal
	Queue    []string          `json:"queue"`    // bodies cut, not yet acknowledged, in order
	Over     []string          `json:"over"`     // handles over their allowance, as last answered
}

// Meter is one running meter.
type Meter struct {
	cfg    Config
	parser *Parser
	key    []byte
	cli    *CLI

	tail     tailer
	saved    state             // as persisted
	boot     string            // the coturn process being read
	seq      int64             // its last cut report
	sessions map[string]string // session → username, as read so far
	peers    map[string]int    // session → what its permissions reach
	relayIPs map[string]bool
	bucket   map[string]int64 // handle → bytes since the last cut
	allocs   int64
	unmapped int64
	over     map[string]bool
	lastCut  time.Time
	lastAck  time.Time
	cancels  map[string]time.Time // session → when cs was last sent
	warn     string
	started  time.Time
	cliErr   error     // the last failed login or cs; nil once one works
	cliCheck time.Time // the last login probe
	dropped  time.Time // the last report dropped as malformed
}

// New returns a meter, resumed from its state file if there is one.
func New(cfg Config) (*Meter, error) {
	if cfg.Now == nil {
		cfg.Now = time.Now
	}
	if cfg.Poll == 0 {
		cfg.Poll = time.Second
	}
	if cfg.Interval == 0 {
		cfg.Interval = relay.Interval
	}
	if cfg.HTTP == nil {
		cfg.HTTP = &http.Client{Timeout: 5 * time.Second}
	}
	if len(cfg.Key) < 32 || cfg.CLIPassword == "" || cfg.ReportURL == "" || cfg.LogPath == "" || cfg.StatePath == "" || cfg.Realm == "" {
		return nil, errors.New("relaymeter: log, state, report URL, realm, report key and CLI password are required")
	}
	m := &Meter{cfg: cfg, parser: NewParser(cfg.Realm), key: cfg.Key,
		cli:  &CLI{Addr: cfg.CLIAddr, Password: cfg.CLIPassword},
		tail: tailer{path: cfg.LogPath}, over: map[string]bool{}, cancels: map[string]time.Time{}}
	b, err := os.ReadFile(cfg.StatePath)
	switch {
	case errors.Is(err, fs.ErrNotExist):
		m.saved = state{Boot: newBoot(), Sessions: map[string]string{}}
	case err != nil:
		return nil, err
	default:
		if err := json.Unmarshal(b, &m.saved); err != nil {
			return nil, fmt.Errorf("relaymeter: state %s: %w", cfg.StatePath, err)
		}
		if m.saved.Sessions == nil {
			m.saved.Sessions = map[string]string{}
		}
	}
	if err := m.tail.open(m.saved.Inode, m.saved.Offset); err != nil && !errors.Is(err, fs.ErrNotExist) {
		return nil, err
	}
	m.boot, m.seq = m.saved.Boot, m.saved.Seq
	m.sessions = copyMap(m.saved.Sessions)
	m.peers = map[string]int{}
	for k, v := range m.saved.Peers {
		m.peers[k] = v
	}
	m.relayIPs = map[string]bool{}
	m.bucket = map[string]int64{}
	for _, h := range m.saved.Over {
		m.over[h] = true
	}
	now := cfg.Now()
	// The first report goes out at the first step: a CP that was waiting
	// for one (its grace after a start is one interval) hears at once.
	m.lastAck, m.started = now, now
	return m, nil
}

func newBoot() string {
	b := make([]byte, 16)
	_, _ = rand.Read(b)
	return hex.EncodeToString(b)
}

func copyMap(in map[string]string) map[string]string {
	out := make(map[string]string, len(in))
	for k, v := range in {
		out[k] = v
	}
	return out
}

// What a session's permissions reach: none yet (0, charged as external),
// only this server's own relay addresses, or something else.
const (
	peersInternal = 1
	peersExternal = 2
)

// loadRelayIPs reads coturn's relay addresses from the file its
// entrypoint wrote; lines that are not IP addresses are ignored.
func (m *Meter) loadRelayIPs() {
	ips := map[string]bool{}
	if m.cfg.RelayIPsFile != "" {
		if b, err := os.ReadFile(m.cfg.RelayIPsFile); err == nil {
			for _, l := range strings.Split(string(b), "\n") {
				if ip := net.ParseIP(strings.TrimSpace(l)); ip != nil {
					ips[ip.String()] = true
				}
			}
		}
	}
	m.relayIPs = ips
}

// handleOf is the handle in a username <expiry>:<handle>.
func handleOf(username string) string {
	_, h, _ := strings.Cut(username, ":")
	return h
}

// Run meters until ctx ends.
func (m *Meter) Run(ctx context.Context) error {
	defer m.tail.close()
	t := time.NewTicker(m.cfg.Poll)
	defer t.Stop()
	for {
		if err := m.Step(ctx); err != nil {
			slog.Error("relaymeter: step", "err", err)
		}
		select {
		case <-ctx.Done():
			return nil
		case <-t.C:
		}
	}
}

// Step reads what coturn logged, cuts a report when one is due, sends the
// queue, ends what must be ended and writes the status.
func (m *Meter) Step(ctx context.Context) error {
	m.loadRelayIPs()
	var err error
	if rerr := m.read(); rerr != nil {
		err = rerr
	}
	now := m.cfg.Now()
	if len(m.saved.Queue) == 0 && now.Sub(m.lastCut) >= m.cfg.Interval {
		if cerr := m.cut(m.tail.ino, m.tail.off); cerr != nil {
			return cerr
		}
	}
	m.send(ctx)
	m.enforce()
	m.probeCLI()
	m.status()
	return err
}

// read applies every whole line coturn has written.
func (m *Meter) read() error {
	var cutErr error
	err := m.tail.next(func(s string, ino uint64, end int64) bool {
		l, ok := m.parser.Parse(s)
		if !ok {
			return true
		}
		switch l.Kind {
		case Banner:
			// A new coturn process: what was read so far is the old one's,
			// reported under its boot; then the map starts again, as
			// coturn's session IDs do (ns_turn_server.c:860-861).
			if len(m.bucket) > 0 || m.allocs > 0 || m.unmapped > 0 {
				if cutErr = m.cut(ino, end-int64(len(s))-1); cutErr != nil {
					return false
				}
			}
			m.boot, m.seq = newBoot(), 0
			m.sessions, m.peers = map[string]string{}, map[string]int{}
			m.saved.Boot, m.saved.Seq, m.saved.Sessions, m.saved.Peers, m.saved.Offset = m.boot, 0, map[string]string{}, map[string]int{}, end
		case Alloc:
			m.sessions[l.Session] = l.Username
			m.allocs++
		case Perm:
			if _, ok := m.sessions[l.Session]; !ok {
				break // only mapped sessions are charged
			}
			// Once a session may hear from a peer outside this server, it
			// stays external: never back to internal, so a delta is never
			// under-charged.
			if m.relayIPs[l.Addr] {
				if m.peers[l.Session] == 0 {
					m.peers[l.Session] = peersInternal
				}
			} else {
				m.peers[l.Session] = peersExternal
			}
		case Usage:
			// Each delivered byte is charged once (owner, 2026-11-30):
			//   - the peer side's sent bytes (sb): what coturn relays out to
			//     a permitted peer for the client, payload only (ns_turn_
			//     server.c:3375, :4660). A byte leaving through the relay.
			//   - the client side's sent bytes (sb), unless every peer the
			//     session permits is this server itself: what coturn
			//     delivers to the client, from permitted peers only (:4884),
			//     framing and STUN answers included. A byte arriving through
			//     the relay from outside. From another allocation here, it
			//     was charged already as that one's peer-side sb.
			// Never the peer side's received bytes: coturn counts a datagram
			// at the relay port before it checks the permission (:5546
			// before :5560), so strangers' UDP would bill whoever holds the
			// port (review relay-allowance-2 S-8). Never the client side's
			// received bytes: what the client sends to a peer is charged
			// as the peer side's sb, and what it sends to coturn itself
			// (requests) relays nothing.
			n := l.SB
			if !l.Peer && m.peers[l.Session] == peersInternal {
				n = 0
			}
			switch u, ok := m.sessions[l.Session]; {
			case ok && u == l.Username:
				m.bucket[handleOf(u)] += n
			case l.Peer:
				// Bytes relayed to peers for a session the meter cannot
				// attribute: only an authenticated allocation, and its
				// client, make them, so a meter blind to allocations shows
				// here (Appendix C.7's unmapped), and no stranger can.
				m.unmapped += n
			default:
				// Client bytes of an unmapped session: any TCP or TLS
				// client makes them without an account. Never a trigger
				// (review relay-allowance-1 B-1).
			}
		case Closed:
			if u, ok := m.sessions[l.Session]; ok && u == l.Username {
				delete(m.sessions, l.Session)
				delete(m.peers, l.Session)
				delete(m.cancels, l.Session)
			}
		}
		return true
	})
	if cutErr != nil {
		return cutErr
	}
	return err
}

// cut makes the report of what was read up to (ino, off) and persists it
// with the position and map, before anything is sent. Every Interval a
// report is cut even when empty; at a banner, only if something was read.
func (m *Meter) cut(ino uint64, off int64) error {
	now := m.cfg.Now()
	// The span the report covers: since the previous cut, or since this
	// process started. The CP clamps a user's bytes to R × this span, so a
	// report cut after a CP outage is not clamped to the arrival spacing
	// (review relay-allowance-1 S-2).
	from := m.lastCut
	if from.Before(m.started) {
		from = m.started
	}
	// At most MaxSpan, which the CP refuses past: after a longer outage
	// the catch-up report would otherwise be refused, and re-sent, for good
	// (review relay-allowance-2 B-4). Past StaleAfter of an outage the
	// meter has ended every session anyway.
	span := min(now.Sub(from), relay.MaxSpan).Milliseconds()
	m.lastCut = now
	m.seq++
	rep := relay.Report{CoturnBoot: m.boot, Seq: m.seq, SpanMS: max(span, 0), Allocs: m.allocs, Unmapped: m.unmapped, Usage: []relay.Use{}}
	handles := make([]string, 0, len(m.bucket))
	for h := range m.bucket {
		handles = append(handles, h)
	}
	sort.Strings(handles)
	for _, h := range handles {
		rep.Usage = append(rep.Usage, relay.Use{Handle: h, Bytes: m.bucket[h]})
	}
	// More handles than a report carries: the rest go in the next one.
	for len(rep.Usage) > relay.MaxUsage {
		rep.Usage = rep.Usage[:relay.MaxUsage]
	}
	body, err := rep.Encode()
	if err != nil {
		return err
	}
	for _, u := range rep.Usage {
		delete(m.bucket, u.Handle)
	}
	m.allocs, m.unmapped = 0, 0
	m.saved.Inode, m.saved.Offset, m.saved.Boot, m.saved.Seq = ino, off, m.boot, m.seq
	m.saved.Sessions = copyMap(m.sessions)
	m.saved.Peers = map[string]int{}
	for k, v := range m.peers {
		m.saved.Peers[k] = v
	}
	m.saved.Queue = append(m.saved.Queue, string(body))
	return m.save()
}

// send posts the queue in order until one is not acknowledged.
func (m *Meter) send(ctx context.Context) {
	for len(m.saved.Queue) > 0 {
		ans, err := m.post(ctx, []byte(m.saved.Queue[0]))
		var refused *refusal
		if errors.As(err, &refused) && refused.permanent() {
			// The CP refuses this body as such (400, 413): sending the
			// same bytes again cannot work, and would leave every later
			// report behind it, relay failed closed for everyone. Drop
			// it, keep going, and warn for an hour: its usage is lost
			// (under-charged, never over).
			slog.Error("relaymeter: a report the control plane refuses as malformed was dropped", "err", err)
			m.saved.Queue = m.saved.Queue[1:]
			m.dropped = m.cfg.Now()
			if err := m.save(); err != nil {
				slog.Error("relaymeter: save", "err", err)
				return
			}
			continue
		}
		if err != nil {
			slog.Warn("relaymeter: report not acknowledged", "err", err)
			return
		}
		m.lastAck = m.cfg.Now()
		m.saved.Queue = m.saved.Queue[1:]
		m.saved.Over = ans.Over
		m.over = map[string]bool{}
		for _, h := range ans.Over {
			m.over[h] = true
		}
		m.warn = ""
		switch {
		case ans.FailClosed != "":
			m.warn = "control plane fails closed: " + ans.FailClosed
		case ans.Alert != "":
			m.warn = "control plane alert: " + ans.Alert
		}
		if err := m.save(); err != nil {
			slog.Error("relaymeter: save", "err", err)
			return
		}
	}
}

func (m *Meter) post(ctx context.Context, body []byte) (relay.Answer, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, m.cfg.ReportURL, bytes.NewReader(body))
	if err != nil {
		return relay.Answer{}, err
	}
	req.Header.Set("Content-Type", "application/json")
	req.Header.Set(relay.SignatureHeader, relay.Sign(m.key, body))
	resp, err := m.cfg.HTTP.Do(req)
	if err != nil {
		return relay.Answer{}, err
	}
	defer resp.Body.Close()
	b, err := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if err != nil {
		return relay.Answer{}, err
	}
	if resp.StatusCode != http.StatusOK {
		return relay.Answer{}, &refusal{status: resp.StatusCode, body: string(b)}
	}
	var ans relay.Answer
	if err := json.Unmarshal(b, &ans); err != nil {
		return relay.Answer{}, err
	}
	return ans, nil
}

// refusal is a report the CP answered with an error status.
type refusal struct {
	status int
	body   string
}

func (r *refusal) Error() string { return fmt.Sprintf("status %d: %.200s", r.status, r.body) }

// permanent: the CP refused the body itself, which re-sending cannot
// change. 401 (another key), 403 (nginx's address rule), 404 (no
// allowance yet) and 5xx are the deployment's to fix, and the same report
// will pass then.
func (r *refusal) permanent() bool {
	return r.status == http.StatusBadRequest || r.status == http.StatusRequestEntityTooLarge
}

// enforce ends the sessions of over users, and every mapped session once
// reports have gone unacknowledged for StaleAfter (Appendix C.6). A
// session is sent cs again if it is still mapped 5 s later.
func (m *Meter) enforce() {
	now := m.cfg.Now()
	all := now.Sub(m.lastAck) > relay.StaleAfter
	var ids []string
	for s, u := range m.sessions {
		if !all && !m.over[handleOf(u)] {
			continue
		}
		if at, ok := m.cancels[s]; ok && now.Sub(at) < 5*time.Second {
			continue
		}
		ids = append(ids, s)
	}
	if len(ids) == 0 {
		return
	}
	sort.Strings(ids)
	reason := "over the allowance"
	if all {
		reason = "no acknowledged report for 60 s"
	}
	if err := m.cli.Cancel(ids); err != nil {
		m.cliErr = err
		slog.Error("relaymeter: coturn cli", "err", err, "sessions", len(ids))
		return
	}
	m.cliErr = nil
	m.cliCheck = now
	for _, s := range ids {
		m.cancels[s] = now
	}
	slog.Warn("relaymeter: sessions ended", "count", len(ids), "reason", reason)
}

// probeCLI logs in to coturn's CLI once an interval when nothing was
// ended meanwhile: a CLI that refuses the password, or is not listening,
// would otherwise leave enforcement broken with every report acknowledged
// (review relay-allowance-1 S-1).
func (m *Meter) probeCLI() {
	now := m.cfg.Now()
	if now.Sub(m.cliCheck) < m.cfg.Interval {
		return
	}
	m.cliCheck = now
	if err := m.cli.Check(); err != nil {
		if m.cliErr == nil {
			slog.Error("relaymeter: coturn cli", "err", err)
		}
		m.cliErr = err
		return
	}
	m.cliErr = nil
}

// status writes the self-check's file: "ok", or "warn <reason>".
func (m *Meter) status() {
	if m.cfg.StatusPath == "" {
		return
	}
	s := "ok\n"
	switch {
	case m.cfg.Now().Sub(m.lastAck) > relay.StaleAfter:
		s = "warn no acknowledged report for 60 s\n"
	case m.tail.missing:
		s = "warn coturn's log file " + m.cfg.LogPath + " is missing: nothing is metered\n"
	case !m.dropped.IsZero() && m.cfg.Now().Sub(m.dropped) < time.Hour:
		s = "warn a report the control plane refused as malformed was dropped (its usage is lost)\n"
	case m.cliErr != nil:
		s = "warn coturn cli: " + strings.ReplaceAll(m.cliErr.Error(), "\n", " ") + "\n"
	case m.warn != "":
		s = "warn " + m.warn + "\n"
	}
	if err := writeAtomic(m.cfg.StatusPath, []byte(s)); err != nil {
		slog.Error("relaymeter: status", "err", err)
	}
}

func (m *Meter) save() error {
	b, err := json.Marshal(m.saved)
	if err != nil {
		return err
	}
	return writeAtomic(m.cfg.StatePath, b)
}

func writeAtomic(path string, b []byte) error {
	tmp, err := os.CreateTemp(filepath.Dir(path), ".tmp-")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(b); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}
