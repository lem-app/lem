// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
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

	mu     sync.Mutex
	loaded bool
	stamp  string
	head   protocol.RosterHead
	ok     bool
}

var _ protocol.DeviceRoster = (*pinnedRoster)(nil)

// The roster as last read; never the disk, because a lease asks with its lock held.
func (p *pinnedRoster) RosterHead() (protocol.RosterHead, bool) {
	p.mu.Lock()
	defer p.mu.Unlock()
	return p.head, p.ok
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
	was, wasOK := p.head.Hash, p.ok
	p.loaded, p.stamp, p.head, p.ok = true, stamp, protocol.RosterHead{}, false
	switch t, lerr := p.load(err); {
	case lerr == nil:
		p.head, p.ok = t, true
	case errors.Is(lerr, devstate.ErrNotExist):
		p.logf("roster: %s", ApproveHint)
	default:
		p.logf("roster: not usable, so nobody is admitted: %v", lerr)
	}
	if p.ok && (!wasOK || was != p.head.Hash) {
		p.logf("roster: %d approved browser(s), head %s", len(p.head.Members), protocol.EncodeBase64URL(p.head.Hash[:8]))
	}
	return wasOK != p.ok || was != p.head.Hash
}

func (p *pinnedRoster) load(statErr error) (protocol.RosterHead, error) {
	if statErr != nil {
		return protocol.RosterHead{}, statErr
	}
	t, err := p.dir.LoadTrust()
	if err != nil {
		return protocol.RosterHead{}, err
	}
	if t.MachineID != p.machineID {
		return protocol.RosterHead{}, errors.New("it was approved for another enrollment of this machine: run lem approve again")
	}
	return t.Head()
}
