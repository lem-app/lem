// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"cmp"
	"encoding/hex"
	"encoding/json"
	"errors"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/engine/gate"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/lock"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Where the engine meets the gate: each thing the control plane can bring, a connection, an
// operation, a request for the secret, is put to it once its permit holds. The gate alone decides;
// what is here fills in what is being asked, from this machine's own values, and carries out what
// was decided.

func openGate(d *devstate.Dir, e *devstate.Enrollment, wall func() time.Time, key [32]byte) (*gate.Gate, error) {
	return gate.Open(gate.Config{Dir: d, Key: key, Account: e.Owner.Sub, Now: wall,
		Machine: lock.Machine{CPOrigin: e.CPOrigin, MachineID: e.MachineID, KeyVersion: e.KeyVersion}})
}

func lockClose(err error) closeReason {
	return closeReason{wire: "revoked", audit: protocol.ReasonPrincipal, lock: gate.CodeOf(err)}
}

// How long a session goes at most without its pass being looked at, for a machine's clock that was
// set forward or slept.
const lockRecheck = time.Minute

// judge asks the gate about the browser that answered. Its certificate is the permit's by now, and
// the handshake cannot complete with another.
func (hc *hostConn) judge(shown string) error {
	fp, scope, share := hc.lease.Asked()
	b := hc.lease.HostProof()
	adm, err := hc.a.gate.Connection(lock.ConnectionProof{ConnectionID: b.CID, PermitHash: b.PermitHash,
		Resource: scope.Resource.ID, Action: string(scope.Actions[0]), HostFingerprint: b.HostFingerprint, BrowserFingerprint: fp}, share, shown)
	if f := hc.a.cfg.hooks.afterVerdict; f != nil {
		f()
	}
	hc.mu.Lock()
	defer hc.mu.Unlock()
	hc.readsLock = shown != ""
	hc.admitted, hc.admission = err == nil, adm
	return err
}

// recheck ends the session if what it was let in on no longer holds, and otherwise sees to the
// next look.
func (hc *hostConn) recheck() {
	hc.mu.Lock()
	adm := hc.admission
	hc.mu.Unlock()
	if err := hc.a.gate.Holds(adm); err != nil {
		hc.a.logf("connection %s: %v", hc.cid, err)
		hc.close(lockClose(err))
		return
	}
	left, ends := hc.a.gate.Until(adm)
	if !ends {
		return
	}
	stop := hc.a.cfg.Clock.AfterFunc(max(0, min(left, lockRecheck)), hc.recheck)
	hc.mu.Lock()
	prev := hc.stopRecheck
	hc.stopRecheck = stop
	closed := hc.closed
	hc.mu.Unlock()
	if prev != nil {
		prev()
	}
	if closed {
		stop()
	}
}

// Those not judged yet are judged under the lock as it is now, when their answer comes.
func (a *Engine) recheckAll() {
	a.mu.Lock()
	cs := make([]*hostConn, 0, len(a.conns))
	for _, c := range a.conns {
		cs = append(cs, c)
	}
	a.mu.Unlock()
	for _, c := range cs {
		c.mu.Lock()
		judged := c.admitted
		c.mu.Unlock()
		if judged {
			c.recheck()
		}
	}
}

// lockMoved is for after whatever may have changed the lock.
func (a *Engine) lockMoved() {
	a.recheckAll()
	a.networkMoved()
	// Another process may have changed the lock since, and what is said here the next ping does not see.
	if c := a.session(); c != nil && c.sendPlace() {
		a.networkMoved()
	}
}

// networkMoved ends the connections of what is no longer in the owner's network, from there and to there.
func (a *Engine) networkMoved() {
	a.verifier.PolicyChanged()
	a.accessMoved()
}

func (a *Engine) lockTaken(from, refused string) {
	a.lockMoved()
	if st := a.gate.Status(); refused == "" && st.Trust != nil {
		a.logf("lock: state %d, epoch %s, on %t, %d passkeys", st.Trust.Seq, hex.EncodeToString(st.Trust.Epoch[:8]), st.On, len(st.Trust.Passkeys))
	}
	a.logf("%s: changes taken: %t %s", from, refused == "", refused)
}

func (a *Engine) rosterTaken(from, refused string) {
	a.logf("%s: list of machines taken: %t %s", from, refused == "", refused)
}

