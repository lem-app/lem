// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package live

import (
	"context"
	"fmt"
	"net"
	"runtime"
	"slices"
	"sync"
	"sync/atomic"
	"syscall"
	"testing"
	"time"
	"weak"

	"github.com/lem-app/lem/internal/cp/auth"
	"github.com/lem-app/lem/internal/cp/authz"
	"github.com/lem-app/lem/internal/cp/store"
	"github.com/lem-app/lem/internal/cp/token"
	"github.com/lem-app/lem/internal/cp/turn"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

func (h *Hub) LiveSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.live)
}

func (h *Hub) SignedIn() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.signedIn)
}

func (h *Hub) TabSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	n := 0
	for b := range h.browsers {
		if b.tab != nil {
			n++
		}
	}
	return n
}

// The machines whose place is compared when this one's part is kept.
func (h *Hub) LockPassedTo(machineID string) []string {
	h.mu.Lock()
	var from *engineSession
	for a := range h.placed {
		if a.machineID == machineID {
			from = a
		}
	}
	h.mu.Unlock()
	var ids []string
	for _, a := range h.placedBeside(from) {
		ids = append(ids, a.machineID)
	}
	return ids
}

func (h *Hub) OwnerMinted(f func()) { h.ownerMinted.Store(&f) }

// Runs after tab.auth was checked and before the socket is registered.
func (h *Hub) BeforeTabRegister(f func()) { h.beforeTabRegister.Store(&f) }

// Runs between each connection's lease check and its extension's send.
func (h *Hub) LeaseChecked(f func()) { h.leaseChecked.Store(&f) }

func (h *Hub) ExtendLeases() { h.leaseRound(context.Background()) }

func (h *Hub) SweepShares() { h.sweepShares(context.Background()) }

func (h *Hub) SharesEnded(ctx context.Context, ss []store.Share) { h.sharesEnded(ctx, ss) }

func (h *Hub) TabSpent() int {
	h.tabs.mu.Lock()
	defer h.tabs.mu.Unlock()
	return len(h.tabs.spent)
}

func (h *Hub) TabHandshakes() int64 {
	h.tabs.mu.Lock()
	defer h.tabs.mu.Unlock()
	return int64(h.tabs.pending)
}

// As n requests from n /64s would.
func (h *Hub) FillTabAddrs(n int) {
	now := h.now()
	for i := 0; i < n; i++ {
		h.tabs.addr.AllowBounded(fmt.Sprintf("fill-%d", i), now, TabRateKeys)
	}
}

func (h *Hub) FillTabNetworks(n int) {
	now := h.now()
	for i := 0; i < n; i++ {
		h.tabs.wide.AllowBounded(fmt.Sprintf("fill-%d", i), now, TabRateKeys)
	}
}

func (h *Hub) TabAddrKeys() int { return len(h.tabs.addr.Keys(h.now())) }

func (h *Hub) SpendTabNonces(host, network string, n int) int {
	now, took := h.now(), 0
	for i := 0; i < n; i++ {
		if h.tabs.spendNonce(host, h.tabs.nonce(nonceRoute, host, now), network, now) {
			took++
		}
	}
	return took
}

func (h *Hub) HoldTabPending(n int) func() {
	h.tabs.mu.Lock()
	h.tabs.pending += n
	h.tabs.mu.Unlock()
	return func() {
		h.tabs.mu.Lock()
		h.tabs.pending -= n
		h.tabs.mu.Unlock()
	}
}

func (h *Hub) PruneTabs() { h.tabs.prune(h.now()) }

func (h *Hub) TabFrameQueries() *atomic.Int64 {
	var n atomic.Int64
	f := func() { n.Add(1) }
	h.frameQueried.Store(&f)
	return &n
}

// As when the engine's socket is closing.
func (h *Hub) FailOpSends() {
	f := func(a *engineSession) { a.p.close(wire.CloseReauth, "test: closing") }
	h.beforeOpSend.Store(&f)
}

