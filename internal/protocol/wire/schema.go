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

package wire

import (
	"bytes"
	_ "embed"
	"encoding/json"
	"fmt"
	"regexp"
	"strconv"
	"unicode/utf8"

	"github.com/lem-app/lem/internal/protocol"
)

// schema.json is the contract: every channel, message and field, with its
// caps. The Go types in messages.go, the JavaScript validator
// (internal/control/web/lem-wire.js), docs/protocol/messages.md and the
// vectors in protocol/vectors/wire/ are all checked against it.
//
//go:embed schema.json
var schemaJSON []byte

// SchemaJSON returns the contract as committed.
func SchemaJSON() []byte { return bytes.Clone(schemaJSON) }

// Spec is one field specification (see the schema's $comment).
type Spec struct {
	Ref      string
	Type     string
	Const    json.RawMessage
	Enum     []json.RawMessage
	Pattern  *regexp.Regexp
	Format   string
	MinLen   int
	MaxLen   int // 0: no cap beyond the message's
	Min, Max *uint64
	Except   []uint64 // integers: values refused although in range
	Fields   []Field
	Optional map[string]bool
	Items    *Spec
	MinItems int
	MaxItems int             // -1: no cap
	Contains json.RawMessage // a scalar the array must hold
	OneOf    []*Spec
	Doc      string
	// Since is the channel version that first defines this member (0: the
	// first). A message of an earlier version that carries it is refused.
	Since int

	pattern string
}

// Field is a named member of an object spec, in schema order.
type Field struct {
	Name string
	Spec *Spec
}

// Message is one message of a channel.
type Message struct {
	Name     string
	Dir      string
	When     string
	ADR      string
	Endpoint string
	MaxBytes int
	Empty    bool
	// Frozen: always version 1, whatever the session negotiates (the
	// control channel's auth.* and hello exchange, sent before the choice).
	Frozen bool
	// Since is the channel version that first defines the message (0: the
	// first): in a message of an earlier version it is refused. An
	// operation document has the version of the session that carries it
	// (ValidateAt).
	Since    int
	Fields   []Field
	Optional map[string]bool
	Variants []Variant // if any, exactly one must match, beside Fields
}

// Variant is one alternative member set of a message.
type Variant struct {
	Fields   []Field
	Optional map[string]bool
}

// Channel is one boundary.
type Channel struct {
	Name          string
	Title         string
	Transport     string
	ADR           string
	MaxBytes      int
	CapNote       string
	Envelope      []Field // members other than the discriminator
	Discriminator string  // "" for HTTP bodies
	Messages      []*Message
	byName        map[string]*Message
}

// Schema is the parsed contract.
type Schema struct {
	Version  int
	MaxDepth int
	Types    []Field
	Channels []*Channel
	types    map[string]*Spec
	channels map[string]*Channel
}

var theSchema = mustParseSchema(schemaJSON)

// Contract returns the parsed contract.
func Contract() *Schema { return theSchema }

// Channel returns a channel by name.
func (s *Schema) Channel(name string) (*Channel, bool) {
	c, ok := s.channels[name]
	return c, ok
}

// Message returns a message by name.
func (c *Channel) Message(name string) (*Message, bool) {
	m, ok := c.byName[name]
	return m, ok
}

// Resolve follows a named type.
func (s *Schema) Resolve(sp *Spec) *Spec {
	for sp.Ref != "" {
		t, ok := s.types[sp.Ref]
		if !ok {
			panic("wire: unknown type " + sp.Ref)
		}
		sp = t
	}
	return sp
}

func mustParseSchema(b []byte) *Schema {
	s, err := parseSchema(b)
	if err != nil {
		panic(err)
	}
	return s
}

