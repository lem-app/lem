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

import "regexp"

// Every query xterm.js might answer by typing, with the program's own text where one carries any;
// the spec holds the answers to the allowed shapes.
const reportsOutput = "\x1b]2;EVIL-TITLE\x07" + // a title, for a title report to echo
	"\x1b[c" + // DA1
	"\x1b[>c" + // DA2
	"\x1b[5n" + // DSR: status
	"\x1b[6n" + // CPR
	"\x1b[?6n" + // DECXCPR
	"\x1b[?2026$p" + // DECRQM: synchronized output
	"\x1b[4$p" + // DECRQM: an ANSI mode
	"\x1bP$qm\x1b\\" + // DECRQSS: SGR
	"\x1bP$qEVIL-RQSS\x1b\\" + // DECRQSS: a setting of the program's own text
	"\x1b]10;?\x07" + // OSC 10: foreground colour
	"\x1b]11;?\x07" + // OSC 11: background colour
	"\x1b]12;?\x07" + // OSC 12: cursor colour
	"\x1b]4;1;?\x07" + // OSC 4: palette colour 1
	"\x1b[14t\x1b[16t\x1b[18t\x1b[19t\x1b[20t\x1b[21t" + // window reports: pixels, cell, chars, screen, icon title, title
	"\x1b[22;0t\x1b[23;0t" + // title stack
	"\x1b]52;c;?\x07" + // OSC 52: read the clipboard
	"\x1b[>q" + // XTVERSION
	"\x1b[>0q" + // XTVERSION, explicit
	"\x1b[?u" + // kitty keyboard: query flags
	"\x1bP+q544e\x1b\\" + // XTGETTCAP: TN
	"\x1b[=c" + // DA3: the unit id
	"\x05" + // ENQ: the answerback
	"\x1b[?996n" + // the colour scheme report
	"\x1bP$qEVIL\x1b\\" +
	"reports done\r\n$ "

var replyRE = regexp.MustCompile(`^\x1b(\[[?>=]?[0-9;]*\$?[a-zA-Z]|P[^\x1b]*\x1b\\|\][^\x07\x1b]*(\x07|\x1b\\))$`)

func isReply(in string) bool {
	if !replyRE.MatchString(in) {
		return false
	}
	switch in[1] {
	case 'P', ']':
		return true
	}
	switch in[len(in)-1] {
	case 'c', 'n', 'R', 'y', 't', 'u', 'q':
		return true
	}
	return false
}
