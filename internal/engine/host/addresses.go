// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"fmt"
	"net"
	"slices"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/pion/transport/v5"
	"github.com/pion/transport/v5/stdnet"
)

// How long a connection waits for this machine's addresses when the engine still has the list
// before. A listing takes well under a millisecond and a few on a busy machine, so one this late
// is held up in the kernel and may take minutes, while the browser waits for the offer.
const addressesLate = 100 * time.Millisecond

// addressList lists this machine's addresses, for the host candidates of a connection. Left to
// itself the library lists them inside the making of each offer, with a query to the kernel for
// every interface: on a machine with many container networks coming and going the offer then
// outlasts the handshake.
type addressList struct {
	list func() ([]*transport.Interface, error)
	late time.Duration
	logf func(string, ...any)

	mu      sync.Mutex
	kept    []*transport.Interface
	running *listing
}

type listing struct {
	done chan struct{}
	ifs  []*transport.Interface
	err  error
}

// One listing at a time: many panes opening at once share it, and one the kernel holds up is not
// joined by more.
func (l *addressList) start() *listing {
	l.mu.Lock()
	defer l.mu.Unlock()
	if l.running != nil {
		return l.running
	}
	r := &listing{done: make(chan struct{})}
	l.running = r
	go func() {
		begun := time.Now()
		r.ifs, r.err = l.list()
		r.ifs = usefulFirst(r.ifs)
		took := time.Since(begun)
		l.mu.Lock()
		l.running = nil
		if r.err == nil {
			l.kept = r.ifs
		}
		l.mu.Unlock()
		close(r.done)
		switch {
		case r.err != nil:
			l.logf("listing this machine's addresses failed after %s: %v", took.Round(time.Millisecond), r.err)
		case took >= l.late:
			n := 0
			for _, i := range r.ifs {
				a, _ := i.Addrs()
				n += len(a)
			}
			l.logf("listing this machine's addresses took %s (%d addresses): connections starting meanwhile use the list before, or wait if there is none",
				took.Round(time.Millisecond), n)
		}
	}()
	return r
}

// get gives the addresses as they are now, or as they were at the last listing when this one is
// late or fails. With no list before there is nothing to go on with: candidates are gathered
// once, so a connection begun without addresses would never have a direct path.
func (l *addressList) get(lease, closed <-chan struct{}) ([]*transport.Interface, error) {
	l.mu.Lock()
	kept := l.kept
	l.mu.Unlock()
	r := l.start()
	var late <-chan time.Time
	if kept != nil {
		t := time.NewTimer(l.late)
		defer t.Stop()
		late = t.C
	}
	select {
	case <-r.done:
		if r.err != nil && kept == nil {
			return nil, fmt.Errorf("addresses: %w", r.err)
		}
		if r.err != nil {
			return kept, nil
		}
		return r.ifs, nil
	case <-late:
		return kept, nil
	case <-lease:
	case <-closed:
	}
	return nil, errEnded
}

// Networks that containers and virtual machines make. A browser on this machine, or in one of
// them, may still need such an address, so they go last and are not left out.
var containerNetworks = []string{"docker", "br-", "podman", "cni", "virbr", "veth"}

// usefulFirst puts the addresses in the order they are worth offering in, as only so many are
// sent. The link-local IPv6 ones, which are used here but never sent, are last of all: to open
// one, Go looks its interface up in a list of every link, which on such a machine is slow.
func usefulFirst(ifs []*transport.Interface) []*transport.Interface {
	var own, containers, local []*transport.Interface
	for _, i := range ifs {
		addrs, _ := i.Addrs()
		isLocal := func(a net.Addr) bool {
			n, ok := a.(*net.IPNet)
			return ok && n.IP.To4() == nil && n.IP.IsLinkLocalUnicast()
		}
		part := func(want bool) *transport.Interface {
			p := transport.NewInterface(i.Interface)
			for _, a := range addrs {
				if isLocal(a) == want {
					p.AddAddress(a)
				}
			}
			return p
		}
		if slices.ContainsFunc(addrs, isLocal) {
			local = append(local, part(true))
		}
		if !slices.ContainsFunc(addrs, func(a net.Addr) bool { return !isLocal(a) }) {
			continue
		}
		if slices.ContainsFunc(containerNetworks, func(p string) bool { return strings.HasPrefix(i.Name, p) }) {
			containers = append(containers, part(false))
		} else {
			own = append(own, part(false))
		}
	}
	return slices.Concat(own, containers, local)
}

// listedNet is the library's own network with a list of interfaces made beforehand.
type listedNet struct {
	*stdnet.Net
	ifs *atomic.Pointer[[]*transport.Interface]
}

func (n listedNet) Interfaces() ([]*transport.Interface, error) {
	if ifs := n.ifs.Load(); ifs != nil {
		return *ifs, nil
	}
	return nil, nil
}

func (n listedNet) InterfaceByIndex(index int) (*transport.Interface, error) {
	return n.find(func(i *transport.Interface) bool { return i.Index == index })
}

func (n listedNet) InterfaceByName(name string) (*transport.Interface, error) {
	return n.find(func(i *transport.Interface) bool { return i.Name == name })
}

func (n listedNet) find(is func(*transport.Interface) bool) (*transport.Interface, error) {
	ifs, _ := n.Interfaces()
	if k := slices.IndexFunc(ifs, is); k >= 0 {
		return ifs[k], nil
	}
	return nil, transport.ErrInterfaceNotFound
}