// A refusal of the gate's, signed by nobody: the browser takes it for a hint of what to do before
// it asks again. One that sent no lock would not know the member.
func (a *Engine) refuseLocked(m *wire.OperationRequestMsg, err error) {
	code := a.lockCode(err, m.Lock)
	a.logf("operation %s: refused: %v", m.ID, err)
	a.send(&wire.OperationResult{Envelope: env(), RequestID: m.ID, State: string(resource.OpFailed),
		Error: resource.NotFound().Wire(), Reason: string(protocol.ReasonPrincipal), Lock: code})
}

func (a *Engine) lockCode(err error, shown string) string {
	switch {
	case errors.Is(err, protocol.ErrGrantUnproven):
		// To the control plane, which sent it and would else take the terminal or app for gone.
		return string(gate.PassRequired)
	case shown == "":
		return ""
	case a.gate.Problem() != nil:
		return string(gate.CodeOf(a.gate.Problem()))
	case errors.Is(err, protocol.ErrOpSealed):
		return string(gate.AskAgain)
	}
	return string(gate.CodeOf(err))
}

func isLocked(err error) bool {
	var r *gate.Refusal
	return errors.As(err, &r) || errors.Is(err, protocol.ErrOpSealed) || errors.Is(err, protocol.ErrGrantUnproven)
}

// startLock turns Lock on. The answer is sealed under the secret the request came under, which is
// not this machine's any more once it is on.
func (a *Engine) startLock(m *wire.OperationRequestMsg, sl protocol.Sealing, raw []byte, op protocol.VerifiedOperation, version int) {
	doc := op.Document()
	rh := protocol.RequestHash(raw)
	fail := func(code resource.Code, message string) {
		a.answerSealed(m, sl, raw, wire.OperationReply{Key: doc.Key, State: string(resource.OpFailed),
			Error: resource.Errorf(code, message, "").Wire()})
	}
	v, err := wire.DecodeOperationAt(op.Request(), version)
	start, ok := v.(*wire.LockStart)
	if err != nil || !ok {
		fail(resource.ErrInvalidArgument, "not a lock.start this machine reads")
		return
	}
	err = a.gate.Start(start.Args, protocol.OpenedOperation{RequestHash: rh, Key: doc.Key, NotAfter: doc.NotAfter}, m.Lock)
	if err != nil {
		a.logf("operation %s: lock.start: %v", m.ID, err)
	}
	switch {
	case err == nil:
	case isLocked(err):
		a.replies.forget(rh)
		a.refuseLocked(m, err)
		return
	case errors.Is(err, gate.ErrOn):
		fail(resource.ErrPermissionDenied, "Lock is on already")
		return
	case errors.Is(err, gate.ErrEnded):
		fail(resource.ErrPermissionDenied, "this lock was turned off here before")
		return
	case errors.Is(err, gate.ErrNotGood):
		fail(resource.ErrInvalidArgument, "this lock is not good")
		return
	default:
		// Whatever is on disk now is what counts: a lock that is there ends the sessions too.
		a.lockMoved()
		fail(resource.ErrStateUnavailable, "the lock could not be written")
		return
	}
	a.lockMoved()
	target := wire.Ref{Kind: string(doc.Target.Kind), ID: doc.Target.ID}
	a.answerSealed(m, sl, raw, wire.OperationReply{Key: doc.Key, State: string(resource.OpSucceeded), Target: &target})
}

var errShareGiven = errors.New("lock: a share the owner has proven")

// clearGrant judges the control plane's own share.grant while Lock is on. It never adds or changes a
// share. When the owner's browser has proven the very same one, it is told so, and can record it.
func (a *Engine) clearGrant(doc protocol.OperationRequest) error {
	var args wire.ShareGrantArgs
	if err := json.Unmarshal(doc.Args, &args); err != nil || args.Repin {
		return protocol.ErrGrantUnproven
	}
	sh, ok := a.cfg.Resources.(Sharer)
	if !ok {
		return protocol.ErrGrantUnproven
	}
	s, ok := sh.Share(args.GrantID)
	if !ok || s.Subject != args.Grantee.Sub || s.Resource != doc.Target || string(s.Role) != args.Role || !a.gate.ShareGood(s.ID) {
		return protocol.ErrGrantUnproven
	}
	return errShareGiven
}

