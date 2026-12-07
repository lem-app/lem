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

package resources

import (
	"context"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/lem-app/lem/internal/engine/resources/internal/attach"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmux"
	"github.com/lem-app/lem/internal/engine/resources/internal/tmuxtest"
	"github.com/lem-app/lem/internal/engine/resources/provider"
	"github.com/lem-app/lem/internal/engine/resources/resource"
	"github.com/lem-app/lem/internal/engine/resources/state"
	"github.com/lem-app/lem/internal/protocol"
)

var guest = protocol.Principal{Issuer: owner.Issuer, Subject: "u_guest", Tenant: owner.Tenant}

const (
	shrA = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SA"
	shrB = "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SB"
)

// grantShare runs the owner's share.grant of terminal id to sub.
func (e *env) grantShare(shareID, id, sub string, role protocol.Role, life time.Duration, display string) Outcome {
	e.t.Helper()
	disp := ""
	if display != "" {
		disp = fmt.Sprintf(`,"display":%q`, display)
	}
	args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":%q,"not_after":%d%s}`,
		shareID, sub, role, e.now().Add(life).UnixMilli(), disp)
	return e.op(randomID(), resource.OpShareGrant, trm(id), args)
}

// guestLease is a guest's lease through share via, as the verifier makes
// it (Via set).
func (e *env) guestLease(p protocol.Principal, via string, res resource.Ref, act protocol.Action) *fakeLease {
	g := e.grant(res, act)
	g.Principal, g.Via = p, via
	return &fakeLease{g: g, live: true, done: make(chan struct{})}
}

func stateSchema(t *testing.T, dir string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(dir, state.FileName))
	if err != nil {
		t.Fatal(err)
	}
	for _, s := range []string{`"schema":1`, `"schema":2`, `"schema":3`, `"schema": 1`, `"schema": 2`, `"schema": 3`} {
		if strings.Contains(string(b), s) {
			return strings.TrimSpace(strings.TrimPrefix(strings.TrimPrefix(s, `"schema":`), " "))
		}
	}
	return string(b)
}

// A share is added, renewed and reported; it ends with its terminal; the
// state file is schema 2 only while a share (or tombstone) is held, so
// that an older engine can still read it otherwise.
func TestShareGrantLifecycle(t *testing.T) {
	e := newEnv(t)
	var changes atomic.Int32
	e.m.OnSharesChanged(func() { changes.Add(1) })
	id := e.createTerminal("t")
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema with no shares: %s", s)
	}
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "A Guest"); o.State != resource.OpSucceeded {
		t.Fatalf("share.grant: %+v %v", o, o.Error)
	}
	sh, ok := e.m.Share(shrA)
	if !ok || sh.Subject != guest.Subject || sh.Resource != trm(id) || sh.Role != protocol.RoleTerminalViewer || !sh.NotAfter.Equal(e.now().Add(time.Hour)) {
		t.Fatalf("share: %+v %v", sh, ok)
	}
	if s := stateSchema(t, e.dir); s != "2" {
		t.Fatalf("schema with a share: %s", s)
	}
	snap, _ := e.m.Snapshot()
	if len(snap.Grants) != 1 || snap.Grants[0].ID != shrA || snap.Grants[0].Grantee.Sub != guest.Subject {
		t.Fatalf("snapshot grants: %+v", snap.Grants)
	}
	if changes.Load() == 0 {
		t.Fatal("no OnSharesChanged after a grant")
	}
	// A renewal moves not_after, and survives a restart.
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, 2*time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("renewal: %+v %v", o, o.Error)
	}
	e.restart()
	if sh, ok := e.m.Share(shrA); !ok || !sh.NotAfter.Equal(e.now().Add(2*time.Hour)) {
		t.Fatalf("after restart: %+v %v", sh, ok)
	}
	e.m.OnSharesChanged(func() { changes.Add(1) })
	before := changes.Load()
	// The terminal ends: its shares go with it.
	if o := e.op(randomID(), resource.OpTerminalStop, trm(id), `{}`); o.State != resource.OpSucceeded {
		t.Fatalf("stop: %+v %v", o, o.Error)
	}
	if _, ok := e.m.Share(shrA); ok {
		t.Fatal("SECURE: a share outlived its terminal")
	}
	if changes.Load() == before {
		t.Fatal("no OnSharesChanged when the terminal ended")
	}
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("schema after the share ended: %s", s)
	}
}

