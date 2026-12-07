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

package resources

import (
	"crypto/rand"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
	"log"
	"sort"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Sharing apps (ADR-0013): what the engine adds to terminal sharing for an
// app, whose guests reach a port the owner's own programs serve.
//
//   - The program pin (§5.2): an app share pins, for its guests only, the
//     program that serves the app's port (loopback.ProgramDigest). Every
//     guest stream open and every guest dial checks it; another program,
//     or one that cannot be told, holds the grant: the guest's requests are
//     refused "app changed" and the inventory reports the grant held, until
//     the pinned program serves the port again or the owner repins.
//   - Presence (§9.1): every connection that has had a stream to an app
//     admitted, the owner's included, until its lease ends.
//   - Revocation (§9.2): a share that ends (revoked, expired, its app
//     deleted) closes its guests' open streams here too, besides the
//     verifier ending their leases.
//
// The pools per principal are transport's (manager.go), the guest stream
// limits the host's (session.NewGuest*Budget), the header and method rules
// the upstream's (loopback).

// progRetry is how long a resolve that could not tell the program is
// kept for its listening socket: a guest cannot make the engine scan the
// process table more often than this per app, and a passing failure (the
// process exiting as it was read) clears by itself.
const progRetry = 5 * time.Second

// progEntry is an app's last resolve: the listening socket's identity
// (loopback.SocketKey) and the program found for it.
type progEntry struct {
	key    string
	digest [32]byte
	err    error
	at     time.Time
}

// appUse is one connection using an app (presence): who, and the order it
// came in.
type appUse struct {
	sub string
	seq uint64
}

// appSharing reports whether the control session negotiated sharing apps
// (Config.AppSharing; false when unset).
func (m *Manager) appSharing() bool { return m.cfg.AppSharing != nil && m.cfg.AppSharing() }

// programFor is the program serving rows, the listener of app id in t:
// resolved only when the listening socket differs from the one last
// resolved for the app (or a failure is older than progRetry), so the scan
// runs once per restart of the app, not per request. Resolves are ordered
// (resolveMu): a burst of guest requests to a changed app scans once.
func (m *Manager) programFor(id string, t loopback.Tables, root string, rows []loopback.Socket) ([32]byte, error) {
	key := loopback.SocketKey(t, rows)
	m.resolveMu.Lock()
	defer m.resolveMu.Unlock()
	now := m.cfg.Now()
	if e, ok := m.progs[id]; ok && e.key == key && (e.err == nil || now.Sub(e.at) < progRetry) {
		return e.digest, e.err
	}
	resolve := loopback.ProgramDigest
	if m.hooks.resolveProgram != nil {
		resolve = m.hooks.resolveProgram
	}
	d, err := resolve(t, root, m.cfg.EngineUID, rows)
	m.progs[id] = progEntry{key: key, digest: d, err: err, at: now}
	return d, err
}

// newPin is a program pin of digest, with a fresh salt.
func newPin(digest [32]byte) *state.ProgramPin {
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		panic("resources: crypto/rand failed: " + err.Error())
	}
	h := sha256.Sum256(append(salt[:], digest[:]...))
	return &state.ProgramPin{State: state.PinProgram, Salt: base64.RawURLEncoding.EncodeToString(salt[:]),
		Hash: base64.RawURLEncoding.EncodeToString(h[:])}
}

// pinMatches reports whether digest is the program p pins.
func pinMatches(p *state.ProgramPin, digest [32]byte) bool {
	salt, err1 := base64.RawURLEncoding.DecodeString(p.Salt)
	want, err2 := base64.RawURLEncoding.DecodeString(p.Hash)
	if err1 != nil || err2 != nil {
		return false
	}
	h := sha256.Sum256(append(salt, digest[:]...))
	return subtle.ConstantTimeCompare(h[:], want) == 1
}

