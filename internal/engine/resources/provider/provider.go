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

// Package provider holds the ADR-0004 §4 provider interfaces: one small
// interface per kind, with explicit capabilities. A capability a provider
// lacks is reported, never emulated. There is no registry and no
// universal provider; main wires each concrete provider to its kind.
package provider

import (
	"context"
	"errors"
	"net/netip"
	"sort"

	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/protocol/wire"
)

// Capability is one thing a provider can do.
type Capability string

const (
	CapTermPersistent            Capability = "terminal.persistent"
	CapTermSurvivesEngineRestart Capability = "terminal.survives_engine_restart"
	CapTermViewOnly              Capability = "terminal.view_only" // false in the alpha (§6.4)
	CapAppLoopback               Capability = "app.upstream.loopback"
)

// Capabilities is a provider's report for hello.capabilities.
type Capabilities struct {
	Provider  string              `json:"provider"`
	Available bool                `json:"available"`
	Reason    string              `json:"reason,omitempty"`
	Version   string              `json:"version,omitempty"`
	Has       map[Capability]bool `json:"has"` // a missing key means false
}

// Wire is the hello.capabilities entry: only the capabilities held.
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

// AttachMode is how a client attaches to a terminal.
type AttachMode string

const (
	AttachControl AttachMode = "control"
	// AttachView is a read-only attachment (ADR-0010 §7.2): tmux attaches
	// it read-only and ignoring its size, and the stream drops its input.
	AttachView AttachMode = "view"
)

// AttachCommand is the forced command an attachment runs.
type AttachCommand struct {
	Argv []string
	Env  []string
	// Cols and Rows, for a view attachment, are the size it must open at:
	// the window's own, so that a viewer never resizes it (tmux sizes a
	// window by an ignore-size client when no other is attached). Zero
	// leaves the size to the caller.
	Cols, Rows uint16
	// Raw: the command puts its terminal in raw mode itself (tmux's
	// attach client), so its PTY starts raw. Until such a client has run,
	// a cooked PTY makes an early ^C, ^Z, ^\ or ^D a signal or end of
	// file to it, and the attachment ends; a raw one keeps the byte as
	// input.
	Raw bool
	// HoldInput: input waits for the command's first output. tmux before
	// 3.3 (3.2a, Ubuntu 22.04's) discards its terminal's unread input as
	// it makes the terminal raw (tcflush TCIOFLUSH; 3.3 flushes output
	// only), and draws only after that, so keys sent before then were
	// lost.
	HoldInput bool
}

// TerminalProvider is §4.1. One deliberate difference from the ADR text:
// Observe takes what the engine recorded about each terminal, keyed by ID,
// because the positive-evidence rules (boot ID, server PID and start time)
// compare against it (implementation notes).
type TerminalProvider interface {
	Capabilities(ctx context.Context) Capabilities
	// Create is idempotent on id: if lem-<id> already exists on the current
	// server it returns its status. The returned status carries Local.
	Create(ctx context.Context, id string, spec resource.TerminalSpec) (resource.TerminalStatus, error)
	// Observe uses one tmux call. Unreachable tmux gives err=unavailable
	// and no statuses. orphans lists well-formed lem-trm_* sessions with no
	// entry in recorded.
	Observe(ctx context.Context, recorded map[string]resource.TerminalLocal) (map[string]resource.TerminalStatus, []string, error)
	// Stop is idempotent: an absent session returns nil.
	Stop(ctx context.Context, id string) error
	Attach(ctx context.Context, id string, mode AttachMode) (AttachCommand, error)
	// Adopt records a surviving session's local facts: after state loss
	// (§8, the session is adopted as recovered) and when a terminal.create
	// was interrupted after new-session (§3.4 restart rule).
	Adopt(ctx context.Context, id string) (resource.TerminalStatus, error)
}

// TerminalNotifier is an optional TerminalProvider extension: it shows a
// one-line message to every client attached to a terminal (ADR-0010 §7.3:
// a guest joined or left), so that a person at the machine sees it too.
// text is plain text; the provider escapes whatever its multiplexer would
// interpret.
type TerminalNotifier interface {
	Notify(ctx context.Context, id, text string) error
}