// shared has the gate let the guest of a granted share in. One it did not write down lets nobody in,
// and the browser is told, so that it proves the share again.
func (a *Engine) shared(op protocol.VerifiedOperation, epoch uint32) error {
	var args wire.ShareGrantArgs
	if err := json.Unmarshal(op.Document().Args, &args); err != nil {
		return err
	}
	err := a.gate.Shared(args.GrantID, args.NotAfter, epoch)
	if err != nil {
		a.logf("lock: share %s: %v", args.GrantID, err)
	}
	return err
}

// shorten has the gate end a share sooner before the list of shares hears of it. A repin moves no end.
func (a *Engine) shorten(op protocol.VerifiedOperation) error {
	var args wire.ShareGrantArgs
	if err := json.Unmarshal(op.Document().Args, &args); err != nil || args.Repin {
		return err
	}
	err := a.gate.Shorten(args.GrantID, args.NotAfter)
	if err != nil {
		a.logf("lock: share %s: %v", args.GrantID, err)
	}
	return err
}

// The shares this machine holds, or nil when it cannot say.
func (a *Engine) lockShares() []wire.LockShare {
	inv, ok := a.cfg.Resources.Snapshot()
	if !ok {
		return nil
	}
	out := make([]wire.LockShare, 0, len(inv.Grants))
	for _, g := range inv.Grants {
		out = append(out, wire.LockShare{ID: g.ID, Resource: g.Resource, Grantee: g.Grantee.Sub, Role: g.Role, NotAfter: g.NotAfter, Held: g.Held})
	}
	return out
}

// The access to and from other machines, or nil when this one cannot say.
func (a *Engine) lockMachines() *gate.MachineAccess {
	inv, ok := a.cfg.Resources.Snapshot()
	if !ok {
		return nil
	}
	out := &gate.MachineAccess{}
	for _, l := range a.names.sealLinks(inv.Links) {
		out.Links = append(out.Links, wire.LockMachineLink{LinkItem: l})
	}
	for _, g := range inv.MachineGrants {
		out.Grants = append(out.Grants, wire.LockMachineGrant{MachineGrantItem: g})
	}
	return out
}

func (a *Engine) accessRev() string {
	if mk, ok := a.cfg.Resources.(MachineKeeper); ok {
		return mk.AccessRev()
	}
	return ""
}

// accessProven has the lock file follow the list, once the list has it: what the owner gave or kept is
// written down with the end they proved, and what they took away is dropped.
func (a *Engine) accessProven(op protocol.VerifiedOperation, epoch uint32, r *wire.OperationReply) {
	if r.Rev == "" {
		r.Rev = a.accessRev()
	}
	if r.State != string(resource.OpSucceeded) {
		return
	}
	var args struct {
		GrantID  string `json:"grant_id"`
		LinkID   string `json:"link_id"`
		NotAfter int64  `json:"not_after"`
	}
	err := json.Unmarshal(op.Document().Args, &args)
	id := cmp.Or(args.GrantID, args.LinkID)
	switch kind := op.Document().Kind; {
	case err != nil:
	case kind == protocol.ActLinkRevoke || kind == protocol.ActLinkRemove:
		a.accessWithdrawn()
	default:
		renews, seen := kind == protocol.ActLinkRenew, int64(0)
		// A later operation has set another end since. A renewal to an end before the list's changed nothing.
		if mk, ok := a.cfg.Resources.(MachineKeeper); ok {
			end, after, held := mk.MachineAccess(id)
			if held && (end < args.NotAfter || !renews && end != args.NotAfter) {
				return
			}
			seen = after
		}
		err = a.gate.AccessGiven(id, args.NotAfter, seen, epoch, renews)
		a.accessMoved() // with Lock on it is good from here, and not since the list had it
	}
	if err != nil {
		a.logf("lock: machine access %s: %v", id, err)
		// The access may have ended since the list was written, and the owner is to give it again at once.
		if mk, ok := a.cfg.Resources.(MachineKeeper); ok {
			mk.LookForEnds()
		}
		r.State, r.OpID, r.Target, r.Rev = string(resource.OpFailed), "", nil, a.accessRev()
		r.Error = resource.Errorf(resource.ErrStateUnavailable, "the machine could not write the access down: a new one lets nobody in, and one it had ends when it did; give it again", "").Wire()
	}
}

// accessWithdrawn comes after the list: an entry without its row lets nobody in, so one that stays is no
// reason to say that nothing was taken away.
func (a *Engine) accessWithdrawn() {
	if err := a.gate.Withdrawn(); err != nil {
		a.logf("lock: machine access: %v", err)
	}
}

