// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package host

import (
	"context"
	"slices"
	"time"

	"github.com/lem-app/lem/internal/engine/dial"
	"github.com/lem-app/lem/internal/engine/resources/connector"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// OffersMachines is whether this release has machines reach each other's services.
func OffersMachines() bool { return slices.Contains(supportedProto, wire.VersionMachines) }

// serveConnect takes the user's programs that want a service of another machine, until end has returned.
func (a *Engine) serveConnect(ctx context.Context) (end func()) {
	if a.cfg.ConnectSocket == "" || !slices.Contains(a.offered(), wire.VersionMachines) {
		return func() {}
	}
	ctx, stop := context.WithCancel(ctx)
	over := make(chan struct{})
	go func() {
		defer close(over)
		err := connector.Serve(ctx, connector.Config{
			Socket: a.cfg.ConnectSocket, Services: a.othersServices, Moved: a.moved,
			Open: a.openService, State: a.dialer.State,
			// A stream that nobody hears keeps its connection from being idle.
			Unread: dial.IdleFor,
			Clock:  a.cfg.Clock, Logf: a.logf,
		})
		if err != nil {
			a.logf("connect: no program can reach another machine's service: %v", err)
		}
	}()
	return func() { stop(); <-over }
}

func (a *Engine) openService(ctx context.Context, id string) (connector.Stream, error) {
	st, err := a.dialer.Open(ctx, id)
	if err != nil {
		return nil, err
	}
	return st, nil
}

func (a *Engine) othersServices() (all []connector.Service, again time.Duration) {
	again = lockRecheck
	mk, ok := a.cfg.Resources.(MachineKeeper)
	if !ok {
		return nil, again
	}
	for _, l := range mk.Links() {
		_, ended, next := a.ends(l)
		v := connector.Service{ID: l.ID, Name: l.Name, Machine: l.MachineName, Ended: ended}
		// What Lock has ended keeps its port from no other.
		if l.Listen != nil && a.gate.ShareGood(l.ID) {
			v.Port, v.Kind, v.Taken = l.Listen.Port, l.Listen.Kind, mk.HasPort(l.Listen.Port)
		}
		all = append(all, v)
		again = min(again, next)
	}
	return all, again
}
