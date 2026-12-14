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
	"context"
	"errors"
	"net/netip"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

// Only the verifier can make a live *protocol.ConnectionLease; this lets the package tests drive these paths.
type lease interface {
	Grant() (protocol.Grant, bool)
	Done() <-chan struct{}
}

func (m *Manager) logAdmission(g protocol.Grant, act protocol.Action, ref resource.Ref, err error) {
	outcome := "admitted"
	if err != nil {
		outcome = string(resource.CodeOf(err))
	}
	// An admitted app open is one per HTTP request, so it is journalled once per permit and resource.
	if err == nil && act == protocol.ActAppOpen {
		key := g.PermitID + "|" + ref.ID
		m.jMu.Lock()
		seen := m.seenOpens[key]
		if !seen {
			if len(m.seenOpens) >= 4096 {
				m.seenOpens = map[string]bool{}
			}
			m.seenOpens[key] = true
		}
		m.jMu.Unlock()
		if seen {
			return
		}
	}
	m.journal(state.Entry{Event: "admission", Principal: resource.PrincipalString(g.Principal), PermitID: g.PermitID,
		Resource: ref.ID, Action: string(act), Outcome: outcome})
}

const historyTimeout = 3 * time.Second

const scrollTimeout = 2 * time.Second

func (m *Manager) OpenTerminalStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, mode provider.AttachMode, cols, rows uint16, copies bool) (*TerminalStream, error) {
	return m.openTerminalCopies(ctx, l, ref, mode, cols, rows, copies)
}

func (m *Manager) openTerminal(ctx context.Context, l lease, ref protocol.Ref, mode provider.AttachMode, cols, rows uint16) (*attach.Stream, error) {
	return m.openTerminalCopies(ctx, l, ref, mode, cols, rows, true)
}