// In the machine's own journal, and to the owner's phone: a control plane could have asked for this,
// and these are where the owner finds out without its word or its page.
func (a *Engine) lockNews() {
	a.newsMu.Lock()
	defer a.newsMu.Unlock()
	a.telling()
	defer a.told()
	news := a.gate.News()
	count := map[string]int{}
	for i, e := range news {
		if e.What == gate.TurnedOn {
			a.logf("lock: on, %s; to turn it off for this machine: lem lock off", e)
		} else {
			a.logf("lock: %s", e)
		}
		count[e.What]++
		later := slices.ContainsFunc(news[i+1:], func(l gate.Event) bool { return l.What == e.What })
		if a.cfg.LockChanged != nil && !later {
			a.telling()
			a.cfg.LockChanged(e.What, e.Head, count[e.What], a.told)
		}
	}
}

func (a *Engine) telling() {
	a.untoldMu.Lock()
	defer a.untoldMu.Unlock()
	a.untold++
}

// told ends one telling. After the last the gate need not give that news again.
func (a *Engine) told() {
	a.untoldMu.Lock()
	defer a.untoldMu.Unlock()
	if a.untold--; a.untold > 0 {
		return
	}
	if err := a.gate.Settle(); err != nil {
		a.logf("lock: %v", err)
	}
}

// ranBefore puts an operation's key on disk before it runs. A copy of one that ran is answered from
// the operation log if that has it, and is otherwise refused: how it ended is not known.
func (a *Engine) ranBefore(op protocol.VerifiedOperation) *resource.Error {
	doc := op.Document()
	before, err := a.gate.Use(doc.Key, doc.NotAfter)
	switch {
	case err != nil:
		a.logf("lock: operation keys: %v", err)
		return resource.Errorf(resource.ErrStateUnavailable, "the machine could not record the operation, so it did not run", "")
	case before && !a.cfg.Resources.Ran(op):
		return resource.Errorf(resource.ErrInterrupted, "the machine took this operation before and does not run it twice", "")
	}
	return nil
}

// What the machine holds of Lock, for the owner's browser: signed by the machine, sealed to the
// key the browser made for the question. Changes it brings are taken first.
func (a *Engine) onLockRequest(m *wire.LockRequestMsg, version int) {
	refuse := func(err error) {
		reason := protocol.ReasonMalformed
		var re *protocol.RejectError
		if errors.As(err, &re) {
			reason = re.Reason
		}
		a.logf("lock request %s: refused: %v", m.ID, err)
		a.send(&wire.LockResult{Envelope: env(), RequestID: m.ID, Reason: string(reason)})
	}
	raw, err := protocol.DecodeBase64URL(m.Request)
	if err != nil {
		refuse(err)
		return
	}
	req, err := a.verifier.VerifyLockRequest([]byte(m.Permit), raw)
	if err != nil {
		refuse(err)
		return
	}
	refused, roster := "", gate.RosterAnswer{Held: m.Roster}
	if len(req.Take) > 0 {
		t, err := a.gate.OpenTake(req.Take, version)
		if err != nil {
			refused = "refused"
		} else {
			refused, roster.Refused = a.gate.TakeAll(t)
		}
		a.lockTaken("lock request "+m.ID, refused)
		if t.Roster != "" && refused == "" {
			a.rosterTaken("lock request "+m.ID, roster.Refused)
		}
	}
	var machines *gate.MachineAccess
	if m.Machines {
		machines = a.lockMachines()
	}
	report, err := a.gate.Report(req.From, refused, a.lockShares(), m.Names, machines, roster)
	if err != nil {
		refuse(err)
		return
	}
	b := a.verifier.SecretBinding()
	sealed, err := protocol.SealLockReport(b, req.EPK, report)
	if err != nil {
		refuse(err)
		return
	}
	msg, err := protocol.LockReportMessage(b, raw, sealed)
	if err != nil {
		refuse(err)
		return
	}
	a.send(&wire.LockResult{Envelope: env(), RequestID: m.ID, Sealed: protocol.EncodeBase64URL(sealed),
		Sig: protocol.EncodeBase64URL(a.cfg.Key.Sign(msg))})
}

// A control plane below the lock version is sent no lock_code.
func belowLock(msg any) {
	switch m := msg.(type) {
	case *wire.EngineConnectionError:
		m.Lock = ""
	case *wire.ConnectionClosed:
		m.Lock = ""
	case *wire.OperationResult:
		m.Lock = ""
	case *wire.SecretResult:
		m.Lock = ""
	}
}