func (h *Hub) OpRoutes() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.ops)
}

// SpeakMachines has the control plane take the version no release offers yet.
func (h *Hub) SpeakMachines() {
	s := append(slices.Clone(SupportedProto), wire.VersionMachines)
	h.speaks.Store(&s)
}

func PeerWait(d time.Duration) int { return peerWait(d) }

func (h *Hub) MachineMinted(f func()) { h.machineMinted.Store(&f) }

// As if every connection had been created d earlier.
func (h *Hub) AgeConns(d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.conns {
		c.created = c.created.Add(-d)
	}
}

func (h *Hub) Conns() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.conns)
}

func (h *Hub) HoldsConn(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	return h.conns[cid] != nil
}

func (h *Hub) Established(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.established
}

func (h *Hub) Orphan(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.holder.orphaned()
}

func (h *Hub) Restarting(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.restarting
}

func (h *Hub) RestartedAgo(cid string, d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.restartAt = c.restartAt.Add(-d)
	}
}

func (h *Hub) DisconnectedAgo(cid string, d time.Duration) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.disconnected = c.disconnected.Add(-d)
	}
}

func (h *Hub) ReplaceWindowPassed(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil && !c.replaceUntil.IsZero() {
		c.replaceUntil = time.Now()
	}
}

// Runs after each probe of a holder is decided, with whether that restart ran it.
func (h *Hub) RestartProbed(f func(start bool)) { h.restartProbed.Store(&f) }

// Runs after restart's checks and the servers' minting, before the take-back.
func (h *Hub) RestartChecked(f func()) { h.restartChecked.Store(&f) }

func (h *Hub) Extended(cid string) time.Time {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		return c.extended
	}
	return time.Time{}
}

// Its socket still open, as a probe leaves a silent holder until its close runs.
func (h *Hub) AsOrphanOnly(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.holder.orphan()
	}
}

// browserGone between its close and its lock: closed, not yet gone, no orphan.
func (h *Hub) AsSocketClosedOnly(cid string) {
	p := pendingPeer(wire.ChanSignaling, maxSignalingBytes, true)
	p.close(wire.SignalingReconnect, "closed")
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		who := c.holder.(*person)
		who.browser = &browserSession{p: p, p0: who.browser.p0}
	}
}

func (h *Hub) AsProbedOnly(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.holder.(*person).browser.probe = &holderProbe{done: make(chan struct{})}
	}
}

func (h *Hub) BrowserSockets() int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.browsers)
}

func (h *Hub) Forget(cid string) { h.forget(cid) }

func (h *Hub) Sweep() { h.sweep() }

type Rounds struct{ r rounds }

func NewRounds() *Rounds { return &Rounds{} }

func (r *Rounds) Begin(cid string, now time.Time)  { r.r.begin(cid, now) }
func (r *Rounds) Take(msg any, now time.Time) bool { return r.TakeOf(msg, wire.SignalBytes, now) }
func (r *Rounds) Len() int                         { return len(r.r.asked) }
func (r *Rounds) TakeOf(msg any, size int, now time.Time) bool {
	return r.r.take(msg, size, now)
}

func (h *Hub) RestartOf(machineID string, ago time.Duration) {
	h.restartsMachine.Allow(machineID+"/"+string(turn.Own), time.Now().Add(-ago))
}

func (h *Hub) RestartingMachines() (n int) {
	h.restartsMachine.Retain(func(string) bool { n++; return true })
	return n
}

// Spends what is left of the restarts of the machine's owner, or of its guests, and says how many that was.
func (h *Hub) SpendRestarts(machineID string, pool turn.Pool) (n int) {
	for h.restartsMachine.Allow(machineID+"/"+string(pool), time.Now()) {
		n++
	}
	return n
}

func (h *Hub) RestartBudgets() int {
	n := 0
	h.restartsConn.Retain(func(string) bool { n++; return true })
	return n
}

