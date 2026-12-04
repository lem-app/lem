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
	"bytes"
	"encoding/xml"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
)

// LaunchAgent plist rendering (ADR-0008 §6.2), the plist analogue of the
// systemd rules in render.go, frozen at the first release that lists a
// darwin tarball. The templates are data from the signed tarball; any
// binary renders any release's plists with exactly five placeholders in
// exactly one context:
//
//   - @LEM_BIN@, @TMUX_BIN@, @TMUX_SOCK@, @TMUX_CONF@ or @ENGINE_LOG@ as the
//     entire text content of a <string> element, rendered XML-escaped
//     (&, <, >);
//
// and never in tmux.conf. A value that is not an absolute path, or that
// holds a control character, is refused. Any other @NAME@ token, or a
// placeholder anywhere else (a <key>, a comment, part of a string), refuses
// the template, so nothing is switched.

const (
	phTmuxSock  = "@TMUX_SOCK@"
	phTmuxConf  = "@TMUX_CONF@"
	phEngineLog = "@ENGINE_LOG@"
	stringOpen  = "<string>"
	stringClose = "</string>"
)

// plistValues are the absolute paths the plist placeholders stand for.
type plistValues struct {
	LemBin, TmuxBin, TmuxSock, TmuxConf, EngineLog string
}

func (v plistValues) lookup(token string) (string, bool) {
	switch token {
	case phLem:
		return v.LemBin, true
	case phTmux:
		return v.TmuxBin, true
	case phTmuxSock:
		return v.TmuxSock, true
	case phTmuxConf:
		return v.TmuxConf, true
	case phEngineLog:
		return v.EngineLog, true
	}
	return "", false
}

// checkPlistValue refuses a value a plist <string> path cannot carry.
func checkPlistValue(p string) error {
	if !filepath.IsAbs(p) {
		return fmt.Errorf("%q is not an absolute path", p)
	}
	for _, c := range p {
		if c < 0x20 || c == 0x7f {
			return fmt.Errorf("%q holds a control character", p)
		}
	}
	if tokenRE.MatchString(p) {
		return fmt.Errorf("%q looks like a placeholder", p)
	}
	return nil
}

var xmlEscaper = strings.NewReplacer("&", "&amp;", "<", "&lt;", ">", "&gt;")

// renderPlist substitutes the placeholders of the template name (a plist
// or tmux.conf).
func renderPlist(name string, tmpl []byte, v plistValues) ([]byte, error) {
	for _, p := range []string{v.LemBin, v.TmuxBin, v.TmuxSock, v.TmuxConf, v.EngineLog} {
		if err := checkPlistValue(p); err != nil {
			return nil, refuse(ErrTemplate, "cannot render the LaunchAgents: "+err.Error(), "install lem and tmux under paths without control characters")
		}
	}
	s := string(tmpl)
	if strings.ContainsAny(s, "\r\x00") {
		return nil, templateErr(name, 0, "a carriage return or NUL byte")
	}
	var out strings.Builder
	rest := s
	for {
		loc := tokenRE.FindStringIndex(rest)
		if loc == nil {
			out.WriteString(rest)
			break
		}
		line := strings.Count(s[:len(s)-len(rest)+loc[0]], "\n") + 1
		if name == tmuxConf {
			return nil, templateErr(name, line, "a placeholder in tmux.conf")
		}
		tok := rest[loc[0]:loc[1]]
		p, ok := v.lookup(tok)
		if !ok {
			return nil, templateErr(name, line, "%q is not one of @LEM_BIN@, @TMUX_BIN@, @TMUX_SOCK@, @TMUX_CONF@, @ENGINE_LOG@", tok)
		}
		if !strings.HasSuffix(rest[:loc[0]], stringOpen) || !strings.HasPrefix(rest[loc[1]:], stringClose) {
			return nil, templateErr(name, line, "a placeholder must be the whole text of a <string> element")
		}
		out.WriteString(rest[:loc[0]])
		out.WriteString(xmlEscaper.Replace(p))
		rest = rest[loc[1]:]
	}
	return []byte(out.String()), nil
}

// plistDict is the top-level <dict> of a plist as the verifier reads it:
// the keys it checks, as strings or string arrays.
type plistDict struct {
	keys    []string
	strings map[string]string
	arrays  map[string][]string
}

var errPlist = errors.New("not a launchd property list")

