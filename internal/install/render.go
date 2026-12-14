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

package install

import (
	"fmt"
	"path/filepath"
	"regexp"
	"strings"
)

// Frozen at v0.1.0: any binary must render any release's templates. % is doubled (a systemd specifier),
// and $ too in ExecStart; a path that would need more escaping is refused, as is a placeholder anywhere else.

const (
	phLem  = "@LEM_BIN@"
	phTmux = "@TMUX_BIN@"
)

var (
	tokenRE   = regexp.MustCompile(`@[A-Z0-9_]+@`)
	envNameRE = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_]*$`)
)

var templateNames = []string{unitTmux, unitEngine, tmuxConf}

type renderValues struct {
	LemBin, TmuxBin string
}

func (v renderValues) lookup(token string) (string, bool) {
	switch token {
	case phLem:
		return v.LemBin, true
	case phTmux:
		return v.TmuxBin, true
	}
	return "", false
}

func templateErr(name string, line int, format string, args ...any) error {
	return refuse(ErrTemplate, fmt.Sprintf("units/%s line %d: %s", name, line, fmt.Sprintf(format, args...)),
		"this release's unit templates break the frozen placeholder rules; nothing was changed. Report it, and stay on the installed version")
}

func checkPath(p string) error {
	if !filepath.IsAbs(p) {
		return fmt.Errorf("%q is not an absolute path", p)
	}
	for _, c := range p {
		if c < 0x20 || c == 0x7f || c == '"' || c == '\\' {
			return fmt.Errorf("%q holds a quote, a backslash or a control character", p)
		}
	}
	if tokenRE.MatchString(p) {
		return fmt.Errorf("%q looks like a placeholder", p)
	}
	return nil
}

func render(name string, tmpl []byte, v renderValues) ([]byte, error) {
	for _, p := range []string{v.LemBin, v.TmuxBin} {
		if err := checkPath(p); err != nil {
			return nil, refuse(ErrTemplate, "cannot render the units: "+err.Error(), "install lem and tmux under paths without quotes, backslashes or control characters")
		}
	}
	s := string(tmpl)
	if strings.ContainsAny(s, "\r\x00") {
		return nil, templateErr(name, 0, "a carriage return or NUL byte")
	}
	lines := strings.Split(s, "\n")
	for i, l := range lines {
		if !tokenRE.MatchString(l) {
			continue
		}
		if name == tmuxConf {
			return nil, templateErr(name, i+1, "a placeholder in tmux.conf")
		}
		out, err := renderLine(l, v)
		if err != nil {
			return nil, templateErr(name, i+1, "%v", err)
		}
		lines[i] = out
	}
	return []byte(strings.Join(lines, "\n")), nil
}

func renderLine(l string, v renderValues) (string, error) {
	if val, ok := strings.CutPrefix(l, "ExecStart="); ok {
		if strings.ContainsAny(val, `"'\`) {
			return "", fmt.Errorf("an ExecStart= line with a placeholder must not hold quotes or backslashes")
		}
		words := strings.Split(val, " ")
		for i, w := range words {
			if !tokenRE.MatchString(w) {
				continue
			}
			p, ok := v.lookup(w)
			if !ok {
				return "", fmt.Errorf("%q is not a whole @LEM_BIN@ or @TMUX_BIN@ word", w)
			}
			p = strings.ReplaceAll(strings.ReplaceAll(p, "%", "%%"), "$", "$$")
			words[i] = `"` + p + `"`
		}
		return "ExecStart=" + strings.Join(words, " "), nil
	}
	if val, ok := strings.CutPrefix(l, "Environment="); ok {
		name, ph, ok := strings.Cut(val, "=")
		p, known := v.lookup(ph)
		if !ok || !envNameRE.MatchString(name) || !known {
			return "", fmt.Errorf("a placeholder in Environment= must be a whole NAME=@LEM_BIN@ or NAME=@TMUX_BIN@ assignment")
		}
		return `Environment="` + name + "=" + strings.ReplaceAll(p, "%", "%%") + `"`, nil
	}
	return "", fmt.Errorf("a placeholder outside ExecStart= and Environment=")
}
