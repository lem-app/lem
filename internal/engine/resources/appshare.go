// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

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

// A guest cannot make the engine scan the process table more often than this per app.
const progRetry = 5 * time.Second

// On darwin a listener has a key per process that last waited on it; prefork workers take turns.
const progKeys = 8

type progEntry struct {
	key    string
	digest [32]byte
	err    error
	at     time.Time
}

type appUse struct {
	who protocol.Principal
	seq uint64
}

func (m *Manager) appSharing() bool { return m.cfg.AppSharing != nil && m.cfg.AppSharing() }

// Resolves are serialised (resolveMu), so a burst of guest requests to a changed app scans once.
func (m *Manager) programFor(id string, t loopback.Tables, root string, rows []loopback.Socket) ([32]byte, error) {
	key := loopback.SocketKey(t, rows)
	m.resolveMu.Lock()
	defer m.resolveMu.Unlock()
	now := m.cfg.Now()
	es := m.progs[id]
	for i, e := range es {
		if e.key != key {
			continue
		}
		if e.err == nil || now.Sub(e.at) < progRetry {
			return e.digest, e.err
		}
		es = append(es[:i:i], es[i+1:]...)
		break
	}
	resolve := loopback.ProgramDigest
	if m.hooks.resolveProgram != nil {
		resolve = m.hooks.resolveProgram
	}
	d, err := resolve(t, root, m.cfg.EngineUID, rows)
	if len(es) >= progKeys {
		es = es[1:]
	}
	m.progs[id] = append(es, progEntry{key: key, digest: d, err: err, at: now})
	return d, err
}

func newPin(digest [32]byte) *state.ProgramPin {
	var salt [16]byte
	if _, err := rand.Read(salt[:]); err != nil {
		panic("resources: crypto/rand failed: " + err.Error())
	}
	h := sha256.Sum256(append(salt[:], digest[:]...))
	return &state.ProgramPin{State: state.PinProgram, Salt: base64.RawURLEncoding.EncodeToString(salt[:]),
		Hash: base64.RawURLEncoding.EncodeToString(h[:])}
}

func pinMatches(p *state.ProgramPin, digest [32]byte) bool {
	salt, err1 := base64.RawURLEncoding.DecodeString(p.Salt)
	want, err2 := base64.RawURLEncoding.DecodeString(p.Hash)
	if err1 != nil || err2 != nil {
		return false
	}
	h := sha256.Sum256(append(salt, digest[:]...))
	return subtle.ConstantTimeCompare(h[:], want) == 1
}

// No pin is ever taken later, at a dial, where a guest's timing would choose the program.
func (m *Manager) pinFor(r *state.Resource) (*state.ProgramPin, *resource.Error) {
	pin := r.App.Pin
	if pin.None || pin.UID != m.cfg.EngineUID {
		return &state.ProgramPin{State: state.PinUID}, nil
	}
	target := r.App.Spec.Upstream.Addr
	g := loopback.Guard{Target: target, Pin: pin, ProcRoot: m.cfg.ProcRoot}
	t, l, rows, ok := m.listener(g)
	if !ok || !l.Found || l.Ambiguous || l.UID != pin.UID {
		return nil, resource.Errorf(resource.ErrUnavailable, "the app is not running: start it, then share it", "")
	}
	d, err := m.programFor(r.Ref.ID, t, m.cfg.ProcRoot, rows)
	if err != nil {
		log.Printf("resources: %s: the program serving the port cannot be told (%v): not shared", r.Ref.ID, err)
		return nil, resource.Errorf(resource.ErrUnavailable, "the program serving the app cannot be told", "")
	}
	return newPin(d), nil
}

func (m *Manager) listener(g loopback.Guard) (loopback.Tables, loopback.Listener, []loopback.Socket, bool) {
	root := g.ProcRoot
	if root == "" {
		root = "/proc"
	}
	if m.hooks.onTables != nil {
		m.hooks.onTables()
	}
	t, err := loopback.ReadTables(root)
	if err != nil {
		return loopback.Tables{}, loopback.Listener{}, nil, false
	}
	l, rows := loopback.ListenerRows(t, g.Target)
	return t, l, rows, true
}

// A share that is gone or carries no pin fails closed.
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
	if err != nil || sh.Program.State != state.PinProgram || !pinMatches(sh.Program, d) {
		m.setHeld(via, id, true)
		return resource.AppChanged()
	}
	m.setHeld(via, id, false)
	return nil
}

func (m *Manager) programGate(via, id string) func(loopback.Tables, []loopback.Socket) error {
	return func(t loopback.Tables, rows []loopback.Socket) error { return m.checkProgram(via, id, t, rows) }
}

// Per app and share, so one guest's requests never stand in for another's check.
const checkEvery = time.Second