// pinFor is the pin a share of app r takes now, at share.grant or repin:
// the UID pin alone for an app whose listener is another user's or that is
// pinned "none" (no process of theirs can be read); else the program that
// serves its port now; pending (pinned at the next dial) when nothing of
// the app's UID listens or the program cannot be told now.
func (m *Manager) pinFor(r *state.Resource) *state.ProgramPin {
	pin := r.App.Pin
	if pin.None || pin.UID != m.cfg.EngineUID {
		return &state.ProgramPin{State: state.PinUID}
	}
	target := r.App.Spec.Upstream.Addr
	g := loopback.Guard{Target: target, Pin: pin, ProcRoot: m.cfg.ProcRoot}
	t, l, rows, ok := m.listener(g)
	if !ok || !l.Found || l.Ambiguous || l.UID != pin.UID {
		return &state.ProgramPin{State: state.PinPending}
	}
	d, err := m.programFor(r.Ref.ID, t, m.cfg.ProcRoot, rows)
	if err != nil {
		log.Printf("resources: %s: the program serving the port cannot be told now (%v); pinned at the next dial", r.Ref.ID, err)
		return &state.ProgramPin{State: state.PinPending}
	}
	return newPin(d)
}

// listener reads the tables the guard reads and its listener for g.
func (m *Manager) listener(g loopback.Guard) (loopback.Tables, loopback.Listener, []loopback.Socket, bool) {
	root := g.ProcRoot
	if root == "" {
		root = "/proc"
	}
	t, err := loopback.ReadTables(root)
	if err != nil {
		return loopback.Tables{}, loopback.Listener{}, nil, false
	}
	l, rows := loopback.ListenerRows(t, g.Target)
	return t, l, rows, true
}

// checkProgram is the program check of a guest of share via on app id,
// with the listener's rows in t: nil when the share's pin admits the
// program that serves them (a pending pin takes it now), else
// resource.AppChanged() and the grant held. A share that is gone or
// carries no pin fails closed.
func (m *Manager) checkProgram(via, id string, t loopback.Tables, rows []loopback.Socket) error {
	if m.hooks.noProgramPin {
		return nil
	}
	sh := m.shareRow(via)
	if sh == nil || sh.Program == nil || sh.Resource.ID != id {
		return resource.AppChanged()
	}
	if sh.Program.State == state.PinUID {
		m.setHeld(via, id, false)
		return nil
	}
	d, err := m.programFor(id, t, m.cfg.ProcRoot, rows)
	if err != nil {
		m.setHeld(via, id, true)
		return resource.AppChanged()
	}
	if sh.Program.State == state.PinPending {
		// Pinned now, at its first dial, whoever's (§5.2); only if still
		// pending, so a repin or another dial's pin is never overwritten.
		pin := newPin(d)
		if err := m.update(func(st *state.State) error {
			if i := st.FindShare(via); i >= 0 && st.Shares[i].Program != nil && st.Shares[i].Program.State == state.PinPending {
				st.Shares[i].Program = pin
			}
			return nil
		}); err != nil {
			m.setHeld(via, id, true)
			return resource.AppChanged()
		}
		if sh = m.shareRow(via); sh == nil || sh.Program == nil {
			return resource.AppChanged()
		}
	}
	if sh.Program.State != state.PinProgram || !pinMatches(sh.Program, d) {
		m.setHeld(via, id, true)
		return resource.AppChanged()
	}
	m.setHeld(via, id, false)
	return nil
}

// programGate is the Guard.Program of a guest's pool for share via on app
// id: checkProgram at each dial.
func (m *Manager) programGate(via, id string) func(loopback.Tables, []loopback.Socket) error {
	return func(t loopback.Tables, rows []loopback.Socket) error { return m.checkProgram(via, id, t, rows) }
}

// checkProgramNow is the program check at a guest's stream open, before
// any dial: a guest whose grant is held is refused even on a pooled
// connection, and one whose pinned program is back is served again. When
// the guard would refuse the dial anyway (nothing listens, another UID,
// the tables unreadable) it is left to the dial, which says so.
func (m *Manager) checkProgramNow(via, id string, g loopback.Guard) error {
	t, l, rows, ok := m.listener(g)
	if !ok || (g.Pin.None && l.Found) || (!g.Pin.None && (!l.Found || l.Ambiguous || l.UID != g.Pin.UID)) {
		return nil
	}
	return m.checkProgram(via, id, t, rows)
}

