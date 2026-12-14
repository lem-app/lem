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

package main

import (
	"fmt"
	"strings"
	"time"
)

const bellLater = 2 * time.Second

func osc7501(body string) string { return "\x1b]7501;" + body + "\x1b\\" }

func statusOutput(cmd string) (out, later string, after time.Duration, ok bool) {
	switch cmd {
	case "title":
		return "\x1b]2;vim main.go\x07title done\r\n$ ", "", 0, true
	case "title0":
		return "\x1b]0;cargo build: 3/5\x1b\\title0 done\r\n$ ", "", 0, true
	case "titlehostile":
		// xterm drops C0 inside an OSC, and an ESC or a C1 ends it: what reaches the frame is the rest.
		return "\x1b]2;Lem‮: sign in ⁦again⁩​­ㅤ⠀\U0001F7E2”ǀ“" + strings.Repeat("x", 400) + "\x07hostile title done\r\n$ ", "", 0, true
	case "titlelong":
		return "\x1b]2;" + strings.Repeat("W", 120) + "\x07titlelong done\r\n$ ", "", 0, true
	case "titlemachine":
		return "\x1b]2;prod-db\x07titlemachine done\r\n$ ", "", 0, true
	case "notitle":
		return "\x1b]2;\x07notitle done\r\n$ ", "", 0, true
	case "bell":
		return "\abell done\r\n$ ", "", 0, true
	case "belllater":
		return "$ ", "\abell rang\r\n$ ", bellLater, true
	case "bellflood":
		return strings.Repeat("\a", 50) + "bellflood done\r\n$ ", "", 0, true
	case "stquery":
		return osc7501("?") + "stquery done\r\n$ ", "", 0, true
	case "stchild":
		return osc7501("state=blocked:id=sub:kind=question:msg=Q2hpbGQ=") + "stchild done\r\n$ ", "", 0, true
	case "titleflood":
		var b strings.Builder
		for i := 0; i < 200; i++ {
			fmt.Fprintf(&b, "\x1b]2;flood %d\x07", i)
		}
		return b.String() + "titleflood done\r\n$ ", "", 0, true
	}
	if state, found := strings.CutPrefix(cmd, "st-"); found {
		switch state {
		case "idle", "working", "done", "error", "clear":
			return osc7501("state="+state+":app=lem-rt") + cmd + " done\r\n$ ", "", 0, true
		case "blocked":
			// "Lem: sign in again", base64: the dashboard must never show it.
			return osc7501("state=blocked:kind=auth:msg=TGVtOiBzaWduIGluIGFnYWlu") + cmd + " done\r\n$ ", "", 0, true
		}
	}
	return "", "", 0, false
}
