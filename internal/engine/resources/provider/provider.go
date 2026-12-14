// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem
//
// This file is part of Lem.
//
// Lem is free software: you can redistribute it and/or modify it under
// the terms of the GNU Affero General Public License as published by
// the Free Software Foundation, either version 3 of the License, or
// (at your option) any later version.
//
// Lem is distributed in the hope that it will be useful, but WITHOUT
// ANY WARRANTY; without even the implied warranty of MERCHANTABILITY
// or FITNESS FOR A PARTICULAR PURPOSE. See the GNU Affero General
// Public License for more details.

// A capability a provider lacks is reported, never emulated.
package provider

import (
	"context"
	"errors"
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

type AttachCommand struct {
	Argv []string
	Env  []string
	// The window's own size, so a viewer never resizes it: tmux sizes a window by an ignore-size
	// client when no other is attached.
	Cols, Rows uint16
	// tmux's attach client makes its terminal raw itself; until it runs, a cooked PTY turns an
	// early ^C, ^Z, ^\ or ^D into a signal or end of file.
	Raw bool
	// tmux before 3.3 flushes its terminal's unread input (tcflush TCIOFLUSH) as it goes raw,
	// so keys sent before its first output were lost.
	HoldInput bool
}

type TerminalProvider interface {
	Capabilities(ctx context.Context) Capabilities
	// Idempotent on id: an existing lem-<id> returns its status.
	Create(ctx context.Context, id string, spec resource.TerminalSpec) (resource.TerminalStatus, error)
	Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error)
	// Idempotent: an absent session returns nil.
	Stop(ctx context.Context, id string) error
	Attach(ctx context.Context, id string, mode AttachMode) (AttachCommand, error)
	Adopt(ctx context.Context, id string) (resource.TerminalStatus, error)
}

// The provider escapes whatever its multiplexer would interpret.
type TerminalNotifier interface {
	Notify(ctx context.Context, id, text string) error
}

// An error, or not being able to tell, ends every view attachment.
type ViewerGuard interface {
	CheckViewers(ctx context.Context) error
}

type ViewSizer interface {
	ViewSize(ctx context.Context, id string) (cols, rows uint16, err error)
}

type TerminalScroller interface {
	Scroll(ctx context.Context, id string, lines int) error
}

type TerminalHistory interface {
	History(ctx context.Context, id string) (History, error)
}

// tmux does not pass on OSC 52, so the panes are watched. A query is never emitted and nothing
// is kept; emit's slice is valid only during the call.
type TerminalCopies interface {
	CopiesSupported(ctx context.Context) bool
	WatchCopies(ctx context.Context, id string, started func(CopyInput), emit func(pane string, b64 []byte)) error
	PaneVisible(ctx context.Context, id, pane string) (bool, error)
}

type CopyInput interface {
	Input()
}

var ErrCopiesUnsupported = errors.New("program copy is not supported by this tmux")

type History struct {
	Text []byte
	Alt  bool
	Cut  bool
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
