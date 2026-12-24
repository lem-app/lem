// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package main

import (
	"regexp"
	"strconv"
	"strings"
)

var (
	runKey     = regexp.MustCompile(`^(\s*(?:- )?)run:\s*(.*)$`)
	blockValue = regexp.MustCompile(`^[|>][-+]?\s*$`)
	stepBegins = regexp.MustCompile(`^\s*- `)
	bashShell  = regexp.MustCompile(`^\s*(?:- )?shell:\s*bash\s*$`)
	quoted     = regexp.MustCompile(`^(?:'((?:[^']|'')*)'|("(?:[^"\\]|\\.)*"))\s*(?:#.*)?$`)
	expression = regexp.MustCompile(`\$\{\{.*?\}\}`)
)

func indent(row string) int {
	return len(row) - len(strings.TrimLeft(row, " "))
}

// unquoted is the text of a YAML string in quotes. Of its escapes in double
// quotes, Go lacks a few that no command needs: such a string is not read.
func unquoted(value string) (string, bool) {
	parts := quoted.FindStringSubmatch(value)
	if parts == nil {
		return "", false
	}
	if parts[2] == "" {
		return strings.ReplaceAll(parts[1], "''", "'"), true
	}
	text, err := strconv.Unquote(parts[2])
	return text, err == nil
}

// checkWorkflow checks each `run:`. GitHub runs one under `bash -e`, and with
// pipefail too where the step says `shell: bash`.
func checkWorkflow(file script, code string) {
	rows := strings.Split(code, "\n")
	for row := 0; row < len(rows); {
		key := runKey.FindStringSubmatch(rows[row])
		if key == nil {
			row++
			continue
		}
		width, body := len(key[1]), key[2]
		begins := row
		for begins > 0 && !stepBegins.MatchString(rows[begins]) {
			begins--
		}
		file.firstLine = uint(row + 1)
		row++
		if blockValue.MatchString(body) {
			first := row
			for row < len(rows) && (strings.TrimSpace(rows[row]) == "" || indent(rows[row]) > width) {
				row++
			}
			body = strings.Join(rows[first:row], "\n") + "\n"
			file.firstLine = uint(first + 1)
		}
		if strings.HasPrefix(body, "'") || strings.HasPrefix(body, `"`) {
			text, ok := unquoted(body)
			if !ok {
				file.report.refuse(file.file, file.firstLine, "cannot be read: this quoted `run:` does not end on its line, or holds an escape this does not know: write it as a block, `run: |`")
				continue
			}
			body = text
		}
		ends := row
		for ends < len(rows) && indent(rows[ends]) == width && !stepBegins.MatchString(rows[ends]) {
			ends++
		}
		step := options{errexit: true}
		for _, sibling := range rows[begins:ends] {
			step.pipefail = step.pipefail || bashShell.MatchString(sibling)
		}
		file.checkWhole(expression.ReplaceAllString(body, "X"), step.with)
	}
}
