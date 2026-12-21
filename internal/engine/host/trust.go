// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"encoding/json"
	"errors"
	"sync"
	"time"

	"github.com/lem-app/lem/internal/engine/devstate"
	"github.com/lem-app/lem/internal/protocol"
)

// lem approve is another process: it writes the roster's file and the engine notices. An
// admission looks first, so an approval takes effect at once; the periodic look is what ends
// the connections of a roster that was replaced.
const trustPoll = 2 * time.Second

// What to do when nobody is approved, on one line: it goes to the log and to lem status.
const ApproveHint = "no browser is approved on this machine: open Lem in your browser, choose Link this machine, and run the lem approve line it shows in a terminal here"

type pinnedRoster struct {
	dir       *devstate.Dir
	machineID string
	logf      func(format string, args ...any)
	now       func() time.Time

	// What leases ask, with their locks held: memory only, never the disk.
	held protocol.PinnedRoster

	mu     sync.Mutex
	loaded bool
	stamp  string
}

var _ protocol.DeviceRoster = (*pinnedRoster)(nil)

func newPinnedRoster(dir *devstate.Dir, machineID string, logf func(string, ...any), now func() time.Time) *pinnedRoster {
	p := &pinnedRoster{dir: dir, machineID: machineID, logf: logf, now: now}
	p.held.Keep = p.keep
	return p
}

func (p *pinnedRoster) RosterHead() (protocol.RosterHead, bool) { return p.held.RosterHead() }

func (p *pinnedRoster) RosterHashAt(seq uint32) ([32]byte, bool) { return p.held.RosterHashAt(seq) }

func (p *pinnedRoster) AdvanceRoster(to protocol.RosterHead, entries []protocol.RosterEntry) bool {
	if !p.held.AdvanceRoster(to, entries) {
		return false
	}
	p.logf("roster: now %d browser(s), head %s: a browser already approved added %d", len(to.Members), protocol.EncodeBase64URL(to.Hash[:8]), len(entries))
	return true
}

// The longer roster is on disk before anything is admitted on it, so a restart never takes the
// machine back to a shorter one. Written over the file as it is now: what lem approve recorded
// stays, and a roster that lem approve replaced meanwhile is not written over.
func (p *pinnedRoster) keep(all []protocol.RosterEntry) error {
	unlock, err := p.dir.LockTrust()
	if err != nil {
		return err
	}
	defer unlock()
	t, err := p.dir.LoadTrust()
	if err != nil {
		return err
	}
	if t.MachineID != p.machineID || len(t.Roster) > len(all) {
		return errors.New("the roster on disk is not the one held")
	}
	for i, e := range t.Roster {
		a, err1 := e.Hash()
		b, err2 := all[i].Hash()
		if err1 != nil || err2 != nil || a != b {
			return errors.New("the roster on disk is not the one held")
		}
	}
	t.Roster = all
	if err := p.dir.SaveTrust(t); err != nil {
		p.logf("roster: a longer roster could not be written, so it is not taken: %v", err)
		return err
	}
	return nil
}

// A counter is taken on disk, under the roster's lock, before the operation it came with runs:
// a restart, or lem approve writing the file meanwhile, gives none back.
func (p *pinnedRoster) TakeCounter(d protocol.DeviceID, c uint64) bool {
	ok, err := p.dir.TakeCounter(p.machineID, d, c)
	if err != nil {
		p.logf("operation: the counter of %s could not be kept, so the operation does not run: %v", d.Fingerprint(), err)
		return false
	}
	return ok
}

// Unreadable, it is zero: the browser is then told nothing and stays refused, as before.
func (p *pinnedRoster) CounterNow(d protocol.DeviceID) protocol.OpCounter {
	c, err := p.dir.CounterNow(p.machineID, d)
	if err != nil {
		p.logf("operation: the counter of %s could not be read: %v", d.Fingerprint(), err)
		return protocol.OpCounter{}
	}
	return c
}

// Only a member's verified signature gets here, so this is a member's word that a second
// roster exists. Recorded for lem status; the connection is refused either way.
func (p *pinnedRoster) RosterFork(seq uint32, theirs [32]byte, by protocol.DeviceID) {
	p.logf("roster: FORK: approved browser %s signed under another roster at sequence %d; its connections are refused. Run lem status", by.Fingerprint(), seq)
	// Off the lease's lock: this reads and writes the disk.
	go func() {
		unlock, err := p.dir.LockTrust()
		if err != nil {
			return
		}
		defer unlock()
		t, err := p.dir.LoadTrust()
		if err != nil || t.MachineID != p.machineID {
			return
		}
		t.SawFork(devstate.TrustFork{At: p.now().UnixMilli(), Seq: seq, Theirs: protocol.EncodeBase64URL(theirs[:]), By: protocol.EncodeBase64URL(by[:])})
		if err := p.dir.SaveTrust(t); err != nil {
			p.logf("roster: the fork could not be recorded: %v", err)
		}
	}()
}

// Reads the file again when it changed. A file that cannot be read safely, or that was pinned
// for another enrollment, is no roster: the machine then admits nobody.
func (p *pinnedRoster) refresh() (changed bool) {
	stamp, err := p.dir.TrustStamp()
	p.mu.Lock()
	defer p.mu.Unlock()
	if err == nil && p.loaded && stamp == p.stamp {
		return false
	}
	was, wasOK := p.held.RosterHead()
	p.loaded, p.stamp = true, stamp
	switch t, lerr := p.load(err); {
	case lerr == nil && p.held.Holds(t.Roster):
		// The file as it was before this engine's own longer roster reached it.
	case lerr == nil:
		if perr := p.held.Pin(t.Roster); perr != nil {
			p.held.Unpin()
		}
	case errors.Is(lerr, devstate.ErrNotExist):
		p.held.Unpin()
		p.logf("roster: %s", ApproveHint)
	default:
		p.held.Unpin()
		p.logf("roster: not usable, so nobody is admitted: %v", lerr)
	}
	head, ok := p.held.RosterHead()
	if ok && (!wasOK || was.Hash != head.Hash) {
		p.logf("roster: %d approved browser(s), head %s", len(head.Members), protocol.EncodeBase64URL(head.Hash[:8]))
	}
	return wasOK != ok || was.Hash != head.Hash
}

func (p *pinnedRoster) load(statErr error) (*devstate.Trust, error) {
	if statErr != nil {
		return nil, statErr
	}
	t, err := p.dir.LoadTrust()
	if err != nil {
		return nil, err
	}
	if t.MachineID != p.machineID {
		return nil, errors.New("it was approved for another enrollment of this machine: run lem approve again")
	}
	return t, nil
}

// The roster as an offer carries it, and the head the offer signs: one reading, so the chain
// ends at that head. Nothing pinned: no chain, and the zero head.
func (p *pinnedRoster) offered() ([]string, uint32, [32]byte) {
	entries, head, ok := p.held.Snapshot()
	if !ok {
		return nil, 0, [32]byte{}
	}
	out := make([]string, 0, len(entries))
	for _, e := range entries {
		b, err := json.Marshal(e)
		if err != nil {
			return nil, head.Seq, head.Hash
		}
		out = append(out, string(b))
	}
	return out, head.Seq, head.Hash
}
