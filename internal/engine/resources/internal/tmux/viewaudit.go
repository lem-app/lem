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

package tmux

import (
	"fmt"
	"regexp"
	"strconv"
	"strings"
)

// viewerAudit is, for every tmux release the view guard has been checked
// against, the commands its source marks CMD_READONLY (cmd-*.c), oldest
// first: the commands tmux runs for a read-only client, so the only ones a
// viewer's key binding can run. The view guard
// refuses a binding that runs any of them, except detach-client alone
// (viewerCommandUnsafe) and the lines of viewerHarmless, and it serves a
// tmux server only if the server's version is in this table
// (viewerAudited): a newer tmux may have marked another command, which the
// guard would not know to refuse.
//
// scripts/tmux-readonly.sh reads the sets from tmux's source; the tmux
// canary (.github/workflows/tmux-canary.yml, TestViewerAuditCanary)
// compares them with this table for every release and for master, and
// fails when tmux releases a version that is not here. To add one: read
// its CMD_READONLY commands, how a read-only client's keys and mouse reach
// a binding (server_client_key_callback, key_bindings_dispatch), and its
// default bindings (list-keys, testdata/list-keys-<v>.txt, which
// TestViewerUnsafeStockBindings checks); then add the line here.
var viewerAudit = []struct {
	version  string
	readOnly []string
}{
	{"3.2", []string{"detach-client", "list-clients", "switch-client"}},
	{"3.2a", []string{"detach-client", "list-clients", "switch-client"}},
	{"3.3", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.3a", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.4", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.5", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.5a", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.6", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.6a", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.6b", []string{"attach-session", "detach-client", "list-clients", "switch-client"}},
	{"3.7", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
	{"3.7a", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
	{"3.7b", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
	{"3.7c", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
	{"3.8", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
	{"3.8a", []string{"attach-session", "copy-mode", "detach-client", "list-clients", "send-keys", "switch-client"}},
}

// tmuxAliases maps each alias of a command in viewerAudit to the command
// (cmd_entry's .alias; list-keys prints the name, a user may type either).
var tmuxAliases = map[string]string{
	"attach":  "attach-session",
	"detach":  "detach-client",
	"lsc":     "list-clients",
	"send":    "send-keys",
	"switchc": "switch-client",
}

// releaseRe is a tmux release's version as #{version} prints it: 3.8,
// 3.7a. A build from master or a next branch prints next-<n>, OpenBSD's
// openbsd-<n>; neither is a release this table can speak for.
var releaseRe = regexp.MustCompile(`^(\d+)\.(\d+)([a-z]?)$`)

// viewerAudited returns the read-only command set of the tmux server whose
// #{version} is v, or, if v is not in viewerAudit, why the view guard
// cannot serve it: a message for the owner's log, naming what to do.
func viewerAudited(v string) (map[string]bool, string) {
	v = strings.TrimSpace(v)
	for _, a := range viewerAudit {
		if a.version == v {
			ro := make(map[string]bool, len(a.readOnly))
			for _, c := range a.readOnly {
				ro[c] = true
			}
			return ro, ""
		}
	}
	newest := viewerAudit[len(viewerAudit)-1].version
	if m := releaseRe.FindStringSubmatch(v); m != nil && releaseLess(newest, v) {
		return nil, fmt.Sprintf("tmux %s is newer than Lem has checked for view-only sharing (newest checked: %s); update Lem", v, newest)
	}
	return nil, fmt.Sprintf("tmux version %q is not one Lem has checked for view-only sharing (releases %s to %s); use one of those, or update Lem",
		v, viewerAudit[0].version, newest)
}

// releaseLess orders two releaseRe versions: 3.7c before 3.8, 3.8 before
// 3.8a.
func releaseLess(a, b string) bool {
	ma, mb := releaseRe.FindStringSubmatch(a), releaseRe.FindStringSubmatch(b)
	if ma == nil || mb == nil {
		return false
	}
	num := func(s string) int { n, _ := strconv.Atoi(s); return n }
	x := [2]int{num(ma[1]), num(ma[2])}
	y := [2]int{num(mb[1]), num(mb[2])}
	if x != y {
		return x[0] < y[0] || x[0] == y[0] && x[1] < y[1]
	}
	return ma[3] < mb[3]
}
