// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package resources

import (
	"context"
	"io"
	"net"
	"sync"
	"sync/atomic"
	"syscall"

	"github.com/lem-app/lem/internal/engine/resources/internal/loopback"
	"github.com/lem-app/lem/internal/engine/resources/internal/peer"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol"
)

// ServiceStream is one connection to a service. Closed before CloseWrite it is cut off (RST), so that the service
// never takes what came until then for all there was.
type ServiceStream struct {
	conn  *net.TCPConn
	whole atomic.Bool
	once  sync.Once
	done  chan struct{}
}

func (s *ServiceStream) Read(p []byte) (int, error) {
	n, err := s.conn.Read(p)
	if err == io.EOF && peer.Closed(s.conn) && !s.whole.Load() {
		err = syscall.ECONNRESET
	}
	return n, err
}

func (s *ServiceStream) Write(p []byte) (int, error) { return s.conn.Write(p) }
func (s *ServiceStream) Done() <-chan struct{}       { return s.done }

func (s *ServiceStream) CloseWrite() error {
	s.whole.Store(true)
	return s.conn.CloseWrite()
}

func (s *ServiceStream) Close() (err error) {
	s.once.Do(func() {
		close(s.done)
		if !s.whole.Load() {
			_ = s.conn.SetLinger(0)
		}
		err = s.conn.Close()
	})
	return err
}

func (m *Manager) OpenServiceStream(ctx context.Context, l *protocol.ConnectionLease, ref protocol.Ref) (*ServiceStream, error) {
	return m.openService(ctx, l, ref)
}

func (m *Manager) openService(ctx context.Context, l lease, ref protocol.Ref) (*ServiceStream, error) {
	g, live := l.Grant()
	r, err := m.admit(g, live, protocol.ActServiceConnect, ref, resource.KindService)
	m.logAdmission(g, protocol.ActServiceConnect, ref, err)
	if err != nil {
		return nil, err
	}
	t, err := m.apps.Resolve(ctx, r.Service.Spec.Upstream)
	if err != nil {
		return nil, resource.AsError(err)
	}
	guard := loopback.Guard{Target: t.Addr, Pin: r.Service.Pin, ProcRoot: m.cfg.ProcRoot}
	conn, err := guard.Dialer(0).DialContext(ctx, "tcp", t.Addr.String())
	if err != nil {
		return nil, loopback.AsResourceError(err)
	}
	s := &ServiceStream{conn: conn.(*net.TCPConn), done: make(chan struct{})}
	unregister, ok := m.register(ref.ID, func() { _ = s.Close() })
	if !ok {
		_ = s.Close()
		return nil, resource.NotFound()
	}
	m.appPresent(ref.ID, l, g.Principal)
	go func() {
		select {
		case <-l.Done():
		case <-s.Done():
		}
		_ = s.Close()
		unregister()
	}()
	return s, nil
}

// machineAdmitted asks the access itself, as guestAdmitted asks the share. That the permit is for the key the
// access names is the verifier's to hold.
func (m *Manager) machineAdmitted(g protocol.Grant, act protocol.Action, target resource.Ref) bool {
	owner := g.Principal
	owner.Machine = ""
	if g.Principal.Machine == "" || owner != m.cfg.Owner {
		return false
	}
	access, held := m.MachineGrant(g.Via, g.Principal.Machine)
	now, ok := m.cfg.CPNow()
	return held && ok && access.Admits(g.Principal.Machine, access.KeyVersion, target, act, now)
}