func (m *Manager) openTerminalCopies(ctx context.Context, l lease, ref protocol.Ref, mode provider.AttachMode, cols, rows uint16, copies bool) (*attach.Stream, error) {
	g, live := l.Grant()
	act := protocol.ActTerminalAttach
	switch mode {
	case provider.AttachControl:
	case provider.AttachView:
		if inScope(g, ref, protocol.ActTerminalView) {
			act = protocol.ActTerminalView
		}
	default:
		return nil, resource.Errorf(resource.ErrUnsupported, "unknown attach mode", string(mode))
	}
	r, err := m.admit(g, live, act, ref, resource.KindTerminal)
	if err == nil && !active(*r) {
		err = resource.NotFound()
	}
	m.logAdmission(g, act, ref, err)
	if err != nil {
		return nil, err
	}
	if cols < 2 || cols > 1000 || rows < 2 || rows > 1000 {
		return nil, resource.Errorf(resource.ErrInvalidArgument, "cols and rows must be 2 to 1000", "")
	}
	guest := g.Principal != m.cfg.Owner
	if guest {
		// A guest never takes the owner's program copies.
		copies = false
	}
	who := presence{sub: g.Principal.Subject, mode: string(mode), guest: guest}
	if guest {
		if sh, ok := m.cfg.Store.Share(g.Via); ok {
			who.role = sh.Role
		}
		who.display = m.shareDisplay(g.Via)
	}
	// The cap first: a SYN it refuses runs no tmux work, so no one can make the engine harden and read the
	// bindings at will.
	if m.capped(ref.ID, who) {
		return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", attachLimitMsg)
	}
	cmd, err := m.terminals.Attach(ctx, ref.ID, mode)
	if err != nil {
		return nil, resource.AsError(err)
	}
	if mode == provider.AttachView && cmd.Cols != 0 && cmd.Rows != 0 && !m.hooks.viewAtSYNSize {
		// A viewer opens at the window's own size, never its SYN's: tmux sizes the window by it when no ordinary
		// client is attached.
		cols, rows = cmd.Cols, cmd.Rows
	}
	open := attach.Open
	if mode == provider.AttachView && !m.hooks.noViewStream {
		// Layer 1 of three: the stream drops input, signals, resizes and scrolls.
		open = attach.OpenView
	}
	s, err := open(cmd, cols, rows, m.acquire(ref.ID, who))
	if err != nil {
		var re *attach.RefusedError
		if errors.As(err, &re) {
			return nil, resource.Errorf(resource.ErrUnavailable, "terminal attachment refused", re.Msg)
		}
		return nil, resource.AsError(err)
	}
	if sc, ok := m.terminals.(provider.TerminalScroller); ok && mode != provider.AttachView {
		id := ref.ID
		s.SetScroll(func(lines int) {
			ctx, cancel := context.WithTimeout(context.Background(), scrollTimeout)
			defer cancel()
			_ = sc.Scroll(ctx, id, lines)
		})
	}
	if hp, ok := m.terminals.(provider.TerminalHistory); ok {
		id := ref.ID
		s.SetHistory(func(ctx context.Context) ([]byte, bool, bool, error) {
			ctx, cancel := context.WithTimeout(ctx, historyTimeout)
			defer cancel()
			h, err := hp.History(ctx, id)
			return h.Text, h.Alt, h.Cut, err
		})
	}
	if tc, ok := m.terminals.(provider.TerminalCopies); ok {
		// So its SYN reply says "copy":false: a frame that trusted true would offer a feature that never works.
		s.SetCopies(!guest && tc.CopiesSupported(ctx), copies)
		if s.WantsCopies() {
			id := ref.ID
			s.SetInput(func(p []byte) { m.copyInput(id, p) })
		}
	}
	unregister, ok := m.register(ref.ID, func() { _ = s.Close() })
	if !ok {
		_ = s.Close()
		return nil, resource.NotFound()
	}
	if s.WantsCopies() {
		m.addCopySink(ref.ID, s)
	}
	if mode == provider.AttachView {
		m.addView(ref.ID, s)
	}
	go func() {
		select {
		case <-l.Done():
		case <-s.Done():
		}
		m.removeView(ref.ID, s)
		m.removeCopySink(ref.ID, s)
		_ = s.Close()
		unregister()
	}()
	return s, nil
}

// Per person, so guests, however many, never lock the owner out of the MaxAttachments cap.
const (
	MaxGuestStreams = 2
	OwnerReserve    = 2
)

const attachLimitMsg = "attachment limit reached"

func (m *Manager) capped(id string, who presence) bool {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	return m.cappedLocked(id, who)
}

func (m *Manager) cappedLocked(id string, who presence) bool {
	if m.attached[id] >= m.cfg.MaxAttachments {
		return true
	}
	if !who.guest {
		return false
	}
	guests, mine := 0, 0
	for _, p := range m.who[id] {
		if p.guest {
			guests++
			if p.sub == who.sub {
				mine++
			}
		}
	}
	return guests >= m.cfg.MaxAttachments-OwnerReserve || mine >= MaxGuestStreams
}

func (m *Manager) acquire(id string, who presence) func() (func(), string) {
	return func() (func(), string) {
		// The closed check and attWG.Add share the lock under which Close sets closed, so no Add races Close's Wait.
		m.strMu.Lock()
		if m.closed {
			m.strMu.Unlock()
			return nil, "engine is closing"
		}
		m.attWG.Add(1)
		m.strMu.Unlock()
		m.attMu.Lock()
		if m.cappedLocked(id, who) {
			m.attMu.Unlock()
			m.attWG.Done()
			return nil, attachLimitMsg
		}
		m.attached[id]++
		m.whoSeq++
		key := m.whoSeq
		if m.who[id] == nil {
			m.who[id] = map[uint64]presence{}
		}
		m.who[id][key] = who
		m.announceLocked(id, who, true)
		m.attMu.Unlock()
		// Paused before this attachment exists for its holder, so before any of its input.
		typist := who.guest && who.mode == string(provider.AttachControl)
		first := typist && m.pauseCopies(id)
		m.touchAttached(id, true)
		if n, ok := m.terminals.(provider.TerminalNotifier); first && ok {
			m.notice(id, n, copyPausedText)
		}
		return func() {
			defer m.attWG.Done()
			if typist {
				m.resumeCopies(id)
			}
			if m.hooks.release != nil {
				m.hooks.release()
			}
			m.attMu.Lock()
			if m.attached[id]--; m.attached[id] <= 0 {
				delete(m.attached, id)
			}
			delete(m.who[id], key)
			if len(m.who[id]) == 0 {
				delete(m.who, id)
			}
			m.announceLocked(id, who, false)
			m.attMu.Unlock()
			m.touchAttached(id, false)
		}, ""
	}
}