// Rate-limited because it reads the system's TCP tables. For up to checkEvery a request on a
// pooled connection is not rechecked; that connection was dialled to the pinned program.
func (m *Manager) checkProgramNow(via, id string, g loopback.Guard) error {
	if !m.checkDue(id, via) {
		if m.isHeld(via) {
			return resource.AppChanged()
		}
		return nil
	}
	return m.checkProgramTables(via, id, g)
}

type checkKey struct{ app, via string }

func (m *Manager) checkDue(id, via string) bool {
	now := m.cfg.Now()
	k := checkKey{id, via}
	if m.hooks.appRateKey {
		k.via = ""
	}
	m.pinMu.Lock()
	defer m.pinMu.Unlock()
	if last, ok := m.checked[k]; ok && !now.Before(last) && now.Sub(last) < checkEvery && !m.hooks.everyCheck {
		return false
	}
	m.checked[k] = now
	return true
}

func (m *Manager) checkProgramTables(via, id string, g loopback.Guard) error {
	t, l, rows, ok := m.listener(g)
	if !ok || (g.Pin.None && l.Found) || (!g.Pin.None && (!l.Found || l.Ambiguous || l.UID != g.Pin.UID)) {
		return nil
	}
	return m.checkProgram(via, id, t, rows)
}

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
		// The sweep runs later, outside the caller's locks; by then the hold may have been
		// lifted (a repin, the pinned program back) and the guest given streams that are
		// served rightly. It closes only while the share is still held: a stream registers
		// under strMu, which the sweep holds while it looks.
		still := func(v string) bool { return v == via && m.isHeld(via) }
		sweep := func() {
			m.closeGuestStreams(func(ls *liveStream) bool { return still(ls.via) }, func(k transKey) bool { return still(k.via) })
		}
		if m.hooks.heldSweep != nil {
			go m.hooks.heldSweep(sweep)
		} else {
			go sweep()
		}
	}
}

func (m *Manager) isHeld(via string) bool {
	m.pinMu.Lock()
	defer m.pinMu.Unlock()
	_, ok := m.held[via]
	return ok
}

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
		_ = m.checkProgramTables(via, id, loopback.Guard{Target: a.Spec.Upstream.Addr, Pin: a.Pin, ProcRoot: m.cfg.ProcRoot})
	}
}

func (m *Manager) bumpSeq() {
	m.strMu.Lock()
	if m.closed {
		m.strMu.Unlock()
		return
	}
	m.bgWG.Add(1) // under Close's lock, so Wait follows
	m.strMu.Unlock()
	defer m.bgWG.Done()
	if err := m.cfg.Store.Update(func(st *state.State) error { st.InventorySeq++; return nil }); err == nil {
		m.notify()
	}
}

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

// Does not wait for the verifier to end the lease.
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
	for k := range m.checked {
		if st.FindShare(k.via) < 0 {
			delete(m.checked, k)
		}
	}
	m.pinMu.Unlock()
	// Outside the caller's locks: a stream's close may wait on its own I/O.
	go m.closeGuestStreams(func(ls *liveStream) bool { return !live(ls.via) }, func(k transKey) bool { return !live(k.via) })
}

func (m *Manager) appPresent(id string, l lease, who protocol.Principal) {
	m.attMu.Lock()
	if _, ok := m.appWho[id][l]; ok {
		m.attMu.Unlock()
		return
	}
	if m.appWho[id] == nil {
		m.appWho[id] = map[lease]appUse{}
	}
	m.whoSeq++
	m.appWho[id][l] = appUse{who: who, seq: m.whoSeq}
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

func (m *Manager) appGone(id string) {
	m.attMu.Lock()
	_, had := m.appWho[id]
	delete(m.appWho, id)
	m.attMu.Unlock()
	m.resolveMu.Lock()
	delete(m.progs, id)
	m.resolveMu.Unlock()
	m.pinMu.Lock()
	for k := range m.checked {
		if k.app == id {
			delete(m.checked, k)
		}
	}
	m.pinMu.Unlock()
	if had {
		m.bumpSeq()
	}
}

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
			out = append(out, wire.Attachment{Resource: id, Sub: u.who.Subject, Machine: u.who.Machine, Mode: wire.ModeUse})
		}
	}
	return out
}

// Refused for the owner too; the upstream refuses the request again.
func RefusedMethod(m string) bool { return loopback.RefusedMethod(m) }

func (m *Manager) guestGuard(g protocol.Grant, id string, guard loopback.Guard) (loopback.Guard, error) {
	if m.hooks.noProgramPin {
		return guard, nil
	}
	if err := m.checkProgramNow(g.Via, id, guard); err != nil {
		return guard, err
	}
	guard.Program = m.programGate(g.Via, id)
	return guard, nil
}
