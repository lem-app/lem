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

package protocol

import (
	"bytes"
	"encoding/json"
	"errors"
	"io"
	"regexp"
	"strconv"
	"unicode/utf8"
)

// encoding/json alone is too lenient for a security token: it keeps the last duplicate member, matches
// fields case-insensitively, replaces invalid UTF-8 and decodes a string into json.Number.
// Member names collide after unescaping and ASCII case folding.

var errStrictJSON = errors.New("protocol: JSON rejected by strict parser")

const maxJSONDepth = 4

func ParseStrictObject(b []byte) (map[string]json.RawMessage, error) { return strictObject(b) }

func strictObject(b []byte) (map[string]json.RawMessage, error) {
	if !utf8.Valid(b) {
		return nil, errStrictJSON
	}
	if err := checkNoDuplicates(b); err != nil {
		return nil, err
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(b, &m); err != nil || m == nil {
		return nil, errStrictJSON
	}
	return m, nil
}

type frame struct {
	object bool
	keys   map[string]bool
	expect bool
}

func checkNoDuplicates(b []byte) error {
	dec := json.NewDecoder(bytes.NewReader(b))
	dec.UseNumber()
	var stack []*frame
	first := true
	for {
		tok, err := dec.Token()
		if err == io.EOF {
			break
		}
		if err != nil {
			return errStrictJSON
		}
		if first {
			if d, ok := tok.(json.Delim); !ok || d != '{' {
				return errStrictJSON
			}
		} else if len(stack) == 0 {
			return errStrictJSON
		}
		first = false

		var top *frame
		if len(stack) > 0 {
			top = stack[len(stack)-1]
		}
		if top != nil && top.object && top.expect {
			if d, ok := tok.(json.Delim); ok && d == '}' {
				stack = stack[:len(stack)-1]
				markValueDone(stack)
				continue
			}
			k, ok := tok.(string)
			folded := asciiFold(k)
			if !ok || top.keys[folded] {
				return errStrictJSON
			}
			top.keys[folded] = true
			top.expect = false
			continue
		}
		switch d := tok.(type) {
		case json.Delim:
			switch d {
			case '{', '[':
				if len(stack) >= maxJSONDepth {
					return errStrictJSON
				}
				stack = append(stack, &frame{object: d == '{', keys: map[string]bool{}, expect: d == '{'})
			case '}', ']':
				stack = stack[:len(stack)-1]
				markValueDone(stack)
			}
		default:
			markValueDone(stack)
		}
	}
	if first || len(stack) != 0 {
		return errStrictJSON
	}
	return nil
}

func asciiFold(s string) string {
	b := []byte(s)
	for i, c := range b {
		b[i] = asciiLower(c)
	}
	return string(b)
}

func markValueDone(stack []*frame) {
	if len(stack) > 0 && stack[len(stack)-1].object {
		stack[len(stack)-1].expect = true
	}
}

type claimSet struct {
	m    map[string]json.RawMessage
	seen map[string]bool
	err  error
}

func newClaimSet(m map[string]json.RawMessage) *claimSet {
	return &claimSet{m: m, seen: map[string]bool{}}
}

func (c *claimSet) fail(name, reason string) {
	if c.err == nil {
		c.err = fieldErr(name, "%s", reason)
	}
}

func (c *claimSet) raw(name string) (json.RawMessage, bool) {
	c.seen[name] = true
	v, ok := c.m[name]
	if !ok {
		c.fail(name, "missing")
	}
	return v, ok
}

func (c *claimSet) str(name string) string {
	v, ok := c.raw(name)
	if !ok {
		return ""
	}
	if len(v) == 0 || v[0] != '"' {
		c.fail(name, "not a string")
		return ""
	}
	var s string
	if err := json.Unmarshal(v, &s); err != nil {
		c.fail(name, "not a string")
	}
	return s
}

var canonicalInt = regexp.MustCompile(`^(?:0|[1-9][0-9]{0,15})$`)

// So every value round-trips through a JavaScript number.
const maxSafeInt = 1<<53 - 1

func (c *claimSet) uint(name string, lo, hi uint64) uint64 {
	v, ok := c.raw(name)
	if !ok {
		return 0
	}
	if !canonicalInt.Match(v) {
		c.fail(name, "not a canonical integer")
		return 0
	}
	n, err := strconv.ParseUint(string(v), 10, 64)
	if err != nil || n < lo || n > hi {
		c.fail(name, "integer out of range")
		return 0
	}
	return n
}

func (c *claimSet) object(name string) *claimSet {
	v, ok := c.raw(name)
	if !ok {
		return newClaimSet(nil)
	}
	if len(v) == 0 || v[0] != '{' {
		c.fail(name, "not an object")
		return newClaimSet(nil)
	}
	var m map[string]json.RawMessage
	if err := json.Unmarshal(v, &m); err != nil {
		c.fail(name, "not an object")
		return newClaimSet(nil)
	}
	return newClaimSet(m)
}

func (c *claimSet) done() error {
	if c.err != nil {
		return c.err
	}
	for k := range c.m {
		if !c.seen[k] {
			return fieldErr(k, "unknown member")
		}
	}
	return nil
}
