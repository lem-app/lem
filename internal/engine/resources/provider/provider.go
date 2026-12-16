// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

// A capability a provider lacks is reported, never emulated.
package provider

import (
	"context"
	"net/netip"
	"sort"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

type Capability string

const (
	CapTermPersistent            Capability = "terminal.persistent"
	CapTermSurvivesEngineRestart Capability = "terminal.survives_engine_restart"
	CapTermViewOnly              Capability = "terminal.view_only"
	CapAppLoopback               Capability = "app.upstream.loopback"
)

type Capabilities struct {
	Provider  string              `json:"provider"`
	Available bool                `json:"available"`
	Reason    string              `json:"reason,omitempty"`
	Version   string              `json:"version,omitempty"`
	Has       map[Capability]bool `json:"has"`
}

func (c Capabilities) Wire() wire.Capability {
	has := []string{}
	for k, v := range c.Has {
		if v {
			has = append(has, string(k))
		}
	}
	sort.Strings(has)
	return wire.Capability{Provider: c.Provider, Available: c.Available, Reason: c.Reason, Version: c.Version, Has: has}
}

type AttachMode string

const (
	AttachControl AttachMode = "control"
	AttachView    AttachMode = "view"
)

type TerminalProvider interface {
	Capabilities(ctx context.Context) Capabilities
	// Idempotent on id: an existing lem-<id> returns its status.
	Create(ctx context.Context, id string, spec resource.TerminalSpec) (resource.TerminalStatus, error)
	Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error)
	// Idempotent: an absent session returns nil.
	Stop(ctx context.Context, id string) error
	Adopt(ctx context.Context, id string) (resource.TerminalStatus, error)
}

type Target struct {
	Addr netip.AddrPort
}

type UpstreamResolver interface {
	Kind() resource.UpstreamKind
	Capabilities(ctx context.Context) Capabilities
	Validate(u resource.Upstream) error
	// Never guesses: anything not exact is not_resolvable.
	Resolve(ctx context.Context, u resource.Upstream) (Target, error)
}