func (h *Hub) ClearRestart(cid string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.restarting, c.restartAt = false, time.Time{}
	}
}

func (h *Hub) Probing(cid string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	c := h.conns[cid]
	return c != nil && c.holder.opened() && c.holder.(*person).browser.probe != nil
}

// The moment before a re-key's teardown ends it, which no request can otherwise hold still.
func (h *Hub) AsMadeUnderKey(cid, jkt string) {
	h.mu.Lock()
	defer h.mu.Unlock()
	if c := h.conns[cid]; c != nil {
		c.holder.(*person).jkt = jkt
	}
}

func (h *Hub) Routable(machineID string) bool {
	h.mu.Lock()
	defer h.mu.Unlock()
	a := h.engines[machineID]
	return a != nil && a.routable()
}

func (h *Hub) BeforeReplace(f func(cid string)) { h.beforeReplace.Store(&f) }

// Between hello_ack and attach, where a slow database write or a descheduled handler would hold it.
func (h *Hub) BeforeAttach(f func()) { h.beforeAttach.Store(&f) }

// Between the read of a list of machines, or of who has one, and its sending.
func (h *Hub) BeforeListed(f func()) { h.beforeListed.Store(&f) }

// Every socket has a message half written, as on a full send buffer, until it is closed.
func (h *Hub) StallWritesUntilClosed() {
	h.mu.Lock()
	defer h.mu.Unlock()
	for p := range h.live {
		p.wmu.Lock()
		p.send(&wire.Heartbeat{Envelope: env()})
		go func() {
			<-p.done
			p.wmu.Unlock()
		}()
	}
}

// Every socket there is now has a message half written, for as long as a peer that does not read can hold it.
func (h *Hub) HoldWrites() (release func()) {
	h.mu.Lock()
	defer h.mu.Unlock()
	var held []*peer
	for p := range h.live {
		p.wmu.Lock()
		held = append(held, p)
	}
	return sync.OnceFunc(func() {
		for _, p := range held {
			p.wmu.Unlock()
		}
	})
}

// As HoldWrites, for every page and tab alone, each with as much waiting for it as it may have.
func (h *Hub) HoldFullPages(t testing.TB) (release func()) {
	t.Helper()
	h.mu.Lock()
	defer h.mu.Unlock()
	var pages []*peer
	for b := range h.browsers {
		pages = append(pages, b.p)
	}
	return holdFull(t, pages, &wire.ConnectionClosed{Envelope: env(), CID: token.RandomID16(), Reason: "lease"})
}

// As HoldFullPages, for the machine's session.
func (h *Hub) HoldFullEngine(t testing.TB, machineID string) (release func()) {
	t.Helper()
	return holdFull(t, []*peer{h.sessionOf(t, machineID).p}, &wire.LeaseExtend{Envelope: env(), CID: token.RandomID16()})
}

func holdFull(t testing.TB, held []*peer, msg any) (release func()) {
	t.Helper()
	for _, p := range held {
		p.wmu.Lock()
		// The other end sees its socket open before the hub has it.
		for p.ws == nil {
			p.wmu.Unlock()
			runtime.Gosched()
			p.wmu.Lock()
		}
	}
	release = sync.OnceFunc(func() {
		for _, p := range held {
			p.wmu.Unlock()
		}
	})
	t.Cleanup(release)
	for _, p := range held {
		fill := func() (slow bool) {
			ok, slow := p.enqueue(msg)
			if !ok && !slow {
				t.Fatal("a peer's queue takes nothing")
			}
			return slow
		}
		fill()
		for len(p.out) > 0 {
			runtime.Gosched()
		}
		for !fill() {
		}
	}
	return release
}

type toldHolder struct {
	holder
	telling func()
}

func (x toldHolder) to() func(msg any) bool {
	x.telling()
	return x.holder.to()
}

