// SPDX-License-Identifier: AGPL-3.0-or-later
// Copyright (c) 2025 Lem

package agentsetup

import (
	"bytes"
	"encoding/json"
	"strings"
	"unicode/utf8"
)

// The settings are the user's own text: a member is put in or taken out in place, and every
// other byte stays. All of it works on text that json.Valid took, so the scanning below only
// has to find where things are.

type member struct {
	key               string
	keyAt, valAt, end int
}

type object struct {
	open, close int // of the braces
	members     []member
}

func space(b []byte, i int) int {
	for i < len(b) && strings.IndexByte(" \t\r\n", b[i]) >= 0 {
		i++
	}
	return i
}

func stringEnd(b []byte, i int) int {
	for i++; b[i] != '"'; i++ {
		if b[i] == '\\' {
			i++
		}
	}
	return i + 1
}

func valueEnd(b []byte, i int) int {
	depth := 0
	for i < len(b) {
		switch b[i] {
		case '"':
			i = stringEnd(b, i)
			if depth == 0 {
				return i
			}
			continue
		case '{', '[':
			depth++
		case '}', ']':
			if depth == 0 {
				return i // the end of what holds a bare number, true, false or null
			}
			if depth--; depth == 0 {
				return i + 1
			}
		case ',', ' ', '\t', '\r', '\n':
			if depth == 0 {
				return i
			}
		}
		i++
	}
	return i
}

// parseObject reads the object at b[at]; false when there is none, or a key in it is there twice.
func parseObject(b []byte, at int) (object, bool) {
	o := object{open: space(b, at)}
	if o.open >= len(b) || b[o.open] != '{' {
		return o, false
	}
	seen := map[string]bool{}
	for i := space(b, o.open+1); ; i = space(b, i+1) {
		if b[i] == '}' {
			o.close = i
			return o, true
		}
		m := member{keyAt: i}
		i = stringEnd(b, i)
		if json.Unmarshal(b[m.keyAt:i], &m.key) != nil || seen[m.key] {
			return o, false
		}
		seen[m.key] = true
		m.valAt = space(b, space(b, i)+1)
		m.end = valueEnd(b, m.valAt)
		o.members = append(o.members, m)
		if i = space(b, m.end); b[i] == '}' {
			o.close = i
			return o, true
		}
	}
}

func (o object) find(key string) int {
	for i, m := range o.members {
		if m.key == key {
			return i
		}
	}
	return -1
}

// layout is how the file is written: its line ending and one step of indentation.
type layout struct{ nl, unit string }

func layoutOf(b []byte, top object) layout {
	l := layout{nl: "\n", unit: "  "}
	if len(top.members) == 0 {
		return l
	}
	lead := string(b[top.open+1 : top.members[0].keyAt])
	if strings.Contains(lead, "\r\n") {
		l.nl = "\r\n"
	}
	if i := strings.LastIndexByte(lead, '\n'); i >= 0 && lead[i+1:] != "" {
		l.unit = lead[i+1:]
	}
	return l
}

func encode(v any, prefix, unit, nl string) string {
	var w bytes.Buffer
	enc := json.NewEncoder(&w)
	enc.SetEscapeHTML(false)
	if nl != "" {
		enc.SetIndent(prefix, unit)
	}
	_ = enc.Encode(v)
	return strings.ReplaceAll(strings.TrimSuffix(w.String(), "\n"), "\n", nl)
}

func splice(b []byte, from, to int, with string) []byte {
	return append(append(append(make([]byte, 0, len(b)+len(with)), b[:from]...), with...), b[to:]...)
}

// insert puts key last in o, laid out as o's own last member is; indent is that of the line o
// is closed on, for an empty o, which shows no layout of its own.
func insert(b []byte, o object, key string, v any, l layout, indent string) []byte {
	if len(o.members) == 0 {
		in := indent + l.unit
		return splice(b, o.open+1, o.close,
			l.nl+in+encode(key, "", "", "")+": "+encode(v, in, l.unit, l.nl)+l.nl+indent)
	}
	last := o.members[len(o.members)-1]
	lead := string(b[o.open+1 : last.keyAt])
	if n := len(o.members); n > 1 {
		lead = string(b[o.members[n-2].end:last.keyAt])
		lead = lead[strings.IndexByte(lead, ',')+1:]
	}
	nl, in := "", ""
	if i := strings.LastIndexByte(lead, '\n'); i >= 0 {
		nl, in = l.nl, lead[i+1:]
		lead = nl + in
	} else if lead == "" && len(o.members) == 1 {
		lead = " "
	}
	return splice(b, last.end, last.end, ","+lead+encode(key, "", "", "")+": "+encode(v, in, l.unit, nl))
}

func remove(b []byte, o object, i int) []byte {
	switch {
	case len(o.members) == 1:
		return splice(b, o.open+1, o.close, "")
	case i > 0:
		return splice(b, o.members[i-1].end, o.members[i].end, "")
	}
	return splice(b, o.members[0].keyAt, o.members[1].keyAt, "")
}

// indentAt is the indentation of the line b[at] is on.
func indentAt(b []byte, at int) string {
	from := bytes.LastIndexByte(b[:at], '\n') + 1
	i := from
	for i < at && (b[i] == ' ' || b[i] == '\t') {
		i++
	}
	return string(b[from:i])
}

func validObject(b []byte) (object, bool) {
	if !utf8.Valid(b) || !json.Valid(b) {
		return object{}, false
	}
	return parseObject(b, 0)
}

// lookup is the raw value of outer.key, nil when it is not there; false when the text is not
// an object whose outer, if there, is an object too.
func lookup(b []byte, outer, key string) (raw json.RawMessage, there, ok bool) {
	top, ok := validObject(b)
	if !ok {
		return nil, false, false
	}
	i := top.find(outer)
	if i < 0 {
		return nil, false, true
	}
	in, ok := parseObject(b, top.members[i].valAt)
	if !ok {
		return nil, true, false
	}
	if j := in.find(key); j >= 0 {
		return json.RawMessage(b[in.members[j].valAt:in.members[j].end]), true, true
	}
	return nil, true, true
}

// set gives outer.key the value v; made says outer was not there before.
func set(b []byte, outer, key string, v any) (out []byte, made, ok bool) {
	top, ok := validObject(b)
	if !ok {
		return nil, false, false
	}
	l := layoutOf(b, top)
	i := top.find(outer)
	if i < 0 {
		return insert(b, top, outer, map[string]any{key: v}, l, ""), true, true
	}
	in, ok := parseObject(b, top.members[i].valAt)
	if !ok {
		return nil, false, false
	}
	if j := in.find(key); j >= 0 {
		return splice(b, in.members[j].valAt, in.members[j].end, encode(v, "", "", "")), false, true
	}
	return insert(b, in, key, v, l, indentAt(b, in.open)), false, true
}

// unset takes outer.key out, and with drop also an outer it leaves empty.
func unset(b []byte, outer, key string, drop bool) ([]byte, bool) {
	top, ok := validObject(b)
	if !ok {
		return nil, false
	}
	i := top.find(outer)
	if i < 0 {
		return b, true
	}
	in, ok := parseObject(b, top.members[i].valAt)
	if !ok {
		return nil, false
	}
	j := in.find(key)
	switch {
	case j < 0:
		return b, true
	case drop && len(in.members) == 1:
		return remove(b, top, i), true
	}
	return remove(b, in, j), true
}