// S-05: share.grant is the owner's alone, for an existing terminal or app
// of the right kind, to a Lem user who is not the owner, for a bounded
// time, under an ID never revoked or held with other values.
func TestS05ShareGrantRefusals(t *testing.T) {
	e := newEnv(t)
	id := e.createTerminal("t")
	// A guest's grant (even one carrying a share) cannot grant.
	for name, g := range map[string]protocol.Grant{
		"guest": func() protocol.Grant { g := e.grant(trm(id), protocol.ActShareGrant); g.Principal = guest; return g }(),
		"guest with a Via": func() protocol.Grant {
			g := e.grant(trm(id), protocol.ActShareGrant)
			g.Principal, g.Via = guest, shrB
			return g
		}(),
		"another tenant": func() protocol.Grant {
			g := e.grant(trm(id), protocol.ActShareGrant)
			g.Principal.Tenant = "t_2"
			return g
		}(),
	} {
		args := fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_third"},"role":"terminal.typist","not_after":%d}`, shrA, e.now().Add(time.Hour).UnixMilli())
		if o := e.apply(g, randomID(), resource.OpShareGrant, trm(id), args); o.State == resource.OpSucceeded {
			t.Errorf("SECURE: %s granted a share", name)
		}
	}
	type tc struct {
		target resource.Ref
		args   string
	}
	na := e.now().Add(time.Hour).UnixMilli()
	cases := map[string]tc{
		"the owner as grantee": {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":%q},"role":"terminal.viewer","not_after":%d}`, shrA, owner.Subject, na)},
		"a link grantee":       {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"link","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"a public grantee":     {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"public"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"a missing terminal":   {trm("trm_01JDX5Q0Z8K3M4N5P6R7S8T9ZZ"), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"the machine":          {machine, fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, na)},
		"an app role":          {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"app.user","not_after":%d}`, shrA, na)},
		"an unknown role":      {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.admin","not_after":%d}`, shrA, na)},
		"not_after passed":     {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, e.now().UnixMilli())},
		"typist past 30 days":  {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.typist","not_after":%d}`, shrA, e.now().Add(31*24*time.Hour).UnixMilli())},
		"viewer past 90 days":  {trm(id), fmt.Sprintf(`{"grant_id":%q,"grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, shrA, e.now().Add(91*24*time.Hour).UnixMilli())},
		"a bad share id":       {trm(id), fmt.Sprintf(`{"grant_id":"shr_x","grantee":{"kind":"user","sub":"u_g"},"role":"terminal.viewer","not_after":%d}`, na)},
	}
	for name, c := range cases {
		if o := e.op(randomID(), resource.OpShareGrant, c.target, c.args); o.State == resource.OpSucceeded {
			t.Errorf("SECURE: %s: granted", name)
		}
		if _, ok := e.m.Share(shrA); ok {
			t.Fatalf("SECURE: %s: a share was stored", name)
		}
	}
	// A revoked ID is never added again, even when the revocation came
	// first (a grant delayed past its revocation).
	if err := e.m.RevokeShares([]string{shrB}, e.now()); err != nil {
		t.Fatal(err)
	}
	if o := e.grantShare(shrB, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("SECURE: a revoked share ID was granted")
	}
	// An ID held with other values is not rewritten.
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatalf("grant: %+v %v", o, o.Error)
	}
	if o := e.grantShare(shrA, id, "u_other", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("SECURE: a share ID was moved to another grantee")
	}
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalTypist, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("SECURE: a renewal changed the role")
	}
	if sh, _ := e.m.Share(shrA); sh.Subject != "u_g" || sh.Role != protocol.RoleTerminalViewer {
		t.Fatalf("SECURE: share changed: %+v", sh)
	}
	// Revoking deletes it, and its ID stays dead.
	if err := e.m.RevokeShares([]string{shrA}, e.now()); err != nil {
		t.Fatal(err)
	}
	if _, ok := e.m.Share(shrA); ok {
		t.Fatal("SECURE: a revoked share is still held")
	}
	if o := e.grantShare(shrA, id, "u_g", protocol.RoleTerminalViewer, time.Hour, ""); o.State == resource.OpSucceeded {
		t.Error("SECURE: a revoked share was renewed")
	}
}

// S-03 and S-04 at the resource side (ADR-0004 §6.3 step 2 as ADR-0010
// §6.3 amends it): a non-owner's stream needs a share, read again here,
// that admits this user, terminal and action now.
func TestS03GuestStreamNeedsShare(t *testing.T) {
	e := newEnv(t)
	id := e.createTerminal("t")
	other := e.createTerminal("u")
	open := func(l *fakeLease, res resource.Ref, mode provider.AttachMode) error {
		s, err := e.m.openTerminal(context.Background(), l, res, mode, 80, 24)
		if err == nil {
			_ = s.Close()
		}
		return err
	}
	view := func() *fakeLease { return e.guestLease(guest, shrA, trm(id), protocol.ActTerminalView) }
	if err := open(view(), trm(id), provider.AttachView); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("SECURE: a guest with no share: %v", err)
	}
	if o := e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, ""); o.State != resource.OpSucceeded {
		t.Fatal(o.Error)
	}
	if err := open(view(), trm(id), provider.AttachView); err != nil {
		t.Fatalf("a viewer's view: %v", err)
	}
	for name, c := range map[string]struct {
		l    *fakeLease
		res  resource.Ref
		mode provider.AttachMode
	}{
		"control under a viewer":   {e.guestLease(guest, shrA, trm(id), protocol.ActTerminalAttach), trm(id), provider.AttachControl},
		"no Via":                   {e.guestLease(guest, "", trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another user, this share": {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: "u_x", Tenant: owner.Tenant}, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another tenant":           {e.guestLease(protocol.Principal{Issuer: owner.Issuer, Subject: guest.Subject, Tenant: "t_2"}, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
		"another terminal":         {e.guestLease(guest, shrA, trm(other), protocol.ActTerminalView), trm(other), provider.AttachView},
		"another share id":         {e.guestLease(guest, shrB, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView},
	} {
		if err := open(c.l, c.res, c.mode); resource.CodeOf(err) != resource.ErrNotFound {
			t.Errorf("SECURE: %s: %v", name, err)
		}
	}
	// A guest takes none of the owner's program copies.
	s, err := e.m.openTerminal(context.Background(), view(), trm(id), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	if s.WantsCopies() {
		t.Error("SECURE: a guest's attachment carries the owner's program copies")
	}
	_ = s.Close()
	// At not_after the share admits no one.
	e.setNow(e.now().Add(time.Hour))
	if err := open(view(), trm(id), provider.AttachView); resource.CodeOf(err) != resource.ErrNotFound {
		t.Fatalf("SECURE: an expired share: %v", err)
	}
}

// keys a viewer might try (ADR-0010 §10 S-06): typing, then tmux's prefix
// (C-b) with choose-tree (s), choose-client (D), the command prompt (:),
// copy mode ([), the session switchers ((, ), L), kill-window (&) and
// new-window (c).
var viewerKeys = []string{
	"echo VIEWER_TYPED\r", "\x02s", "\x02D", "\x02:kill-server\r", "\x02[", "\x02(", "\x02)", "\x02L",
	"\x02&", "\x02c", "\x02:new-session -d -s viewer\r", "\x03",
	// Copy mode, which tmux 3.7 and later let a read-only client use:
	// prefix PageUp, then PageUp; tmux 3.8's prefix g (the move table)
	// and a move.
	"\x02\x1b[5~", "\x1b[5~", "\x02g", "\x1b[D", "\x02%",
}

// viewerCopyKeys are typed by a viewer while the owner's pane is in copy
// mode: moves, scrolls and the keys that leave it.
var viewerCopyKeys = []string{"k", "\x1b[5~", "\x1b[A", "g", "\x02[", "q", "\x1b", "\x03"}

func sessionOf(t *testing.T, s *tmuxtest.Server, readonly bool) []string {
	t.Helper()
	out, _ := s.Run("list-clients", "-F", "#{client_readonly} #{client_control_mode} #{session_name}")
	var got []string
	for _, l := range strings.Split(out, "\n") {
		f := strings.Fields(l)
		if len(f) == 3 && f[1] == "0" && (f[0] == "1") == readonly {
			got = append(got, f[2])
		}
	}
	return got
}

// S-06: a view attachment types nothing, resizes nothing, scrolls nothing
// and cannot leave its session, with every layer, and with tmux's
// read-only client alone (layer 1 off; layer 3 is the host's, not here).
func TestS06ViewAttachmentIsReadOnly(t *testing.T) {
	for _, tc := range []struct {
		name     string
		noStream bool
	}{{"every layer", false}, {"tmux alone", true}} {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t)
			e.m.hooks.noViewStream = tc.noStream
			a := e.createTerminal("a")
			e.createTerminal("b") // only there to be switched to
			// tmux's defaults for the switchers, as a server started from an
			// older tmux.conf: the provider must harden them itself.
			for key, flag := range map[string]string{"(": "-p", ")": "-n", "L": "-l"} {
				e.srv.Must(t, "bind-key", "-T", "prefix", key, "switch-client", flag)
			}
			own, _ := e.attach(a)
			defer own.Close()
			go func() { _, _ = drain(own) }()
			sa := tmux.SessionName(a)
			// tmux discards input that arrives before its client is up.
			if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
				t.Fatal("the owner never attached")
			}
			if !tmuxtest.Eventually(5*time.Second, func() bool {
				_, _ = own.Write([]byte("echo OWNER_TYPED\r"))
				time.Sleep(200 * time.Millisecond)
				out, _ := e.srv.Run("capture-pane", "-p", "-t", "="+sa+":")
				return strings.Contains(out, "OWNER_TYPED")
			}) {
				t.Fatal("the owner's input never reached the shell")
			}
			size := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_width}x#{window_height}")
			layout := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_layout}")
			if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
				t.Fatal("share.grant")
			}
			v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, 200, 60)
			if err != nil {
				t.Fatal(err)
			}
			defer v.Close()
			go func() { _, _ = drain(v) }()
			if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 2 }) {
				t.Fatal("the viewer never attached")
			}
			for _, k := range viewerKeys {
				_, _ = v.Write([]byte(k))
				time.Sleep(100 * time.Millisecond)
			}
			v.Resize(30, 10)
			v.Scroll(-5)
			time.Sleep(time.Second)
			out, _ := e.srv.Run("capture-pane", "-p", "-t", "="+sa+":")
			if strings.Contains(out, "VIEWER_TYPED") {
				t.Error("SECURE: a viewer's input reached the shell")
			}
			if got := sessionOf(t, e.srv, true); len(got) != 1 || got[0] != sa {
				t.Errorf("SECURE: the viewer is on %v, not %s", got, sa)
			}
			if got := sessionOf(t, e.srv, false); len(got) != 1 || got[0] != sa {
				t.Errorf("SECURE: the owner's client is on %v", got)
			}
			if got := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_width}x#{window_height}"); got != size {
				t.Errorf("SECURE: the viewer resized the window: %s, was %s", got, size)
			}
			if n := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{session_windows}"); n != "1" {
				t.Errorf("SECURE: the viewer changed the windows: %s", n)
			}
			if _, err := e.srv.Run("has-session", "-t", "=viewer"); err == nil {
				t.Error("SECURE: the viewer ran a command")
			}
			if in, _ := e.srv.Run("display-message", "-p", "-t", "="+sa+":", "#{pane_in_mode}"); in != "0" {
				t.Errorf("SECURE: the viewer put the pane in a mode: %s", in)
			}
			if got := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_layout}"); got != layout {
				t.Errorf("SECURE: the viewer changed the layout: %s, was %s", got, layout)
			}
			// The owner in copy mode, scrolled back: the viewer neither
			// moves nor ends it (tmux 3.7 and later run copy mode's moves
			// and cancel for a read-only client).
			pane := "=" + sa + ":"
			// The owner types it: from tmux 3.7, send-keys from outside
			// picks the client used last, the viewer, and is refused.
			_, _ = own.Write([]byte("seq 1 100\r"))
			if !tmuxtest.Eventually(5*time.Second, func() bool {
				return e.srv.Must(t, "display-message", "-p", "-t", pane, "#{history_size}") != "0"
			}) {
				t.Fatal("precondition: no history to scroll")
			}
			e.srv.Must(t, "copy-mode", "-t", pane)
			e.srv.Must(t, "send-keys", "-t", pane, "-X", "-N", "3", "scroll-up")
			mode := e.srv.Must(t, "display-message", "-p", "-t", pane, "#{pane_in_mode} #{scroll_position}")
			if mode != "1 3" {
				t.Fatalf("precondition: the owner's copy mode: %q", mode)
			}
			for _, k := range viewerCopyKeys {
				_, _ = v.Write([]byte(k))
				time.Sleep(100 * time.Millisecond)
			}
			time.Sleep(300 * time.Millisecond)
			if got := e.srv.Must(t, "display-message", "-p", "-t", pane, "#{pane_in_mode} #{scroll_position}"); got != mode {
				t.Errorf("SECURE: the viewer moved or ended the owner's copy mode: %q, was %q", got, mode)
			}
			e.srv.Must(t, "send-keys", "-t", pane, "-X", "cancel")
			// A click on another window in the status line: it switches the
			// owner's (proving where it lands) but not the viewer's, whose
			// mouse tmux drops (viewerHarmless).
			e.srv.Must(t, "set-option", "-t", "="+sa+":", "status", "on")
			e.srv.Must(t, "set-option", "-t", "="+sa+":", "mouse", "on")
			e.srv.Must(t, "new-window", "-d", "-t", "="+sa+":1")
			click := func(s *attach.Stream, readonly bool) {
				h := e.srv.Must(t, "list-clients", "-t", "="+sa, "-F", "#{client_readonly} #{client_width} #{client_height}")
				for _, l := range strings.Split(h, "\n") {
					var ro, w, rows int
					if _, err := fmt.Sscanf(l, "%d %d %d", &ro, &w, &rows); err != nil || (ro == 1) != readonly {
						continue
					}
					for x := 1; x <= w && x <= 60; x++ {
						_, _ = fmt.Fprintf(s, "\x1b[<0;%d;%dM\x1b[<0;%d;%dm", x, rows, x, rows)
						time.Sleep(5 * time.Millisecond)
						if !readonly && e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_index}") == "1" {
							return
						}
					}
				}
			}
			click(own, false)
			if got := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_index}"); got != "1" {
				t.Fatalf("precondition: the owner's click on the status line: window %s", got)
			}
			e.srv.Must(t, "select-window", "-t", "="+sa+":0")
			click(v, true)
			time.Sleep(300 * time.Millisecond)
			if got := e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_index}"); got != "0" {
				t.Errorf("SECURE: the viewer's click on the status line switched the window to %s", got)
			}
			if got := sessionOf(t, e.srv, true); len(got) != 1 || got[0] != sa {
				t.Errorf("SECURE: after its clicks the viewer is on %v, not %s", got, sa)
			}
			// prefix d may detach the viewer itself (tmux allows a read-only
			// client that), and nothing else.
			_, _ = v.Write([]byte("\x02d"))
			time.Sleep(500 * time.Millisecond)
			if got := sessionOf(t, e.srv, true); len(got) > 1 || (len(got) == 1 && got[0] != sa) {
				t.Errorf("SECURE: after prefix d the viewer is on %v", got)
			}
			if got := sessionOf(t, e.srv, false); len(got) != 1 || got[0] != sa {
				t.Errorf("SECURE: after the viewer's prefix d the owner's client is on %v", got)
			}
		})
	}
}

// drain reads a stream until it ends.
func drain(s *attach.Stream) (int, error) {
	buf := make([]byte, 4096)
	n := 0
	for {
		k, err := s.Read(buf)
		n += k
		if err != nil {
			return n, err
		}
	}
}

// countingRunner records display-message calls.
type countingRunner struct {
	tmux.Runner
	mu   sync.Mutex
	msgs []string
}

func (r *countingRunner) Run(ctx context.Context, args ...string) (string, error) {
	if len(args) > 0 && args[0] == "display-message" && len(args) > 1 && args[1] == "-c" {
		r.mu.Lock()
		r.msgs = append(r.msgs, args[len(args)-1])
		r.mu.Unlock()
	}
	return r.Runner.Run(ctx, args...)
}

func (r *countingRunner) seen() []string {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]string(nil), r.msgs...)
}

// Presence (ADR-0010 §7.3): who is attached, the owner included, is in the
// snapshot's attached_by, each attach and detach bumps inventory_seq, and a
// guest's join and leave are shown inside the terminal.
func TestPresence(t *testing.T) {
	e := newEnv(t)
	rec := &countingRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	id := e.createTerminal("t")
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "A #(Guest)").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	snap0, _ := e.m.Snapshot()
	own, _ := e.attach(id)
	v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
	if err != nil {
		t.Fatal(err)
	}
	go func() { _, _ = drain(v) }()
	go func() { _, _ = drain(own) }()
	var snap1 = snap0
	if !tmuxtest.Eventually(5*time.Second, func() bool { snap1, _ = e.m.Snapshot(); return len(snap1.AttachedBy) == 2 }) {
		t.Fatalf("attached_by: %+v", snap1.AttachedBy)
	}
	modes := map[string]string{}
	for _, a := range snap1.AttachedBy {
		modes[a.Sub] = a.Mode
	}
	if modes[owner.Subject] != "control" || modes[guest.Subject] != "view" || snap1.Seq <= snap0.Seq {
		t.Fatalf("attached_by %+v, seq %d -> %d", snap1.AttachedBy, snap0.Seq, snap1.Seq)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		for _, m := range rec.seen() {
			if m == `Lem: "A (Guest)" joined (viewing)` {
				return true
			}
		}
		return false
	}) {
		t.Fatalf("join line: %q", rec.seen())
	}
	_ = v.Close()
	var snap2 = snap1
	if !tmuxtest.Eventually(5*time.Second, func() bool { snap2, _ = e.m.Snapshot(); return len(snap2.AttachedBy) == 1 }) {
		t.Fatalf("after the guest left: %+v", snap2.AttachedBy)
	}
	if snap2.Seq <= snap1.Seq {
		t.Fatalf("detach did not bump inventory_seq: %d -> %d", snap1.Seq, snap2.Seq)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool {
		for _, m := range rec.seen() {
			if m == `Lem: "A (Guest)" left` {
				return true
			}
		}
		return false
	}) {
		t.Fatalf("leave line: %q", rec.seen())
	}
	for _, m := range rec.seen() {
		if strings.Contains(m, owner.Subject) {
			t.Fatalf("the owner was announced: %q", m)
		}
	}
	_ = own.Close()
}

// S-06, review finding 1 (#190): a viewer alone (the owner detached)
// never sizes the window.
// tmux ignores an ignore-size client only while an ordinary one is
// attached, so the view attachment opens at the window's own size,
// whatever its SYN asked; its resize is dropped; a second viewer opens at
// the same size.
func TestS06ViewerAloneKeepsWindowSize(t *testing.T) {
	e := newEnv(t)
	a := e.createTerminal("a")
	sa := tmux.SessionName(a)
	winSize := func() string {
		return e.srv.Must(t, "display-message", "-p", "-t", "="+sa+":", "#{window_width}x#{window_height}")
	}
	// The owner sizes the window, then leaves: no ordinary client remains.
	own, _ := e.attach(a)
	go func() { _, _ = drain(own) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
		t.Fatal("the owner never attached")
	}
	own.Resize(97, 31)
	if !tmuxtest.Eventually(5*time.Second, func() bool { return winSize() == "97x31" }) {
		t.Fatalf("the owner's size never applied: %s", winSize())
	}
	_ = own.Close()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 0 }) {
		t.Fatal("the owner never left")
	}
	before := winSize()
	if e.grantShare(shrA, a, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	view := func(cols, rows uint16) *attach.Stream {
		v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(a), protocol.ActTerminalView), trm(a), provider.AttachView, cols, rows)
		if err != nil {
			t.Fatal(err)
		}
		t.Cleanup(func() { _ = v.Close() })
		go func() { _, _ = drain(v) }()
		return v
	}
	v := view(200, 60)
	if c, r := v.Size(); c != 97 || r != 31 {
		t.Errorf("SECURE: the view attachment opened at %dx%d, not the window's 97x31", c, r)
	}
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 1 }) {
		t.Fatal("the viewer never attached")
	}
	time.Sleep(500 * time.Millisecond)
	if got := winSize(); got != before {
		t.Errorf("SECURE: a viewer alone resized the window to %s, was %s", got, before)
	}
	v.Resize(30, 10)
	time.Sleep(500 * time.Millisecond)
	if got := winSize(); got != before {
		t.Errorf("SECURE: a viewer's resize changed the window to %s, was %s", got, before)
	}
	view(40, 12)
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, sa) == 2 }) {
		t.Fatal("the second viewer never attached")
	}
	time.Sleep(500 * time.Millisecond)
	if got := winSize(); got != before {
		t.Errorf("SECURE: a second viewer resized the window to %s, was %s", got, before)
	}
}

// listKeysRunner counts list-keys calls (the view attachment's tmux work).
type listKeysRunner struct {
	tmux.Runner
	n atomic.Int32
}

func (r *listKeysRunner) Run(ctx context.Context, args ...string) (string, error) {
	if len(args) > 0 && args[0] == "list-keys" {
		r.n.Add(1)
	}
	return r.Runner.Run(ctx, args...)
}

// Review finding 2 (#190) and its second review: guests cannot lock the
// owner out of the attachment cap. One guest, however many connections,
// holds at most MaxGuestStreams attachments of a terminal; all guests
// together at most MaxAttachments less OwnerReserve; the owner can still
// attach. A refused SYN runs no tmux work (no list-keys).
func TestGuestsCannotLockOutOwner(t *testing.T) {
	e := newEnv(t)
	rec := &listKeysRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	e.m.hooks.noViewGuard = true // its list-keys would be counted too
	id := e.createTerminal("t")
	people := []string{shrA, shrB, "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SC", "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SD"}
	person := func(i int) protocol.Principal {
		p := guest
		p.Subject = fmt.Sprintf("u_guest%d", i)
		return p
	}
	for i, shr := range people {
		if e.grantShare(shr, id, person(i).Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
			t.Fatal("share.grant")
		}
	}
	// open opens a view attachment for person i on a new connection.
	open := func(i int) (*attach.Stream, error) {
		s, err := e.m.openTerminal(context.Background(), e.guestLease(person(i), people[i], trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
		if err == nil {
			t.Cleanup(func() { _ = s.Close() })
			go func() { _, _ = drain(s) }()
		}
		return s, err
	}
	refused := func(i int, what string) {
		t.Helper()
		before := rec.n.Load()
		if _, err := open(i); resource.CodeOf(err) != resource.ErrUnavailable {
			t.Fatalf("SECURE: %s: %v", what, err)
		}
		if n := rec.n.Load(); n != before {
			t.Errorf("a refused SYN ran tmux's list-keys (%d times)", n-before)
		}
	}
	var first *attach.Stream
	for c := range MaxGuestStreams {
		s, err := open(0)
		if err != nil {
			t.Fatalf("guest 0, connection %d: %v", c, err)
		}
		if first == nil {
			first = s
		}
	}
	refused(0, "one guest's third attachment, on a third connection")
	guests := MaxGuestStreams
	for i := 1; guests < e.m.cfg.MaxAttachments-OwnerReserve; i++ {
		for range MaxGuestStreams {
			if _, err := open(i); err != nil {
				t.Fatalf("guest %d: %v", i, err)
			}
			guests++
		}
	}
	refused(len(people)-1, "guests took more than MaxAttachments - OwnerReserve")
	for range OwnerReserve {
		s, _ := e.attach(id) // fails the test if refused
		t.Cleanup(func() { _ = s.Close() })
		go func() { _, _ = drain(s) }()
	}
	// A closed attachment gives its person the slot back.
	_ = first.Close()
	_, _ = drain(first)
	if !tmuxtest.Eventually(5*time.Second, func() bool { return !e.m.capped(id, presence{sub: person(0).Subject, guest: true}) }) {
		t.Fatal("the closed attachment was not released")
	}
	if _, err := open(0); err != nil {
		t.Fatalf("guest 0 after a release: %v", err)
	}
}

// Review finding 2 (#190): join and leave lines are coalesced, at most one
// per terminal every announceGap, so a guest who opens and closes streams
// in a loop cannot flood the owner's screen.
func TestJoinLinesCoalesced(t *testing.T) {
	e := newEnv(t)
	rec := &countingRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	id := e.createTerminal("t")
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "Mallory").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	own, _ := e.attach(id)
	defer own.Close()
	go func() { _, _ = drain(own) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, tmux.SessionName(id)) == 1 }) {
		t.Fatal("the owner never attached")
	}
	start := time.Now()
	for range 20 {
		v, err := e.m.openTerminal(context.Background(), e.guestLease(guest, shrA, trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		_ = v.Close()
		_, _ = drain(v)
	}
	time.Sleep(announceGap + time.Second)
	elapsed := time.Since(start)
	msgs := rec.seen()
	if limit := int(elapsed/announceGap) + 2; len(msgs) > limit {
		t.Fatalf("SECURE: %d join lines in %v (at most %d): %q", len(msgs), elapsed, limit, msgs)
	}
	// Coalesced: a line carries each event once, as it last happened, so
	// the last line ends with her leaving (#193's harness: "…, N more"
	// hid a departure).
	if len(msgs) == 0 || !strings.HasSuffix(msgs[len(msgs)-1], `"Mallory" left`) {
		t.Fatalf("the last line does not end with her leaving: %q", msgs)
	}
}

// Every departure is shown, named or counted, however many events a line
// carries (#193's harness: in the caps step the owner's terminal showed
// three joins and "4 more", and never that bob left). Four guests join
// and all leave, within one or two lines' gaps: the lines show four
// departures, each once.
func TestJoinLinesShowEveryDeparture(t *testing.T) {
	e, rec, id := lineEnv(t)
	names := []string{"Ann", "Ben", "Cat", "Dan"}
	shares := []string{shrA, shrB, "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SC", "shr_01JDX5Q0Z8K3M4N5P6R7S8T9SD"}
	var views []*attach.Stream
	for i, name := range names {
		p := guest
		p.Subject = fmt.Sprintf("u_guest%d", i)
		if e.grantShare(shares[i], id, p.Subject, protocol.RoleTerminalViewer, time.Hour, name).State != resource.OpSucceeded {
			t.Fatal("share.grant")
		}
		v, err := e.m.openTerminal(context.Background(), e.guestLease(p, shares[i], trm(id), protocol.ActTerminalView), trm(id), provider.AttachView, 80, 24)
		if err != nil {
			t.Fatal(err)
		}
		views = append(views, v)
	}
	for _, v := range views {
		_ = v.Close()
		_, _ = drain(v)
	}
	time.Sleep(2*announceGap + time.Second)
	named, counted := map[string]int{}, 0
	for _, l := range rec.seen() {
		for _, m := range regexp.MustCompile(`"(\w+)" left`).FindAllStringSubmatch(l, -1) {
			named[m[1]]++
		}
		if m := regexp.MustCompile(`(\d+) more left`).FindStringSubmatch(l); m != nil {
			n, _ := strconv.Atoi(m[1])
			counted += n
		}
	}
	total := counted
	for name, n := range named {
		if n != 1 {
			t.Errorf("%s left %d times", name, n)
		}
		total += n
	}
	if total != len(names) {
		t.Fatalf("SECURE: %d departures shown, want %d: %q", total, len(names), rec.seen())
	}
}

// The line's shape: every can-type join first (a hidden one is the
// dangerous direction: verification of #198); then departures, at most
// maxNamedDepartures named (review of #198, L1); notices; viewers while
// there is room; then the counts, departures first. Nothing is dropped.
func TestNoteLine(t *testing.T) {
	l := func(s string) noteItem { return noteItem{noteLeft, s + " left"} }
	ty := func(s string) noteItem { return noteItem{noteTyping, s + " joined (can type)"} }
	v := func(s string) noteItem { return noteItem{noteOther, s + " joined (viewing)"} }
	paused := noteItem{noteNotice, copyPausedText}
	for _, tc := range []struct {
		items []noteItem
		want  string
	}{
		{nil, ""},
		{[]noteItem{v("A"), v("B")}, "A joined (viewing), B joined (viewing)"},
		{[]noteItem{v("A"), v("B"), v("C"), v("D"), v("E")}, "A joined (viewing), B joined (viewing), C joined (viewing), 2 more viewing"},
		{[]noteItem{v("B"), v("C"), v("D"), l("A")}, "A left, B joined (viewing), C joined (viewing), 1 more viewing"},
		{[]noteItem{l("A"), ty("T")}, "T joined (can type), A left"},
		{[]noteItem{v("V"), ty("T")}, "T joined (can type), V joined (viewing)"},
		{[]noteItem{ty("T"), paused, v("V")}, "T joined (can type), " + copyPausedText + ", V joined (viewing)"},
		{[]noteItem{v("V"), ty("T"), paused, v("W")}, "T joined (can type), " + copyPausedText + ", V joined (viewing), 1 more viewing"},
		// Many departures: two named, the rest counted, and a can-type
		// join still shown (the line is cut at the client's width).
		{[]noteItem{v("V"), l("A"), l("B"), ty("T"), l("C"), l("D"), l("E"), v("W")},
			"T joined (can type), A left, B left, 3 more left, 2 more viewing"},
		// Every can-type join is named, past the line's room.
		{[]noteItem{ty("T1"), ty("T2"), ty("T3"), l("A"), ty("T4")},
			"T1 joined (can type), T2 joined (can type), T3 joined (can type), T4 joined (can type), A left"},
	} {
		if got := noteLine(tc.items); got != tc.want {
			t.Errorf("noteLine(%v) =\n %q, want\n %q", tc.items, got, tc.want)
		}
	}
}

// Verification of #198: two grantees with 40-character names leave in
// the window in which a third joins to type. tmux cuts the line at the
// client's width, and on an 80-column client the departures took ~107
// columns and pushed the can-type join off it. It is within the first 80
// columns.
func TestNoteLineCanTypeWithin80Columns(t *testing.T) {
	long := func(c string) string { return shownName(strings.Repeat(c, maxAnnounceName)) }
	var items []noteItem
	items = append(items, personItems(long("A"), viewing, gone, false)...)
	items = append(items, personItems(long("B"), viewing, gone, false)...)
	items = append(items, personItems(`"Carol"`, gone, typing, true)...)
	line := "Lem: " + noteLine(items)
	shown := string([]rune(line)[:min(80, len([]rune(line)))])
	if !strings.Contains(shown, `"Carol" joined (can type)`) {
		t.Fatalf("SECURE: the can-type join is past column 80 of %q", line)
	}
}

// What a line says of one guest, by what the owner was last told (prev),
// what they can do now (cur), and whether they attached a can-type
// attachment since (review of #198, M1).
func TestPersonItems(t *testing.T) {
	const (
		joinedV = `"Bob" joined (viewing)`
		joinedT = `"Bob" joined (can type)`
		nowV    = `"Bob" now viewing`
		left    = `"Bob" left`
		leftT   = `"Bob" left (could type)`
	)
	for _, tc := range []struct {
		prev, cur level
		sawType   bool
		want      string
	}{
		{gone, gone, false, left}, // came and went between two lines
		{gone, gone, true, leftT}, // ... and could type meanwhile
		{viewing, gone, false, left},
		{viewing, gone, true, leftT},
		{typing, gone, false, left},
		{typing, gone, true, left},
		{gone, viewing, false, joinedV},
		{gone, viewing, true, joinedT + ", " + nowV}, // could type for a moment
		{gone, typing, true, joinedT},
		{viewing, viewing, false, ""},
		{viewing, viewing, true, joinedT + ", " + nowV},
		{viewing, typing, true, joinedT}, // a viewer who can now type
		{typing, viewing, false, nowV},
		{typing, viewing, true, nowV},
		{typing, typing, false, ""},
		{typing, typing, true, ""},
	} {
		var texts []string
		for _, it := range personItems(`"Bob"`, tc.prev, tc.cur, tc.sawType) {
			texts = append(texts, it.text)
		}
		if got := strings.Join(texts, ", "); got != tc.want {
			t.Errorf("%d -> %d (saw type %v): %q, want %q", tc.prev, tc.cur, tc.sawType, got, tc.want)
		}
	}
}

// One guest with two attachments (MaxGuestStreams), opened and closed in
// every order, of every pair of modes (review of #198, M1). With a line
// after each step, each line says exactly what changed for him; with all
// the steps so far within one line, it says where he ends up, never that
// he left while an attachment is open, and that he could type if he did.
// Lines are taken by the test (holdNotes); the copy-pause notice is left
// out.
func TestJoinLinesOneGuestEveryOrder(t *testing.T) {
	e := newEnv(t)
	e.m.hooks.holdNotes = true
	id := e.createTerminal("t")
	line := func() string {
		var keep []string
		for _, p := range strings.Split(e.m.takeNoteLine(id), ", ") {
			if p != copyPausedText && p != "" {
				keep = append(keep, p)
			}
		}
		return strings.Join(keep, ", ")
	}
	type step struct {
		at   int // attachment 0 or 1
		open bool
	}
	orders := [][]step{
		{{0, true}, {1, true}, {0, false}, {1, false}},
		{{0, true}, {1, true}, {1, false}, {0, false}},
		{{1, true}, {0, true}, {0, false}, {1, false}},
		{{1, true}, {0, true}, {1, false}, {0, false}},
		{{0, true}, {0, false}, {1, true}, {1, false}},
		{{1, true}, {1, false}, {0, true}, {0, false}},
	}
	c, v := provider.AttachControl, provider.AttachView
	pairs := [][2]provider.AttachMode{{c, v}, {v, c}, {v, v}, {c, c}}
	n := 0
	// run applies order[:k] for a new guest, taking a line after each step
	// (each) or once at the end, and checks each line.
	run := func(modes [2]provider.AttachMode, order []step, k int, each bool) {
		n++
		sub := fmt.Sprintf("u_bob%d", n)
		where := fmt.Sprintf("%v %v[:%d] each=%v", modes, order, k, each)
		var rel [2]func()
		shown, sawType := gone, false
		lvl := func() level {
			l := gone
			for i, r := range rel {
				switch {
				case r == nil:
				case modes[i] == c:
					return typing
				default:
					l = viewing
				}
			}
			return l
		}
		check := func(got string) {
			t.Helper()
			cur := lvl()
			var want string
			switch {
			case cur == gone && sawType && shown != typing:
				want = `"Bob" left (could type)`
			case cur == gone:
				want = `"Bob" left`
			case cur == typing && shown != typing:
				want = `"Bob" joined (can type)`
			case cur == viewing && shown == typing:
				want = `"Bob" now viewing`
			case cur == viewing && sawType:
				want = `"Bob" joined (can type), "Bob" now viewing`
			case cur == viewing && shown == gone:
				want = `"Bob" joined (viewing)`
			}
			if got != want {
				t.Errorf("%s: line %q, want %q", where, got, want)
			}
			if cur != gone && strings.Contains(got, "left") {
				t.Errorf("SECURE: %s: shown leaving while attached: %q", where, got)
			}
			shown, sawType = cur, false
		}
		for _, s := range order[:k] {
			if s.open {
				rel[s.at] = e.hold(id, guestAt(sub, "Bob", modes[s.at]))
				sawType = sawType || modes[s.at] == c
			} else {
				rel[s.at]()
				rel[s.at] = nil
			}
			if each {
				check(line())
			}
		}
		if !each {
			check(line())
		}
		for i, r := range rel {
			if r != nil {
				r()
				rel[i] = nil
			}
		}
		if got := line(); lvl() == gone && shown != gone && got != `"Bob" left` {
			t.Errorf("%s: after: %q", where, got)
		}
		_ = line()
	}
	for _, modes := range pairs {
		for _, order := range orders {
			run(modes, order, len(order), true)
			for k := 1; k <= len(order); k++ {
				run(modes, order, k, false)
			}
		}
	}
}

// lineEnv is a terminal with its owner attached, whose join lines
// countingRunner records.
func lineEnv(t *testing.T) (*env, *countingRunner, string) {
	t.Helper()
	e := newEnv(t)
	rec := &countingRunner{Runner: e.runner}
	e.runner = rec
	e.restart()
	id := e.createTerminal("t")
	own, _ := e.attach(id)
	t.Cleanup(func() { _ = own.Close() })
	go func() { _, _ = drain(own) }()
	if !tmuxtest.Eventually(5*time.Second, func() bool { return e.srv.Clients(t, tmux.SessionName(id)) == 1 }) {
		t.Fatal("the owner never attached")
	}
	return e, rec, id
}

// guestAt is a guest's attachment as acquire counts it: sub, the display
// name their share carries, control or view.
func guestAt(sub, display string, mode provider.AttachMode) presence {
	role := protocol.RoleTerminalViewer
	if mode == provider.AttachControl {
		role = protocol.RoleTerminalTypist
	}
	return presence{sub: sub, mode: string(mode), guest: true, role: role, display: display}
}

// hold acquires an attachment for who, as openTerminal would, and returns
// its release (once; the test's end releases it otherwise).
func (e *env) hold(id string, who presence) func() {
	e.t.Helper()
	release, msg := e.m.acquire(id, who)()
	if release == nil {
		e.t.Fatalf("acquire %+v: %s", who, msg)
	}
	once := sync.OnceFunc(release)
	e.t.Cleanup(once)
	return once
}

// nextLine waits for line n (from 0) and returns it.
func nextLine(t *testing.T, rec *countingRunner, n int) string {
	t.Helper()
	if !tmuxtest.Eventually(2*announceGap+time.Second, func() bool { return len(rec.seen()) > n }) {
		t.Fatalf("no line %d: %q", n, rec.seen())
	}
	return rec.seen()[n]
}

// Review of #198, M1 (a): the lines are per person. A typist who also
// opens and closes a view attachment still can type, and is never shown
// leaving: the line said `"Bob" left` while his can-type attachment was
// live (events were merged by name, one per attachment).
func TestJoinLinesTypistWithAView(t *testing.T) {
	e, rec, id := lineEnv(t)
	typing := e.hold(id, guestAt("u_bob", "Bob", provider.AttachControl))
	if l := nextLine(t, rec, 0); !strings.Contains(l, `"Bob" joined (can type)`) {
		t.Fatalf("first line %q", l)
	}
	// Within the next line's gap: a view attachment opens and closes.
	e.hold(id, guestAt("u_bob", "Bob", provider.AttachView))()
	time.Sleep(announceGap + time.Second)
	for _, l := range rec.seen() {
		if strings.Contains(l, `"Bob" left`) {
			t.Fatalf("SECURE: the owner was told Bob left while he can type: %q", rec.seen())
		}
	}
	typing()
	if !tmuxtest.Eventually(2*announceGap, func() bool {
		s := rec.seen()
		return strings.HasSuffix(s[len(s)-1], `"Bob" left`)
	}) {
		t.Fatalf("his leaving was never shown: %q", rec.seen())
	}
}

// Review of #198, M1 (b): two people who show the same name are two
// entries. One leaves as the other joins, within one line: both are
// shown (a join erased the other's departure). Unnamed guests all show
// as Someone.
func TestJoinLinesSameNameTwoPeople(t *testing.T) {
	for _, tc := range []struct{ display, shown string }{{"Bob", `"Bob"`}, {"", "Someone"}} {
		t.Run(tc.shown, func(t *testing.T) {
			e, rec, id := lineEnv(t)
			first := e.hold(id, guestAt("u_a", tc.display, provider.AttachView))
			if l := nextLine(t, rec, 0); l != "Lem: "+tc.shown+" joined (viewing)" {
				t.Fatalf("first line %q", l)
			}
			first()
			e.hold(id, guestAt("u_b", tc.display, provider.AttachView))
			l := nextLine(t, rec, 1)
			if !strings.Contains(l, tc.shown+" left") || !strings.Contains(l, tc.shown+" joined (viewing)") {
				t.Fatalf("SECURE: one person's join hid another's departure: %q", l)
			}
		})
	}
}

// Review finding 4 (#190): tombstones and shares past their not_after are
// pruned on the next write, and the engine writes once one is due, so
// state.json returns to schema 1 when nothing is held; the tombstones are
// bounded whatever policy.revoke sends.
func TestTombstonesPrunedAndBounded(t *testing.T) {
	e := newEnv(t)
	id := e.createTerminal("t")
	if e.grantShare(shrA, id, guest.Subject, protocol.RoleTerminalViewer, time.Hour, "").State != resource.OpSucceeded {
		t.Fatal("share.grant")
	}
	if err := e.m.RevokeShares([]string{shrA}, e.now()); err != nil {
		t.Fatal(err)
	}
	if s := stateSchema(t, e.dir); s != "2" {
		t.Fatalf("schema with a tombstone: %s", s)
	}
	e.setNow(e.now().Add(protocol.ShareTombstoneRetention + time.Second))
	e.m.pruneExpiredShares()
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("SECURE: schema after the tombstone expired: %s", s)
	}
	// Any other write prunes too.
	if err := e.m.RevokeShares([]string{shrB}, e.now()); err != nil {
		t.Fatal(err)
	}
	e.setNow(e.now().Add(protocol.ShareTombstoneRetention + time.Second))
	if err := e.m.cfg.Store.Update(func(*state.State) error { return nil }); err != nil {
		t.Fatal(err)
	}
	if s := stateSchema(t, e.dir); s != "1" {
		t.Fatalf("SECURE: schema after a write past the tombstone: %s", s)
	}
	// A flood of revocations keeps at most MaxShareTombstones.
	var ids []string
	for i := range state.MaxShareTombstones + 100 {
		ids = append(ids, fmt.Sprintf("shr_01JDX5Q0Z8K3M4N5P6R7S%05d", i))
	}
	for i := 0; i < len(ids); i += 1000 {
		if err := e.m.RevokeShares(ids[i:min(i+1000, len(ids))], e.now()); err != nil {
			t.Fatal(err)
		}
		e.setNow(e.now().Add(time.Millisecond))
	}
	if n := len(e.m.cfg.Store.Snapshot().ShareTombstones); n > state.MaxShareTombstones {
		t.Fatalf("SECURE: %d tombstones kept", n)
	}
	// The newest are kept: the last revoked ID is still tombstoned.
	if !e.m.cfg.Store.Snapshot().Tombstoned(ids[len(ids)-1]) {
		t.Fatal("the newest tombstone was dropped")
	}
}