// OpenWhenTold counts the connections of the machine whose browser is told of something while the
// machine's session, the one it has now, is not ended.
func (h *Hub) OpenWhenTold(t testing.TB, machineID string) (told, open *atomic.Int32) {
	t.Helper()
	a := h.sessionOf(t, machineID)
	told, open = new(atomic.Int32), new(atomic.Int32)
	h.mu.Lock()
	defer h.mu.Unlock()
	for _, c := range h.conns {
		if c.machineID == machineID {
			c.holder = toldHolder{c.holder, func() {
				told.Add(1)
				if !a.p.closed() {
					open.Add(1)
				}
			}}
		}
	}
	return told, open
}

func (h *Hub) SlowUpgrades(d time.Duration) {
	f := func() { time.Sleep(d) }
	h.afterUpgrade.Store(&f)
}

// After the share was read and checked, before the confirm is marked in
// flight, where another confirm could run to its end.
func (h *Hub) BeforeConfirm(f func(shareID string)) { h.beforeConfirm.Store(&f) }

// After the share was read and before the store ends it, where a confirm could activate it.
func (h *Hub) BeforeEnd(f func(shareID string)) { h.beforeEnd.Store(&f) }

// After the engine granted and before activation, where another confirm's
// activation could land.
func (h *Hub) BeforeActivate(f func(ctx context.Context, shareID string) context.Context) {
	h.beforeActivate.Store(&f)
}

// Tells the inviting session's lookup refusal from the signer's or authz's
// later one. Set it before the acceptance.
func (h *Hub) SessionAsSeen(f func(error)) {
	next := h.sessionAs
	h.sessionAs = func(ctx context.Context, sid, user string) (auth.Principal, error) {
		p, err := next(ctx, sid, user)
		f(err)
		return p, err
	}
}

// After the permit is minted and before the connection is recorded, where a
// revocation of the share could land.
func (h *Hub) GuestMinted(f func()) { h.guestMinted.Store(&f) }

// None of grantShare's session checks: what is left to keep an app's grant
// from a session below 4 is sendGrant's encoding.
func (h *Hub) SendGrantSkippingChecks(ctx context.Context, p auth.Principal, s store.Share) error {
	a := h.engine(s.MachineID)
	if a == nil {
		return errOffline
	}
	t, err := h.az.Authorize(ctx, p, authz.MachineOperate, authz.Machine(s.MachineID))
	if err != nil {
		return err
	}
	grantee, err := h.db.UserByID(ctx, s.GranteeUserID)
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, time.Second)
	defer cancel()
	_, err = h.sendGrant(ctx, a, p, t, s, grantDocument(s, grantee, h.now().Add(time.Hour), false), nil)
	return err
}

func (h *Hub) GuestStillAllowed(ctx context.Context, shareID, user, owner, machineID, resource string, lastAuth time.Time) bool {
	c := &conn{shareID: shareID, ownerID: owner, machineID: machineID, resource: resource,
		holder: &person{identity: identity{userID: user}}}
	return h.guestStillAllowed(ctx, c, store.Session{LastAuthAt: lastAuth}, h.now(), h.engine(machineID))
}

func EncodeGrantAt(proto int, kind, resource string, role protocol.Role, repin bool) ([]byte, error) {
	s := store.Share{ID: "shr_01JDX5Q0Z8K3M4N5P6R7S8T9Z1", ResourceKind: kind, ResourceID: resource, Role: role}
	return encodeGrant(proto, grantDocument(s, store.User{ID: "u_bob"}, time.Unix(1_900_000_000, 0), repin))
}

const PreviewKeys = previewKeys

// As n requests from n addresses would.
func (h *Hub) FillPreviewAddrs(n int) {
	now := h.now()
	for i := 0; i < n; i++ {
		h.previews.AllowBounded(fmt.Sprintf("fill-%d", i), now, previewKeys)
	}
}

func (h *Hub) MintsAt(machineID string, pool turn.Pool) int { return h.turn.MintedAt(machineID, pool) }