func parseSchema(b []byte) (*Schema, error) {
	var top struct {
		Version  int             `json:"version"`
		MaxDepth int             `json:"max_depth"`
		Types    json.RawMessage `json:"types"`
		Channels json.RawMessage `json:"channels"`
	}
	if err := json.Unmarshal(b, &top); err != nil {
		return nil, err
	}
	s := &Schema{Version: top.Version, MaxDepth: top.MaxDepth, types: map[string]*Spec{}, channels: map[string]*Channel{}}
	types, err := orderedMembers(top.Types)
	if err != nil {
		return nil, err
	}
	for _, kv := range types {
		sp, err := parseSpec(kv.raw)
		if err != nil {
			return nil, fmt.Errorf("type %s: %w", kv.key, err)
		}
		s.Types = append(s.Types, Field{Name: kv.key, Spec: sp})
		s.types[kv.key] = sp
	}
	chans, err := orderedMembers(top.Channels)
	if err != nil {
		return nil, err
	}
	for _, kv := range chans {
		c, err := parseChannel(kv.key, kv.raw)
		if err != nil {
			return nil, fmt.Errorf("channel %s: %w", kv.key, err)
		}
		s.Channels = append(s.Channels, c)
		s.channels[kv.key] = c
	}
	return s, s.checkRefs()
}

func (s *Schema) checkRefs() error {
	var walk func(sp *Spec) error
	walk = func(sp *Spec) error {
		if sp == nil {
			return nil
		}
		if sp.Ref != "" {
			if _, ok := s.types[sp.Ref]; !ok {
				return fmt.Errorf("unknown type %q", sp.Ref)
			}
			return nil
		}
		for _, f := range sp.Fields {
			if err := walk(f.Spec); err != nil {
				return err
			}
		}
		for _, o := range sp.OneOf {
			if err := walk(o); err != nil {
				return err
			}
		}
		return walk(sp.Items)
	}
	for _, t := range s.Types {
		if err := walk(t.Spec); err != nil {
			return err
		}
	}
	for _, c := range s.Channels {
		for _, f := range c.Envelope {
			if err := walk(f.Spec); err != nil {
				return err
			}
		}
		for _, m := range c.Messages {
			for _, f := range m.AllFields() {
				if err := walk(f.Spec); err != nil {
					return fmt.Errorf("%s.%s: %w", c.Name, m.Name, err)
				}
			}
		}
	}
	return nil
}

type member struct {
	key string
	raw json.RawMessage
}

// orderedMembers returns an object's members in document order.
func orderedMembers(raw json.RawMessage) ([]member, error) {
	if len(raw) == 0 {
		return nil, nil
	}
	dec := json.NewDecoder(bytes.NewReader(raw))
	if t, err := dec.Token(); err != nil || t != json.Delim('{') {
		return nil, fmt.Errorf("not an object")
	}
	var out []member
	for dec.More() {
		t, err := dec.Token()
		if err != nil {
			return nil, err
		}
		var v json.RawMessage
		if err := dec.Decode(&v); err != nil {
			return nil, err
		}
		out = append(out, member{key: t.(string), raw: v})
	}
	return out, nil
}

func parseFields(raw json.RawMessage) ([]Field, error) {
	ms, err := orderedMembers(raw)
	if err != nil {
		return nil, err
	}
	fields := []Field{}
	for _, kv := range ms {
		sp, err := parseSpec(kv.raw)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", kv.key, err)
		}
		fields = append(fields, Field{Name: kv.key, Spec: sp})
	}
	return fields, nil
}

func parseSpec(raw json.RawMessage) (*Spec, error) {
	if len(raw) > 0 && raw[0] == '"' {
		var ref string
		if err := json.Unmarshal(raw, &ref); err != nil {
			return nil, err
		}
		return &Spec{Ref: ref}, nil
	}
	var j struct {
		Type     string            `json:"type"`
		Const    json.RawMessage   `json:"const"`
		Enum     []json.RawMessage `json:"enum"`
		Pattern  string            `json:"pattern"`
		Format   string            `json:"format"`
		MinLen   int               `json:"min_len"`
		MaxLen   int               `json:"max_len"`
		Min      *uint64           `json:"min"`
		Max      *uint64           `json:"max"`
		Except   []uint64          `json:"except"`
		Fields   json.RawMessage   `json:"fields"`
		Optional []string          `json:"optional"`
		Items    json.RawMessage   `json:"items"`
		MinItems int               `json:"min_items"`
		MaxItems *int              `json:"max_items"`
		Contains json.RawMessage   `json:"contains"`
		OneOf    []json.RawMessage `json:"one_of"`
		Doc      string            `json:"doc"`
		Since    int               `json:"since"`
	}
	if err := json.Unmarshal(raw, &j); err != nil {
		return nil, err
	}
	sp := &Spec{Type: j.Type, Const: j.Const, Enum: j.Enum, Format: j.Format, MinLen: j.MinLen, MaxLen: j.MaxLen,
		Min: j.Min, Max: j.Max, Except: j.Except, MinItems: j.MinItems, MaxItems: -1, Contains: j.Contains, Doc: j.Doc, pattern: j.Pattern,
		Optional: map[string]bool{}, Since: j.Since}
	if j.MaxItems != nil {
		sp.MaxItems = *j.MaxItems
	}
	if j.Pattern != "" {
		re, err := regexp.Compile(j.Pattern)
		if err != nil {
			return nil, err
		}
		sp.Pattern = re
	}
	for _, o := range j.Optional {
		sp.Optional[o] = true
	}
	if j.Fields != nil {
		f, err := parseFields(j.Fields)
		if err != nil {
			return nil, err
		}
		sp.Fields = f
		if sp.Type == "" {
			sp.Type = "object"
		}
	}
	if j.Items != nil {
		it, err := parseSpec(j.Items)
		if err != nil {
			return nil, err
		}
		sp.Items = it
	}
	for _, o := range j.OneOf {
		os, err := parseSpec(o)
		if err != nil {
			return nil, err
		}
		sp.OneOf = append(sp.OneOf, os)
	}
	return sp, nil
}