// parsePlist decodes the subset of the plist DTD a LaunchAgent uses: one
// <plist> holding one <dict>, whose values are <string>, <array> of
// <string>, <dict>, <integer>, <true/> or <false/>. A duplicate key, text
// outside the elements or anything else is refused.
func parsePlist(b []byte) (*plistDict, error) {
	d := xml.NewDecoder(bytes.NewReader(b))
	d.Strict = true
	next := func() (xml.Token, error) {
		for {
			t, err := d.Token()
			if err != nil {
				return nil, err
			}
			switch t := t.(type) {
			case xml.Comment, xml.ProcInst, xml.Directive:
				continue
			case xml.CharData:
				if len(bytes.TrimSpace(t)) == 0 {
					continue
				}
				return nil, fmt.Errorf("%w: text %q outside an element", errPlist, bytes.TrimSpace(t))
			}
			return xml.CopyToken(t), nil
		}
	}
	expectStart := func(name string) error {
		t, err := next()
		if err != nil {
			return err
		}
		if se, ok := t.(xml.StartElement); !ok || se.Name.Local != name {
			return fmt.Errorf("%w: want <%s>, got %v", errPlist, name, t)
		}
		return nil
	}
	// text reads the character data of an element whose start was read,
	// through its end.
	text := func() (string, error) {
		var s strings.Builder
		for {
			t, err := d.Token()
			if err != nil {
				return "", err
			}
			switch t := t.(type) {
			case xml.CharData:
				s.Write(t)
			case xml.EndElement:
				return s.String(), nil
			default:
				return "", fmt.Errorf("%w: markup inside a value", errPlist)
			}
		}
	}
	var skipValue func(se xml.StartElement) error
	skipValue = func(se xml.StartElement) error {
		switch se.Name.Local {
		case "string", "integer", "key":
			_, err := text()
			return err
		case "true", "false":
			t, err := next()
			if _, ok := t.(xml.EndElement); err != nil || !ok {
				return fmt.Errorf("%w: <%s/> holds something", errPlist, se.Name.Local)
			}
			return nil
		case "array", "dict":
			for {
				t, err := next()
				if err != nil {
					return err
				}
				switch t := t.(type) {
				case xml.EndElement:
					return nil
				case xml.StartElement:
					if err := skipValue(t); err != nil {
						return err
					}
				}
			}
		}
		return fmt.Errorf("%w: element <%s>", errPlist, se.Name.Local)
	}
	if err := expectStart("plist"); err != nil {
		return nil, err
	}
	if err := expectStart("dict"); err != nil {
		return nil, err
	}
	p := &plistDict{strings: map[string]string{}, arrays: map[string][]string{}}
	seen := map[string]bool{}
	for {
		t, err := next()
		if err != nil {
			return nil, err
		}
		if _, ok := t.(xml.EndElement); ok {
			break
		}
		se, ok := t.(xml.StartElement)
		if !ok || se.Name.Local != "key" {
			return nil, fmt.Errorf("%w: want <key> in the top-level dict", errPlist)
		}
		k, err := text()
		if err != nil {
			return nil, err
		}
		if seen[k] {
			return nil, fmt.Errorf("%w: key %q twice", errPlist, k)
		}
		seen[k] = true
		p.keys = append(p.keys, k)
		t, err = next()
		if err != nil {
			return nil, err
		}
		vs, ok := t.(xml.StartElement)
		if !ok {
			return nil, fmt.Errorf("%w: key %q has no value", errPlist, k)
		}
		switch vs.Name.Local {
		case "string":
			if p.strings[k], err = text(); err != nil {
				return nil, err
			}
		case "array":
			var arr []string
			for {
				t, err := next()
				if err != nil {
					return nil, err
				}
				if _, ok := t.(xml.EndElement); ok {
					break
				}
				es, ok := t.(xml.StartElement)
				if !ok || es.Name.Local != "string" {
					return nil, fmt.Errorf("%w: %s holds something other than strings", errPlist, k)
				}
				s, err := text()
				if err != nil {
					return nil, err
				}
				arr = append(arr, s)
			}
			p.arrays[k] = arr
		default:
			if err := skipValue(vs); err != nil {
				return nil, err
			}
		}
	}
	if t, err := next(); err != nil {
		return nil, err
	} else if ee, ok := t.(xml.EndElement); !ok || ee.Name.Local != "plist" {
		return nil, fmt.Errorf("%w: more than one value in <plist>", errPlist)
	}
	if _, err := next(); !errors.Is(err, io.EOF) {
		return nil, fmt.Errorf("%w: something after </plist>", errPlist)
	}
	return p, nil
}

// checkPlist is the Go half of the darwin verify (ADR-0008 §6.2, R-13's
// darwin case), after plutil -lint: the rendered plist decodes, its Label
// is the one its file name says, ProgramArguments[0] is an absolute path
// to an existing executable, and no placeholder is left.
func checkPlist(name string, b []byte) error {
	if tokenRE.Match(b) {
		return fmt.Errorf("%s: a placeholder is left after rendering", name)
	}
	p, err := parsePlist(b)
	if err != nil {
		return fmt.Errorf("%s: %w", name, err)
	}
	if want := strings.TrimSuffix(name, ".plist"); p.strings["Label"] != want {
		return fmt.Errorf("%s: Label is %q, not %q", name, p.strings["Label"], want)
	}
	args := p.arrays["ProgramArguments"]
	if len(args) == 0 {
		return fmt.Errorf("%s: no ProgramArguments", name)
	}
	if !filepath.IsAbs(args[0]) {
		return fmt.Errorf("%s: ProgramArguments[0] %q is not an absolute path", name, args[0])
	}
	fi, err := os.Stat(args[0])
	if err != nil || !fi.Mode().IsRegular() || fi.Mode().Perm()&0o111 == 0 {
		return fmt.Errorf("%s: ProgramArguments[0] %s is not an executable file", name, args[0])
	}
	return nil
}
