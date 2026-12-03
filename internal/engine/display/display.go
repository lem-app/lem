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

// Package display is the engine's one rule for text that came from the
// control plane, or from a peer through it, before it is printed, logged,
// or stored to be printed later (status.json): enrollment details, error
// texts that may echo member names or close reasons, permit refusal
// details, resource IDs from a SYN. Nothing raw from outside reaches a
// terminal or a log line (ADR-0002 App. B, R2-2).
package display

import (
	"fmt"
	"reflect"
	"strings"

	"github.com/lem-app/lem/internal/protocol/wire"
)

// MaxLine bounds one cleaned string in a log line or an error report.
const MaxLine = 1024

// Sanitize prepares text for a terminal: escape sequences are removed
// whole (CSI, OSC, DCS, APC, PM, and any other ESC-introduced sequence, in
// their 7-bit and 8-bit forms), then every character the wire display-text
// rule refuses is dropped (C0, DEL, C1, bidi controls, separators,
// invisible and tag characters), and the result is cut to maxBytes.
func Sanitize(s string, maxBytes int) string {
	var b strings.Builder
	rs := []rune(s)
	for i := 0; i < len(rs); i++ {
		r := rs[i]
		switch {
		case r == 0x1b && i+1 < len(rs) && rs[i+1] == '[', r == 0x9b:
			// CSI: parameters and intermediates, then one final byte.
			if r == 0x1b {
				i++
			}
			for i+1 < len(rs) && rs[i+1] >= 0x20 && rs[i+1] <= 0x3f {
				i++
			}
			if i+1 < len(rs) && rs[i+1] >= 0x40 && rs[i+1] <= 0x7e {
				i++
			}
		case r == 0x1b && i+1 < len(rs) && (rs[i+1] == ']' || rs[i+1] == 'P' || rs[i+1] == '_' || rs[i+1] == '^'), r == 0x9d, r == 0x90:
			// OSC, DCS, APC, PM: up to BEL or ST (ESC \ or 0x9c).
			if r == 0x1b {
				i++
			}
			for i+1 < len(rs) {
				i++
				if rs[i] == 0x07 || rs[i] == 0x9c {
					break
				}
				if rs[i] == 0x1b && i+1 < len(rs) && rs[i+1] == '\\' {
					i++
					break
				}
			}
		case r == 0x1b:
			// Any other escape: ESC and the character it introduces.
			if i+1 < len(rs) {
				i++
			}
		default:
			b.WriteRune(r)
		}
	}
	return wire.SanitizeText(b.String(), maxBytes)
}

// Line is Sanitize with the log-line bound.
func Line(s string) string { return Sanitize(s, MaxLine) }

// Error is an error's text, sanitised; "" for nil.
func Error(err error) string {
	if err == nil {
		return ""
	}
	return Line(err.Error())
}

// Clean returns err with its text sanitised, keeping it for errors.Is and
// errors.As.
func Clean(err error) error {
	if err == nil {
		return nil
	}
	return &cleaned{err: err, text: Line(err.Error())}
}

type cleaned struct {
	err  error
	text string
}

func (c *cleaned) Error() string { return c.text }
func (c *cleaned) Unwrap() error { return c.err }

// Sprintf is fmt.Sprintf with Args applied, except that an argument
// formatted with %T keeps its type: the verb becomes %s and the argument
// its type's name, which is the program's own text (Args alone would turn
// it into a string first, and every %T into "string"). Explicit argument
// indexes (%[1]d) are left to Args as they are.
func Sprintf(format string, args ...any) string {
	types := map[int]bool{}
	var out strings.Builder
	n := 0
	for i := 0; i < len(format); i++ {
		c := format[i]
		out.WriteByte(c)
		if c != '%' {
			continue
		}
		j := i + 1
		for j < len(format) && strings.IndexByte("+-# 0123456789.*", format[j]) >= 0 {
			j++
		}
		if j >= len(format) {
			break
		}
		if format[j] == '[' {
			return fmt.Sprintf(format, Args(args)...)
		}
		out.WriteString(format[i+1 : j])
		n += strings.Count(format[i+1:j], "*") // a * width or precision takes an argument
		switch format[j] {
		case '%':
			out.WriteByte('%')
		case 'T':
			types[n] = true
			out.WriteByte('s')
			n++
		default:
			out.WriteByte(format[j])
			n++
		}
		i = j
	}
	clean := Args(args)
	for k := range types {
		if k < len(args) {
			clean[k] = fmt.Sprintf("%T", args[k])
		}
	}
	return fmt.Sprintf(out.String(), clean...)
}

// Args sanitises every log argument that is not a number or a boolean:
// errors through Error, everything else as the text fmt would print for
// it (fmt.Sprint) through Line. Named string types (protocol.Reason,
// Action), Stringers and structs therefore cannot carry a control
// character into a log however callers change. Numbers, durations and
// booleans pass unchanged, so their verbs (%d, %x, %v) still apply.
func Args(args []any) []any {
	out := make([]any, len(args))
	for i, a := range args {
		switch v := a.(type) {
		case nil:
			out[i] = a
		case error:
			out[i] = Error(v)
		case string:
			out[i] = Line(v)
		default:
			switch reflect.ValueOf(a).Kind() {
			case reflect.Bool, reflect.Int, reflect.Int8, reflect.Int16, reflect.Int32, reflect.Int64,
				reflect.Uint, reflect.Uint8, reflect.Uint16, reflect.Uint32, reflect.Uint64, reflect.Uintptr,
				reflect.Float32, reflect.Float64:
				if _, ok := a.(fmt.Stringer); !ok || reflect.TypeOf(a).PkgPath() == "time" {
					out[i] = a
					continue
				}
			}
			out[i] = Line(fmt.Sprint(a))
		}
	}
	return out
}