func (h *Hub) MintsOf(userID string, pool turn.Pool) int { return h.turn.Minted(userID, pool) }

// Spends n of the user's mints in the pool, each on a machine of its own.
func (h *Hub) SpendMints(t interface{ Fatal(...any) }, userID string, pool turn.Pool, n int) {
	for i := 0; i < n; i++ {
		if _, err := h.turn.ICEServers(userID, fmt.Sprintf("m_spent_%d", i), pool); err != nil {
			t.Fatal(err)
		}
	}
}

type Forwards struct {
	r     forwards
	conns map[string]*conn
	Ended map[string]bool
}

func NewForwards() *Forwards {
	q := &Forwards{conns: map[string]*conn{}, Ended: map[string]bool{}}
	q.r.wake = make(chan struct{}, 1)
	q.r.current = func(c *conn, _ int) bool { return !q.Ended[c.cid] }
	return q
}

func (q *Forwards) Add(cid string, pool turn.Pool, msg string) { q.add(cid, pool, []byte(msg)) }

func (q *Forwards) add(cid string, pool turn.Pool, msg []byte) {
	if q.conns[cid] == nil {
		q.conns[cid] = &conn{cid: cid}
	}
	q.r.add(q.conns[cid], 0, pool, msg)
}

func (q *Forwards) Close() { q.r.close() }

func (q *Forwards) Next() string { return string(q.r.next()) }

// AddHeld adds a message of n bytes and returns whether it is still in memory.
func (q *Forwards) AddHeld(cid string, pool turn.Pool, n int) func() bool {
	b := make([]byte, n)
	w := weak.Make(&b[0])
	q.add(cid, pool, b)
	return func() bool { runtime.GC(); return w.Value() != nil }
}

func (h *Hub) sessionOf(t testing.TB, machineID string) *engineSession {
	t.Helper()
	a := h.engine(machineID)
	if a == nil {
		t.Fatalf("machine %s has no session", machineID)
	}
	return a
}

// EngineHeld returns how many bytes of its owner's and its guests' wait for the machine's session, and whether the
// session itself is still in memory, also once it has ended.
func (h *Hub) EngineHeld(t testing.TB, machineID string) (waiting func() (own, shared int), held func() bool) {
	t.Helper()
	a := h.sessionOf(t, machineID)
	w, p := weak.Make(a), a.p
	return func() (own, shared int) {
			p.forwards.mu.Lock()
			defer p.forwards.mu.Unlock()
			for _, x := range p.forwards.own.waiting {
				for _, m := range x.msgs {
					own += len(m)
				}
			}
			for _, x := range p.forwards.shared.waiting {
				for _, m := range x.msgs {
					shared += len(m)
				}
			}
			return own, shared
		}, func() bool {
			runtime.GC()
			return w.Value() != nil
		}
}

func (h *Hub) EngineSendBuffer(t testing.TB, machineID string) (n int, err error) {
	t.Helper()
	raw, err := h.sessionOf(t, machineID).p.ws.NetConn().(*net.TCPConn).SyscallConn()
	if err != nil {
		return 0, err
	}
	if cerr := raw.Control(func(fd uintptr) { n, err = syscall.GetsockoptInt(int(fd), syscall.SOL_SOCKET, syscall.SO_SNDBUF) }); cerr != nil {
		return 0, cerr
	}
	return n, err
}

// TellEngine sends the machine n messages of the control plane's own.
func (h *Hub) TellEngine(t testing.TB, machineID string, n int) {
	t.Helper()
	a := h.sessionOf(t, machineID)
	for range n {
		a.p.send(&wire.InventoryAck{Envelope: env(), Seq: 1})
	}
}

func IsCandidate(s string) bool { return isCandidate(s) }

func (h *Hub) AllowConnect(userID, machineID, resource string, pool turn.Pool, now time.Time) bool {
	return h.allowConnect(userID, &wire.ConnectionCreateRequest{MachineID: machineID, Resource: resource}, pool, now)
}