func parseChannel(name string, raw json.RawMessage) (*Channel, error) {
	var j struct {
		Title     string          `json:"title"`
		Transport string          `json:"transport"`
		ADR       string          `json:"adr"`
		MaxBytes  int             `json:"max_bytes"`
		CapNote   string          `json:"cap_note"`
		Messages  json.RawMessage `json:"messages"`
		Envelope  *struct {
			Members       json.RawMessage `json:"members"`
			Discriminator string          `json:"discriminator"`
		} `json:"envelope"`
	}
	if err := json.Unmarshal(raw, &j); err != nil {
		return nil, err
	}
	c := &Channel{Name: name, Title: j.Title, Transport: j.Transport, ADR: j.ADR, MaxBytes: j.MaxBytes, CapNote: j.CapNote, byName: map[string]*Message{}}
	if j.Envelope != nil {
		c.Discriminator = j.Envelope.Discriminator
		ms, err := orderedMembers(j.Envelope.Members)
		if err != nil {
			return nil, err
		}
		for _, kv := range ms {
			if kv.key == c.Discriminator {
				continue
			}
			sp, err := parseSpec(kv.raw)
			if err != nil {
				return nil, err
			}
			c.Envelope = append(c.Envelope, Field{Name: kv.key, Spec: sp})
		}
	}
	ms, err := orderedMembers(j.Messages)
	if err != nil {
		return nil, err
	}
	for _, kv := range ms {
		var mj struct {
			Dir      string          `json:"dir"`
			When     string          `json:"when"`
			ADR      string          `json:"adr"`
			Endpoint string          `json:"endpoint"`
			MaxBytes int             `json:"max_bytes"`
			Empty    bool            `json:"empty"`
			Frozen   bool            `json:"frozen"`
			Since    int             `json:"since"`
			Fields   json.RawMessage `json:"fields"`
			Optional []string        `json:"optional"`
			Variants []struct {
				Fields   json.RawMessage `json:"fields"`
				Optional []string        `json:"optional"`
			} `json:"variants"`
		}
		if err := json.Unmarshal(kv.raw, &mj); err != nil {
			return nil, err
		}
		f, err := parseFields(mj.Fields)
		if err != nil {
			return nil, fmt.Errorf("%s: %w", kv.key, err)
		}
		m := &Message{Name: kv.key, Dir: mj.Dir, When: mj.When, ADR: mj.ADR, Endpoint: mj.Endpoint,
			MaxBytes: mj.MaxBytes, Empty: mj.Empty, Frozen: mj.Frozen, Since: mj.Since, Fields: f, Optional: map[string]bool{}}
		for _, o := range mj.Optional {
			m.Optional[o] = true
		}
		for _, vj := range mj.Variants {
			vf, err := parseFields(vj.Fields)
			if err != nil {
				return nil, fmt.Errorf("%s variant: %w", kv.key, err)
			}
			v := Variant{Fields: vf, Optional: map[string]bool{}}
			for _, o := range vj.Optional {
				v.Optional[o] = true
			}
			m.Variants = append(m.Variants, v)
		}
		c.Messages = append(c.Messages, m)
		c.byName[m.Name] = m
	}
	return c, nil
}