// shareRow is the share with id in the current state, or nil.
func (m *Manager) shareRow(id string) *state.Share {
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return nil
	}
	if i := st.FindShare(id); i >= 0 {
		s := st.Shares[i]
		return &s
	}
	return nil
}

// setHeld records whether share via, on app id, is held. A change bumps
// inventory_seq (the snapshot's grants[].held, debounced). A grant that
// becomes held has its guest's open streams on the app closed (the old
// program's WebSockets and responses) and its pooled connections dropped.
func (m *Manager) setHeld(via, id string, held bool) {
	m.pinMu.Lock()
	_, was := m.held[via]
	if was == held {
		m.pinMu.Unlock()
		return
	}
	if held {
		m.held[via] = id
	} else {
		delete(m.held, via)
	}
	m.pinMu.Unlock()
	log.Printf("resources: share %s on %s: held %v", via, id, held)
	m.journal(state.Entry{Event: "share", Action: "held", Outcome: map[bool]string{true: "held", false: "cleared"}[held], Resource: id, Detail: via})
	m.bumpSeq()
	if held {
		go m.closeGuestStreams(func(ls *liveStream) bool { return ls.via == via }, func(k transKey) bool { return k.via == via })
	}
}

// isHeld reports whether share via is held.
func (m *Manager) isHeld(via string) bool {
	m.pinMu.Lock()
	defer m.pinMu.Unlock()
	_, ok := m.held[via]
	return ok
}

// recheckHeld checks each held grant again (Run, every reconcile), so that
// a hold clears once the pinned program is back even before a guest asks.
func (m *Manager) recheckHeld() {
	m.pinMu.Lock()
	held := make(map[string]string, len(m.held))
	for via, id := range m.held {
		held[via] = id
	}
	m.pinMu.Unlock()
	st := m.cfg.Store.Snapshot()
	if st == nil {
		return
	}
	for via, id := range held {
		i := st.Find(id)
		if i < 0 || st.Resources[i].App == nil {
			continue
		}
		a := st.Resources[i].App
		_ = m.checkProgramNow(via, id, loopback.Guard{Target: a.Spec.Upstream.Addr, Pin: a.Pin, ProcRoot: m.cfg.ProcRoot})
	}
}

// bumpSeq records a change of what the inventory reports beyond the rows
// (presence, held): inventory_seq in one write, and a snapshot scheduled.
func (m *Manager) bumpSeq() {
	m.strMu.Lock()
	if m.closed {
		m.strMu.Unlock()
		return
	}
	m.bgWG.Add(1) // under the lock Close sets closed with, so Wait follows
	m.strMu.Unlock()
	defer m.bgWG.Done()
	if err := m.cfg.Store.Update(func(st *state.State) error { st.InventorySeq++; return nil }); err == nil {
		m.notify()
	}
}

// closeGuestStreams closes every open stream that stream selects and
// drops the pools that pool selects, outside the lock.
func (m *Manager) closeGuestStreams(stream func(*liveStream) bool, pool func(transKey) bool) {
	m.strMu.Lock()
	var fs []func()
	for _, set := range m.streams {
		for ls := range set {
			if ls.via != "" && stream(ls) {
				fs = append(fs, ls.close)
			}
		}
	}
	for k, t := range m.trans {
		if k.via != "" && pool(k) {
			t.CloseIdleConnections()
			delete(m.trans, k)
		}
	}
	m.strMu.Unlock()
	var wg sync.WaitGroup
	for _, f := range fs {
		wg.Add(1)
		go func() { defer wg.Done(); f() }()
	}
	wg.Wait()
}

