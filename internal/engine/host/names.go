// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"sync"

	"github.com/lem-app/lem/internal/engine/resources"
	"github.com/lem-app/lem/internal/protocol"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// What the user calls this machine's terminals and apps, sealed for the owner's browsers under the
// secret the machine has now. The control plane carries it and cannot read it.
type sealedNames struct {
	account protocol.Account
	machine protocol.MachineRef

	mu    sync.Mutex
	names *protocol.Names
	// One key seals only so many names, so a name is sealed when it is new and not at each report.
	kept, keptLinks map[wire.Ref]sealedName

	// Has one once the secret was replaced: the browsers open nothing reported before.
	replaced chan struct{}
}

type sealedName struct{ name, sealed string }

func newSealedNames(origin, account, machine string, keyVersion uint32) *sealedNames {
	return &sealedNames{account: protocol.Account{CPOrigin: origin, ID: account},
		machine: protocol.MachineRef{MachineID: machine, KeyVersion: keyVersion}, replaced: make(chan struct{}, 1)}
}

// setSecret leaves no key after an error: the names are then left off rather than sealed under the
// secret from before.
func (s *sealedNames) setSecret(km protocol.MachineSecret, epoch uint32) error {
	m := s.machine
	m.Epoch = epoch
	var names *protocol.Names
	k, err := km.NameKey(s.account, m)
	if err == nil {
		names, err = k.Names(s.account, m)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.names, s.kept, s.keptLinks = names, nil, nil
	return err
}

// replace is called under the gate's lock, so it only has the next report asked for.
func (s *sealedNames) replace(km protocol.MachineSecret, epoch uint32) error {
	err := s.setSecret(km, epoch)
	select {
	case s.replaced <- struct{}{}:
	default:
	}
	return err
}

// seal puts in each item its label's sealed form. One that cannot be sealed gets none: the browser
// shows what the item is, and the rest of the report goes out. It returns what it sealed with.
func (s *sealedNames) seal(items []wire.InventoryItem) *protocol.Names {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept := make(map[wire.Ref]sealedName, len(items))
	for i := range items {
		it := &items[i]
		n := s.sealed(s.kept, it.Ref, it.Label)
		kept[it.Ref] = n
		it.Name = n.sealed
	}
	s.kept = kept
	return s.names
}

func (s *sealedNames) sealed(kept map[wire.Ref]sealedName, ref wire.Ref, name string) sealedName {
	n, ok := kept[ref]
	if !ok || n.name != name {
		n = sealedName{name: name}
		if s.names != nil {
			n.sealed, _ = s.names.Seal(nil, protocol.NameKind(ref.Kind), ref.ID, name)
		}
	}
	return n
}

// sealLinks puts in each its name's sealed form, or none.
func (s *sealedNames) sealLinks(links []resources.NamedLink) []wire.LinkItem {
	s.mu.Lock()
	defer s.mu.Unlock()
	kept, out := make(map[wire.Ref]sealedName, len(links)), make([]wire.LinkItem, 0, len(links))
	for _, l := range links {
		ref := wire.Ref{Kind: string(protocol.NameLink), ID: l.Item.ID}
		kept[ref] = s.sealed(s.keptLinks, ref, l.Name)
		l.Item.Name = kept[ref].sealed
		out = append(out, l.Item)
	}
	s.keptLinks = kept
	return out
}

func (s *sealedNames) current() *protocol.Names {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.names
}