// ---------------------------------------------------------------------------
// Validation

// Error says where a message broke the contract.
type Error struct {
	Path   string
	Reason string
}

func (e *Error) Error() string { return "wire: " + e.Path + ": " + e.Reason }

func errAt(path, format string, args ...any) error {
	return &Error{Path: path, Reason: fmt.Sprintf(format, args...)}
}

var canonicalUint = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,15})$`)

// validate checks raw against sp. Objects have already passed the strict
// reader (no duplicates under case folding, valid UTF-8, depth cap), so
// decoding them into maps here loses nothing.
func (s *Schema) validate(sp *Spec, raw json.RawMessage, path string, v int) error {
	sp = s.Resolve(sp)
	if len(sp.OneOf) > 0 {
		n := 0
		for _, o := range sp.OneOf {
			// An alternative of a later version than the message's is
			// never matched (since on a one_of alternative).
			if o.Since > v {
				continue
			}
			if s.validate(o, raw, path, v) == nil {
				n++
			}
		}
		if n != 1 {
			return errAt(path, "matches %d of %d alternatives, want exactly 1", n, len(sp.OneOf))
		}
		return nil
	}
	if sp.Const != nil {
		if !sameScalar(raw, sp.Const) {
			return errAt(path, "must be %s", sp.Const)
		}
		return nil
	}
	if len(sp.Enum) > 0 {
		for _, e := range sp.Enum {
			if sameScalar(raw, e) {
				return nil
			}
		}
		return errAt(path, "not one of the allowed values")
	}
	switch sp.Type {
	case "string":
		str, err := decodeString(raw)
		if err != nil {
			return errAt(path, "%v", err)
		}
		return s.checkString(sp, str, path)
	case "integer":
		if !canonicalUint.Match(raw) {
			return errAt(path, "not a canonical non-negative integer")
		}
		n, err := strconv.ParseUint(string(raw), 10, 64)
		if err != nil || (sp.Min != nil && n < *sp.Min) || (sp.Max != nil && n > *sp.Max) {
			return errAt(path, "integer out of range")
		}
		for _, x := range sp.Except {
			if n == x {
				return errAt(path, "integer out of range")
			}
		}
		return nil
	case "boolean":
		if string(raw) != "true" && string(raw) != "false" {
			return errAt(path, "not a boolean")
		}
		return nil
	case "object":
		if len(raw) == 0 || raw[0] != '{' {
			return errAt(path, "not an object")
		}
		var m map[string]json.RawMessage
		if err := json.Unmarshal(raw, &m); err != nil {
			return errAt(path, "not an object")
		}
		return s.checkMembers(sp.Fields, sp.Optional, m, path, v)
	case "array":
		if len(raw) == 0 || raw[0] != '[' {
			return errAt(path, "not an array")
		}
		var a []json.RawMessage
		if err := json.Unmarshal(raw, &a); err != nil {
			return errAt(path, "not an array")
		}
		if len(a) < sp.MinItems || (sp.MaxItems >= 0 && len(a) > sp.MaxItems) {
			return errAt(path, "%d items, allowed %d..%d", len(a), sp.MinItems, sp.MaxItems)
		}
		if sp.Contains != nil {
			found := false
			for _, it := range a {
				found = found || sameScalar(it, sp.Contains)
			}
			if !found {
				return errAt(path, "must contain %s", sp.Contains)
			}
		}
		for i, it := range a {
			if err := s.validate(sp.Items, it, fmt.Sprintf("%s[%d]", path, i), v); err != nil {
				return err
			}
		}
		return nil
	}
	return errAt(path, "schema has no type")
}

// AllFields is the message's own fields and every variant's, each once,
// in schema order.
func (m *Message) AllFields() []Field {
	out := append([]Field(nil), m.Fields...)
	seen := map[string]bool{}
	for _, f := range out {
		seen[f.Name] = true
	}
	for _, v := range m.Variants {
		for _, f := range v.Fields {
			if !seen[f.Name] {
				seen[f.Name] = true
				out = append(out, f)
			}
		}
	}
	return out
}

// checkMessage requires the message's members, with exactly one variant
// when it has variants. base holds the envelope members and the
// discriminator, which every variant shares.
func (s *Schema) checkMessage(base []Field, m *Message, doc map[string]json.RawMessage, path string, v int) error {
	fields := append(append([]Field(nil), base...), m.Fields...)
	if len(m.Variants) == 0 {
		return s.checkMembers(fields, m.Optional, doc, path, v)
	}
	n := 0
	var first error
	for _, vr := range m.Variants {
		opt := map[string]bool{}
		for k := range m.Optional {
			opt[k] = true
		}
		for k := range vr.Optional {
			opt[k] = true
		}
		if err := s.checkMembers(append(append([]Field(nil), fields...), vr.Fields...), opt, doc, path, v); err != nil {
			if first == nil {
				first = err
			}
			continue
		}
		n++
	}
	if n != 1 {
		if n == 0 {
			return errAt(path, "matches no variant (%v)", first)
		}
		return errAt(path, "matches %d variants, want exactly 1", n)
	}
	return nil
}

// checkMembers requires exactly the fields (less absent optional ones). v
// is the message's version: a member defined only from a later one is
// refused (Spec.Since).
func (s *Schema) checkMembers(fields []Field, optional map[string]bool, m map[string]json.RawMessage, path string, v int) error {
	known := make(map[string]bool, len(fields))
	for _, f := range fields {
		known[f.Name] = true
		raw, ok := m[f.Name]
		if !ok {
			if optional[f.Name] {
				continue
			}
			return errAt(path+"."+f.Name, "missing")
		}
		if f.Spec.Since > v {
			return errAt(path+"."+f.Name, "a member of version %d, not %d", f.Spec.Since, v)
		}
		if err := s.validate(f.Spec, raw, path+"."+f.Name, v); err != nil {
			return err
		}
	}
	for k := range m {
		if !known[k] {
			return errAt(path+"."+k, "unknown member")
		}
	}
	return nil
}

// sameScalar compares a JSON string, integer or boolean with a schema
// constant.
func sameScalar(raw, want json.RawMessage) bool {
	if w := string(want); w == "true" || w == "false" {
		return string(raw) == w
	}
	if len(want) > 0 && want[0] == '"' {
		a, err1 := decodeString(raw)
		var b string
		err2 := json.Unmarshal(want, &b)
		return err1 == nil && err2 == nil && a == b
	}
	return canonicalUint.Match(raw) && bytes.Equal(raw, want)
}

// decodeString decodes a JSON string and refuses lone surrogate escapes,
// which encoding/json would turn into U+FFFD where the browser's parser
// refuses them.
func decodeString(raw json.RawMessage) (string, error) {
	if len(raw) < 2 || raw[0] != '"' {
		return "", fmt.Errorf("not a string")
	}
	if err := checkSurrogates(raw); err != nil {
		return "", err
	}
	var s string
	if err := json.Unmarshal(raw, &s); err != nil {
		return "", fmt.Errorf("not a string")
	}
	return s, nil
}

func checkSurrogates(raw []byte) error {
	for i := 0; i+1 < len(raw); i++ {
		if raw[i] != '\\' {
			continue
		}
		if raw[i+1] != 'u' {
			i++ // skip the escaped character
			continue
		}
		u, ok := hex4(raw, i+2)
		if !ok {
			return fmt.Errorf("bad escape")
		}
		switch {
		case u >= 0xD800 && u <= 0xDBFF:
			lo, ok := hex4(raw, i+8)
			if !ok || raw[i+6] != '\\' || raw[i+7] != 'u' || lo < 0xDC00 || lo > 0xDFFF {
				return fmt.Errorf("lone surrogate escape")
			}
			i += 11
		case u >= 0xDC00 && u <= 0xDFFF:
			return fmt.Errorf("lone surrogate escape")
		default:
			i += 5
		}
	}
	return nil
}

func hex4(b []byte, at int) (rune, bool) {
	if at+4 > len(b) {
		return 0, false
	}
	n, err := strconv.ParseUint(string(b[at:at+4]), 16, 16)
	return rune(n), err == nil
}

func (s *Schema) checkString(sp *Spec, str, path string) error {
	if len(str) < sp.MinLen || (sp.MaxLen > 0 && len(str) > sp.MaxLen) {
		return errAt(path, "length %d bytes, allowed %d..%d", len(str), sp.MinLen, sp.MaxLen)
	}
	if sp.Pattern != nil && !sp.Pattern.MatchString(str) {
		return errAt(path, "does not match %s", sp.pattern)
	}
	if sp.Format != "" {
		if err := checkFormat(sp.Format, str); err != nil {
			return errAt(path, "%v", err)
		}
	}
	return nil
}

// ValidLabel reports whether s is a wire label (the schema's label type:
// 1 to 64 bytes of UTF-8 display text, no '#'), for a label that reaches
// the control plane other than in a message, such as an audit record.
func ValidLabel(s string) error {
	if s == "" || len(s) > 64 {
		return fmt.Errorf("label: %d bytes, want 1 to 64", len(s))
	}
	return checkFormat("label", s)
}

// checkFormat implements the formats the patterns cannot express. The
// JavaScript validator implements the same rules.
func checkFormat(format, s string) error {
	switch format {
	case "origin":
		return protocol.ValidateOrigin(s)
	case "base64url":
		if _, err := protocol.DecodeBase64URL(s); err != nil {
			return err
		}
		return nil
	case "text", "label", "path":
		if !utf8.ValidString(s) {
			return fmt.Errorf("not UTF-8")
		}
		for _, r := range s {
			if forbiddenText(r) {
				return fmt.Errorf("control or bidi character U+%04X", r)
			}
			if (format == "label" || format == "path") && r == '#' {
				return fmt.Errorf("'#' not allowed")
			}
			if format == "path" && r == ';' {
				return fmt.Errorf("';' not allowed")
			}
		}
		if format == "path" && s[0] != '/' {
			return fmt.Errorf("not an absolute path")
		}
		return nil
	}
	return fmt.Errorf("unknown format %q", format)
}

// forbiddenText is the display-text rule (catalogue "Display text"): user-
// typed text that breaks it is refused, IdP-sourced text is passed through
// SanitizeText. It refuses C0, DEL, C1, the bidi controls, the line and paragraph
// separators, invisible characters (soft hyphen, zero-width space, joiners
// and the word joiner, invisible operators, the Mongolian vowel separator,
// the BOM, tag characters) and noncharacters. Display text from the CP is
// printed by the engine and shown by the dashboard, and approver names are
// a spoofing surface; none of these belong in it (ADR-0002 R2-2). The cost:
// emoji sequences built with the zero-width joiner or tag characters are
// refused.
func forbiddenText(r rune) bool { return ForbiddenText(r) }

// ForbiddenText reports whether r breaks the display-text rule above; the
// admin dashboard uses it to show a reporter's words with each such
// character replaced (ADR-0012).
func ForbiddenText(r rune) bool {
	switch {
	case r < 0x20, r == 0x7f, r >= 0x80 && r <= 0x9f:
		return true
	case r == 0x061c, r == 0x200e, r == 0x200f, r >= 0x202a && r <= 0x202e, r >= 0x2066 && r <= 0x2069:
		return true
	case r == 0x2028, r == 0x2029:
		return true
	case r == 0x00ad, r == 0x180e, r >= 0x200b && r <= 0x200d, r >= 0x2060 && r <= 0x2064, r == 0xfeff:
		return true
	case r >= 0xe0000 && r <= 0xe007f:
		return true
	case r >= 0xfdd0 && r <= 0xfdef, r&0xfffe == 0xfffe:
		return true
	}
	return false
}

// SanitizeText makes text from an identity provider (an approver's or a
// tenant's name, an email) fit the text format: every refused character is
// dropped, invalid UTF-8 included, and the result is cut at a character
// boundary to at most maxBytes. The CP uses it instead of refusing such a
// name, so that a name with ZWNJ or a ZWJ emoji cannot break enrollment or
// sign-in; text a user types is refused instead (docs/protocol/messages.md,
// "Display text"). It may return "", which the schema then refuses.
func SanitizeText(s string, maxBytes int) string {
	var b []byte
	for _, r := range s {
		if r == utf8.RuneError || forbiddenText(r) {
			continue
		}
		if len(b)+utf8.RuneLen(r) > maxBytes {
			break
		}
		b = utf8.AppendRune(b, r)
	}
	return string(b)
}