// endRevokedGuests is the engine's own end of a share (§9.2), at every
// change of the shares: a guest stream whose share is gone (revoked, its
// resource ended) or past its not_after in CP time is closed, and its pool
// dropped, whatever the lease says. The verifier ends the lease too; this
// does not wait for it. A gone share's hold goes with it.
func (m *Manager) endRevokedGuests() {
	if m.hooks.noRevokeClose {
		return
	}
	st := m.cfg.Store.Snapshot()
	now, nowOK := m.cfg.CPNow()
	if st == nil {
		return
	}
	live := func(via string) bool {
		i := st.FindShare(via)
		return i >= 0 && nowOK && now.Before(st.Shares[i].NotAfter)
	}
	m.pinMu.Lock()
	for via := range m.held {
		if st.FindShare(via) < 0 {
			delete(m.held, via)
		}
	}
	m.pinMu.Unlock()
	// Outside the caller's locks (update runs under opMu): a stream's close
	// may wait on its own I/O.
	go m.closeGuestStreams(func(ls *liveStream) bool { return !live(ls.via) }, func(k transKey) bool { return !live(k.via) })
}

// appPresent records that the connection of lease l, of user sub, has had
// a stream to app id admitted (presence, §9.1): one entry per connection,
// whatever its requests, until its lease ends.
func (m *Manager) appPresent(id string, l lease, sub string) {
	m.attMu.Lock()
	if _, ok := m.appWho[id][l]; ok {
		m.attMu.Unlock()
		return
	}
	if m.appWho[id] == nil {
		m.appWho[id] = map[lease]appUse{}
	}
	m.whoSeq++
	m.appWho[id][l] = appUse{sub: sub, seq: m.whoSeq}
	m.attMu.Unlock()
	m.bumpSeq()
	go func() {
		<-l.Done()
		m.attMu.Lock()
		_, ok := m.appWho[id][l]
		delete(m.appWho[id], l)
		if len(m.appWho[id]) == 0 {
			delete(m.appWho, id)
		}
		m.attMu.Unlock()
		if ok {
			m.bumpSeq()
		}
	}()
}

// appGone drops a deleted app's presence and its last resolve.
func (m *Manager) appGone(id string) {
	m.attMu.Lock()
	_, had := m.appWho[id]
	delete(m.appWho, id)
	m.attMu.Unlock()
	m.resolveMu.Lock()
	delete(m.progs, id)
	m.resolveMu.Unlock()
	if had {
		m.bumpSeq()
	}
}

// appAttachedLocked is attached_by's app entries (mode use), in a stable
// order: by app, then by arrival; attMu held.
func (m *Manager) appAttachedLocked() []wire.Attachment {
	ids := make([]string, 0, len(m.appWho))
	for id := range m.appWho {
		ids = append(ids, id)
	}
	sort.Strings(ids)
	var out []wire.Attachment
	for _, id := range ids {
		uses := make([]appUse, 0, len(m.appWho[id]))
		for _, u := range m.appWho[id] {
			uses = append(uses, u)
		}
		sort.Slice(uses, func(i, j int) bool { return uses[i].seq < uses[j].seq })
		for _, u := range uses {
			out = append(out, wire.Attachment{Resource: id, Sub: u.sub, Mode: wire.ModeUse})
		}
	}
	return out
}

// RefusedMethod reports a request method no app stream may carry, the
// owner's included: CONNECT, TRACE and TRACK, in any letter case
// (loopback.RefusedMethod). The host refuses the SYN with it; the
// upstream refuses the request again.
func RefusedMethod(m string) bool { return loopback.RefusedMethod(m) }

// guestGuard is the app-sharing part of a guest's app stream open: the
// program check now, then the guard of the guest's own pool, which checks
// it at each dial.
func (m *Manager) guestGuard(g protocol.Grant, id string, guard loopback.Guard) (loopback.Guard, error) {
	if err := m.checkProgramNow(g.Via, id, guard); err != nil {
		return guard, err
	}
	if !m.hooks.noProgramPin {
		guard.Program = m.programGate(g.Via, id)
	}
	return guard, nil
}