// ViewerGuard is an optional TerminalProvider extension: it checks again,
// while view attachments are open, what Attach checked before the first
// one (ADR-0010 §7.2 layer 2): that the multiplexer still gives a
// read-only client nothing beyond detaching itself, as a binding added
// since may (ADR-0010 §16 item 17). An error means it does not, or that
// it could not tell; the engine then ends every view attachment.
type ViewerGuard interface {
	CheckViewers(ctx context.Context) error
}

// ViewSizer is an optional TerminalProvider extension: the size a view
// attachment of a terminal opens at now (AttachCommand's Cols and Rows),
// read again while view attachments are open so that they follow the
// window as its owner resizes it (ADR-0010 §16 item 18). It only reads.
type ViewSizer interface {
	ViewSize(ctx context.Context, id string) (cols, rows uint16, err error)
}

// TerminalScroller is an optional TerminalProvider extension: it scrolls
// what a terminal's active pane shows, for a touch screen's drag (term.js,
// terminal stream tag 5, ADR-0004 §4.1.3). lines > 0 goes back into the
// pane's history, lines < 0 forward, and 0 returns to the live screen. A
// pane in its alternate screen (a full-screen program that does not track
// the mouse) gets cursor keys instead, as a wheel gets from xterm there.
type TerminalScroller interface {
	Scroll(ctx context.Context, id string, lines int) error
}

// TerminalHistory is an optional TerminalProvider extension: a snapshot of
// what a terminal's active pane holds, its history and its screen, for the
// frame's history view (terminal stream tag 6, ADR-0004 §4.1.3). It only
// reads: the pane, its mode and other viewers are untouched.
type TerminalHistory interface {
	History(ctx context.Context, id string) (History, error)
}

// TerminalCopies is an optional TerminalProvider extension: it watches a
// terminal's panes for a program's copy, an OSC 52 set (ADR-0003 §7
// "Program copy"), which the provider's own multiplexer does not pass on.
// WatchCopies runs until ctx ends or the watch fails, calling emit with
// the pane that wrote each set and its base64 (strict, at most
// osc52.MaxPayload; the slice is valid only during the call). A query is
// never emitted, and nothing is kept: a set emit is not given is gone.
// It returns ErrCopiesUnsupported, at once, where the multiplexer cannot
// be watched soundly; CopiesSupported says so beforehand (the tmux
// version is read once; the copy directory is checked at each call).
// PaneVisible reports whether pane is one the terminal's viewers see: in
// the session's current window, and not hidden by another pane's zoom.
//
// A watch reads the panes' output only around a user's input (CopyInput):
// started, if not nil, is called once the watch runs, with what the
// caller tells of each input.
type TerminalCopies interface {
	CopiesSupported(ctx context.Context) bool
	WatchCopies(ctx context.Context, id string, started func(CopyInput), emit func(pane string, b64 []byte)) error
	PaneVisible(ctx context.Context, id, pane string) (bool, error)
}

// CopyInput is a running watch's ear for a user's input to its terminal.
// Input is called as the input goes to the terminal, before it is written:
// it returns once the panes' output from then on is read (or after a short
// bound), and keeps it read for a while after the last input. The frame
// takes a program's copy only moments after the user's input in it, so
// outside that while the watch costs the multiplexer next to nothing.
type CopyInput interface {
	Input()
}

// ErrCopiesUnsupported: the terminal's multiplexer cannot be watched for
// copies (tmux before 3.2, the oldest measured; or a socket directory
// whose path a pipe's command cannot hold); the watch is not retried.
var ErrCopiesUnsupported = errors.New("program copy is not supported by this tmux")

// History is one snapshot. Text is the lines, oldest first, each ended by
// "\n", wrapped lines joined, with SGR sequences for colours and
// attributes and nothing else (tmux's capture-pane -p -e -J). Alt: the
// pane is in its alternate screen (a full-screen program), which has no
// history, and Text is empty. Cut: older lines were dropped to keep the
// snapshot within the provider's bound.
type History struct {
	Text []byte
	Alt  bool
	Cut  bool
}

// Target is a resolved upstream: always a literal address and port.
type Target struct {
	Addr netip.AddrPort
}

// UpstreamResolver is §4.2.
type UpstreamResolver interface {
	Kind() resource.UpstreamKind
	Capabilities(ctx context.Context) Capabilities
	Validate(u resource.Upstream) error // on create and on load
	// Resolve returns not_resolvable for anything that is not exact; it
	// never guesses.
	Resolve(ctx context.Context, u resource.Upstream) (Target, error)
}
