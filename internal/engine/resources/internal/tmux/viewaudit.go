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

// The commands tmux runs for a read-only client, per audited release. An unlisted version is refused:
// a newer tmux may mark another command the guard would not know to refuse. The tmux canary
// (TestViewerAuditCanary) fails when a release is missing here.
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

var tmuxAliases = map[string]string{
	"attach":  "attach-session",
	"detach":  "detach-client",
	"lsc":     "list-clients",
	"send":    "send-keys",
	"switchc": "switch-client",
}

// Builds from master (next-<n>) or OpenBSD (openbsd-<n>) are not releases this table can speak for.
var releaseRe = regexp.MustCompile(`^(\d+)\.(\d+)([a-z]?)$`)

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