func (m *Manager) touchAttached(id string, attaching bool) {
	if m.isClosed() {
		return
	}
	now := m.cfg.Now()
	err := m.cfg.Store.Update(func(st *state.State) error {
		if i := st.Find(id); i >= 0 && st.Resources[i].Terminal != nil && attaching {
			t := now.UTC()
			st.Resources[i].Terminal.Status.LastAttachedAt = &t
		}
		st.InventorySeq++
		return nil
	})
	if err == nil {
		m.notify()
	}
}

func (m *Manager) Attached(id string) int {
	m.attMu.Lock()
	defer m.attMu.Unlock()
	return m.attached[id]
}

// The app's own origin for the Origin rule is computed here from configuration and the lease; nothing in
// the stream open feeds it.
func (m *Manager) OpenAppStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref, clientIP netip.Addr) (*AppUpstream, error) {
	return m.openApp(ctx, l, ref, clientIP)
}

func (m *Manager) openApp(ctx context.Context, l lease, ref protocol.Ref, clientIP netip.Addr) (*loopback.Upstream, error) {
	g, live := l.Grant()
	r, err := m.admit(g, live, protocol.ActAppOpen, ref, resource.KindApp)
	m.logAdmission(g, protocol.ActAppOpen, ref, err)
	if err != nil {
		return nil, err
	}
	t, err := m.apps.Resolve(ctx, r.App.Spec.Upstream)
	if err != nil {
		return nil, resource.AsError(err)
	}
	origin, err := m.currentOrigins().AppOrigin(m.cfg.Owner.Issuer, g.Principal.Subject, m.cfg.MachineID, ref.ID)
	if err != nil {
		return nil, resource.AsError(err)
	}
	if m.hooks.afterAdmitApp != nil {
		m.hooks.afterAdmitApp()
	}
	guard := loopback.Guard{Target: t.Addr, Pin: r.App.Pin, ProcRoot: m.cfg.ProcRoot}
	// A guest is served only by the program the share pinned, checked now and at each dial; the owner never is.
	guest := g.Principal != m.cfg.Owner
	if guest {
		if guard, err = m.guestGuard(g, ref.ID, guard); err != nil {
			return nil, err
		}
	}
	key := transKey{app: ref.ID, sub: g.Principal.Subject}
	if guest {
		key.via = g.Via
	}
	rt, ok := m.transport(key, guard)
	if !ok {
		return nil, resource.NotFound()
	}
	u := loopback.NewUpstream(t, guard, rt, clientIP, origin)
	unregister, ok := m.registerGuest(ref.ID, key.via, key.sub, func() { _ = u.Close() })
	if !ok {
		_ = u.Close()
		return nil, resource.NotFound()
	}
	m.appPresent(ref.ID, l, g.Principal.Subject)
	go func() {
		select {
		case <-l.Done():
		case <-u.Done():
		}
		_ = u.Close()
		unregister()
	}()
	return u, nil
}

func (m *Manager) cpLive(g protocol.Grant) bool {
	now, ok := m.cfg.CPNow()
	return ok && now.Before(g.NotAfter)
}
